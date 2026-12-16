//! Video pixel data through our own codecs (`dcmnorm-video`): from a DICOM object to its stream and
//! frames, from native frames to a stream, and which videos a transfer syntax allows.
//!
//! `mpeg.rs` decides what comes here and what goes to FFmpeg.

use std::borrow::Cow;
use std::ops::Range;

use dcmnorm_core::dictionary::UidDictionary;
use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::{tags, uids, StandardSopClassDictionary};
use dcmnorm_object::DefaultDicomObject;
use dcmnorm_video::h264::encode::{self as h264, H264Config, Level};
use dcmnorm_video::movie::MovieFormat;
use dcmnorm_video::mpeg2::{self, nearest_frame_rate, Mpeg2Config, DEFAULT_QUANTISER};
use dcmnorm_video::{
    container, decode_frames, decode_segment, from_grey8, from_rgb8, index, to_grey8, to_rgb8,
    ChromaFormat, ColorInfo, Frame, FrameStatus, Limits, Matrix, Plane, Rational, Samples,
    VideoCodec, VideoError, VideoIndex,
};

use super::grey_look::{
    allows_grey_only, become_colour, forget_stored_values, has_window, GreyLook, Window,
};
use super::io::{
    interleave_planar_frame, is_planar, normalize_transfer_syntax_uid, transcode_in_memory,
};
use super::mpeg::{self, Shape};
use super::timing;

const MAIN_LEVEL: &str = "1.2.840.10008.1.2.4.100";
const HIGH_LEVEL: &str = "1.2.840.10008.1.2.4.101";
const H264_LEVEL_41: &str = "1.2.840.10008.1.2.4.102";
const H264_LEVEL_42: &str = "1.2.840.10008.1.2.4.104";

/// What takes any image when video does not, with nothing to install.
const LOSSLESS: &str = "1.2.840.10008.1.2.4.201 (lossless HTJ2K)";

/// The codec of a video transfer syntax, the fragmentable ones (`.100.1` and so on) included.
pub(crate) fn video_codec_of(uid: &str) -> Option<VideoCodec> {
    match mpeg::without_fragmentable(normalize_transfer_syntax_uid(uid)) {
        MAIN_LEVEL | HIGH_LEVEL => Some(VideoCodec::Mpeg2),
        H264_LEVEL_41
        | "1.2.840.10008.1.2.4.103"
        | H264_LEVEL_42
        | "1.2.840.10008.1.2.4.105"
        | "1.2.840.10008.1.2.4.106" => Some(VideoCodec::H264),
        "1.2.840.10008.1.2.4.107" | "1.2.840.10008.1.2.4.108" => Some(VideoCodec::Hevc),
        _ => None,
    }
}

/// What people call the codec of a video transfer syntax.
pub(crate) fn name_of(uid: &str) -> &'static str {
    match video_codec_of(uid) {
        Some(VideoCodec::H264) => "H.264",
        Some(VideoCodec::Hevc) => "HEVC",
        _ => "MPEG-2",
    }
}

/// A DICOM object's video, indexed but not decoded.
pub(crate) struct DicomVideo<'a> {
    stream: Cow<'a, [u8]>,
    pub(crate) index: VideoIndex,
    /// What the container around the stream is known to have lost.
    pub(crate) incomplete: Option<String>,
    rows: u16,
    columns: u16,
    samples_per_pixel: u16,
}

/// Why a video could not be opened. The logic check tells apart a stream that is no video of the
/// codec from one it only does not read; everything else just wants the text.
pub(crate) enum OpenError {
    Video(VideoError),
    Other(String),
}

impl From<String> for OpenError {
    fn from(text: String) -> Self {
        OpenError::Other(text)
    }
}

impl From<VideoError> for OpenError {
    fn from(error: VideoError) -> Self {
        OpenError::Video(error)
    }
}

impl From<OpenError> for String {
    fn from(error: OpenError) -> Self {
        match error {
            OpenError::Video(error) => explained(&error),
            OpenError::Other(text) => text,
        }
    }
}

/// The text of an error, with what helps where the file is valid but uses something that isn't read.
/// FFmpeg may read it. It isn't asked, because its answer would depend on the machine.
pub(crate) fn explained(error: &VideoError) -> String {
    match error {
        VideoError::Unsupported(_) => format!(
            "{error}. dcmnorm can't read this video, with or without FFmpeg. What helps is to \
             convert it first, with another tool, to 8-bit H.264 with 4:2:0 chroma, one frame size \
             and BT.709 colours"
        ),
        _ => error.to_string(),
    }
}

/// The bare video stream in the object's pixel data, and what its container lost.
pub(crate) fn stream_of(
    object: &DefaultDicomObject,
    codec: VideoCodec,
) -> Result<(Cow<'_, [u8]>, Option<String>), OpenError> {
    // The Basic Offset Table is not one of these, and padding at the end is no harm to a stream.
    match mpeg::video_fragments(object)? {
        [whole] => {
            let track = container::elementary_stream(whole, codec)?;
            Ok((track.stream, track.incomplete))
        }
        parts => {
            let joined = parts.concat();
            let track = container::elementary_stream(&joined, codec)?;
            let incomplete = track.incomplete;
            let unwrapped = match track.stream {
                Cow::Owned(stream) => Some(stream),
                // Already bare: all of `joined`.
                Cow::Borrowed(_) => None,
            };
            Ok((Cow::Owned(unwrapped.unwrap_or(joined)), incomplete))
        }
    }
}

pub(crate) fn open(object: &DefaultDicomObject) -> Result<DicomVideo<'_>, String> {
    open_typed(object).map_err(String::from)
}

/// [`open`], with the kind of failure kept.
pub(crate) fn open_typed(object: &DefaultDicomObject) -> Result<DicomVideo<'_>, OpenError> {
    let uid = object.meta().transfer_syntax();
    let codec =
        video_codec_of(uid).ok_or_else(|| format!("unsupported video transfer syntax: {uid}"))?;
    let shape = Shape::of(object)?;
    // Frames are scaled to Rows and Columns, which a small file can set to anything.
    let limits = Limits::default();
    if u32::from(shape.columns) > limits.max_width || u32::from(shape.rows) > limits.max_height {
        return Err(VideoError::InvalidInput(format!(
            "Columns x Rows is {}x{}, and video frames take memory for up to {}x{} here",
            shape.columns, shape.rows, limits.max_width, limits.max_height
        ))
        .into());
    }
    let (stream, incomplete) = stream_of(object, codec)?;
    let index = index(&stream, codec, &limits)?;
    if index.frame_count() == 0 {
        return Err(VideoError::NotVideo("the video stream holds no frames".into()).into());
    }
    Ok(DicomVideo {
        stream,
        index,
        incomplete,
        rows: shape.rows,
        columns: shape.columns,
        samples_per_pixel: shape.samples_per_pixel,
    })
}

impl DicomVideo<'_> {
    fn frame_len(&self) -> u64 {
        u64::from(self.rows) * u64::from(self.columns) * u64::from(self.samples_per_pixel)
    }

    /// An empty buffer with room for `frames` frames; an error rather than an abort if there is none.
    fn room_for(&self, frames: u32) -> Result<Vec<u8>, String> {
        let bytes = u64::from(frames).checked_mul(self.frame_len());
        let mut buffer = Vec::new();
        bytes
            .and_then(|bytes| usize::try_from(bytes).ok())
            .and_then(|bytes| buffer.try_reserve_exact(bytes).ok())
            .ok_or_else(|| {
                format!(
                    "{frames} frame(s) of {}x{} do not fit in memory",
                    self.columns, self.rows
                )
            })?;
        Ok(buffer)
    }

    /// An error if the colours that the video begins with can't be converted. They may change later,
    /// so decoding asks each frame for its own.
    pub(crate) fn check_colour(&self) -> Result<(), VideoError> {
        if self.samples_per_pixel == 1 || self.index.chroma == ChromaFormat::Grey {
            return Ok(());
        }
        self.index.color.matrix.supported(self.index.chroma)
    }

    /// The samples of a frame at Rows x Columns, unless it is damaged.
    fn pixels(&self, number: u32, frame: &Frame) -> Result<Vec<u8>, VideoError> {
        if let FrameStatus::Damaged(reason) = &frame.status {
            return Err(VideoError::Damaged {
                frame: Some(number),
                reason: reason.clone(),
            });
        }
        let (width, height) = (usize::from(self.columns), usize::from(self.rows));
        if self.samples_per_pixel == 1 {
            to_grey8(frame, width, height)
        } else {
            to_rgb8(frame, width, height)
        }
    }
}

/// Whether all frames together are short enough for the 32-bit length of native pixel data.
pub(crate) fn check_fits_native(video: &DicomVideo) -> Result<(), String> {
    let Some(reason) = too_long_for_native(video) else {
        return Ok(());
    };
    // Any conversion holds all of the frames, so a long video needs other advice than a compressed
    // transfer syntax.
    let bytes = u128::from(video.index.frame_count()) * u128::from(video.frame_len());
    let tenths = bytes.div_ceil(100_000_000);
    Err(format!(
        "{reason}. A compressed transfer syntax such as {LOSSLESS} has no such limit, but \
         converting to it takes at least {}.{} GB of memory here. Without that, render single \
         frames, or split the video into shorter ones with another tool first",
        tenths / 10,
        tenths % 10
    ))
}

pub(crate) fn too_long_for_native(video: &DicomVideo) -> Option<String> {
    let shape = Shape {
        rows: video.rows,
        columns: video.columns,
        samples_per_pixel: video.samples_per_pixel,
    };
    mpeg::too_long_for_native(video.index.frame_count().into(), &shape)
}

/// All frames one after another, and how many there are. A damaged frame or a container that lost
/// something is an error, and ends the decoding: what is taken out as a whole must be whole.
pub(crate) fn decode_all(video: &DicomVideo) -> Result<(Vec<u8>, u32), String> {
    if let Some(reason) = &video.incomplete {
        return Err(mpeg::incomplete_error(reason));
    }
    let frames = video.index.frame_count();
    let mut pixels = video.room_for(frames)?;
    #[cfg(test)]
    counters::add_segments(video.index.segments.len());
    decode_frames(
        &video.stream,
        &video.index,
        0..frames,
        &mut |number, frame| {
            pixels.extend_from_slice(&video.pixels(number, &frame)?);
            #[cfg(test)]
            counters::add_frame();
            Ok(())
        },
    )
    .map_err(|e| explained(&e))?;
    if pixels.len() as u64 != u64::from(frames) * video.frame_len() {
        return Err(format!("the video did not decode to {frames} frames"));
    }
    Ok((pixels, frames))
}

/// Frame `frame`, counted from 0. Decodes no more than its segment, so damage elsewhere does not
/// matter; if the frame itself is damaged that is an error.
pub(crate) fn decode_one(video: &DicomVideo, frame: u32) -> Result<Vec<u8>, String> {
    let segment = video.index.segment_of(frame).ok_or_else(|| {
        format!(
            "there is no frame {frame}, the video stream holds {}",
            video.index.frame_count()
        )
    })?;
    video.room_for(1)?;
    let decoded = frames_of_segment(video, segment, frame..frame + 1)
        .map_err(|e| explained(&e))?
        .pop()
        .ok_or_else(|| format!("frame {frame} did not decode"))?;
    video.pixels(frame, &decoded).map_err(|e| explained(&e))
}

/// `decode_segment`, which the tests can ask how many pictures it took.
fn frames_of_segment(
    video: &DicomVideo,
    segment: usize,
    wanted: Range<u32>,
) -> Result<Vec<Frame>, VideoError> {
    #[cfg(test)]
    counters::add_pictures(dcmnorm_video::decoded_pictures(
        &video.stream,
        &video.index,
        segment,
        wanted.clone(),
    )?);
    decode_segment(&video.stream, &video.index, segment, wanted)
}

/// Whether the object's H.264 stream holds slices of a second view (nal_unit_type 20), which our
/// decoder passes over.
pub(crate) fn has_second_view(object: &DefaultDicomObject) -> bool {
    let Ok((stream, _)) = stream_of(object, VideoCodec::H264) else {
        return false;
    };
    stream
        .windows(4)
        .any(|w| w[..3] == [0, 0, 1] && w[3] & 0x1F == 20)
}

/// How the object's H.264 stream packs two views into its frames: the frame_packing_arrangement_type
/// of the first SEI message that tells. 5 is left and right frames in turn. 6 is a picture that is 2D,
/// which there may be among others, so that is only said of a stream that has no other type.
pub(crate) fn frame_packing(object: &DefaultDicomObject) -> Option<u8> {
    const SEI: u8 = 6;
    const FRAME_PACKING: u32 = 45;
    const TWO_D: u8 = 6;
    let (stream, _) = stream_of(object, VideoCodec::H264).ok()?;
    let units = (0..stream.len().saturating_sub(4))
        .filter(|&at| stream[at..at + 3] == [0, 0, 1] && stream[at + 3] & 0x1F == SEI);
    let mut flat = None;
    for at in units {
        let rest = &stream[at + 4..];
        let end = rest.windows(3).position(|w| w[..2] == [0, 0] && w[2] <= 1);
        let unit = dcmnorm_video::h264::unescaped(&rest[..end.unwrap_or(rest.len())]);
        let mut unit = &unit[..];
        // A type and a length, each in bytes of 255 and a last one, and that many bytes.
        let number = |unit: &mut &[u8]| {
            let mut sum = 0u32;
            loop {
                let (&byte, behind) = unit.split_first()?;
                *unit = behind;
                sum = sum.checked_add(byte.into())?;
                if byte != 255 {
                    return Some(sum);
                }
            }
        };
        while let (Some(kind), Some(length)) = (number(&mut unit), number(&mut unit)) {
            if kind == FRAME_PACKING {
                // An id in Exp-Golomb code, a flag that ends an arrangement, and the type.
                let mut first = [0; 8];
                first
                    .iter_mut()
                    .zip(unit)
                    .for_each(|(to, from)| *to = *from);
                let bits = u64::from_be_bytes(first);
                let zeros = bits.leading_zeros();
                let flag = 2 * zeros + 1;
                if flag + 8 <= 64 && bits << flag >> 63 == 0 {
                    match (bits << (flag + 1) >> 57) as u8 {
                        kind @ ..TWO_D => return Some(kind),
                        TWO_D => flat = Some(TWO_D),
                        _ => {}
                    }
                }
            }
            unit = unit.get(length as usize..).unwrap_or(&[]);
        }
    }
    flat
}

/// The rate to signal in a stream with this label, or why the video must not have the label and
/// what to use instead.
///
/// `fps` is the rate that the file records, or the default one. For Main Level it is rounded to a
/// whole number, because it mostly comes from a FrameTime in rounded milliseconds: 33 is meant as
/// 30 frames a second. High Level judges the attributes as they are written, see `Written`.
#[cfg(test)]
pub(crate) fn check_label(
    uid: &str,
    width: u32,
    height: u32,
    samples: u16,
    fps: f64,
) -> Result<Rational, String> {
    label_written(uid, width, height, samples, fps, &[])
}

/// `check_label` for a file whose rates are known as written.
#[cfg(test)]
pub(crate) fn label_written(
    uid: &str,
    width: u32,
    height: u32,
    samples: u16,
    fps: f64,
    written: &[Written],
) -> Result<Rational, String> {
    let video = Candidate {
        width,
        height,
        samples,
        fps,
        written,
        oblong: None,
    };
    label_video(uid, &video)
}

/// What decides which label a video may have.
#[derive(Clone, Copy)]
struct Candidate<'a> {
    width: u32,
    height: u32,
    samples: u16,
    fps: f64,
    /// What `fps` is from, and whatever else the file says about its rate.
    written: &'a [Written],
    /// PixelAspectRatio, where the pixels are not square.
    oblong: Option<(u32, u32)>,
}

/// A rule of the standard that a video breaks.
struct Broken {
    message: String,
    /// It is about the frame rate, not the image.
    rate: bool,
    /// The attributes that cannot all be right.
    contradictory: Vec<&'static str>,
}

impl Broken {
    fn image(message: String) -> Self {
        Broken {
            message,
            rate: false,
            contradictory: Vec::new(),
        }
    }

    fn rate(message: String) -> Self {
        Broken {
            message,
            rate: true,
            contradictory: Vec::new(),
        }
    }
}

fn label_video(uid: &str, video: &Candidate<'_>) -> Result<Rational, String> {
    rate_for(uid, video).map_err(|broken| {
        if let Some(reason) = mpeg::refuse_read_only(uid) {
            return reason;
        }
        let Broken {
            message,
            rate,
            mut contradictory,
        } = broken;
        if !matches!(video.samples, 1 | 3) || video.width == 0 || video.height == 0 {
            return message;
        }
        if contradictory.is_empty() {
            contradictory = names_in_conflict(video.written);
        }
        let other = [MAIN_LEVEL, HIGH_LEVEL, H264_LEVEL_41, H264_LEVEL_42]
            .into_iter()
            .find(|other| rate_for(other, video).is_ok());
        let advice = match other {
            // Every video syntax would signal one of them and contradict the other. (Where the
            // image fits none of them, correcting does not help.)
            other if !contradictory.is_empty() && (rate || other.is_some()) => {
                format!(
                    "Correct {} first, which contradict each other, or use {LOSSLESS}, which has \
                     no frame rate of its own.",
                    contradictory.join(" and ")
                )
            }
            Some(other @ (MAIN_LEVEL | HIGH_LEVEL)) => format!("Use {other} instead."),
            Some(other) => {
                let codec = if video.samples == 1 {
                    "H.264, which turns grey into colour"
                } else {
                    "H.264"
                };
                // H.264 takes the rate and the shape of the pixels, and lossless HTJ2K keeps the
                // pixels too.
                if rate || video.oblong.is_some() {
                    format!("Use {other} ({codec}) or {LOSSLESS} instead.")
                } else {
                    format!("Use {other} ({codec}) instead.")
                }
            }
            None => {
                format!("No video transfer syntax that dcmnorm writes allows it; use {LOSSLESS}.")
            }
        };
        format!("{message}. {advice}")
    })
}

/// The level of H.264 that a transfer syntax allows, of those that we write.
fn h264_level(uid: &str) -> Option<Level> {
    match uid {
        H264_LEVEL_41 => Some(Level::L4_1),
        H264_LEVEL_42 => Some(Level::L4_2),
        _ => None,
    }
}

/// Why a stream may not name a rate other than the one recorded.
const RATE_RULE: &str = "Cine Rate and Frame Time are to agree with the stream";

/// A rate that is refused, to three decimals, or more where it would look like one of `allowed`.
fn shown(fps: f64, allowed: &[Rational]) -> String {
    let rounded = |value: f64, decimals| {
        let unit = 10f64.powi(decimals);
        (value * unit).round() / unit
    };
    (3..10)
        .map(|decimals| (decimals, rounded(fps, decimals)))
        .find(|&(decimals, value)| {
            let same = |r: &Rational| rounded(f64::from(r.num) / f64::from(r.den), decimals);
            !allowed.iter().any(|r| same(r) == value)
        })
        .map_or(fps, |(_, value)| value)
        .to_string()
}

/// The rate to signal, or the rule of PS3.5 8.2.5 to 8.2.8 that the video breaks.
fn rate_for(uid: &str, video: &Candidate<'_>) -> Result<Rational, Broken> {
    let &Candidate {
        width,
        height,
        samples,
        fps,
        written,
        oblong,
    } = video;
    let whole = |num| Rational { num, den: 1 };
    if !matches!(samples, 1 | 3) {
        return Err(Broken::image(format!(
            "video has 1 or 3 samples per pixel, and SamplesPerPixel is {samples}"
        )));
    }
    match uid {
        MAIN_LEVEL => {
            const NAME: &str = "1.2.840.10008.1.2.4.100 (MPEG-2 Main Profile at Main Level)";
            if width == 0 || height == 0 || width > 720 || height > 576 {
                return Err(Broken::image(format!(
                    "{NAME} allows images of up to 720x480 or 720x576, not {width}x{height}"
                )));
            }
            // Main Level has more than 480 lines at exactly 25 frames a second only.
            let tall = height > 480;
            let (lines, most) = if tall { (576, 25) } else { (480, 30) };
            if fps.round() > f64::from(most) {
                return Err(Broken::rate(format!(
                    "{NAME} allows up to {most} frames a second for images of up to 720x{lines}, \
                     not {} for {width}x{height}",
                    shown(fps, &[whole(most)])
                )));
            }
            Ok(if tall {
                whole(25)
            } else {
                nearest_frame_rate(fps, whole(30))
            })
        }
        HIGH_LEVEL => {
            const NAME: &str = "1.2.840.10008.1.2.4.101 (MPEG-2 Main Profile at High Level)";
            // PS3.5 table 8-2, whose note allows 29.97 and 59.94 too. 1080 lines at 50 and more
            // are beyond High Level.
            let ntsc = |num| Rational { num, den: 1001 };
            let rates = [
                whole(25),
                ntsc(30000),
                whole(30),
                whole(50),
                ntsc(60000),
                whole(60),
            ];
            let (rates, named) = match (width, height) {
                (1280, 720) => (&rates[..], "25, 29.97, 30, 50, 59.94 and 60"),
                (1920, 1080) => (&rates[..3], "25, 29.97 and 30"),
                _ => {
                    return Err(Broken::image(format!(
                        "{NAME} allows images of 1280x720 and 1920x1080 only, not {width}x{height}"
                    )))
                }
            };
            if let Some((down, across)) = oblong {
                return Err(Broken::image(format!(
                    "{NAME} allows square pixels only, and PixelAspectRatio is {down}\\{across}"
                )));
            }
            // A file without a rate is at the default one, which it writes as a CineRate.
            let default = [Written::CineRate(fps.to_string())];
            let written = if written.is_empty() {
                &default[..]
            } else {
                written
            };
            // Every rate that the file records must fit the one that the stream signals.
            let fitting: Vec<Vec<Rational>> = written
                .iter()
                .map(|w| {
                    let fits = |r: &&Rational| w.fits(**r) == Some(true);
                    rates.iter().filter(fits).copied().collect()
                })
                .collect();
            // One that is no rate of the table is refused alone; it disagrees with another only
            // where no rate at all fits both.
            if let Some(at) = fitting.iter().position(Vec::is_empty) {
                let w = &written[at];
                let conflicts: String = written
                    .iter()
                    .filter(|other| *other != w && !w.overlaps(other))
                    .map(|other| format!(", and it disagrees with {}", other.describe()))
                    .collect();
                return Err(Broken::rate(format!(
                    "{NAME} allows {named} frames a second for {width}x{height} ({RATE_RULE}, \
                     PS3.5 8.2.6), but {} ({} frames a second), which is none of them{conflicts}",
                    w.describe(),
                    shown(w.approx_fps(), rates),
                )));
            }
            let mut candidates = rates.to_vec();
            for fits in &fitting {
                candidates.retain(|r| fits.contains(r));
            }
            if candidates.is_empty() {
                let mut at_odds = in_conflict(written);
                if at_odds.is_empty() {
                    // Any two of them could mean one rate, but not one of the table.
                    at_odds = written.iter().collect();
                }
                let said: Vec<String> = at_odds.iter().map(|w| w.describe()).collect();
                return Err(Broken {
                    message: format!(
                        "{NAME} cannot signal one frame rate for {width}x{height} that agrees with \
                         the attributes ({RATE_RULE}, PS3.5 8.2.6): {} disagree, and no frame rate \
                         fits all of them",
                        said.join(" and ")
                    ),
                    rate: true,
                    contradictory: at_odds.iter().map(|w| w.name()).collect(),
                });
            }
            // Of several that fit (30 and 29.97 for a 33 ms, say) the one nearest to the first.
            let target = written.first().map_or(fps, Written::approx_fps);
            let nearest = candidates.iter().min_by(|a, b| {
                let distance = |r: &&Rational| (f64::from(r.num) / f64::from(r.den) - target).abs();
                distance(a).total_cmp(&distance(b))
            });
            Ok(*nearest.expect("a rate fits"))
        }
        _ => {
            let Some(level) = h264_level(uid) else {
                return Err(Broken::image(format!(
                    "{uid} is no video transfer syntax that dcmnorm writes"
                )));
            };
            let fits = |rate: &Rational| {
                h264::level_needed(width, height, *rate, &[]).is_some_and(|needed| needed <= level)
            };
            // Any rate can be signalled, but 1080 lines at 30 frames a second are just what level
            // 4.1 allows, so a FrameTime of 33 has to be taken for what it means.
            let rate = [fps, fps.round()]
                .into_iter()
                .filter_map(Rational::frame_rate)
                .find(fits);
            rate.ok_or_else(|| {
                let most = if level == Level::L4_1 { 30 } else { 60 };
                let message = format!(
                    "{uid} (H.264 level {level}) allows about 1920x1080 at {most} frames a second, \
                     and more for smaller images, not {width}x{height} at {}",
                    shown(fps, &[])
                );
                if fits(&whole(1)) {
                    Broken::rate(message)
                } else {
                    Broken::image(message)
                }
            })
        }
    }
}

/// A frame rate as the file writes it. How far the text is rounded or cut off is known from its
/// last digit, and decides which rates of PS3.5 table 8-2 it may mean.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Written {
    /// Frames a second.
    CineRate(String),
    /// Milliseconds a frame.
    FrameTime(String),
    /// Milliseconds a frame for each frame: judged by its mean.
    FrameTimeVector(Vec<String>),
}

/// A number of the form m * 10^s, with m written out, and the size of one unit of its last
/// digit: 10^unit.
#[derive(Clone, Copy)]
struct Decimal {
    m: i128,
    s: i32,
    unit: i32,
}

/// A fraction with a positive denominator. Every operation is checked: what overflows is no fit.
#[derive(Clone, Copy)]
struct Frac {
    n: i128,
    d: i128,
}

impl Frac {
    fn power_of_ten(s: i32) -> Option<Frac> {
        let p = 10i128.checked_pow(s.unsigned_abs())?;
        Some(if s >= 0 {
            Frac { n: p, d: 1 }
        } else {
            Frac { n: 1, d: p }
        })
    }

    /// m * 10^s.
    fn of(m: i128, s: i32) -> Option<Frac> {
        let p = Frac::power_of_ten(s)?;
        Some(Frac {
            n: m.checked_mul(p.n)?,
            d: p.d,
        })
    }

    fn plus(self, o: Frac) -> Option<Frac> {
        Some(Frac {
            n: self
                .n
                .checked_mul(o.d)?
                .checked_add(o.n.checked_mul(self.d)?)?,
            d: self.d.checked_mul(o.d)?,
        })
    }

    fn times(self, k: i128) -> Option<Frac> {
        Some(Frac {
            n: self.n.checked_mul(k)?,
            d: self.d,
        })
    }

    fn less(self, o: Frac) -> Option<bool> {
        Some(self.n.checked_mul(o.d)? < o.n.checked_mul(self.d)?)
    }

    fn float(self) -> f64 {
        self.n as f64 / self.d as f64
    }
}

/// `text` as written: digits with an optional point and exponent. Devices pad and overshoot, so
/// zeros at either end say nothing (33.330000 is as 33.33, 33.0 as 33, 0000000000000040 as 40),
/// digits after the ninth decimal are cut off, and the unit is that of the last digit that is left
/// after the point, never less than 0.0001.
fn decimal(text: &str) -> Option<Decimal> {
    let text = text.trim();
    let text = text.strip_prefix('+').unwrap_or(text);
    let (number, exponent) = match text.split_once(['e', 'E']) {
        Some((number, exponent)) => (number, exponent.parse::<i32>().ok()?),
        None => (text, 0),
    };
    let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
    let all = format!("{whole}{fraction}");
    if all.is_empty() || !all.bytes().all(|b| b.is_ascii_digit()) || exponent.unsigned_abs() > 30 {
        return None;
    }
    let mut digits = all.trim_start_matches('0');
    let mut s = exponent.checked_sub(i32::try_from(fraction.len()).ok()?)?;
    while s < 0 && (s < -9 || digits.ends_with('0')) && !digits.is_empty() {
        digits = &digits[..digits.len() - 1];
        s += 1;
    }
    Some(Decimal {
        // What is too long to count with is no fit, as everywhere here.
        m: if digits.is_empty() {
            0
        } else {
            digits.parse().ok()?
        },
        s,
        unit: s.clamp(-4, 0),
    })
}

/// Those of the attributes that contradict another one: no single rate fits both.
fn in_conflict(written: &[Written]) -> Vec<&Written> {
    let conflicts = |w: &&Written| written.iter().any(|other| !w.overlaps(other));
    written.iter().filter(conflicts).collect()
}

fn names_in_conflict(written: &[Written]) -> Vec<&'static str> {
    in_conflict(written).iter().map(|w| w.name()).collect()
}

impl Written {
    fn name(&self) -> &'static str {
        match self {
            Written::CineRate(_) => "CineRate",
            Written::FrameTime(_) => "FrameTime",
            Written::FrameTimeVector(_) => "FrameTimeVector",
        }
    }

    /// The attribute and what it says, for a message.
    fn describe(&self) -> String {
        match self {
            Written::CineRate(text) => format!("CineRate is {text}"),
            Written::FrameTime(text) => format!("FrameTime is {text}"),
            Written::FrameTimeVector(texts) => {
                const SHOWN: usize = 3;
                let first = texts.iter().take(SHOWN).cloned().collect::<Vec<_>>();
                let more = if texts.len() > SHOWN { "\\..." } else { "" };
                format!(
                    "FrameTimeVector ({} values, judged by their mean) is {}{more}",
                    texts.len(),
                    first.join("\\")
                )
            }
        }
    }

    /// The frame times that the written value may stand for, twice over, in milliseconds: from
    /// `lo` up to `hi`, which is unbounded where `None`. Judged as a range, not against a table.
    fn span(&self) -> Option<(Frac, Option<Frac>)> {
        let (v, u) = self.value()?;
        let (twice_v, below) = (v.times(2)?, v.times(2)?.plus(u.times(-1)?)?);
        match self {
            Written::CineRate(_) => {
                // Rates from below to above, as frame times: 4000 / rate.
                let above = twice_v.plus(u)?;
                let lo = Frac {
                    n: 4000i128.checked_mul(above.d)?,
                    d: above.n,
                };
                let hi = (below.n > 0).then(|| Frac {
                    n: 4000 * below.d,
                    d: below.n,
                });
                (above.n > 0).then_some((lo, hi))
            }
            _ => Some((below, Some(twice_v.plus(u.times(2)?)?))),
        }
    }

    /// Whether one rate may fit both: the ranges that they stand for share more than a point. Too
    /// large or unreadable values are not said to differ.
    fn overlaps(&self, other: &Written) -> bool {
        let (Some((lo, hi)), Some((other_lo, other_hi))) = (self.span(), other.span()) else {
            return true;
        };
        let before = |lo: Frac, hi: Option<Frac>| match hi {
            None => Some(true),
            Some(hi) => lo.less(hi),
        };
        before(lo, other_hi) == Some(true) && before(other_lo, hi) == Some(true)
    }

    /// The value and one unit of its last digit; for a vector the mean and the coarsest unit.
    fn value(&self) -> Option<(Frac, Frac)> {
        match self {
            Written::CineRate(text) | Written::FrameTime(text) => {
                let x = decimal(text)?;
                Some((Frac::of(x.m, x.s)?, Frac::power_of_ten(x.unit)?))
            }
            Written::FrameTimeVector(texts) => {
                let all: Vec<Decimal> = texts.iter().map(|t| decimal(t)).collect::<Option<_>>()?;
                let finest = all.iter().map(|x| x.s).min()?;
                let coarsest = all.iter().map(|x| x.unit).max()?;
                let mut sum = 0i128;
                for x in &all {
                    let scaled =
                        x.m.checked_mul(10i128.checked_pow((x.s - finest).unsigned_abs())?)?;
                    sum = sum.checked_add(scaled)?;
                }
                let mean = Frac::of(sum, finest)?;
                let mean = Frac {
                    n: mean.n,
                    d: mean.d.checked_mul(i128::try_from(all.len()).ok()?)?,
                };
                Some((mean, Frac::power_of_ten(coarsest)?))
            }
        }
    }

    /// The rate in frames a second, for choosing between rates that fit.
    fn approx_fps(&self) -> f64 {
        match (self, self.value()) {
            (Written::CineRate(_), Some((v, _))) => v.float(),
            (_, Some((v, _))) if v.float() > 0.0 => 1000.0 / v.float(),
            _ => 0.0,
        }
    }

    /// Whether the file may have meant `rate`. A CineRate is a table rate rounded to the digits
    /// that are written (30 for 29.97): v - u/2 <= rate < v + u/2. A FrameTime is rounded or cut
    /// off at its last digit (33 or 33.3 for 30; 16 or 17 for 60): v - u/2 <= t < v + u, for t the
    /// frame time of the rate. Nothing else fits, so that 49 and 51 are not 50. `None` if the
    /// numbers are too large to compare, which fits nothing.
    fn fits(&self, rate: Rational) -> Option<bool> {
        let (v, u) = self.value()?;
        let twice_v = v.times(2)?;
        let below = twice_v.plus(u.times(-1)?)?;
        match self {
            Written::CineRate(_) => {
                let above = twice_v.plus(u)?;
                let r = Frac {
                    n: i128::from(rate.num),
                    d: i128::from(rate.den),
                }
                .times(2)?;
                Some(!r.less(below)? && r.less(above)?)
            }
            _ => {
                let above = twice_v.plus(u.times(2)?)?;
                let t = Frac {
                    n: 1000 * i128::from(rate.den),
                    d: i128::from(rate.num),
                }
                .times(2)?;
                Some(!t.less(below)? && t.less(above)?)
            }
        }
    }
}

/// The rates that the file records, as written, each usable one of CineRate, FrameTime and
/// FrameTimeVector. What `timing::recorded_frame_rate` takes the first of.
fn written_rates(object: &DefaultDicomObject) -> Vec<Written> {
    let usable = |tag| {
        let values = timing::positive_values(object, tag).into_iter();
        values.map(|(text, _)| text)
    };
    let mut rates = Vec::new();
    rates.extend(usable(tags::CINE_RATE).next().map(Written::CineRate));
    rates.extend(usable(tags::FRAME_TIME).next().map(Written::FrameTime));
    let vector: Vec<String> = usable(tags::FRAME_TIME_VECTOR).collect();
    if !vector.is_empty() {
        rates.push(Written::FrameTimeVector(vector));
    }
    rates
}

/// How the colour of native frames is stored.
#[derive(Clone, Copy, Debug)]
enum Layout {
    Grey,
    Rgb { planar: bool },
    YbrFull { planar: bool },
    YbrFull422 { planar: bool },
}

/// The bits of a sample of 8 that are its value, if not all are. Those above BitsStored belong to
/// something else, such as an overlay.
fn stored_bits(object: &DefaultDicomObject) -> Option<u8> {
    let stored = object.get(tags::BITS_STORED)?.uint16().ok()?;
    (1..8).contains(&stored).then(|| (1 << stored) - 1)
}

/// The native frames of an object.
struct Source<'a> {
    pixels: Cow<'a, [u8]>,
    layout: Layout,
    width: usize,
    height: usize,
    frames: u32,
    frame_len: usize,
    /// For grey that becomes colour: what its values look like.
    look: Option<GreyLook>,
}

impl<'a> Source<'a> {
    fn of(object: &'a DefaultDicomObject, shape: &Shape, colour: bool) -> Result<Self, String> {
        let number = |tag| object.get(tag).and_then(|e| e.uint16().ok());
        let bits_allocated =
            number(tags::BITS_ALLOCATED).ok_or("missing BitsAllocated attribute")?;
        if bits_allocated != 8 {
            return Err(format!(
                "video encoding only supports 8-bit samples, got BitsAllocated={bits_allocated}; \
                 use {LOSSLESS}"
            ));
        }
        if number(tags::PIXEL_REPRESENTATION).unwrap_or(0) != 0 {
            return Err(format!("video has no signed samples; use {LOSSLESS}"));
        }

        let photometric = object
            .get(tags::PHOTOMETRIC_INTERPRETATION)
            .and_then(|e| e.to_str().ok())
            .map(|s| s.trim().to_owned())
            .unwrap_or_default();
        let planar = is_planar(object, shape.samples_per_pixel);
        let layout = match (shape.samples_per_pixel, photometric.as_str()) {
            (1, "MONOCHROME2" | "") => Layout::Grey,
            (1, "MONOCHROME1") if colour => Layout::Grey,
            (3, "RGB" | "") => Layout::Rgb { planar },
            (3, "YBR_FULL" | "YBR_ICT") => Layout::YbrFull { planar },
            // Its chroma is shared by two columns.
            (3, "YBR_FULL_422") if shape.columns.is_multiple_of(2) => Layout::YbrFull422 { planar },
            _ => {
                return Err(format!(
                "{photometric} images cannot be stored as video, which is MONOCHROME2 or colour; \
                     use {LOSSLESS}"
            ))
            }
        };

        let pixels_per_frame = u64::from(shape.rows) * u64::from(shape.columns);
        let samples = match layout {
            Layout::Grey => 1,
            Layout::YbrFull422 { .. } => 2,
            Layout::Rgb { .. } | Layout::YbrFull { .. } => 3,
        };
        let frame_len = pixels_per_frame * samples;
        let mut pixels = object
            .element(tags::PIXEL_DATA)
            .map_err(|e| format!("missing PixelData: {e}"))?
            .to_bytes()
            .map_err(|e| format!("failed to access pixel data: {e}"))?;
        let frames = mpeg::frames_to_encode(object, frame_len, pixels.len() as u64)?;
        // No longer than PixelData, so it fits.
        let frame_len = frame_len as usize;

        if let Some(mask) = stored_bits(object) {
            pixels.to_mut().iter_mut().for_each(|v| *v &= mask);
        }
        let frame = |n: u32| &pixels[n as usize * frame_len..][..frame_len];
        let look = (colour && matches!(layout, Layout::Grey))
            .then(|| GreyLook::of(object, frames, &frame));
        Ok(Source {
            pixels,
            look,
            layout,
            width: usize::from(shape.columns),
            height: usize::from(shape.rows),
            frames,
            frame_len,
        })
    }

    fn frame(&self, number: u32) -> Result<Frame, VideoError> {
        let start = number as usize * self.frame_len;
        let stored = &self.pixels[start..start + self.frame_len];
        let (width, height) = (self.width, self.height);
        let count = width * height;
        let every = |first: usize, step: usize| -> Vec<u8> {
            stored.iter().copied().skip(first).step_by(step).collect()
        };
        let (chroma, planes) = match self.layout {
            Layout::Grey => {
                return match &self.look {
                    Some(look) => {
                        let table = look.table(number);
                        let shown: Vec<u8> =
                            stored.iter().map(|&v| table[usize::from(v)]).collect();
                        from_grey8(&shown, width, height)
                    }
                    None => from_grey8(stored, width, height),
                }
            }
            Layout::Rgb { planar: false } => return from_rgb8(stored, width, height),
            Layout::Rgb { planar: true } => {
                let rgb = interleave_planar_frame(stored, count, 3, 1);
                return from_rgb8(&rgb, width, height);
            }
            Layout::YbrFull { planar: false } => (
                ChromaFormat::Yuv444,
                [every(0, 3), every(1, 3), every(2, 3)],
            ),
            Layout::YbrFull { planar: true } => (
                ChromaFormat::Yuv444,
                [0, 1, 2].map(|c| stored[c * count..(c + 1) * count].to_vec()),
            ),
            // Y Y Cb Cr for every two pixels.
            Layout::YbrFull422 { planar: false } => {
                let luma = stored.chunks_exact(4).flat_map(|p| [p[0], p[1]]).collect();
                (ChromaFormat::Yuv422, [luma, every(2, 4), every(3, 4)])
            }
            Layout::YbrFull422 { planar: true } => {
                let (luma, chroma) = stored.split_at(count);
                let (cb, cr) = chroma.split_at(count / 2);
                (
                    ChromaFormat::Yuv422,
                    [luma.to_vec(), cb.to_vec(), cr.to_vec()],
                )
            }
        };
        // DICOM's YBR_FULL is the matrix of video in full range.
        let full = Frame {
            width,
            height,
            bit_depth: 8,
            chroma,
            color: ColorInfo {
                matrix: Matrix::Bt601,
                full_range: true,
            },
            planes: planes
                .into_iter()
                .map(|samples| Plane {
                    width: samples.len() / height,
                    height,
                    samples: Samples::U8(samples),
                })
                .collect(),
            status: FrameStatus::Good,
        };
        from_rgb8(&to_rgb8(&full, width, height)?, width, height)
    }
}

/// The native frames of `object` as one video that may be labelled `uid`: a bare MPEG-2 stream, or
/// H.264 in an MP4 file (PS3.5 8.2.7 wants a container).
pub(crate) fn encode(object: &DefaultDicomObject, uid: &str) -> Result<Vec<u8>, String> {
    let shape = Shape::of(object)?;
    let level = h264_level(uid);
    let source = Source::of(object, &shape, level.is_some())?;
    let (fps, written) = rates_of(object, source.frames);
    let video = Candidate {
        width: u32::from(shape.columns),
        height: u32::from(shape.rows),
        samples: shape.samples_per_pixel,
        fps,
        written: &written,
        oblong: oblong_pixels(object),
    };
    let frame_rate = label_video(uid, &video)?;
    if let Some(highest_level) = level {
        let config = H264Config {
            width: video.width,
            height: video.height,
            frame_rate,
            quantiser: h264::DEFAULT_QUANTISER,
            highest_level,
        };
        let video = h264::encode(&config, source.frames, &mut |n| source.frame(n));
        return video
            .map(|video| video.to_movie(MovieFormat::Mp4))
            .map_err(|e| format!("{e}; use {LOSSLESS}"));
    }
    let config = Mpeg2Config {
        width: video.width,
        height: video.height,
        frame_rate,
        quantiser: DEFAULT_QUANTISER,
    };
    mpeg2::encode(&config, source.frames, &|n| source.frame(n))
        .map_err(|e| format!("{e}; use {LOSSLESS}"))
}

/// Frames a second, and what that is from. A file without timing is taken to be at 25 frames a
/// second, the one rate that every size may have: the attributes say nothing, so the stream disagrees
/// with none. A recorded rate that the label cannot signal is refused (PS3.5 8.2.5 to 8.2.8); for
/// MPEG-2 at Main Level the stream still names the nearest rate.
fn rates_of(object: &DefaultDicomObject, frames: u32) -> (f64, Vec<Written>) {
    match timing::recorded_frame_rate(object).filter(|_| frames > 1) {
        // Main Level still signals the nearest rate, but a refusal is advised by what High Level
        // takes.
        Some(recorded) => (recorded, written_rates(object)),
        None => (25.0, Vec::new()),
    }
}

/// What the grey of a native video will look like in H.264. Where its pixels are to be changed before
/// the conversion, this is taken before that, as [`conversion_note`] does: the changes might make
/// the window look useless, or useful. `None` if the window plays no part, or the conversion will be
/// refused.
pub(crate) fn look_in_h264(object: &DefaultDicomObject, uid: &str) -> Option<GreyLook> {
    h264_level(normalize_transfer_syntax_uid(uid))?;
    let shape = Shape::of(object).ok()?;
    if shape.samples_per_pixel != 1 || !has_window(object) {
        return None;
    }
    Source::of(object, &shape, true).ok()?.look
}

/// Stores the native grey frames `pixels` of `object` as `look` shows them, so that there is nothing
/// left to decide.
pub(crate) fn fix_look(
    object: &mut DefaultDicomObject,
    look: &GreyLook,
    pixels: &mut [u8],
    frame_len: usize,
) {
    let mask = stored_bits(object).unwrap_or(u8::MAX);
    for (number, frame) in pixels.chunks_exact_mut(frame_len).enumerate() {
        let table = look.table(number as u32);
        for value in frame {
            *value = table[usize::from(*value & mask)];
        }
    }
    forget_stored_values(object);
    mpeg::set_eight_bits(object);
    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("MONOCHROME2"),
    ));
}

/// What the conversion of `object` to `uid` changes for good (`mpeg::video_conversion_note`).
pub(crate) fn conversion_note(object: &DefaultDicomObject, uid: &str) -> Option<String> {
    let source_uid = normalize_transfer_syntax_uid(object.meta().transfer_syntax());
    (source_uid != normalize_transfer_syntax_uid(uid))
        .then(|| encoding_note(object, uid))
        .flatten()
}

/// The same for encoding it in any case, as redaction does (`mpeg::video_redaction_note`).
pub(crate) fn encoding_note(object: &DefaultDicomObject, uid: &str) -> Option<String> {
    let uid = normalize_transfer_syntax_uid(uid);
    if h264_level(uid).is_none() || object.get(tags::PIXEL_DATA).is_none() {
        return None;
    }
    let shape = Shape::of(object).ok()?;
    let mut note = Vec::new();
    if shape.samples_per_pixel == 1 {
        note.push(grey_note(object, &shape)?);
    }
    for (name, odd) in [("Rows", shape.rows), ("Columns", shape.columns)] {
        if odd % 2 == 1 {
            note.push(format!(
                "{name} is now {}, not {odd}, as H.264 has even sizes only: the last line is there \
                 twice",
                u32::from(odd) + 1
            ));
        }
    }
    (!note.is_empty()).then(|| note.join(". "))
}

/// What becomes of a grey video in H.264.
fn grey_note(object: &DefaultDicomObject, shape: &Shape) -> Option<String> {
    // Only with a window do the pixels decide anything.
    let (window, frames) = if has_window(object) {
        let native = match object.element(tags::PIXEL_DATA).ok()?.fragments() {
            None => Cow::Borrowed(object),
            Some(_) => Cow::Owned(
                transcode_in_memory(object.clone(), uids::EXPLICIT_VR_LITTLE_ENDIAN).ok()?,
            ),
        };
        let source = Source::of(&native, shape, true).ok()?;
        (source.look?.window, source.frames)
    } else {
        (Window::Absent, 0)
    };
    let fixed = match window {
        Window::Applied { .. } => ", with the window of the file fixed in",
        Window::PerFrame { .. } => ", with the window of each frame fixed in",
        _ => "",
    };
    let mut note = format!(
        "the grey video is now in colour for good, as H.264 in DICOM has no grey{fixed}: it can't be \
         windowed any more"
    );
    let of_pictures = |blanked: u32, pictures: u32| {
        let s = if pictures == 1 { "" } else { "s" };
        format!("{blanked} of the {pictures} frame{s} with a picture")
    };
    match window {
        Window::Applied { blanked, pictures } if blanked > 0 => {
            let count = of_pictures(blanked, pictures);
            note += &format!(". The window shows next to nothing of {count}");
        }
        Window::PerFrame { blanked } if blanked > 0 => {
            note += &format!(
                ". But {blanked} of {frames} frames show the whole range of grey, as their windows \
                 show next to nothing of them"
            );
        }
        Window::Ignored { blanked, pictures } => {
            let count = if pictures == 0 {
                "the video".to_owned()
            } else {
                of_pictures(blanked, pictures)
            };
            note += &format!(
                ". The window of the file was ignored, as it shows next to nothing of {count}: the \
                 whole range of grey is shown instead"
            );
        }
        Window::Unusable => {
            note +=
                ". The window of the file was ignored, as it can't be used: the whole range of \
                     grey is shown instead";
        }
        _ => {}
    }
    let text = |tag| object.get(tag).and_then(|e| e.to_str().ok());
    let class = text(tags::SOP_CLASS_UID).unwrap_or_default();
    let class = class.trim_end_matches(['\0', ' ']);
    if allows_grey_only(class) {
        let name = StandardSopClassDictionary
            .by_uid(class)
            .map_or(class, |entry| entry.name);
        note += &format!(". {name} allows grey images only, so strict readers may refuse the file");
    }
    let count = text(tags::NUMBER_OF_FRAMES).and_then(|n| n.trim().parse().ok());
    let (fps, written) = rates_of(object, count.unwrap_or(1));
    let video = Candidate {
        width: u32::from(shape.columns),
        height: u32::from(shape.rows),
        samples: 1,
        fps,
        written: &written,
        oblong: oblong_pixels(object),
    };
    let inverted =
        text(tags::PHOTOMETRIC_INTERPRETATION).is_some_and(|p| p.trim() == "MONOCHROME1");
    let mpeg2 = [MAIN_LEVEL, HIGH_LEVEL]
        .into_iter()
        .find(|uid| !inverted && label_video(uid, &video).is_ok());
    let mpeg2 = mpeg2.map_or(String::new(), |uid| format!(", and so does {uid} (MPEG-2)"));
    note += &format!(". {LOSSLESS} keeps it grey{mpeg2}");
    Some(note)
}

/// PixelAspectRatio where it says that the pixels are not square, which High Level does not allow
/// (PS3.5 8.2.6).
fn oblong_pixels(object: &DefaultDicomObject) -> Option<(u32, u32)> {
    let ratio: Vec<u32> = timing::values(object, tags::PIXEL_ASPECT_RATIO)
        .iter()
        .filter_map(|value| value.parse().ok())
        .collect();
    match ratio[..] {
        [down, across] if down != across => Some((down, across)),
        _ => None,
    }
}

/// What an encoded object says about its pixels (PS3.5 8.2.5 to 8.2.8).
pub(crate) fn set_encoded_attributes(object: &mut DefaultDicomObject, uid: &str) {
    let uid = normalize_transfer_syntax_uid(uid);
    if uid == HIGH_LEVEL {
        object.remove_element(tags::PIXEL_ASPECT_RATIO);
    }
    let number = |object: &DefaultDicomObject, tag| object.get(tag).and_then(|e| e.uint16().ok());
    let mut colour = number(object, tags::SAMPLES_PER_PIXEL) == Some(3);
    if h264_level(uid).is_some() {
        if !colour {
            become_colour(object);
            colour = true;
        }
        // The video has one more column or row than an odd size. Rows and Columns say the same, or
        // every reader would scale the frames.
        for tag in [tags::ROWS, tags::COLUMNS] {
            if let Some(odd) = number(object, tag).filter(|n| n % 2 == 1) {
                object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(odd + 1)));
            }
        }
    }
    let photometric = if colour {
        "YBR_PARTIAL_420"
    } else {
        "MONOCHROME2"
    };
    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from(photometric),
    ));
    if colour {
        object.put(DataElement::new(
            tags::PLANAR_CONFIGURATION,
            VR::US,
            PrimitiveValue::from(0u16),
        ));
    } else {
        object.remove_element(tags::PLANAR_CONFIGURATION);
    }
    mpeg::set_eight_bits(object);
}

/// What the tests want to know about the work done, per thread.
#[cfg(test)]
pub(crate) mod counters {
    use std::cell::Cell;

    thread_local! {
        static SEGMENTS: Cell<usize> = const { Cell::new(0) };
        static FRAMES: Cell<usize> = const { Cell::new(0) };
        static PICTURES: Cell<usize> = const { Cell::new(0) };
    }

    pub(crate) fn reset() {
        SEGMENTS.set(0);
        FRAMES.set(0);
        PICTURES.set(0);
    }

    pub(super) fn add_segments(count: usize) {
        SEGMENTS.set(SEGMENTS.get() + count);
    }

    pub(super) fn add_frame() {
        FRAMES.set(FRAMES.get() + 1);
    }

    pub(super) fn add_pictures(count: usize) {
        PICTURES.set(PICTURES.get() + count);
    }

    /// Pictures that were decoded to get at single frames.
    pub(crate) fn pictures_decoded() -> usize {
        PICTURES.get()
    }

    /// Segments given to the decoder for a whole video.
    pub(crate) fn segments_decoded() -> usize {
        SEGMENTS.get()
    }

    /// Frames taken from the decoder for a whole video.
    pub(crate) fn frames_kept() -> usize {
        FRAMES.get()
    }
}
