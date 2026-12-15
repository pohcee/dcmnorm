//! Video pixel data through our own codecs (`dcmnorm-video`): from a DICOM object to its stream and
//! frames, from native frames to a stream, and which videos a transfer syntax allows.
//!
//! `mpeg.rs` decides what comes here and what goes to FFmpeg.

use std::borrow::Cow;

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;
use dcmnorm_video::mpeg2::{self, nearest_frame_rate, Mpeg2Config, DEFAULT_QUANTISER};
use dcmnorm_video::{
    container, decode_frames, decode_segment, from_grey8, from_rgb8, index, to_grey8, to_rgb8,
    ChromaFormat, ColorInfo, Frame, FrameStatus, Limits, Matrix, Plane, Rational, Samples,
    VideoCodec, VideoError, VideoIndex,
};

use super::io::{interleave_planar_frame, is_planar, normalize_transfer_syntax_uid};
use super::mpeg::{self, Shape};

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
            OpenError::Video(error) => error.to_string(),
            OpenError::Other(text) => text,
        }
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
    match too_long_for_native(video) {
        Some(reason) => Err(format!(
            "{reason}; use a compressed transfer syntax, such as {LOSSLESS}"
        )),
        None => Ok(()),
    }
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
    .map_err(|e| e.to_string())?;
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
    #[cfg(test)]
    counters::add_segments(1);
    let wanted = frame..frame + 1;
    let decoded = decode_segment(&video.stream, &video.index, segment, wanted)
        .map_err(|e| e.to_string())?
        .pop()
        .ok_or_else(|| format!("frame {frame} did not decode"))?;
    video.pixels(frame, &decoded).map_err(|e| e.to_string())
}

/// The rate to signal in a stream with this label, or why the video must not have the label and
/// what to use instead.
///
/// Rates are compared as whole numbers, because they mostly come from a FrameTime in rounded
/// milliseconds: 33 is meant as 30 frames a second.
pub(crate) fn check_label(
    uid: &str,
    width: u32,
    height: u32,
    samples: u16,
    fps: f64,
) -> Result<Rational, String> {
    label(uid, width, height, samples, fps, true)
}

/// `check_label` for a caller that knows whether H.264 can be written here.
pub(crate) fn label(
    uid: &str,
    width: u32,
    height: u32,
    samples: u16,
    fps: f64,
    h264: bool,
) -> Result<Rational, String> {
    rate_for(uid, width, height, samples, fps).map_err(|broken| {
        if let Some(reason) = mpeg::refuse_fragmentable(uid) {
            return reason;
        }
        if !matches!(samples, 1 | 3) || width == 0 || height == 0 {
            return broken;
        }
        let other = [MAIN_LEVEL, HIGH_LEVEL]
            .into_iter()
            .find(|other| rate_for(other, width, height, samples, fps).is_ok());
        let advice = match (other, h264_for(width, height, fps)) {
            (Some(other), _) => format!("Use {other} instead."),
            // H.264 keeps the rate, and lossless HTJ2K keeps the pixels too.
            (None, Some(target)) if h264 && broken.contains(RATE_RULE) => {
                format!("Use {target} (H.264) or {LOSSLESS} instead.")
            }
            (None, Some(target)) if h264 => format!("Use {target} (H.264) instead."),
            (None, Some(target)) => format!("{target} (H.264) allows it. {}", no_h264_here()),
            (None, None) => {
                format!("No video transfer syntax that dcmnorm writes allows it; use {LOSSLESS}.")
            }
        };
        format!("{broken}. {advice}")
    })
}

/// Why a stream may not name a rate other than the one recorded.
const RATE_RULE: &str = "Cine Rate and Frame Time are to agree with the stream";

/// What to do when H.264 would be the answer but cannot be written.
fn no_h264_here() -> String {
    if cfg!(any(feature = "ffmpeg-codec-linked", target_arch = "wasm32")) {
        format!(
            "This build cannot write it (the `dcmnorm` command can where FFmpeg is installed); \
             use {LOSSLESS} here."
        )
    } else {
        format!(
            "Writing it needs the `ffmpeg` command, which was not found on PATH: install FFmpeg, or \
             use {LOSSLESS}, which needs nothing else."
        )
    }
}

/// The rate to signal, or the rule of PS3.5 8.2.5 and 8.2.6 that the video breaks.
fn rate_for(
    uid: &str,
    width: u32,
    height: u32,
    samples: u16,
    fps: f64,
) -> Result<Rational, String> {
    let whole = |num| Rational { num, den: 1 };
    let shown = (fps * 10.0).round() / 10.0;
    if !matches!(samples, 1 | 3) {
        return Err(format!(
            "video has 1 or 3 samples per pixel, and SamplesPerPixel is {samples}"
        ));
    }
    match uid {
        MAIN_LEVEL => {
            const NAME: &str = "1.2.840.10008.1.2.4.100 (MPEG-2 Main Profile at Main Level)";
            if width == 0 || height == 0 || width > 720 || height > 576 {
                return Err(format!(
                    "{NAME} allows images of up to 720x480 or 720x576, not {width}x{height}"
                ));
            }
            // Main Level has more than 480 lines at exactly 25 frames a second only.
            let tall = height > 480;
            let (lines, most) = if tall { (576, 25) } else { (480, 30) };
            if fps.round() > f64::from(most) {
                return Err(format!(
                    "{NAME} allows up to {most} frames a second for images of up to 720x{lines}, \
                     not {shown} for {width}x{height}"
                ));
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
                    return Err(format!(
                        "{NAME} allows images of 1280x720 and 1920x1080 only, not {width}x{height}"
                    ))
                }
            };
            // The rate is recorded as CineRate or FrameTime, which are rounded: 30 for 29.97, 33 or
            // 33.33 ms for 30. A recorded rate is taken to be a rate of the table when its frame
            // time is within half a millisecond of the table's, the most that rounding to whole
            // milliseconds can move it. That passes 33 ms and 17 ms, and refuses 24 fps (41.67 ms,
            // 1.7 ms from 25) and 10 fps. The table's rates differ by more than this, but for 30
            // and 29.97, or 60 and 59.94, which cannot be told apart: the nearer one is signalled.
            let millis = |r: &Rational| 1000.0 * f64::from(r.den) / f64::from(r.num);
            let off = |r: &Rational| (millis(r) - 1000.0 / fps).abs();
            let nearest = rates
                .iter()
                .filter(|r| off(r) <= 0.5)
                .min_by(|a, b| off(a).total_cmp(&off(b)));
            nearest.copied().ok_or_else(|| {
                format!(
                    "{NAME} allows {named} frames a second for {width}x{height} ({RATE_RULE}, \
                     PS3.5 8.2.6), not {shown}"
                )
            })
        }
        _ => Err(format!("{uid} is not an MPEG-2 transfer syntax")),
    }
}

/// The H.264 transfer syntax whose level allows this video (ITU-T H.264 table A-1), if we can write
/// it: FFmpeg's encoder takes no odd sizes.
fn h264_for(width: u32, height: u32, fps: f64) -> Option<&'static str> {
    if width % 2 == 1 || height % 2 == 1 {
        return None;
    }
    let (across, down) = (
        u64::from(width.div_ceil(16)),
        u64::from(height.div_ceil(16)),
    );
    let macroblocks = across * down;
    let found = [
        (H264_LEVEL_41, 8192, 245_760.0),
        (H264_LEVEL_42, 8704, 522_240.0),
    ]
    .into_iter()
    .find(|&(_, most, a_second)| {
        macroblocks <= most
            && across.max(down).pow(2) <= 8 * most
            && macroblocks as f64 * fps.round() <= a_second
    });
    found.map(|(uid, ..)| uid)
}

/// How the colour of native frames is stored.
#[derive(Clone, Copy, Debug)]
enum Layout {
    Grey,
    Rgb { planar: bool },
    YbrFull { planar: bool },
    YbrFull422 { planar: bool },
}

/// The native frames of an object.
struct Source<'a> {
    pixels: Cow<'a, [u8]>,
    layout: Layout,
    width: usize,
    height: usize,
    frames: u32,
    frame_len: usize,
}

impl<'a> Source<'a> {
    fn of(object: &'a DefaultDicomObject, shape: &Shape) -> Result<Self, String> {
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

        // Bits above BitsStored belong to something else, such as an overlay.
        if let Some(stored @ 1..=7) = number(tags::BITS_STORED) {
            let mask = (1u8 << stored) - 1;
            pixels.to_mut().iter_mut().for_each(|v| *v &= mask);
        }
        Ok(Source {
            pixels,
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
            Layout::Grey => return from_grey8(stored, width, height),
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

/// The native frames of `object` as one MPEG-2 stream that may be labelled `uid`.
pub(crate) fn encode(object: &DefaultDicomObject, uid: &str) -> Result<Vec<u8>, String> {
    let shape = Shape::of(object)?;
    if uid == HIGH_LEVEL {
        refuse_oblong_pixels(object)?;
    }
    let source = Source::of(object, &shape)?;
    // A file without timing is taken to be at 25 frames a second, the one rate that every size may
    // have: the attributes say nothing, so the stream disagrees with none. A recorded rate that the
    // label cannot signal is refused (PS3.5 8.2.5 and 8.2.6); for Main Level the stream still
    // names the nearest rate.
    let recorded = mpeg::recorded_frame_rate(object).filter(|_| source.frames > 1);
    let fps = recorded.unwrap_or(25.0);
    let (width, height) = (u32::from(shape.columns), u32::from(shape.rows));
    let samples = shape.samples_per_pixel;
    let frame_rate = check_label(uid, width, height, samples, fps)
        // Only a refusal needs to know about FFmpeg.
        .or_else(|_| label(uid, width, height, samples, fps, mpeg::can_write_h264()))?;
    let config = Mpeg2Config {
        width,
        height,
        frame_rate,
        quantiser: DEFAULT_QUANTISER,
    };
    mpeg2::encode(&config, source.frames, &|n| source.frame(n))
        .map_err(|e| format!("{e}; use {LOSSLESS}"))
}

/// High Level has square pixels only (PS3.5 8.2.6).
fn refuse_oblong_pixels(object: &DefaultDicomObject) -> Result<(), String> {
    let text = object
        .get(tags::PIXEL_ASPECT_RATIO)
        .and_then(|e| e.to_str().ok())
        .unwrap_or_default();
    let ratio: Vec<u32> = text
        .split('\\')
        .filter_map(|value| value.trim().parse().ok())
        .collect();
    match ratio[..] {
        [down, across] if down != across => Err(format!(
            "{HIGH_LEVEL} (MPEG-2 Main Profile at High Level) allows square pixels only, and \
             PixelAspectRatio is {down}\\{across}; use {LOSSLESS}"
        )),
        _ => Ok(()),
    }
}

/// What an encoded object says about its pixels (PS3.5 8.2.5 and 8.2.6).
pub(crate) fn set_encoded_attributes(object: &mut DefaultDicomObject, uid: &str) {
    if normalize_transfer_syntax_uid(uid) == HIGH_LEVEL {
        object.remove_element(tags::PIXEL_ASPECT_RATIO);
    }
    let colour = object
        .get(tags::SAMPLES_PER_PIXEL)
        .and_then(|e| e.uint16().ok())
        .is_some_and(|samples| samples == 3);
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
    }

    pub(crate) fn reset() {
        SEGMENTS.set(0);
        FRAMES.set(0);
    }

    pub(super) fn add_segments(count: usize) {
        SEGMENTS.set(SEGMENTS.get() + count);
    }

    pub(super) fn add_frame() {
        FRAMES.set(FRAMES.get() + 1);
    }

    /// Segments given to the decoder.
    pub(crate) fn segments_decoded() -> usize {
        SEGMENTS.get()
    }

    /// Frames taken from the decoder for a whole video.
    pub(crate) fn frames_kept() -> usize {
        FRAMES.get()
    }
}
