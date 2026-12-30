//! Video pixel data between DICOM objects and our own codecs (`video.rs`). Each codec has its feature,
//! and what a build leaves out is refused by name.

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;

use super::io::{is_mpeg_transfer_syntax, normalize_transfer_syntax_uid};
use super::timing;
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

/// Why `uid` is not written, if it is one of those that are only read: the fragmentable variants,
/// H.264 for Blu-ray (`.103`) and in 3D (`.105`, `.106`), which ask for more of a stream than its
/// level, and HEVC, for which we have no encoder.
pub fn refuse_read_only(uid: &str) -> Option<String> {
    // A build without the decoder must not say that it reads the video.
    let refusal = |name: &str| match can_decode_video(uid) {
        true => format!("dcmnorm reads {name} but does not write it"),
        false => format!("{name} is no target: dcmnorm does not write it"),
    };
    if is_hevc(uid) {
        return Some(format!(
            "{} ({uid}); use 1.2.840.10008.1.2.4.104 \
             (H.264) instead, or 1.2.840.10008.1.2.4.201 (lossless HTJ2K), which takes any image",
            refusal("HEVC video")
        ));
    }
    let written = match without_fragmentable(uid) {
        "1.2.840.10008.1.2.4.103" => "1.2.840.10008.1.2.4.102",
        "1.2.840.10008.1.2.4.105" | "1.2.840.10008.1.2.4.106" => "1.2.840.10008.1.2.4.104",
        base => base,
    };
    (written != uid).then(|| format!("{}; use {written} instead", refusal(uid)))
}

/// H.265 in its two syntaxes: Main Profile and Main 10 Profile.
fn is_hevc(uid: &str) -> bool {
    matches!(uid, "1.2.840.10008.1.2.4.107" | "1.2.840.10008.1.2.4.108")
}

/// Why this build does not read the video transfer syntax `uid`, if it was built without its codec.
pub(crate) fn missing_decoder(uid: &str) -> Option<String> {
    let (name, feature, built_in) = match without_fragmentable(normalize_transfer_syntax_uid(uid)) {
        "1.2.840.10008.1.2.4.100" | "1.2.840.10008.1.2.4.101" => {
            ("MPEG-2", "video-codec", cfg!(feature = "video-codec"))
        }
        uid if is_hevc(uid) => ("HEVC", "video-hevc", cfg!(feature = "video-hevc")),
        _ => ("H.264", "video-h264", cfg!(feature = "video-h264")),
    };
    (!built_in).then(|| {
        format!("this build of dcmnorm can't read {name} video; that takes the `{feature}` feature")
    })
}

/// Whether `uid` is a video transfer syntax that this build reads.
pub(crate) fn can_decode_video(uid: &str) -> bool {
    is_mpeg_transfer_syntax(uid) && missing_decoder(uid).is_none()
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

/// All frames of the object's video, one after another, as 8-bit grey (SamplesPerPixel 1) or RGB
/// scaled to Rows x Columns. How many there are is up to the stream, not to NumberOfFrames.
pub fn decode_mpeg_pixel_data(object: &DefaultDicomObject) -> Result<Vec<u8>, String> {
    #[cfg(feature = "video-codec")]
    return video::decode_all(&video::open(object)?).map(|(pixels, _)| pixels);
    #[cfg(not(feature = "video-codec"))]
    Err(missing_decoder(transfer_syntax_uid(object)).unwrap_or_default())
}

/// What was taken whole would look whole, so this is for all uses but that of a single frame.
#[cfg(feature = "video-codec")]
pub(crate) fn incomplete_error(reason: &str) -> String {
    format!(
        "the video is incomplete ({reason}), so frames may be missing; only single frames can be \
         taken from it"
    )
}

/// Frame `frame` of the video, counted from 0, `None` if there is none, and how many there are.
/// Other frames may be damaged or missing.
pub(crate) fn decode_video_frame(
    object: &DefaultDicomObject,
    frame: usize,
) -> Result<(Option<Vec<u8>>, usize), String> {
    #[cfg(feature = "video-codec")]
    {
        let video = video::open(object)?;
        let count = video.index.frame_count();
        let number = u32::try_from(frame).ok().filter(|&number| number < count);
        let decoded = number.map(|number| video::decode_one(&video, number));
        Ok((decoded.transpose()?, count as usize))
    }
    #[cfg(not(feature = "video-codec"))]
    {
        let _ = frame;
        Err(missing_decoder(transfer_syntax_uid(object)).unwrap_or_default())
    }
}

/// Whether a video of this transfer syntax may lie in more than one fragment. HEVC has no
/// fragmentable syntaxes of its own: the two it has allow it (PS3.5 8.2.10 and 8.2.11).
pub(crate) fn allows_fragments(uid: &str) -> bool {
    without_fragmentable(uid) != uid || is_hevc(uid)
}

/// Why a video is too long for native pixel data, if it is: known before decoding it. `None` also if
/// it cannot be read, which its decoding will tell.
#[cfg(not(target_arch = "wasm32"))] // Only for sending (`dimse`).
pub(crate) fn too_long_before_decoding(object: &DefaultDicomObject) -> Option<String> {
    #[cfg(feature = "video-codec")]
    if is_mpeg_transfer_syntax(transfer_syntax_uid(object)) {
        return video::too_long_for_native(&video::open(object).ok()?);
    }
    let _ = object;
    None
}

/// The longest native pixel data that DICOM's 32-bit length can describe.
#[cfg(all(feature = "video-codec", not(test)))]
fn longest_native() -> u64 {
    0xFFFF_FFFE
}

#[cfg(all(feature = "video-codec", test))]
fn longest_native() -> u64 {
    LONGEST_NATIVE.get()
}

#[cfg(test)]
thread_local! {
    /// Lowered by tests of what happens beyond it, which would need 4 GiB otherwise.
    pub(crate) static LONGEST_NATIVE: std::cell::Cell<u64> = const { std::cell::Cell::new(0xFFFF_FFFE) };
}

/// Why this many frames of `shape` are too long for native pixel data, if they are.
#[cfg(feature = "video-codec")]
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
    if can_decode_video(transfer_syntax_uid(object)) && video_fragments(object).is_ok() {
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
    if let Some(reason) = refuse_read_only(target_uid) {
        return Err(reason);
    }
    #[cfg(feature = "video-codec")]
    return video::encode(object, target_uid).map(|stream| vec![stream]);
    #[cfg(not(feature = "video-codec"))]
    {
        let _ = object;
        Err(format!(
            "this build of dcmnorm can't write video ({target_uid}); that takes the `video-codec` \
             feature"
        ))
    }
}

/// Whether `uid` is a video transfer syntax that this build writes.
pub fn can_encode_video(uid: &str) -> bool {
    cfg!(feature = "video-codec")
        && matches!(
            normalize_transfer_syntax_uid(uid),
            "1.2.840.10008.1.2.4.100"
                | "1.2.840.10008.1.2.4.101"
                | "1.2.840.10008.1.2.4.102"
                | "1.2.840.10008.1.2.4.104"
        )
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
    video::set_encoded_attributes(object, target_uid);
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
    add_lossy_step(object, method, format!("{ratio:.6}"));
}

/// LossyImageCompression `01`, and one more step in the ratios and methods.
pub(super) fn add_lossy_step(object: &mut DefaultDicomObject, method: &str, ratio: String) {
    let mut ratios = timing::values(object, tags::LOSSY_IMAGE_COMPRESSION_RATIO);
    let mut methods = timing::values(object, tags::LOSSY_IMAGE_COMPRESSION_METHOD);
    // Value n of one belongs to value n of the other, and files often have only one of the two (our
    // JPEG encoder writes no method). Empty values stand for what they do not say.
    let steps = ratios.len().max(methods.len());
    ratios.resize(steps, String::new());
    methods.resize(steps, String::new());
    ratios.push(ratio);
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
    // Frames that claim to be stereo in other than H.264 are left and right in turn (PS3.3
    // C.7.6.6.1.3). These are of one view, or hold both.
    if says_stereo(object) == Some(true) && Views::of(object) != Views::Plain {
        object.put(DataElement::new(
            tags::STEREO_PAIRS_PRESENT,
            VR::CS,
            PrimitiveValue::from("NO"),
        ));
    }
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

/// StereoPairsPresent, if it is there.
fn says_stereo(object: &DefaultDicomObject) -> Option<bool> {
    let text = object.get(tags::STEREO_PAIRS_PRESENT)?.to_str().ok()?;
    Some(text.trim_matches(|c: char| c.is_whitespace() || c == '\0') == "YES")
}

/// The views of a video for stereo.
#[derive(Clone, Copy, PartialEq)]
enum Views {
    /// One, or left and right frames in turn.
    Plain,
    /// The frames that are read are those of one view, and the stream has another.
    OneOfTwo,
    /// One, though the file says that there is another one.
    OneMarkedStereo,
    /// Each frame holds both.
    Packed,
}

impl Views {
    fn of(object: &DefaultDicomObject) -> Self {
        let marked = says_stereo(object) == Some(true);
        match without_fragmentable(transfer_syntax_uid(object)) {
            // Stereo High Profile codes the second view apart from the first (PS3.5 8.2.9). Nothing
            // here reads that one.
            "1.2.840.10008.1.2.4.106" => {
                #[cfg(feature = "video-codec")]
                if video::has_second_view(object) {
                    return Views::OneOfTwo;
                }
                if marked {
                    return Views::OneMarkedStereo;
                }
                Views::Plain
            }
            // High Profile for 3D packs them (PS3.5 8.2.8).
            "1.2.840.10008.1.2.4.105" => {
                #[cfg(feature = "video-codec")]
                let arrangement = video::frame_packing(object);
                #[cfg(not(feature = "video-codec"))]
                let arrangement = None;
                match arrangement {
                    Some(0..=4) => Views::Packed,
                    // Left and right in turn.
                    Some(5) => Views::Plain,
                    // The stream says itself that it is 2D.
                    Some(6) if marked => Views::OneMarkedStereo,
                    Some(6) => Views::Plain,
                    // It says nothing, or what the standard doesn't know.
                    _ if marked => Views::Packed,
                    _ => Views::Plain,
                }
            }
            _ => Views::Plain,
        }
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
/// has fewer than NumberOfFrames says, or more, which would be lost without a word.
///
/// Bytes after the last frame that make no whole frame are left out on purpose, however many they
/// are: real files have them (more padding than DICOM asks for, trailers of old systems), and no
/// image is lost with them.
#[cfg(any(feature = "video-codec", test))]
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
    views: Views,
    /// Pictures at the start that no one can show, and whether the end of the stream is unreadable:
    /// why the file may say more frames than there are.
    left_out: u64,
    trailer: bool,
}

impl VideoFrameClaim {
    /// `None` if the object holds no video.
    pub fn of(object: &DefaultDicomObject) -> Option<Self> {
        let claim = Self::of_attributes(object)?;
        // The index of the others has nothing to add.
        #[cfg(feature = "video-hevc")]
        if is_hevc(transfer_syntax_uid(object)) {
            if let Ok(video) = video::open(object) {
                return Some(claim.with_index(&video.index));
            }
        }
        Some(claim)
    }

    /// With what only the index of the object's video knows.
    #[cfg(feature = "video-codec")]
    fn with_index(self, index: &dcmnorm_video::VideoIndex) -> Self {
        VideoFrameClaim {
            left_out: index.leading_pictures_left_out().into(),
            trailer: index.has_trailer(),
            ..self
        }
    }

    fn of_attributes(object: &DefaultDicomObject) -> Option<Self> {
        if !is_mpeg_transfer_syntax(transfer_syntax_uid(object)) || video_fragments(object).is_err()
        {
            return None;
        }
        let times = timing::values(object, tags::FRAME_TIME_VECTOR).len();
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
            views: Views::of(object),
            left_out: 0,
            trailer: false,
        })
    }

    /// The note (see [`video_frame_count_note`]) after a conversion to `converted`, which has the
    /// true NumberOfFrames. This spares counting the frames on their own.
    pub fn note_after(&self, converted: &DefaultDicomObject) -> Option<String> {
        self.note(DeclaredFrames::of(converted).count?, None)
    }

    /// Whether `count` fits a video of which `held` frames are read. The frames of a stereo video
    /// are left and right ones (PS3.3 C.7.6.6.1.3), so there should be twice as many. PS3.5 8.2.9
    /// doesn't say so for streams that code the views apart, so the frames of one view are right, too.
    fn agrees(&self, count: u64, held: u64) -> bool {
        count == held || self.views == Views::OneOfTwo && count == 2 * held
    }

    /// Whether `count` may be that of two views, of which the stream has only one. Then nothing
    /// tells this from a video that has lost half of its frames.
    fn is_doubtful(&self, count: u64, held: u64) -> bool {
        self.views == Views::OneMarkedStereo && count == 2 * held
    }

    /// Whether `count` may be that of someone who counts the pictures that are left out at the
    /// start. As many others may be lost instead, so this is not said of a stream with an
    /// unreadable end.
    #[cfg(feature = "video-codec")]
    fn is_explained(&self, count: u64, held: u64) -> bool {
        self.left_out > 0 && count == held + self.left_out && !self.trailer
    }

    /// What is wrong with the file itself, for the logic check.
    #[cfg(feature = "video-codec")]
    fn fault(mut self, held: u64, incomplete: Option<String>) -> Option<String> {
        let per_frame = std::mem::take(&mut self.per_frame);
        let wrong = per_frame
            .into_iter()
            .filter(|(_, n)| !self.agrees(*n, held));
        self.per_frame = wrong.collect();
        self.describe(held, incomplete)
    }

    /// What a user should know before relying on the frames.
    fn note(&self, held: u64, incomplete: Option<String>) -> Option<String> {
        let held_frames = frames(held);
        let views = match self.views {
            Views::Plain => None,
            Views::OneOfTwo => Some(format!(
                "this is stereo video, and only one of its two views is read: {held_frames} for \
                 one eye"
            )),
            Views::OneMarkedStereo => Some(format!(
                "the file is marked as stereo, but its video stream holds only one view: \
                 {held_frames}"
            )),
            Views::Packed => Some(
                "this is stereo video with both views in each frame, so a frame is not the picture \
                 for one eye"
                    .to_owned(),
            ),
        };
        let note = [views, self.describe(held, incomplete)];
        note.into_iter()
            .flatten()
            .reduce(|a, b| format!("{a}. {b}"))
    }

    fn describe(&self, held: u64, incomplete: Option<String>) -> Option<String> {
        let mut note = Vec::new();
        let declared = self.number_of_frames.count;
        if !declared.is_some_and(|count| self.agrees(count, held)) {
            note.push(format!(
                "{}, but the video stream holds {}; {held} is used",
                self.number_of_frames,
                frames(held)
            ));
            if declared.is_some_and(|count| self.is_doubtful(count, held)) {
                note.push(
                    "the other half may be a second view, which is not in the stream, or half of the \
                     video is missing"
                        .to_owned(),
                );
            } else if let Some(missing) = declared.and_then(|n| n.checked_sub(held)) {
                let left_out = self.left_out;
                // That the numbers fit doesn't say which it is.
                let explained = left_out > 0 && missing >= left_out;
                let mut lost = String::new();
                if explained {
                    lost = format!(
                        "{} at the start can't be shown without what came before: the video begins \
                         in the middle of a recording. NumberOfFrames may count them",
                        match left_out {
                            1 => "1 picture".to_owned(),
                            n => format!("{n} pictures"),
                        }
                    );
                    lost += if missing == left_out {
                        ", or "
                    } else {
                        ", and "
                    };
                }
                lost += &if matches!(self.views, Views::OneOfTwo | Views::OneMarkedStereo) {
                    // Of which view is anyone's guess.
                    "frames may be missing".to_owned()
                } else if explained && missing == left_out {
                    let are = if missing == 1 { "is" } else { "are" };
                    format!("{} {are} missing", frames(missing))
                } else if explained {
                    let least = missing - left_out;
                    format!("{least} to {} may be missing", frames(missing))
                } else {
                    format!("{} may be missing", frames(missing))
                };
                note.push(format!(
                    "{lost} from the video, and then the frames after a gap have lower numbers than \
                     they should"
                ));
            }
            // Without this there may be no other sign of a loss than the numbers.
            if self.trailer {
                note.push(
                    "the end of the stream can't be read, and may have been a last picture"
                        .to_owned(),
                );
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
        }
        (!note.is_empty()).then(|| note.join(". "))
    }
}

/// What a user should know before relying on the frames of a video: that NumberOfFrames is not the
/// number the stream holds (which is the one that counts when the video is converted or rendered),
/// that per-frame attributes are for another number, that the container has lost a part, or what
/// became of the views of a stereo video. Some losses leave no other trace.
///
/// `None` if there is nothing to say, the object is no video, or its stream can't be read, which is
/// an error elsewhere. The frames are counted without decoding them.
pub fn video_frame_count_note(object: &DefaultDicomObject) -> Option<String> {
    let claim = VideoFrameClaim::of_attributes(object)?;
    #[cfg(feature = "video-codec")]
    {
        let video = video::open(object).ok()?;
        let claim = claim.with_index(&video.index);
        claim.note(video.index.frame_count().into(), video.incomplete)
    }
    #[cfg(not(feature = "video-codec"))]
    {
        let _ = claim;
        None
    }
}

/// What a user should know before converting `object` to `target_transfer_syntax_uid`, as the
/// original can't be had back from the result: grey video becomes colour in H.264, with its window
/// fixed in or ignored, and an odd Rows or Columns grows by one. Such a file of a grey-only SOP Class
/// may be refused by strict readers.
///
/// `None` if there is nothing of the kind to say, as for a file that has that transfer syntax already:
/// it stays as it is. Whether the conversion works is told by doing it.
/// The pixels are only looked at, and decoded if need be, for grey video with a window.
pub fn video_conversion_note(
    object: &DefaultDicomObject,
    target_transfer_syntax_uid: &str,
) -> Option<String> {
    #[cfg(feature = "video-codec")]
    return video::conversion_note(object, target_transfer_syntax_uid);
    #[cfg(not(feature = "video-codec"))]
    {
        let _ = (object, target_transfer_syntax_uid);
        None
    }
}

/// As [`video_conversion_note`], for a redaction: that encodes the video again also when
/// `target_transfer_syntax_uid` is the one it has.
pub fn video_redaction_note(
    object: &DefaultDicomObject,
    target_transfer_syntax_uid: &str,
) -> Option<String> {
    #[cfg(feature = "video-codec")]
    return video::encoding_note(object, target_transfer_syntax_uid);
    #[cfg(not(feature = "video-codec"))]
    {
        let _ = (object, target_transfer_syntax_uid);
        None
    }
}

/// What `--check-dicom-logic` says about a video, whose frames are counted without decoding them.
pub(super) struct QuickNote {
    pub(super) rule: &'static str,
    pub(super) message: String,
    pub(super) is_error: bool,
    /// The attributes the finding is about.
    pub(super) elements: Vec<dcmnorm_core::Tag>,
}

/// The note for `--check-dicom-logic`. A stream that can't be read is a finding too: nothing else
/// about its frames can be checked, and the file would not convert or render. That a build lacks the
/// codec is none.
pub(super) fn quick_frame_count_note(object: &DefaultDicomObject) -> Option<QuickNote> {
    let uid = transfer_syntax_uid(object);
    if !can_decode_video(uid) {
        return None;
    }
    let claim = VideoFrameClaim::of_attributes(object)?;
    #[cfg(feature = "video-codec")]
    {
        let opened = video::open_typed(object).and_then(|video| {
            video.check_colour()?;
            Ok(video)
        });
        let video = match opened {
            Ok(video) => video,
            // A fault in Rows, Columns or SamplesPerPixel is for the rules on those, not this one.
            Err(video::OpenError::Other(_)) => return None,
            Err(video::OpenError::Video(error)) => {
                use dcmnorm_video::VideoError;
                // Only valid video that uses something we don't read is no fault of the file.
                // Another codec (MPEG-1 included), junk and damage are.
                let is_error = !matches!(
                    error,
                    VideoError::Unsupported(_) | VideoError::TooLarge { .. }
                );
                return Some(QuickNote {
                    rule: "pixel/video-stream-unreadable",
                    message: format!(
                        "the {} video stream can't be read: {}",
                        video::name_of(uid),
                        video::explained(&error)
                    ),
                    is_error,
                    elements: vec![tags::PIXEL_DATA],
                });
            }
        };
        let claim = claim.with_index(&video.index);
        let (held, incomplete) = (video.index.frame_count().into(), video.incomplete);
        let counted = claim.number_of_frames.count;
        let frames_wrong = !counted.is_some_and(|n| {
            claim.agrees(n, held) || claim.is_doubtful(n, held) || claim.is_explained(n, held)
        }) || incomplete.is_some();
        Some(QuickNote {
            rule: "pixel/video-frame-count-mismatch",
            message: claim.fault(held, incomplete)?,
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

    /// Three solid-color-band frames, each visually unambiguous, written and read back.
    #[test]
    #[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
    fn h264_multi_frame_round_trip_preserves_frame_content_and_order() {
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

    /// Same multi-frame round trip for MPEG-2. HEVC, which nothing writes, is tested with clips whose
    /// frames are numbered in the picture (`video_hevc_tests.rs`), with B pictures among them.
    #[test]
    #[cfg_attr(not(feature = "video-codec"), ignore = "takes video-codec")]
    fn mpeg2_multi_frame_round_trip_preserves_frame_order() {
        let frame0 = solid_band_frame(0, [0, 0, 0]);
        let frame1 = solid_band_frame(20, [255, 0, 0]);
        let frame2 = solid_band_frame(20, [0, 255, 0]);
        let mut pixel_data = Vec::with_capacity(FRAME_LEN * 3);
        pixel_data.extend_from_slice(&frame0);
        pixel_data.extend_from_slice(&frame1);
        pixel_data.extend_from_slice(&frame2);
        let source = native_rgb_object(3, pixel_data);

        let ts_uid = "1.2.840.10008.1.2.4.100";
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
        // Real files have more behind the last frame than the one byte of padding: no whole frame,
        // so no image, and accepted on purpose.
        for length in [301, 302, 399] {
            assert_eq!(count(Some("3"), length), Ok(3), "{length}");
        }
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

    #[test]
    fn encode_rejects_unsupported_transfer_syntax() {
        let source = native_rgb_object(1, vec![0u8; FRAME_LEN]);
        let result = encode_mpeg_pixel_data(&source, "1.2.840.10008.1.2.4.90");
        assert!(result.is_err(), "expected an error, got {result:?}");
    }

    /// What a build leaves out is refused by the name of the codec, and the feature that brings it.
    /// The codecs that it has know nothing of that text.
    #[test]
    fn a_build_names_the_feature_that_it_lacks() {
        let source = native_rgb_object(1, vec![0u8; FRAME_LEN]);
        for (uid, name, feature, built_in) in [
            (
                "1.2.840.10008.1.2.4.100",
                "MPEG-2",
                "video-codec",
                cfg!(feature = "video-codec"),
            ),
            (
                "1.2.840.10008.1.2.4.102.1",
                "H.264",
                "video-h264",
                cfg!(feature = "video-h264"),
            ),
            (
                "1.2.840.10008.1.2.4.107",
                "HEVC",
                "video-hevc",
                cfg!(feature = "video-hevc"),
            ),
        ] {
            let video = encapsulated_video_object(&source, uid, vec![0x55; 4000]);
            let options = crate::dicom_io::RenderPipelineOptions::default();
            let raw = crate::dicom_io::RenderOutputFormat::Raw;
            for message in [
                decode_mpeg_pixel_data(&video).unwrap_err(),
                crate::dicom_io::transcode_dcmnorm_object(&video, "1.2.840.10008.1.2.1")
                    .unwrap_err()
                    .to_string(),
                crate::dicom_io::render_dicom_frame(&video, raw, &options)
                    .unwrap_err()
                    .to_string(),
            ] {
                let told = message.contains(&format!("`{feature}` feature"));
                assert_eq!(told, !built_in, "{uid}: {message}");
                assert!(message.contains(name) || built_in, "{uid}: {message}");
            }
            if let Some(message) = super::refuse_read_only(uid) {
                assert!(message.contains("does not write"), "{message}");
                assert_eq!(message.contains("dcmnorm reads"), built_in, "{message}");
            }
            let support = crate::dicom_io::list_transfer_syntax_support();
            let entry = support.iter().find(|e| e.uid == uid).unwrap();
            assert_eq!(entry.can_decode_pixel_data, built_in, "{uid}");
            // It is no fault of the file.
            let report = crate::dicom_io::check_dicom_logic(&video);
            let unreadable = |f: &&crate::dicom_io::ConsistencyFinding| {
                f.rule_id == "pixel/video-stream-unreadable"
            };
            assert_eq!(report.findings.iter().any(|f| unreadable(&f)), built_in);
        }
    }

    /// The codec that writes is there or it isn't, whatever the machine has.
    #[test]
    fn video_is_written_only_with_its_feature() {
        let source = native_rgb_object(1, vec![0u8; FRAME_LEN]);
        for uid in ["1.2.840.10008.1.2.4.100", "1.2.840.10008.1.2.4.102"] {
            let built_in = cfg!(feature = "video-codec");
            assert_eq!(super::can_encode_video(uid), built_in, "{uid}");
            let written = encode_mpeg_pixel_data(&source, uid);
            assert_eq!(written.is_ok(), built_in, "{uid}");
            if let Err(message) = written {
                assert!(message.contains("`video-codec` feature"), "{message}");
            }
        }
        for uid in ["1.2.840.10008.1.2.4.90", "1.2.840.10008.1.2.4.107"] {
            assert!(!super::can_encode_video(uid), "{uid}");
        }
    }
}
