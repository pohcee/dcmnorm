//! Video pixel data: MPEG-2 goes to our own codec (`video.rs`), H.264 and HEVC to FFmpeg, which is
//! either linked in or the `ffmpeg` command. Without the feature `video-codec` everything goes to
//! FFmpeg.

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_encoding::transfer_syntax::TransferSyntaxIndex;
use dcmnorm_object::DefaultDicomObject;
use dcmnorm_transcode::TransferSyntaxRegistry;

use super::io::{
    is_mpeg_transfer_syntax, normalize_transfer_syntax_uid, replace_with_decoded_video,
};
use super::types::TranscodeError;
#[cfg(feature = "video-codec")]
use super::video;

fn transfer_syntax_uid(object: &DefaultDicomObject) -> &str {
    normalize_transfer_syntax_uid(object.meta().transfer_syntax())
}

/// `uid` without the `.1` of the Fragmentable variant of a video transfer syntax, which holds the
/// same streams but lets them be split into several fragments.
pub(crate) fn without_fragmentable(uid: &str) -> &str {
    uid.strip_suffix(".1")
        .filter(|base| is_mpeg_transfer_syntax(base))
        .unwrap_or(uid)
}

/// Why `uid` is not written, if it is a fragmentable variant: those are only read.
pub(crate) fn refuse_fragmentable(uid: &str) -> Option<String> {
    let base = without_fragmentable(uid);
    (base != uid).then(|| format!("dcmnorm reads {uid} but does not write it; use {base} instead"))
}

/// Whether our own codec handles `uid`, so that FFmpeg has nothing to do with it.
pub(crate) fn is_native_video(uid: &str) -> bool {
    #[cfg(feature = "video-codec")]
    {
        video::video_codec_of(uid) == Some(dcmnorm_video::VideoCodec::Mpeg2)
    }
    #[cfg(not(feature = "video-codec"))]
    {
        let _ = uid;
        false
    }
}

/// Rows, Columns and SamplesPerPixel of a video.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Shape {
    pub(crate) rows: u16,
    pub(crate) columns: u16,
    pub(crate) samples_per_pixel: u16,
}

impl Shape {
    pub(crate) fn of(object: &DefaultDicomObject) -> Result<Self, String> {
        let number = |tag| object.get(tag).and_then(|e| e.uint16().ok());
        let rows = number(tags::ROWS).ok_or("missing Rows attribute")?;
        let columns = number(tags::COLUMNS).ok_or("missing Columns attribute")?;
        let samples_per_pixel = number(tags::SAMPLES_PER_PIXEL).unwrap_or(1);
        if rows == 0 || columns == 0 {
            return Err(format!(
                "Rows ({rows}) and Columns ({columns}) must not be zero"
            ));
        }
        if !matches!(samples_per_pixel, 1 | 3) {
            return Err(format!(
                "video has 1 or 3 samples per pixel, and SamplesPerPixel is {samples_per_pixel}"
            ));
        }
        Ok(Shape {
            rows,
            columns,
            samples_per_pixel,
        })
    }

    fn frame_len(&self) -> u64 {
        u64::from(self.rows) * u64::from(self.columns) * u64::from(self.samples_per_pixel)
    }
}

/// The fragments that hold the video stream, without the Basic Offset Table.
pub(crate) fn video_fragments(object: &DefaultDicomObject) -> Result<&[Vec<u8>], String> {
    let fragments = object
        .element(tags::PIXEL_DATA)
        .map_err(|e| format!("missing PixelData: {e}"))?
        .fragments()
        .ok_or("expected encapsulated video pixel data")?;
    if fragments.is_empty() {
        return Err("no video data to decode".to_owned());
    }
    Ok(fragments)
}

/// The stream for FFmpeg, which reads it bare, and what the container around it lost.
fn stream_for_ffmpeg(object: &DefaultDicomObject) -> Result<(Vec<u8>, Option<String>), String> {
    #[cfg(feature = "video-codec")]
    if let Some(codec) = video::video_codec_of(transfer_syntax_uid(object)) {
        let (stream, incomplete) = video::stream_of(object, codec)?;
        return Ok((stream.into_owned(), incomplete));
    }
    Ok((video_fragments(object)?.concat(), None))
}

/// All frames of the object's video, one after another, as 8-bit grey (SamplesPerPixel 1) or RGB
/// scaled to Rows x Columns. How many there are is up to the stream, not to NumberOfFrames.
pub fn decode_mpeg_pixel_data(object: &DefaultDicomObject) -> Result<Vec<u8>, String> {
    #[cfg(feature = "video-codec")]
    if is_native_video(transfer_syntax_uid(object)) {
        return video::decode_all(&video::open(object)?).map(|(pixels, _)| pixels);
    }
    let shape = Shape::of(object)?;
    let (stream, incomplete) = stream_for_ffmpeg(object)?;
    if let Some(reason) = &incomplete {
        return Err(incomplete_error(reason));
    }
    mpeg_impl::decode_stream(transfer_syntax_uid(object), stream, shape)
}

/// What was taken whole would look whole, so this is for all uses but that of a single frame.
pub(crate) fn incomplete_error(reason: &str) -> String {
    format!(
        "the video is incomplete ({reason}), so frames may be missing; only single frames can be \
         taken from it"
    )
}

/// Every frame that FFmpeg finds, also if the container has lost something, and what that is.
fn decode_despite_loss(object: &DefaultDicomObject) -> Result<(Vec<u8>, Option<String>), String> {
    let shape = Shape::of(object)?;
    let (stream, incomplete) = stream_for_ffmpeg(object)?;
    let decoded = mpeg_impl::decode_stream(transfer_syntax_uid(object), stream, shape)?;
    Ok((decoded, incomplete))
}

/// Frame `frame` of the video, counted from 0, `None` if there is none, and how many there are.
/// Other frames may be damaged or missing. FFmpeg has no index, so it decodes them all.
pub(crate) fn decode_video_frame(
    object: &DefaultDicomObject,
    frame: usize,
) -> Result<(Option<Vec<u8>>, usize), String> {
    #[cfg(feature = "video-codec")]
    if is_native_video(transfer_syntax_uid(object)) {
        let video = video::open(object)?;
        let count = video.index.frame_count();
        let number = u32::try_from(frame).ok().filter(|&number| number < count);
        let decoded = number.map(|number| video::decode_one(&video, number));
        return Ok((decoded.transpose()?, count as usize));
    }
    let frame_len = Shape::of(object)?.frame_len() as usize;
    let (decoded, _) = decode_despite_loss(object)?;
    let found = decoded.chunks_exact(frame_len).nth(frame);
    Ok((found.map(<[u8]>::to_vec), decoded.len() / frame_len))
}

/// Whether a video of this transfer syntax may lie in more than one fragment. HEVC has no
/// fragmentable syntaxes of its own: the two it has allow it (PS3.5 8.2.10 and 8.2.11).
pub(crate) fn allows_fragments(uid: &str) -> bool {
    without_fragmentable(uid) != uid
        || matches!(uid, "1.2.840.10008.1.2.4.107" | "1.2.840.10008.1.2.4.108")
}

/// A video that is too long for native pixel data.
#[cfg(not(target_arch = "wasm32"))] // Only for sending (`dimse`).
pub(crate) struct TooLong {
    pub(crate) reason: String,
    /// False if only NumberOfFrames says so, which may be wrong: that of H.264 and HEVC.
    pub(crate) certain: bool,
}

/// What is known before decoding about a video that is too long for native pixel data. `None` also
/// if it cannot be read, which its decoding will tell.
#[cfg(not(target_arch = "wasm32"))] // Only for sending (`dimse`).
pub(crate) fn too_long_before_decoding(object: &DefaultDicomObject) -> Option<TooLong> {
    let uid = transfer_syntax_uid(object);
    if !is_mpeg_transfer_syntax(uid) {
        return None;
    }
    #[cfg(feature = "video-codec")]
    if is_native_video(uid) {
        let reason = video::too_long_for_native(&video::open(object).ok()?)?;
        return Some(TooLong {
            reason,
            certain: true,
        });
    }
    let reason = too_long_for_native(DeclaredFrames::of(object).count?, &Shape::of(object).ok()?)?;
    Some(TooLong {
        reason,
        certain: false,
    })
}

/// The longest native pixel data that DICOM's 32-bit length can describe.
#[cfg(not(test))]
fn longest_native() -> u64 {
    0xFFFF_FFFE
}

#[cfg(test)]
fn longest_native() -> u64 {
    LONGEST_NATIVE.get()
}

#[cfg(test)]
thread_local! {
    /// Lowered by tests of what happens beyond it, which would need 4 GiB otherwise.
    pub(crate) static LONGEST_NATIVE: std::cell::Cell<u64> = const { std::cell::Cell::new(0xFFFF_FFFE) };
}

/// Why this many frames of `shape` are too long for native pixel data, if they are.
pub(crate) fn too_long_for_native(frames: u64, shape: &Shape) -> Option<String> {
    let bytes = u128::from(frames) * u128::from(shape.frame_len());
    (bytes > u128::from(longest_native())).then(|| {
        format!(
            "its {} of {}x{} take {bytes} bytes uncompressed, and DICOM allows less than 4 GiB",
            self::frames(frames),
            shape.columns,
            shape.rows
        )
    })
}

/// Whether the video, decoded, fits into a file. Says nothing where only decoding would tell.
pub(crate) fn check_fits_native(object: &DefaultDicomObject) -> Result<(), String> {
    #[cfg(feature = "video-codec")]
    if is_native_video(transfer_syntax_uid(object)) && video_fragments(object).is_ok() {
        return video::check_fits_native(&video::open(object)?);
    }
    let _ = object;
    Ok(())
}

/// The object's native frames as a video stream, in one fragment.
pub fn encode_mpeg_pixel_data(
    object: &DefaultDicomObject,
    target_uid: &str,
) -> Result<Vec<Vec<u8>>, String> {
    let target_uid = normalize_transfer_syntax_uid(target_uid);
    if let Some(reason) = refuse_fragmentable(target_uid) {
        return Err(reason);
    }
    #[cfg(feature = "video-codec")]
    if is_native_video(target_uid) {
        return video::encode(object, target_uid).map(|stream| vec![stream]);
    }
    mpeg_impl::encode_mpeg_pixel_data(object, target_uid)
}

/// Whether `uid` is a video transfer syntax that is written here, if FFmpeg is there for those that
/// need it.
pub fn can_encode_video(uid: &str) -> bool {
    let uid = normalize_transfer_syntax_uid(uid);
    without_fragmentable(uid) == uid && (is_native_video(uid) || mpeg_impl::can_encode_video(uid))
}

/// Whether H.264 can be written here and now.
#[cfg(feature = "video-codec")]
pub(crate) fn can_write_h264() -> bool {
    mpeg_impl::can_encode_video("1.2.840.10008.1.2.4.102")
        && (cfg!(feature = "ffmpeg-codec-linked") || super::io::ffmpeg_available())
}

/// The length of the native frames, without padding.
pub(crate) fn native_length(object: &DefaultDicomObject) -> u64 {
    let held = object
        .get(tags::PIXEL_DATA)
        .and_then(|e| e.value().primitive())
        .map_or(0, |value| value.calculate_byte_len() as u64);
    let frames = DeclaredFrames::of(object).count.unwrap_or(1).max(1);
    // YBR_FULL_422 has less than this, everything else exactly as much.
    let most = Shape::of(object).map_or(held, |s| s.frame_len().saturating_mul(frames));
    held.min(most)
}

/// After encoding `native` bytes of frames to `encoded` bytes of video, the attributes that describe
/// the pixels.
pub(crate) fn set_encoded_attributes(
    object: &mut DefaultDicomObject,
    target_uid: &str,
    native: u64,
    encoded: u64,
) {
    #[cfg(feature = "video-codec")]
    if is_native_video(target_uid) {
        video::set_encoded_attributes(object, target_uid);
    }
    // What `frames_to_encode` takes to mean one frame, not everything that reads it does.
    let declared = DeclaredFrames::of(object);
    if declared.text.is_some() && matches!(declared.count, None | Some(0)) {
        object.put(DataElement::new(
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            PrimitiveValue::from("1"),
        ));
    }
    mark_as_lossy(object, target_uid, native as f64 / encoded.max(1) as f64);
}

/// Says that the pixels have been through a lossy codec (PS3.3 C.7.6.1.1.5), at which ratio and by
/// which method, after any such steps before.
fn mark_as_lossy(object: &mut DefaultDicomObject, uid: &str, ratio: f64) {
    let method = match without_fragmentable(uid) {
        "1.2.840.10008.1.2.4.100" | "1.2.840.10008.1.2.4.101" => "ISO_13818_2",
        "1.2.840.10008.1.2.4.107" | "1.2.840.10008.1.2.4.108" => "ISO_23008_2",
        _ => "ISO_14496_10",
    };
    let earlier = |tag| -> Vec<String> {
        // A value held as UN (a reader that did not know the VR) is bytes of the same text.
        let text = object.get(tag).and_then(|e| match e.value().primitive() {
            Some(PrimitiveValue::U8(bytes)) => {
                Some(String::from_utf8_lossy(bytes).into_owned().into())
            }
            _ => e.to_str().ok(),
        });
        text.map(|text| text.trim_matches([' ', '\0']).to_owned())
            .filter(|text| !text.is_empty())
            .map_or(Vec::new(), |text| {
                text.split('\\').map(str::to_owned).collect()
            })
    };
    let mut ratios = earlier(tags::LOSSY_IMAGE_COMPRESSION_RATIO);
    let mut methods = earlier(tags::LOSSY_IMAGE_COMPRESSION_METHOD);
    // Value n of one belongs to value n of the other, and files often have only one of the two (our
    // JPEG encoder writes no method). Empty values stand for what they do not say.
    let steps = ratios.len().max(methods.len());
    ratios.resize(steps, String::new());
    methods.resize(steps, String::new());
    ratios.push(format!("{ratio:.6}"));
    methods.push(method.to_owned());

    object.put(DataElement::new(
        tags::LOSSY_IMAGE_COMPRESSION,
        VR::CS,
        PrimitiveValue::from("01"),
    ));
    for (tag, vr, values) in [
        (tags::LOSSY_IMAGE_COMPRESSION_RATIO, VR::DS, ratios),
        (tags::LOSSY_IMAGE_COMPRESSION_METHOD, VR::CS, methods),
    ] {
        object.put(DataElement::new(
            tag,
            vr,
            PrimitiveValue::Strs(values.into()),
        ));
    }
}

/// After decoding to `length` bytes, the attributes that the video knows better: the bit depth, and
/// NumberOfFrames where it does not say what the stream holds.
///
/// LossyImageCompression and what goes with it stay as they are. A video that came without them
/// does not get them: its ratio is not known, and absent attributes say no more than the video did.
pub(crate) fn set_decoded_attributes(object: &mut DefaultDicomObject, length: usize) {
    set_eight_bits(object);
    let Ok(shape) = Shape::of(object) else {
        return;
    };
    let frames = (length as u64 / shape.frame_len()).to_string();
    // Plainly written, since not everything that reads it is as lenient as `DeclaredFrames`.
    let written = object.get(tags::NUMBER_OF_FRAMES).map(|e| e.to_str());
    let right = match written {
        Some(text) => text.is_ok_and(|text| text == frames),
        None => frames == "1",
    };
    if !right {
        object.put(DataElement::new(
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            PrimitiveValue::from(frames),
        ));
    }
}

/// Video has 8-bit samples here, encoded and decoded.
pub(crate) fn set_eight_bits(object: &mut DefaultDicomObject) {
    for (tag, value) in [
        (tags::BITS_ALLOCATED, 8u16),
        (tags::BITS_STORED, 8),
        (tags::HIGH_BIT, 7),
        (tags::PIXEL_REPRESENTATION, 0),
    ] {
        object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
    }
}

/// NumberOfFrames as the file has it.
pub(crate) struct DeclaredFrames {
    text: Option<String>,
    /// `None` if it is not one number. A file without the attribute means 1.
    pub(crate) count: Option<u64>,
}

impl DeclaredFrames {
    pub(crate) fn of(object: &DefaultDicomObject) -> Self {
        let text = object.get(tags::NUMBER_OF_FRAMES).map(|e| {
            let text = e.to_str().unwrap_or_default();
            text.trim_matches(|c: char| c.is_whitespace() || c == '\0')
                .to_owned()
        });
        let count = match &text {
            Some(text) => text.parse().ok(),
            None => Some(1),
        };
        DeclaredFrames { text, count }
    }
}

impl std::fmt::Display for DeclaredFrames {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.text {
            Some(text) if self.count.is_some() => write!(f, "NumberOfFrames is {text}"),
            Some(text) => write!(f, "NumberOfFrames is \"{text}\""),
            None => write!(f, "there is no NumberOfFrames, which means 1 frame"),
        }
    }
}

/// How many frames of `frame_len` bytes to encode from PixelData of `length` bytes. An error if it
/// has fewer than NumberOfFrames says, or more, which would be lost without a word. What is no whole
/// frame is padding.
pub(crate) fn frames_to_encode(
    object: &DefaultDicomObject,
    frame_len: u64,
    length: u64,
) -> Result<u32, String> {
    if frame_len == 0 {
        return Err("the image has no pixels to encode".to_owned());
    }
    let declared = DeclaredFrames::of(object);
    let wanted = declared.count.unwrap_or(1).max(1);
    // PixelData of odd length is padded with one byte, which with frames of one byte would be taken
    // for a frame.
    let whole = frame_len.saturating_mul(wanted);
    let length = if whole % 2 == 1 && length == whole.saturating_add(1) {
        whole
    } else {
        length
    };
    let held = length / frame_len;
    if held < wanted {
        return Err(format!(
            "PixelData too short for {} of {frame_len} bytes: it has {length} bytes",
            frames(wanted)
        ));
    }
    if held > wanted {
        return Err(format!(
            "{declared}, but PixelData holds {}: the others would be lost. Set NumberOfFrames to \
             {held} if that is right",
            frames(held)
        ));
    }
    u32::try_from(wanted).map_err(|_| format!("{} are too many for a video", frames(wanted)))
}

/// "1 frame", "2 frames".
pub(crate) fn frames(count: u64) -> String {
    format!("{count} frame{}", if count == 1 { "" } else { "s" })
}

/// What a video file says about the number of its frames, to be compared with the frames that
/// there are. Taken before a conversion, it finds in the result what the decoding has found out.
///
/// For the dcmnorm command only, and may change at any time.
#[doc(hidden)]
pub struct VideoFrameClaim {
    number_of_frames: DeclaredFrames,
    /// Attributes with one value or item for each frame, and how many they have.
    per_frame: Vec<(&'static str, u64)>,
    by_ffmpeg: bool,
}

impl VideoFrameClaim {
    /// `None` if the object holds no video.
    pub fn of(object: &DefaultDicomObject) -> Option<Self> {
        if !is_mpeg_transfer_syntax(transfer_syntax_uid(object)) || video_fragments(object).is_err()
        {
            return None;
        }
        let times = object
            .get(tags::FRAME_TIME_VECTOR)
            .and_then(|e| e.to_str().ok())
            .filter(|text| !text.trim().is_empty())
            .map_or(0, |text| text.split('\\').count());
        let groups = object
            .get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
            .and_then(|e| e.items())
            .map_or(0, <[_]>::len);
        let per_frame = [
            ("FrameTimeVector", times as u64),
            ("PerFrameFunctionalGroupsSequence", groups as u64),
        ];
        Some(VideoFrameClaim {
            number_of_frames: DeclaredFrames::of(object),
            per_frame: per_frame.into_iter().filter(|(_, n)| *n > 0).collect(),
            by_ffmpeg: !is_native_video(transfer_syntax_uid(object)),
        })
    }

    /// The note (see [`video_frame_count_note`]) after a conversion to `converted`, which has the
    /// true NumberOfFrames. This spares counting the frames on their own.
    pub fn note_after(&self, converted: &DefaultDicomObject) -> Option<String> {
        self.note(DeclaredFrames::of(converted).count?, None)
    }

    fn note(&self, held: u64, incomplete: Option<String>) -> Option<String> {
        let mut note = Vec::new();
        let declared = self.number_of_frames.count;
        if declared != Some(held) {
            note.push(format!(
                "{}, but the video stream holds {}; {held} is used",
                self.number_of_frames,
                frames(held)
            ));
            if let Some(lost) = declared.and_then(|n| n.checked_sub(held)) {
                note.push(format!(
                    "{} may be missing from the video, and then the frames after a gap have lower \
                     numbers than they should",
                    frames(lost)
                ));
            }
        }
        // Nobody knows which frames are gone, so these can't be corrected.
        for (name, count) in self.per_frame.iter().filter(|(_, count)| *count != held) {
            note.push(format!("{name} still describes {}", frames(*count)));
        }
        if let Some(reason) = incomplete {
            note.push(format!(
                "the video is incomplete ({reason}), so frames may be missing, wrongly numbered or \
                 damaged"
            ));
            // Our own decoder refuses a damaged frame.
            if self.by_ffmpeg {
                note.push(
                    "FFmpeg fills in what is missing without saying where, so the frame that is \
                     rendered may itself be wrong"
                        .to_owned(),
                );
            }
        }
        (!note.is_empty()).then(|| note.join(". "))
    }
}

/// What a user should know before relying on the frames of a video: that NumberOfFrames is not the
/// number the stream holds (which is the one that counts when the video is converted or rendered),
/// that per-frame attributes are for another number, or that the container has lost a part. Some
/// losses leave no other trace.
///
/// `None` if there is nothing to say, the object is no video, or its stream can't be read, which is
/// an error elsewhere. H.264 and HEVC are decoded to count their frames.
pub fn video_frame_count_note(object: &DefaultDicomObject) -> Option<String> {
    let claim = VideoFrameClaim::of(object)?;
    let (held, incomplete) = count_frames(object).ok()?;
    claim.note(held, incomplete)
}

/// What `--check-dicom-logic` says about a video that is counted without decoding it or calling
/// FFmpeg: MPEG-2.
pub(super) struct QuickNote {
    pub(super) rule: &'static str,
    pub(super) message: String,
    pub(super) is_error: bool,
    /// The attributes the finding is about.
    pub(super) elements: Vec<dcmnorm_core::Tag>,
}

/// The note for `--check-dicom-logic`. A stream that can't be read is a finding too: nothing else
/// about its frames can be checked, and the file would not convert or render.
pub(super) fn quick_frame_count_note(object: &DefaultDicomObject) -> Option<QuickNote> {
    if !is_native_video(transfer_syntax_uid(object)) {
        return None;
    }
    let claim = VideoFrameClaim::of(object)?;
    #[cfg(feature = "video-codec")]
    {
        let video = match video::open_typed(object) {
            Ok(video) => video,
            // A fault in Rows, Columns or SamplesPerPixel is for the rules on those, not this one.
            Err(video::OpenError::Other(_)) => return None,
            Err(video::OpenError::Video(error)) => {
                use dcmnorm_video::VideoError;
                // Only valid MPEG-2 that uses something we don't read is no fault of the file.
                // Another codec (MPEG-1 included), junk and damage are.
                let is_error = !matches!(
                    error,
                    VideoError::Unsupported(_) | VideoError::TooLarge { .. }
                );
                return Some(QuickNote {
                    rule: "pixel/video-stream-unreadable",
                    message: format!("the MPEG-2 video stream can't be read: {error}"),
                    is_error,
                    elements: vec![tags::PIXEL_DATA],
                });
            }
        };
        let (held, incomplete) = (video.index.frame_count().into(), video.incomplete);
        let frames_wrong = claim.number_of_frames.count != Some(held) || incomplete.is_some();
        Some(QuickNote {
            rule: "pixel/video-frame-count-mismatch",
            message: claim.note(held, incomplete)?,
            is_error: frames_wrong,
            elements: vec![tags::NUMBER_OF_FRAMES, tags::PIXEL_DATA],
        })
    }
    #[cfg(not(feature = "video-codec"))]
    {
        let _ = claim;
        None
    }
}

/// How many frames the object's stream holds, and what its container lost.
fn count_frames(object: &DefaultDicomObject) -> Result<(u64, Option<String>), String> {
    #[cfg(feature = "video-codec")]
    if is_native_video(transfer_syntax_uid(object)) {
        let video = video::open(object)?;
        return Ok((video.index.frame_count().into(), video.incomplete));
    }
    // FFmpeg only counts by decoding; small frames at least take no memory.
    let small = Shape {
        rows: 64,
        columns: 64,
        samples_per_pixel: 1,
    };
    let (stream, incomplete) = stream_for_ffmpeg(object)?;
    let decoded = mpeg_impl::decode_stream(transfer_syntax_uid(object), stream, small)?;
    Ok((decoded.len() as u64 / small.frame_len(), incomplete))
}

/// An object to render from, and the note on its video ([`video_frame_count_note`]).
///
/// FFmpeg decodes a whole video whichever frame is wanted, so H.264 and HEVC are decoded here, once
/// for the frames and the note. Anything else comes back as it is. With `single_frame`, a video
/// whose container has lost something is good enough, and the note says what.
///
/// For the dcmnorm command only, and may change at any time.
#[doc(hidden)]
pub fn prepare_video_for_rendering(
    mut object: DefaultDicomObject,
    single_frame: bool,
) -> Result<(DefaultDicomObject, Option<String>), TranscodeError> {
    let uid = transfer_syntax_uid(&object).to_owned();
    let claim = match VideoFrameClaim::of(&object) {
        Some(claim) if !is_native_video(&uid) => claim,
        _ => {
            let note = video_frame_count_note(&object);
            return Ok((object, note));
        }
    };
    let decoded = if single_frame {
        decode_despite_loss(&object)
    } else {
        decode_mpeg_pixel_data(&object).map(|decoded| (decoded, None))
    };
    let (decoded, incomplete) = decoded.map_err(|message| TranscodeError::DecodePixelData {
        name: TransferSyntaxRegistry
            .get(&uid)
            .map_or("video", |ts| ts.name())
            .to_owned(),
        uid: uid.clone(),
        message,
    })?;
    replace_with_decoded_video(&mut object, decoded, &uid)?;
    let held = DeclaredFrames::of(&object).count;
    let note = held.and_then(|held| claim.note(held, incomplete));
    Ok((object, note))
}

/// The frame rate that the file records, in frames a second: CineRate, else FrameTime, else the mean
/// of FrameTimeVector (both in milliseconds a frame).
pub(crate) fn recorded_frame_rate(object: &DefaultDicomObject) -> Option<f64> {
    let positive = |tag| -> Vec<f64> {
        let text = object.get(tag).and_then(|e| e.to_str().ok());
        text.iter()
            .flat_map(|text| text.split('\\'))
            .filter_map(|value| value.trim().parse().ok())
            .filter(|value: &f64| value.is_finite() && *value > 0.0)
            .collect()
    };
    let first = |tag| positive(tag).first().copied();
    first(tags::CINE_RATE)
        .or_else(|| first(tags::FRAME_TIME).map(|ms| 1000.0 / ms))
        .or_else(|| {
            let times = positive(tags::FRAME_TIME_VECTOR);
            (!times.is_empty()).then(|| 1000.0 * times.len() as f64 / times.iter().sum::<f64>())
        })
}

/// Frames per second for FFmpeg to encode at. Real-world cine loops nearly always record one; the
/// default only matters for synthetic inputs.
fn frames_per_second(object: &DefaultDicomObject) -> f64 {
    recorded_frame_rate(object).unwrap_or(30.0)
}

#[cfg(feature = "ffmpeg-codec-linked")]
pub mod mpeg_impl {
    use dcmnorm_dictionary::tags;
    use dcmnorm_object::DefaultDicomObject;

    use super::{frames_per_second, without_fragmentable, Shape};
    use ffmpeg::codec::{self, packet::Packet};
    use ffmpeg::format::Pixel;
    use ffmpeg::frame;
    use ffmpeg::software::scaling;
    use ffmpeg_next as ffmpeg;

    /// Splits a concatenated elementary stream into individual access-unit-sized packets using
    /// FFmpeg's own bitstream parser (`av_parser_*`, not exposed by `ffmpeg-next`'s safe API, so
    /// called directly via the `ffi` module it re-exports).
    ///
    /// This is not optional: DICOM PS3.5's video transfer syntaxes require the *entire*
    /// multi-frame bitstream in one PixelData fragment, and `avcodec_send_packet` does not
    /// reliably decode more than the first access unit when handed one packet spanning several -
    /// confirmed empirically (a real multi-frame H.264 round trip decoded frame 0 correctly, then
    /// failed with "decode_slice_header error" on every frame after). Splitting into properly
    /// bounded packets first, exactly as a real demuxer would, is what actually works.
    fn split_into_access_units(
        codec_id: codec::Id,
        decoder_context: *mut ffmpeg::ffi::AVCodecContext,
        stream: &[u8],
    ) -> Result<Vec<Vec<u8>>, String> {
        let raw_id: ffmpeg::ffi::AVCodecID = codec_id.into();
        let parser = unsafe { ffmpeg::ffi::av_parser_init(raw_id as i32) };
        if parser.is_null() {
            return Err(format!("no bitstream parser available for {codec_id:?}"));
        }

        struct ParserGuard(*mut ffmpeg::ffi::AVCodecParserContext);
        impl Drop for ParserGuard {
            fn drop(&mut self) {
                unsafe { ffmpeg::ffi::av_parser_close(self.0) };
            }
        }
        let _guard = ParserGuard(parser);

        // One call to av_parser_parse2: `buf`/`buf_size` of (null, 0) signals EOF, which is
        // required at the very end (not just when input runs out) - byte-stream parsers only
        // recognize an access unit's end once they see the *next* one's start code, so the very
        // last access unit sits in the parser's internal buffer until explicitly flushed. Without
        // this, the last frame of every stream would silently go missing.
        let parse_one = |parser: *mut ffmpeg::ffi::AVCodecParserContext,
                         buf: &[u8]|
         -> Result<(i32, Vec<u8>), String> {
            let mut out_ptr: *mut u8 = std::ptr::null_mut();
            let mut out_size: std::os::raw::c_int = 0;
            let consumed = unsafe {
                ffmpeg::ffi::av_parser_parse2(
                    parser,
                    decoder_context,
                    &mut out_ptr,
                    &mut out_size,
                    buf.as_ptr(),
                    buf.len() as std::os::raw::c_int,
                    ffmpeg::ffi::AV_NOPTS_VALUE,
                    ffmpeg::ffi::AV_NOPTS_VALUE,
                    0,
                )
            };
            if consumed < 0 {
                return Err("bitstream parser error while splitting video access units".to_owned());
            }
            let packet = if out_size > 0 && !out_ptr.is_null() {
                unsafe { std::slice::from_raw_parts(out_ptr, out_size as usize) }.to_vec()
            } else {
                Vec::new()
            };
            Ok((consumed, packet))
        };

        let mut packets = Vec::new();
        let mut remaining = stream;
        while !remaining.is_empty() {
            let (consumed, packet) = parse_one(parser, remaining)?;
            if !packet.is_empty() {
                packets.push(packet);
            }
            if consumed == 0 {
                // Parser made no progress - stop rather than loop forever on malformed input.
                break;
            }
            remaining = &remaining[consumed as usize..];
        }
        // Flush the last buffered access unit.
        let (_, packet) = parse_one(parser, &[])?;
        if !packet.is_empty() {
            packets.push(packet);
        }

        Ok(packets)
    }

    /// `ffmpeg::init()` is safe to call more than once, but does real work (registering codecs,
    /// setting up the log callback) each time - do it exactly once per process.
    fn ensure_ffmpeg_init() -> Result<(), String> {
        static INIT: std::sync::Once = std::sync::Once::new();
        static INIT_RESULT: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
        INIT.call_once(|| {
            let _ =
                INIT_RESULT.set(ffmpeg::init().map_err(|e| format!("ffmpeg::init failed: {e}")));
        });
        INIT_RESULT.get().cloned().unwrap_or(Ok(()))
    }

    fn codec_id_for_transfer_syntax(uid: &str) -> Option<codec::Id> {
        match without_fragmentable(uid) {
            "1.2.840.10008.1.2.4.100" | "1.2.840.10008.1.2.4.101" => Some(codec::Id::MPEG2VIDEO),
            "1.2.840.10008.1.2.4.102"
            | "1.2.840.10008.1.2.4.103"
            | "1.2.840.10008.1.2.4.104"
            | "1.2.840.10008.1.2.4.105"
            | "1.2.840.10008.1.2.4.106" => Some(codec::Id::H264),
            "1.2.840.10008.1.2.4.107" | "1.2.840.10008.1.2.4.108" => Some(codec::Id::HEVC),
            _ => None,
        }
    }

    /// Whether this FFmpeg build has an encoder for `uid`. The linked FFmpeg is built with only
    /// FFmpeg's own (LGPL) codecs, which include an MPEG-2 encoder but no H.264 or HEVC encoder
    /// (those come from libx264 / libx265), so those transfer syntaxes decode but don't encode.
    pub fn can_encode_video(uid: &str) -> bool {
        ensure_ffmpeg_init().is_ok()
            && codec_id_for_transfer_syntax(uid)
                .and_then(ffmpeg::encoder::find)
                .is_some()
    }

    /// Decodes a bare MPEG-2, H.264 or HEVC stream using FFmpeg's raw codec API, with no demuxer:
    /// the caller has taken the stream out of its container, if any.
    ///
    /// The stream is split into individual access units via `split_into_access_units` before being
    /// handed to the decoder one packet at a time - see that function's own doc comment for why a
    /// single "whole stream as one packet" send_packet call isn't reliable for more than the first
    /// frame.
    pub(super) fn decode_stream(
        uid: &str,
        bitstream: Vec<u8>,
        shape: Shape,
    ) -> Result<Vec<u8>, String> {
        ensure_ffmpeg_init()?;

        let codec_id = codec_id_for_transfer_syntax(uid)
            .ok_or_else(|| format!("unsupported video transfer syntax: {uid}"))?;
        let Shape {
            rows,
            columns: cols,
            samples_per_pixel,
        } = shape;
        let dst_format = if samples_per_pixel == 1 {
            Pixel::GRAY8
        } else {
            Pixel::RGB24
        };

        let decoder_codec = ffmpeg::decoder::find(codec_id)
            .ok_or_else(|| format!("no {codec_id:?} decoder available in this FFmpeg build"))?;
        let mut decoder = ffmpeg::decoder::new()
            .open_as(decoder_codec)
            .map_err(|e| format!("failed to open {codec_id:?} decoder: {e}"))?
            .video()
            .map_err(|e| format!("{codec_id:?} decoder is not a video decoder: {e}"))?;

        let mut scaler: Option<scaling::Context> = None;
        let mut out = Vec::new();
        let mut raw = frame::Video::empty();

        let mut drain_frames = |decoder: &mut ffmpeg::decoder::Video| -> Result<(), String> {
            loop {
                match decoder.receive_frame(&mut raw) {
                    Ok(()) => {
                        if scaler.is_none() {
                            scaler = Some(
                                scaling::Context::get(
                                    decoder.format(),
                                    decoder.width(),
                                    decoder.height(),
                                    dst_format,
                                    u32::from(cols),
                                    u32::from(rows),
                                    scaling::flag::Flags::BILINEAR,
                                )
                                .map_err(|e| {
                                    format!("failed to create pixel format converter: {e}")
                                })?,
                            );
                        }
                        let mut converted = frame::Video::empty();
                        scaler
                            .as_mut()
                            .unwrap()
                            .run(&raw, &mut converted)
                            .map_err(|e| format!("pixel format conversion failed: {e}"))?;

                        let bytes_per_row = usize::from(cols) * usize::from(samples_per_pixel);
                        let stride = converted.stride(0);
                        let data = converted.data(0);
                        for y in 0..usize::from(rows) {
                            let start = y * stride;
                            out.extend_from_slice(&data[start..start + bytes_per_row]);
                        }
                    }
                    Err(ffmpeg::Error::Other { errno }) if errno == ffmpeg::error::EAGAIN => break,
                    Err(ffmpeg::Error::Eof) => break,
                    Err(e) => return Err(format!("video decode failed: {e}")),
                }
            }
            Ok(())
        };

        let decoder_context_ptr = unsafe { decoder.as_mut_ptr() };
        let access_units = split_into_access_units(codec_id, decoder_context_ptr, &bitstream)?;
        if access_units.is_empty() {
            return Err("bitstream parser found no access units to decode".to_owned());
        }
        for access_unit in &access_units {
            decoder
                .send_packet(&Packet::copy(access_unit))
                .map_err(|e| format!("failed to send video data to decoder: {e}"))?;
            drain_frames(&mut decoder)?;
        }
        decoder
            .send_eof()
            .map_err(|e| format!("failed to flush decoder: {e}"))?;
        drain_frames(&mut decoder)?;

        if out.is_empty() {
            return Err("no frames decoded".to_owned());
        }
        Ok(out)
    }

    /// Encode raw native pixel data to MPEG2/H.264/HEVC using FFmpeg's raw codec API, producing
    /// a single fragment holding the entire bitstream, as PS3.5 requires.
    pub fn encode_mpeg_pixel_data(
        object: &DefaultDicomObject,
        target_uid: &str,
    ) -> Result<Vec<Vec<u8>>, String> {
        ensure_ffmpeg_init()?;

        let codec_id = codec_id_for_transfer_syntax(target_uid)
            .ok_or_else(|| format!("unsupported video transfer syntax: {target_uid}"))?;

        let rows = object
            .get(tags::ROWS)
            .and_then(|e| e.uint16().ok())
            .ok_or_else(|| "missing Rows attribute".to_owned())?;
        let cols = object
            .get(tags::COLUMNS)
            .and_then(|e| e.uint16().ok())
            .ok_or_else(|| "missing Columns attribute".to_owned())?;
        let samples_per_pixel = object
            .get(tags::SAMPLES_PER_PIXEL)
            .and_then(|e| e.uint16().ok())
            .unwrap_or(1);
        let bits_allocated = object
            .get(tags::BITS_ALLOCATED)
            .and_then(|e| e.uint16().ok())
            .ok_or_else(|| "missing BitsAllocated attribute".to_owned())?;
        if bits_allocated != 8 {
            return Err(format!(
                "video encoding only supports 8-bit samples, got BitsAllocated={bits_allocated}"
            ));
        }

        let pixel_data = object
            .element(tags::PIXEL_DATA)
            .map_err(|e| format!("missing PixelData: {e}"))?
            .to_bytes()
            .map_err(|e| format!("failed to access pixel data: {e}"))?
            .to_vec();

        let src_format = if samples_per_pixel == 1 {
            Pixel::GRAY8
        } else {
            Pixel::RGB24
        };
        let frame_len = usize::from(rows) * usize::from(cols) * usize::from(samples_per_pixel);
        let number_of_frames =
            super::frames_to_encode(object, frame_len as u64, pixel_data.len() as u64)? as usize;

        let encoder_codec = ffmpeg::encoder::find(codec_id)
            .ok_or_else(|| format!("no {codec_id:?} encoder available in this FFmpeg build"))?;
        let fps = frames_per_second(object);
        let time_base = ffmpeg::Rational::new(1, (fps.round() as i32).max(1));

        let mut encoder = codec::context::Context::new_with_codec(encoder_codec)
            .encoder()
            .video()
            .map_err(|e| format!("failed to create {codec_id:?} encoder context: {e}"))?;
        encoder.set_width(u32::from(cols));
        encoder.set_height(u32::from(rows));
        // YUV 4:2:0 is what every target codec here actually negotiates/decodes correctly in
        // practice (RGB-native encoding profiles exist for some of these codecs but aren't what
        // real-world DICOM viewers expect); the scaler below converts from the source format.
        encoder.set_format(Pixel::YUV420P);
        encoder.set_time_base(time_base);
        encoder.set_frame_rate(Some(time_base.invert()));

        let mut encoder = encoder
            .open()
            .map_err(|e| format!("failed to open {codec_id:?} encoder: {e}"))?;

        let mut scaler = scaling::Context::get(
            src_format,
            u32::from(cols),
            u32::from(rows),
            Pixel::YUV420P,
            u32::from(cols),
            u32::from(rows),
            scaling::flag::Flags::BILINEAR,
        )
        .map_err(|e| format!("failed to create pixel format converter: {e}"))?;

        let mut bitstream = Vec::new();
        let mut encoded = Packet::empty();

        let mut drain_packets = |encoder: &mut ffmpeg::encoder::Video,
                                 bitstream: &mut Vec<u8>|
         -> Result<(), String> {
            loop {
                match encoder.receive_packet(&mut encoded) {
                    Ok(()) => {
                        if let Some(data) = encoded.data() {
                            bitstream.extend_from_slice(data);
                        }
                    }
                    Err(ffmpeg::Error::Other { errno }) if errno == ffmpeg::error::EAGAIN => break,
                    Err(ffmpeg::Error::Eof) => break,
                    Err(e) => return Err(format!("video encode failed: {e}")),
                }
            }
            Ok(())
        };

        for frame_index in 0..number_of_frames {
            let start = frame_index * frame_len;
            let frame_bytes = &pixel_data[start..start + frame_len];

            let mut src_frame = frame::Video::new(src_format, u32::from(cols), u32::from(rows));
            let src_bytes_per_row = usize::from(cols) * usize::from(samples_per_pixel);
            let src_stride = src_frame.stride(0);
            {
                let dst = src_frame.data_mut(0);
                for y in 0..usize::from(rows) {
                    let dst_start = y * src_stride;
                    let src_start = y * src_bytes_per_row;
                    dst[dst_start..dst_start + src_bytes_per_row]
                        .copy_from_slice(&frame_bytes[src_start..src_start + src_bytes_per_row]);
                }
            }

            let mut yuv_frame = frame::Video::empty();
            scaler
                .run(&src_frame, &mut yuv_frame)
                .map_err(|e| format!("pixel format conversion failed: {e}"))?;
            yuv_frame.set_pts(Some(frame_index as i64));

            encoder
                .send_frame(&yuv_frame)
                .map_err(|e| format!("failed to send frame {frame_index} to encoder: {e}"))?;
            drain_packets(&mut encoder, &mut bitstream)?;
        }

        encoder
            .send_eof()
            .map_err(|e| format!("failed to flush encoder: {e}"))?;
        drain_packets(&mut encoder, &mut bitstream)?;

        if bitstream.is_empty() {
            return Err("encoder produced no data".to_owned());
        }
        Ok(vec![bitstream])
    }
}

/// Video transfer syntaxes through the `ffmpeg` command on `PATH`, for builds without FFmpeg
/// linked in (the default). Nothing FFmpeg-related is compiled: the elementary stream goes to
/// `ffmpeg` on stdin and raw frames come back on stdout (or the reverse for encoding), so the
/// build stays fast and the binary starts on machines without FFmpeg. Only these transfer
/// syntaxes need it; when `ffmpeg` is missing they fail with an error saying how to install it.
///
/// The output matches the linked backend: frames scaled to Rows x Columns as GRAY8
/// (SamplesPerPixel 1) or RGB24, concatenated in display order; encoding takes 8-bit native
/// frames, converts them to YUV 4:2:0 and returns the whole bitstream as one fragment. `ffmpeg`'s
/// raw demuxers split the stream into access units themselves, and its default encoder for each
/// raw format is used (mpeg2video, and libx264 / libx265 when the installed FFmpeg has them).
#[cfg(not(feature = "ffmpeg-codec-linked"))]
pub mod mpeg_impl {
    use std::io::{ErrorKind, Read, Write};
    use std::process::{Command, Stdio};

    use dcmnorm_dictionary::tags;
    use dcmnorm_object::DefaultDicomObject;

    use super::{frames_per_second, without_fragmentable, Shape};

    /// Shown whenever the `ffmpeg` command can't be started.
    #[cfg(feature = "video-codec")]
    pub const FFMPEG_NOT_FOUND: &str =
        "MPEG-4 AVC/H.264 and HEVC transfer syntaxes need the `ffmpeg` command on PATH, \
         and it was not found. Install FFmpeg (for example `apt install ffmpeg`, `brew install ffmpeg` \
         or `winget install ffmpeg`) and try again.";
    #[cfg(not(feature = "video-codec"))]
    pub const FFMPEG_NOT_FOUND: &str = "MPEG-2, MPEG-4 AVC/H.264 and HEVC transfer syntaxes need the `ffmpeg` command on PATH, \
         and it was not found. Install FFmpeg (for example `apt install ffmpeg`, `brew install ffmpeg` \
         or `winget install ffmpeg`) and try again.";

    /// `ffmpeg -f` name of the raw elementary stream format for a video transfer syntax (the
    /// same name works as the demuxer and the muxer, except MPEG-2's demuxer is `mpegvideo`).
    fn raw_format(uid: &str, demux: bool) -> Option<&'static str> {
        match without_fragmentable(uid) {
            "1.2.840.10008.1.2.4.100" | "1.2.840.10008.1.2.4.101" => {
                Some(if demux { "mpegvideo" } else { "mpeg2video" })
            }
            "1.2.840.10008.1.2.4.102"
            | "1.2.840.10008.1.2.4.103"
            | "1.2.840.10008.1.2.4.104"
            | "1.2.840.10008.1.2.4.105"
            | "1.2.840.10008.1.2.4.106" => Some("h264"),
            "1.2.840.10008.1.2.4.107" | "1.2.840.10008.1.2.4.108" => Some("hevc"),
            _ => None,
        }
    }

    /// Whether `uid` is a video transfer syntax this backend encodes. Whether the installed
    /// `ffmpeg` has the encoder (libx264 / libx265 for H.264 / HEVC) only shows when encoding.
    pub fn can_encode_video(uid: &str) -> bool {
        raw_format(uid, false).is_some()
    }

    /// Runs `ffmpeg` with `args`, feeding `input` on stdin and returning stdout. stdin is
    /// written and stderr drained on their own threads so neither pipe can fill up and stall
    /// the other.
    fn run_ffmpeg(args: &[String], input: Vec<u8>) -> Result<Vec<u8>, String> {
        run_program("ffmpeg", args, input)
    }

    pub(super) fn run_program(
        program: &str,
        args: &[String],
        input: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let mut child = Command::new(program)
            .args(["-hide_banner", "-loglevel", "error"])
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                if e.kind() == ErrorKind::NotFound {
                    FFMPEG_NOT_FOUND.to_owned()
                } else {
                    format!("could not start ffmpeg: {e}")
                }
            })?;

        let mut stdin = child.stdin.take().expect("stdin is piped");
        // A write error means ffmpeg exited early; its exit status and stderr say why.
        let writer = std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
        let mut stderr = child.stderr.take().expect("stderr is piped");
        let stderr_reader = std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stderr.read_to_string(&mut text);
            text
        });

        let mut output = Vec::new();
        child
            .stdout
            .take()
            .expect("stdout is piped")
            .read_to_end(&mut output)
            .map_err(|e| format!("failed to read ffmpeg output: {e}"))?;
        let status = child
            .wait()
            .map_err(|e| format!("failed to wait for ffmpeg: {e}"))?;
        let _ = writer.join();
        let stderr_text = stderr_reader.join().unwrap_or_default();

        if !status.success() {
            let detail = stderr_text.trim();
            return Err(if detail.is_empty() {
                format!("ffmpeg failed ({status})")
            } else {
                format!("ffmpeg failed ({status}): {detail}")
            });
        }
        Ok(output)
    }

    fn raw_pixel_format(samples_per_pixel: u16) -> &'static str {
        if samples_per_pixel == 1 {
            "gray"
        } else {
            "rgb24"
        }
    }

    /// Decodes a bare MPEG-2, H.264 or HEVC stream.
    pub(super) fn decode_stream(
        uid: &str,
        bitstream: Vec<u8>,
        shape: Shape,
    ) -> Result<Vec<u8>, String> {
        let format = raw_format(uid, true)
            .ok_or_else(|| format!("unsupported video transfer syntax: {uid}"))?;
        let Shape {
            rows,
            columns: cols,
            samples_per_pixel,
        } = shape;

        let args: Vec<String> = [
            "-f",
            format,
            "-i",
            "pipe:0",
            "-f",
            "rawvideo",
            "-pix_fmt",
            raw_pixel_format(samples_per_pixel),
            "-s",
            &format!("{cols}x{rows}"),
            "-sws_flags",
            "bilinear",
            "pipe:1",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let out = run_ffmpeg(&args, bitstream)?;

        let frame_len = usize::from(rows) * usize::from(cols) * usize::from(samples_per_pixel);
        if out.is_empty() {
            return Err("no frames decoded".to_owned());
        }
        if frame_len == 0 || out.len() % frame_len != 0 {
            return Err(format!(
                "ffmpeg returned {} bytes, not a whole number of {cols}x{rows}x{samples_per_pixel} frames",
                out.len()
            ));
        }
        Ok(out)
    }

    pub fn encode_mpeg_pixel_data(
        object: &DefaultDicomObject,
        target_uid: &str,
    ) -> Result<Vec<Vec<u8>>, String> {
        let format = raw_format(target_uid, false)
            .ok_or_else(|| format!("unsupported video transfer syntax: {target_uid}"))?;

        let rows = object
            .get(tags::ROWS)
            .and_then(|e| e.uint16().ok())
            .ok_or_else(|| "missing Rows attribute".to_owned())?;
        let cols = object
            .get(tags::COLUMNS)
            .and_then(|e| e.uint16().ok())
            .ok_or_else(|| "missing Columns attribute".to_owned())?;
        let samples_per_pixel = object
            .get(tags::SAMPLES_PER_PIXEL)
            .and_then(|e| e.uint16().ok())
            .unwrap_or(1);
        let bits_allocated = object
            .get(tags::BITS_ALLOCATED)
            .and_then(|e| e.uint16().ok())
            .ok_or_else(|| "missing BitsAllocated attribute".to_owned())?;
        if bits_allocated != 8 {
            return Err(format!(
                "video encoding only supports 8-bit samples, got BitsAllocated={bits_allocated}"
            ));
        }

        let mut pixel_data = object
            .element(tags::PIXEL_DATA)
            .map_err(|e| format!("missing PixelData: {e}"))?
            .to_bytes()
            .map_err(|e| format!("failed to access pixel data: {e}"))?
            .to_vec();
        let frame_len = usize::from(rows) * usize::from(cols) * usize::from(samples_per_pixel);
        let number_of_frames =
            super::frames_to_encode(object, frame_len as u64, pixel_data.len() as u64)? as usize;
        // Even-length padding beyond the last frame isn't a frame.
        pixel_data.truncate(frame_len * number_of_frames);

        let fps = (frames_per_second(object).round() as i64).max(1);
        let args: Vec<String> = [
            "-f",
            "rawvideo",
            "-pix_fmt",
            raw_pixel_format(samples_per_pixel),
            "-s",
            &format!("{cols}x{rows}"),
            "-framerate",
            &fps.to_string(),
            "-i",
            "pipe:0",
            "-pix_fmt",
            "yuv420p",
            "-sws_flags",
            "bilinear",
            "-f",
            format,
            "pipe:1",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let bitstream = run_ffmpeg(&args, pixel_data)?;
        if bitstream.is_empty() {
            return Err("encoder produced no data".to_owned());
        }
        Ok(vec![bitstream])
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_mpeg_pixel_data, encode_mpeg_pixel_data};
    use dcmnorm_core::value::PixelFragmentSequence;
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::tags;
    use dcmnorm_object::{DefaultDicomObject, FileMetaTableBuilder};

    const ROWS: u16 = 120;
    const COLS: u16 = 256;
    const FRAME_LEN: usize = ROWS as usize * COLS as usize * 3;

    /// Whether this build and machine can write and read `ts_uid`. MPEG-2 needs nothing. H.264 and
    /// HEVC need the `ffmpeg` command, as FFmpeg linked in has no encoder for them (see
    /// `can_encode_video`); without it they are skipped (with a note), not failed.
    fn round_trip_possible(ts_uid: &str) -> bool {
        if super::is_native_video(ts_uid) {
            return true;
        }
        if !super::can_encode_video(ts_uid) {
            eprintln!("skipping {ts_uid}: this build has no encoder for it");
            return false;
        }
        let found =
            cfg!(feature = "ffmpeg-codec-linked") || crate::dicom_io::io::ffmpeg_available();
        if !found {
            eprintln!("skipping {ts_uid}: no ffmpeg on PATH");
        }
        found
    }

    /// A red band across the top `count` rows, black elsewhere - deliberately not something a
    /// real X-ray/ultrasound frame would ever look like, so any cross-frame bleed or reordering
    /// bug shows up as an obviously wrong ratio rather than a subtle pixel-value drift.
    fn solid_band_frame(band_rows_from_top: usize, color: [u8; 3]) -> Vec<u8> {
        let mut frame = vec![0u8; FRAME_LEN];
        for y in 0..band_rows_from_top {
            for x in 0..usize::from(COLS) {
                let i = (y * usize::from(COLS) + x) * 3;
                frame[i..i + 3].copy_from_slice(&color);
            }
        }
        frame
    }

    /// Fraction of the top 20 rows that are (approximately) the given color - lossy video
    /// compression means "exactly equal" isn't the right check.
    fn top_band_match_ratio(frame: &[u8], color: [u8; 3]) -> f64 {
        let mut matches = 0usize;
        let checked = 20 * usize::from(COLS);
        for i in 0..checked {
            let px = &frame[i * 3..i * 3 + 3];
            if (0..3).all(|c| (i32::from(px[c]) - i32::from(color[c])).abs() < 40) {
                matches += 1;
            }
        }
        matches as f64 / checked as f64
    }

    fn empty_object_with_transfer_syntax(ts_uid: &str) -> DefaultDicomObject {
        let meta = FileMetaTableBuilder::new()
            .transfer_syntax(ts_uid)
            .build()
            .expect("minimal meta table should build");
        DefaultDicomObject::new_empty_with_meta(meta)
    }

    fn native_rgb_object(number_of_frames: usize, pixel_data: Vec<u8>) -> DefaultDicomObject {
        // Native (uncompressed) source pixel data - the transfer syntax here doesn't matter to
        // encode_mpeg_pixel_data (it only reads the target UID passed to it separately), so
        // Explicit VR Little Endian just documents "this is native, not encapsulated".
        let mut object = empty_object_with_transfer_syntax("1.2.840.10008.1.2.1");
        for element in [
            DataElement::new(tags::ROWS, VR::US, PrimitiveValue::from(ROWS)),
            DataElement::new(tags::COLUMNS, VR::US, PrimitiveValue::from(COLS)),
            DataElement::new(tags::SAMPLES_PER_PIXEL, VR::US, PrimitiveValue::from(3u16)),
            DataElement::new(tags::BITS_ALLOCATED, VR::US, PrimitiveValue::from(8u16)),
            DataElement::new(
                tags::PIXEL_REPRESENTATION,
                VR::US,
                PrimitiveValue::from(0u16),
            ),
            DataElement::new(
                tags::PLANAR_CONFIGURATION,
                VR::US,
                PrimitiveValue::from(0u16),
            ),
            DataElement::new(
                tags::PHOTOMETRIC_INTERPRETATION,
                VR::CS,
                PrimitiveValue::from("RGB".to_owned()),
            ),
            DataElement::new(
                tags::NUMBER_OF_FRAMES,
                VR::IS,
                PrimitiveValue::from(number_of_frames.to_string()),
            ),
            DataElement::new(tags::PIXEL_DATA, VR::OW, PrimitiveValue::from(pixel_data)),
        ] {
            object.put(element);
        }
        object
    }

    /// `decode_mpeg_pixel_data` dispatches on `object.meta().transfer_syntax`, so the returned
    /// object's meta table must actually carry `ts_uid` - unlike the dataset elements, which are
    /// just cloned from `source` unchanged.
    fn encapsulated_video_object(
        source: &DefaultDicomObject,
        ts_uid: &str,
        bitstream: Vec<u8>,
    ) -> DefaultDicomObject {
        let mut object = empty_object_with_transfer_syntax(ts_uid);
        for element in source.iter() {
            object.put(element.clone());
        }
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(vec![0], vec![bitstream]),
        ));
        object
    }

    /// Three solid-color-band frames, each visually unambiguous, round-tripped through real
    /// libx264 encode and libavcodec decode (not mocked). This is the primary regression test
    /// for `split_into_access_units`: earlier in development, sending the whole 3-frame
    /// bitstream to the decoder as a single packet decoded frame 0 correctly and then failed
    /// with "decode_slice_header error" on every frame after - a bug a single-frame test can't
    /// catch, which is why this uses three.
    #[test]
    fn h264_multi_frame_round_trip_preserves_frame_content_and_order() {
        if !round_trip_possible("1.2.840.10008.1.2.4.102") {
            return;
        }
        let frame0 = solid_band_frame(0, [0, 0, 0]);
        let frame1 = solid_band_frame(20, [255, 0, 0]);
        let frame2 = solid_band_frame(20, [0, 255, 0]);
        let mut pixel_data = Vec::with_capacity(FRAME_LEN * 3);
        pixel_data.extend_from_slice(&frame0);
        pixel_data.extend_from_slice(&frame1);
        pixel_data.extend_from_slice(&frame2);

        let source = native_rgb_object(3, pixel_data);
        let fragments = encode_mpeg_pixel_data(&source, "1.2.840.10008.1.2.4.102")
            .expect("H.264 encode should succeed");
        assert_eq!(
            fragments.len(),
            1,
            "PS3.5 requires the whole bitstream in one fragment"
        );

        let encoded =
            encapsulated_video_object(&source, "1.2.840.10008.1.2.4.102", fragments[0].clone());
        let decoded = decode_mpeg_pixel_data(&encoded).expect("H.264 decode should succeed");
        assert_eq!(decoded.len(), FRAME_LEN * 3, "expected all 3 frames back");

        let decoded_frames: Vec<&[u8]> = decoded.chunks_exact(FRAME_LEN).collect();
        assert!(
            top_band_match_ratio(decoded_frames[0], [0, 0, 0]) > 0.9,
            "frame 0 should stay black"
        );
        assert!(
            top_band_match_ratio(decoded_frames[1], [255, 0, 0]) > 0.9,
            "frame 1 should be red"
        );
        assert!(
            top_band_match_ratio(decoded_frames[2], [0, 255, 0]) > 0.9,
            "frame 2 should be green"
        );
    }

    /// Same multi-frame round trip for MPEG2 (through our own codec, unless built without it) and
    /// HEVC (through the same FFmpeg dispatch H.264 uses above) - HEVC in particular is worth
    /// covering separately since x265 (unlike this test's libx264 settings) does use B-frames by
    /// default, exercising the decoder's PTS-based frame reordering rather than just simple
    /// decode-order-equals-display-order sequences.
    #[test]
    fn mpeg2_and_hevc_multi_frame_round_trips_preserve_frame_order() {
        let frame0 = solid_band_frame(0, [0, 0, 0]);
        let frame1 = solid_band_frame(20, [255, 0, 0]);
        let frame2 = solid_band_frame(20, [0, 255, 0]);
        let mut pixel_data = Vec::with_capacity(FRAME_LEN * 3);
        pixel_data.extend_from_slice(&frame0);
        pixel_data.extend_from_slice(&frame1);
        pixel_data.extend_from_slice(&frame2);
        let source = native_rgb_object(3, pixel_data);

        for ts_uid in ["1.2.840.10008.1.2.4.100", "1.2.840.10008.1.2.4.107"] {
            if !round_trip_possible(ts_uid) {
                continue;
            }
            let fragments = encode_mpeg_pixel_data(&source, ts_uid)
                .unwrap_or_else(|e| panic!("encode for {ts_uid} should succeed: {e}"));
            let encoded = encapsulated_video_object(&source, ts_uid, fragments[0].clone());
            let decoded = decode_mpeg_pixel_data(&encoded)
                .unwrap_or_else(|e| panic!("decode for {ts_uid} should succeed: {e}"));
            assert_eq!(
                decoded.len(),
                FRAME_LEN * 3,
                "{ts_uid}: expected all 3 frames back"
            );

            let decoded_frames: Vec<&[u8]> = decoded.chunks_exact(FRAME_LEN).collect();
            assert!(
                top_band_match_ratio(decoded_frames[0], [0, 0, 0]) > 0.85,
                "{ts_uid}: frame 0 should stay black"
            );
            assert!(
                top_band_match_ratio(decoded_frames[1], [255, 0, 0]) > 0.85,
                "{ts_uid}: frame 1 should be red"
            );
            assert!(
                top_band_match_ratio(decoded_frames[2], [0, 255, 0]) > 0.85,
                "{ts_uid}: frame 2 should be green"
            );
        }
    }

    fn with_number_of_frames(
        mut object: DefaultDicomObject,
        declared: Option<&str>,
    ) -> DefaultDicomObject {
        object.remove_element(tags::NUMBER_OF_FRAMES);
        if let Some(text) = declared {
            let value = PrimitiveValue::from(text);
            object.put(DataElement::new(tags::NUMBER_OF_FRAMES, VR::IS, value));
        }
        object
    }

    #[test]
    fn frames_to_encode_are_all_or_none() {
        let count = |declared, length| {
            let object = empty_object_with_transfer_syntax("1.2.840.10008.1.2.1");
            super::frames_to_encode(&with_number_of_frames(object, declared), 100, length)
        };
        assert_eq!(count(Some("3"), 300), Ok(3));
        assert_eq!(count(Some("3"), 399), Ok(3), "padding");
        assert_eq!(count(None, 100), Ok(1));
        // A frame of one byte: the pad byte of odd-length PixelData is no second frame, but a
        // second frame is one. (A pad byte comes only after an odd length.)
        let one = |declared, length| {
            let object = empty_object_with_transfer_syntax("1.2.840.10008.1.2.1");
            super::frames_to_encode(&with_number_of_frames(object, declared), 1, length)
        };
        assert_eq!(one(Some("1"), 2), Ok(1), "padding");
        assert_eq!(one(None, 2), Ok(1), "padding");
        assert_eq!(one(Some("3"), 4), Ok(3), "padding");
        assert!(one(Some("1"), 3).is_err(), "two frames more");
        assert!(
            one(Some("2"), 3).is_err(),
            "the frames are even in number: no pad"
        );
        assert!(one(Some("2"), 4).is_err(), "two frames too many");
        assert!(one(Some("1"), 4).is_err());
        assert_eq!(count(Some("0"), 101), Ok(1));
        for (declared, length, named) in [
            (Some("3"), 400, ["NumberOfFrames is 3", "4 frames"]),
            (Some("0"), 200, ["NumberOfFrames is 0", "2 frames"]),
            (Some("junk"), 200, ["junk", "2 frames"]),
            (None, 200, ["no NumberOfFrames", "2 frames"]),
            (Some("3"), 299, ["too short", "3 frames"]),
            (Some("99999999999"), 300, ["too short", "99999999999"]),
            (Some("18446744073709551615"), 300, ["too short", "frames"]),
        ] {
            let message = count(declared, length).unwrap_err();
            for name in named {
                assert!(message.contains(name), "{declared:?}: {message}");
            }
        }
        let empty = empty_object_with_transfer_syntax("1.2.840.10008.1.2.1");
        assert!(super::frames_to_encode(&empty, 0, 300).is_err());
    }

    /// Straight to the FFmpeg backend that this build has: the linked one encodes only MPEG-2,
    /// which otherwise goes to our own codec.
    #[test]
    fn ffmpeg_does_not_drop_frames_either() {
        let uid = if cfg!(feature = "ffmpeg-codec-linked") {
            "1.2.840.10008.1.2.4.100"
        } else {
            "1.2.840.10008.1.2.4.102"
        };
        for declared in [Some("2"), Some("0"), Some("junk"), None] {
            let source = native_rgb_object(3, vec![0u8; FRAME_LEN * 3]);
            let source = with_number_of_frames(source, declared);
            let message = super::mpeg_impl::encode_mpeg_pixel_data(&source, uid)
                .map(|_| ())
                .expect_err("should have been refused");
            assert!(
                message.contains("3 frames") && message.contains("NumberOfFrames"),
                "{message}"
            );
        }
    }

    #[test]
    fn encode_rejects_unsupported_transfer_syntax() {
        let source = native_rgb_object(1, vec![0u8; FRAME_LEN]);
        let result = encode_mpeg_pixel_data(&source, "1.2.840.10008.1.2.4.90");
        assert!(result.is_err(), "expected an error, got {result:?}");
    }

    /// Without FFmpeg linked in, a missing `ffmpeg` command is a clear, actionable error.
    #[cfg(not(feature = "ffmpeg-codec-linked"))]
    #[test]
    fn missing_ffmpeg_command_says_how_to_install_it() {
        let result = super::mpeg_impl::run_program("dcmnorm-test-no-such-ffmpeg", &[], Vec::new());
        assert_eq!(result.unwrap_err(), super::mpeg_impl::FFMPEG_NOT_FOUND);
    }

    /// MPEG-2 always encodes: with our own codec, or else with either kind of FFmpeg.
    #[test]
    fn mpeg2_is_always_encodable() {
        assert!(super::can_encode_video("1.2.840.10008.1.2.4.100"));
        assert!(!super::can_encode_video("1.2.840.10008.1.2.4.90"));
    }
}
