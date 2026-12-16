//! Native video support for dcmnorm: frames, colour conversion and the codecs
//! (MPEG-2 and H.264, each to decode and to encode, and HEVC to decode). DICOM-free, no C, no unsafe.

#![forbid(unsafe_code)]

mod bits;
mod color;
pub mod container;
mod cut;
mod frame;
#[cfg(feature = "video-h264")]
pub mod h264;
#[cfg(feature = "video-hevc")]
pub mod hevc;
#[cfg(feature = "video-h264")]
pub mod movie;
pub mod mpeg2;
#[cfg(any(feature = "video-h264", feature = "video-hevc"))]
mod nal;
mod segment;

pub use color::{from_grey8, from_rgb8, to_grey8, to_rgb8};
pub use cut::SegmentCut;
pub use frame::{ChromaFormat, ColorInfo, Frame, FrameStatus, Matrix, Plane, Rational, Samples};

pub use segment::{AccessUnit, Segment};

use std::ops::Range;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// The video codecs dcmnorm handles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[non_exhaustive]
pub enum VideoCodec {
    Mpeg2,
    H264,
    Hevc,
}

/// Why a video operation failed.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum VideoError {
    /// The stream uses a tool or format this crate does not implement; the text names it.
    #[error("unsupported video feature: {0}")]
    Unsupported(String),
    /// The stream is damaged, at `frame` when that is known.
    #[error(
        "damaged video data{}: {reason}",
        .frame.map(|f| format!(" at frame {f}")).unwrap_or_default()
    )]
    Damaged { frame: Option<u32>, reason: String },
    /// The data is not a video stream or container we recognise.
    #[error("not a video stream: {0}")]
    NotVideo(String),
    /// The stream is valid video of another codec than the one asked for (MPEG-1 for MPEG-2, a
    /// program stream of another video type, a track that mixes codecs); the text says what.
    #[error("not the expected video codec: {0}")]
    WrongCodec(String),
    /// The frame size is beyond what is accepted.
    #[error("video frames of {width}x{height} are too large")]
    TooLarge { width: u32, height: u32 },
    /// The keyframe that a segment starts with promises that nothing behind it depends on what came
    /// before, and that is not so. Only a [`SegmentCut`] says this, see [`SegmentCut::behind`].
    #[error("the segment depends on the ones before it")]
    NeedsEarlier,
    /// The caller passed something unusable (zero size, wrong buffer length).
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

/// The largest frame `index` accepts, checked before anything sized by the frame is allocated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct Limits {
    pub max_width: u32,
    pub max_height: u32,
}

impl Limits {
    /// Frames of up to `max_width` x `max_height`, and the defaults for everything else.
    #[allow(clippy::needless_update)] // There is nothing else yet.
    pub fn with_max_size(max_width: u32, max_height: u32) -> Self {
        Limits {
            max_width,
            max_height,
            ..Limits::default()
        }
    }
}

impl Limits {
    /// Checks the size of the frames, and that at which their pictures are decoded.
    fn check(&self, shown: (u32, u32), coded: Option<(u32, u32)>) -> Result<(), VideoError> {
        let within = |(width, height), [max_width, max_height]: [u32; 2]| {
            if width > max_width || height > max_height {
                return Err(VideoError::TooLarge { width, height });
            }
            Ok(())
        };
        let max = [self.max_width, self.max_height];
        within(shown, max)?;
        // It is rounded up to 16 or, for fields, 32.
        let round = |max: u32| max.checked_next_multiple_of(32).unwrap_or(u32::MAX - 31);
        coded.map_or(Ok(()), |coded| within(coded, max.map(round)))
    }
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_width: 8192,
            max_height: 8192,
        }
    }
}

/// Everything known about a stream without decoding any pixels.
///
/// The decoder allocates what the sizes in it say. Where they may not be those that [`index`] found,
/// use a [`SegmentCut`], which is checked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoIndex {
    pub codec: VideoCodec,
    pub width: u32,
    pub height: u32,
    pub frame_rate: Option<Rational>,
    /// Of the first frame. In H.264 they may change later, and each `Frame` has its own.
    pub color: ColorInfo,
    pub interlaced: bool,
    /// Bits per sample.
    pub bit_depth: u8,
    pub chroma: ChromaFormat,
    /// One per frame, in decode order.
    pub units: Vec<AccessUnit>,
    pub segments: Vec<Segment>,
    headers: Headers,
}

/// What the decoder of each codec has to know of the stream before a unit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
enum Headers {
    Mpeg2(mpeg2::StreamHeaders),
    #[cfg(feature = "video-h264")]
    H264(h264::StreamState),
    #[cfg(feature = "video-hevc")]
    Hevc(hevc::StreamState),
}

impl VideoIndex {
    /// How many frames the stream holds (two fields of one frame count once).
    pub fn frame_count(&self) -> u32 {
        self.units.len() as u32
    }

    /// How many pictures at the start of the stream are no frames, because they are predicted from
    /// what came before it: the leading (RASL) pictures of an HEVC stream that starts at a CRA or
    /// BLA picture. Whoever counted the pictures of the file may have counted them.
    pub fn leading_pictures_left_out(&self) -> u32 {
        match &self.headers {
            #[cfg(feature = "video-hevc")]
            Headers::Hevc(state) => state.left_out,
            _ => 0,
        }
    }

    /// Whether something behind the last slice of an HEVC stream, which looks like a damaged NAL
    /// unit, was taken for stray bytes. It may have been a last picture.
    ///
    /// `false` doesn't mean that nothing is lost. A last picture whose start code, type or layer is
    /// damaged is gone without a sign. Only the number of frames shows it, so compare that with what
    /// the file says in any case.
    pub fn has_trailer(&self) -> bool {
        match &self.headers {
            #[cfg(feature = "video-hevc")]
            Headers::Hevc(state) => state.trailer,
            _ => false,
        }
    }

    /// The segment whose `frames` contain display frame `frame`.
    pub fn segment_of(&self, frame: u32) -> Option<usize> {
        let i = self.segments.partition_point(|s| s.frames.end <= frame);
        self.segments
            .get(i)
            .filter(|s| s.frames.contains(&frame))
            .map(|_| i)
    }
}

/// Lists every picture of a bare stream and splits it into segments that decode independently.
/// H.264 and HEVC are `Unsupported` without the Cargo features `video-h264` and `video-hevc`.
pub fn index(stream: &[u8], codec: VideoCodec, limits: &Limits) -> Result<VideoIndex, VideoError> {
    match codec {
        VideoCodec::Mpeg2 => mpeg2::index(stream, limits),
        #[cfg(feature = "video-h264")]
        VideoCodec::H264 => h264::index(stream, limits),
        #[cfg(not(feature = "video-h264"))]
        VideoCodec::H264 => Err(VideoError::Unsupported("H.264, in this build".into())),
        #[cfg(feature = "video-hevc")]
        VideoCodec::Hevc => hevc::index(stream, limits),
        #[cfg(not(feature = "video-hevc"))]
        VideoCodec::Hevc => Err(VideoError::Unsupported("HEVC, in this build".into())),
    }
}

/// Compiles the examples in the README, of which some need the feature.
#[cfg(all(doctest, feature = "video-h264"))]
#[doc = include_str!("../README.md")]
struct Readme;

/// How many bytes of decoded frames `decode_frames` may hold while it runs segments in parallel.
/// Segments that do not fit are decoded one at a time, each frame going to the sink as soon as it
/// is ready. 512 MiB holds about 160 frames of 1920x1080, so ordinary clips keep every core busy.
const PARALLEL_BYTES: u64 = 512 << 20;

/// Frames of `wanted` that belong to `segment`, in display order. Skips pictures none of them needs.
///
/// A frame whose data is damaged is still returned, marked `FrameStatus::Damaged`. A `wanted` that
/// reaches past the last frame is `InvalidInput`.
pub fn decode_segment(
    stream: &[u8],
    index: &VideoIndex,
    segment: usize,
    wanted: Range<u32>,
) -> Result<Vec<Frame>, VideoError> {
    if check_wanted(index, &wanted)? {
        return Ok(Vec::new());
    }
    segment_frames(stream, index, segment, &wanted)?
        .map(|item| item.map(|(_, frame)| frame))
        .collect()
}

/// How many pictures `decode_segment` decodes for these frames. Only for the tests.
#[doc(hidden)]
pub fn decoded_pictures(
    stream: &[u8],
    index: &VideoIndex,
    segment: usize,
    wanted: Range<u32>,
) -> Result<usize, VideoError> {
    match segment_frames(stream, index, segment, &wanted)? {
        SegmentFrames::Mpeg2(decoder) => decoder.count_pictures(),
        #[cfg(feature = "video-h264")]
        SegmentFrames::H264(_) => h264::decoded_pictures(stream, index, segment, wanted),
        #[cfg(feature = "video-hevc")]
        SegmentFrames::Hevc(_) => hevc::decoded_pictures(stream, index, segment, wanted),
    }
}

/// Frames of `wanted`, segments in parallel on native builds; calls `sink` in display order.
///
/// Damage is no error: such frames arrive marked, and the others are as good as `FrameStatus` says,
/// which does not cover frames that are missing: compare `VideoIndex::frame_count` with the number
/// that the file claims.
///
/// The first error, from the stream or from `sink`, ends the run; the frames before it have been
/// passed on by then. A caller with no use for damaged frames should end it at the first one,
/// because a small hostile file can hold thousands of huge, empty pictures.
///
/// The memory for decoded pictures stays bounded however long the video or its segments are. Next to
/// them there is only a small list entry for each picture of the segments in work.
pub fn decode_frames(
    stream: &[u8],
    index: &VideoIndex,
    wanted: Range<u32>,
    sink: &mut dyn FnMut(u32, Frame) -> Result<(), VideoError>,
) -> Result<(), VideoError> {
    decode_frames_within(stream, index, wanted, PARALLEL_BYTES, sink)
}

fn decode_frames_within(
    stream: &[u8],
    index: &VideoIndex,
    wanted: Range<u32>,
    budget: u64,
    sink: &mut dyn FnMut(u32, Frame) -> Result<(), VideoError>,
) -> Result<(), VideoError> {
    if check_wanted(index, &wanted)? {
        return Ok(());
    }
    let segment_of = |frame| {
        let segment = index.segment_of(frame);
        segment.ok_or_else(|| VideoError::InvalidInput(format!("no segment holds frame {frame}")))
    };
    let mut next = segment_of(wanted.start)?;
    let end = segment_of(wanted.end - 1)? + 1;
    while next < end {
        let batch = next..next + batch_len(index, next..end, &wanted, budget);
        let mut went_back = false;
        if batch.len() > 1 {
            for result in decode_batch(stream, index, batch.clone(), &wanted) {
                for (n, frame) in result.frames {
                    sink(n, frame)?;
                }
                result.end?;
                went_back |= result.went_back;
            }
        } else {
            let mut items = segment_frames(stream, index, next, &wanted)?;
            for item in &mut items {
                let (n, frame) = item?;
                sink(n, frame)?;
            }
            went_back = items.went_back();
        }
        next = batch.end;
        // Segments behind the same keyframe would most likely go back to it, too, each for itself.
        // With thousands of them that takes forever, so they are decoded in one go.
        if let Some((segment, behind)) = went_back.then(|| joined(index, next)).flatten() {
            for item in frames_of(stream, index, &segment, &wanted)? {
                let (n, frame) = item?;
                sink(n, frame)?;
            }
            next = behind;
        }
    }
    Ok(())
}

/// Segment `from` and those behind it as a single one, as far as they depend on the same keyframe
/// in front of them, and the number of the segment after those.
fn joined(index: &VideoIndex, from: usize) -> Option<(Segment, usize)> {
    match (&index.headers, from) {
        (Headers::Mpeg2(_), _) => None,
        #[cfg(feature = "video-h264")]
        (Headers::H264(_), from) => h264::joined(index, from),
        #[cfg(feature = "video-hevc")]
        (Headers::Hevc(_), _) => None,
    }
}

/// Whether `wanted` is empty; an error if it reaches past the last frame.
fn check_wanted(index: &VideoIndex, wanted: &Range<u32>) -> Result<bool, VideoError> {
    if !wanted.is_empty() && wanted.end > index.frame_count() {
        return Err(VideoError::InvalidInput(format!(
            "frames {} to {} of a video of {}",
            wanted.start,
            wanted.end - 1,
            index.frame_count()
        )));
    }
    Ok(wanted.is_empty())
}

/// The frames of a segment one by one, each with its number.
enum SegmentFrames<'a> {
    Mpeg2(Box<mpeg2::SegmentDecoder<'a>>),
    #[cfg(feature = "video-h264")]
    H264(Box<h264::SegmentDecoder<'a>>),
    #[cfg(feature = "video-hevc")]
    Hevc(Box<hevc::SegmentDecoder<'a>>),
}

impl SegmentFrames<'_> {
    /// Whether decoding had to start at an earlier keyframe than that of the segment.
    fn went_back(&self) -> bool {
        match self {
            SegmentFrames::Mpeg2(_) => false,
            #[cfg(feature = "video-h264")]
            SegmentFrames::H264(decoder) => decoder.went_back(),
            #[cfg(feature = "video-hevc")]
            SegmentFrames::Hevc(_) => false,
        }
    }
}

impl Iterator for SegmentFrames<'_> {
    type Item = Result<(u32, Frame), VideoError>;

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            SegmentFrames::Mpeg2(decoder) => decoder.next(),
            #[cfg(feature = "video-h264")]
            SegmentFrames::H264(decoder) => decoder.next(),
            #[cfg(feature = "video-hevc")]
            SegmentFrames::Hevc(decoder) => decoder.next(),
        }
    }
}

/// Decodes one segment frame by frame, each with its number.
fn segment_frames<'a>(
    stream: &'a [u8],
    index: &'a VideoIndex,
    segment: usize,
    wanted: &Range<u32>,
) -> Result<SegmentFrames<'a>, VideoError> {
    let segment = index
        .segments
        .get(segment)
        .ok_or_else(|| VideoError::InvalidInput(format!("there is no segment {segment}")))?;
    frames_of(stream, index, segment, wanted)
}

/// As [`segment_frames`], of a segment that the index need not list.
fn frames_of<'a>(
    stream: &'a [u8],
    index: &'a VideoIndex,
    segment: &Segment,
    wanted: &Range<u32>,
) -> Result<SegmentFrames<'a>, VideoError> {
    // `index` has seen to this, unless somebody changed it since.
    let depths = match index.codec {
        VideoCodec::Mpeg2 => 8..=8,
        _ => 8..=14,
    };
    if index.width == 0 || index.height == 0 || !depths.contains(&index.bit_depth) {
        let text = "frames of no size, or of a bit depth that there isn't";
        return Err(VideoError::InvalidInput(text.into()));
    }
    match index.codec {
        VideoCodec::Mpeg2 => {
            let decoder = mpeg2::SegmentDecoder::new(stream, index, segment, wanted)?;
            Ok(SegmentFrames::Mpeg2(Box::new(decoder)))
        }
        #[cfg(feature = "video-h264")]
        VideoCodec::H264 => {
            let decoder = h264::SegmentDecoder::new(stream, index, segment, wanted)?;
            Ok(SegmentFrames::H264(Box::new(decoder)))
        }
        #[cfg(not(feature = "video-h264"))]
        VideoCodec::H264 => Err(VideoError::Unsupported("H.264, in this build".into())),
        #[cfg(feature = "video-hevc")]
        VideoCodec::Hevc => {
            let decoder = hevc::SegmentDecoder::new(stream, index, segment, wanted)?;
            Ok(SegmentFrames::Hevc(Box::new(decoder)))
        }
        #[cfg(not(feature = "video-hevc"))]
        VideoCodec::Hevc => Err(VideoError::Unsupported("HEVC, in this build".into())),
    }
}

/// How many of `segments` (at least 1), from the first on, to decode at once.
fn batch_len(
    index: &VideoIndex,
    segments: Range<usize>,
    wanted: &Range<u32>,
    budget: u64,
) -> usize {
    #[cfg(not(target_arch = "wasm32"))]
    let threads = rayon::current_num_threads();
    #[cfg(target_arch = "wasm32")]
    let threads = 1;
    if threads == 1 {
        return 1;
    }
    let frame_bytes = frame_bytes(index);
    let mut held = 0u64;
    let fitting = index.segments[segments]
        .iter()
        .take(2 * threads)
        .take_while(|s| {
            let end = s.frames.end.min(wanted.end);
            let frames = end.saturating_sub(s.frames.start.max(wanted.start));
            held = held.saturating_add(u64::from(frames).saturating_mul(frame_bytes));
            held <= budget
        });
    fitting.count().max(1)
}

/// How many bytes the samples of one frame take.
fn frame_bytes(index: &VideoIndex) -> u64 {
    let (width, height) = (index.width as usize, index.height as usize);
    let samples = |(width, height)| width as u64 * height as u64;
    let chroma = index.chroma.chroma_size(width, height).map_or(0, samples);
    let sample_bytes = if index.bit_depth > 8 { 2 } else { 1 };
    (samples((width, height)) + 2 * chroma) * sample_bytes
}

struct SegmentResult {
    /// With their numbers, up to the segment's end or its first error.
    frames: Vec<(u32, Frame)>,
    end: Result<(), VideoError>,
    went_back: bool,
}

/// Decodes `segments` side by side. The frames before an error are kept, so that the caller passes
/// on the same frames as when it decodes one segment at a time.
fn decode_batch(
    stream: &[u8],
    index: &VideoIndex,
    segments: Range<usize>,
    wanted: &Range<u32>,
) -> Vec<SegmentResult> {
    #[cfg(not(target_arch = "wasm32"))]
    let segments = rayon::iter::IntoParallelIterator::into_par_iter(segments);
    #[cfg(not(target_arch = "wasm32"))]
    use rayon::iter::ParallelIterator;

    let decode = |segment| {
        let (mut frames, mut went_back) = (Vec::new(), false);
        let end = segment_frames(stream, index, segment, wanted).and_then(|mut items| {
            for item in &mut items {
                frames.push(item?);
            }
            went_back = items.went_back();
            Ok(())
        });
        SegmentResult {
            frames,
            end,
            went_back,
        }
    };
    segments.map(decode).collect()
}

// Not on wasm32, which has no Rayon and decodes one segment after another.
#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    /// 24 key frames, each a segment of its own. Made here, because the published crate comes
    /// without the test clips, and this test needs functions that `tests/` cannot see.
    fn key_frames() -> Vec<u8> {
        let config = mpeg2::Mpeg2Config {
            width: 352,
            height: 288,
            frame_rate: Rational { num: 25, den: 1 },
            quantiser: 8,
        };
        let one = |n: u32| {
            let grey: Vec<u8> = (0..352 * 288).map(|i| (i / 99 + 9 * n) as u8).collect();
            mpeg2::encode(&config, 1, &|_| from_grey8(&grey, 352, 288)).unwrap()
        };
        (0..24).flat_map(one).collect()
    }

    #[test]
    fn a_frame_takes_as_much_as_its_format_says() {
        let data = key_frames();
        let mut ix = index(&data, VideoCodec::Mpeg2, &Limits::default()).unwrap();
        (ix.width, ix.height) = (5, 3);
        for (chroma, bit_depth, bytes) in [
            (ChromaFormat::Grey, 8, 15),
            (ChromaFormat::Yuv420, 8, 15 + 2 * 6),
            (ChromaFormat::Yuv422, 10, 2 * (15 + 2 * 9)),
        ] {
            (ix.chroma, ix.bit_depth) = (chroma, bit_depth);
            assert_eq!(frame_bytes(&ix), bytes);
        }
    }

    #[test]
    fn the_budget_changes_the_batches_but_not_the_frames() {
        let data = key_frames();
        let ix = index(&data, VideoCodec::Mpeg2, &Limits::default()).unwrap();
        assert_eq!(ix.segments.len(), 24);
        let frame = 352 * 288 * 3 / 2;
        let pool = rayon::ThreadPoolBuilder::new().num_threads(4);
        pool.build().unwrap().install(|| {
            let run = |budget| {
                let mut out = Vec::new();
                decode_frames_within(&data, &ix, 2..24, budget, &mut |n, f| {
                    out.push((n, f));
                    Ok(())
                })
                .unwrap();
                out
            };
            let streamed = run(0);
            assert_eq!(streamed.len(), 22);
            for (budget, batch) in [(0, 1), (frame, 1), (3 * frame, 3), (u64::MAX, 8)] {
                assert_eq!(batch_len(&ix, 2..24, &(2..24), budget), batch);
                assert!(run(budget) == streamed, "budget {budget}");
            }
        });
    }

    #[test]
    fn a_batch_counts_the_chroma_of_odd_sizes() {
        let config = mpeg2::Mpeg2Config {
            width: 3,
            height: 3,
            frame_rate: Rational { num: 25, den: 1 },
            quantiser: 8,
        };
        let one = mpeg2::encode(&config, 1, &|_| from_grey8(&[99; 9], 3, 3)).unwrap();
        let ix = index(&one.repeat(4), VideoCodec::Mpeg2, &Limits::default()).unwrap();
        assert_eq!(ix.segments.len(), 4);
        let pool = rayon::ThreadPoolBuilder::new().num_threads(4);
        pool.build().unwrap().install(|| {
            // 9 samples of luma and twice 4 of chroma.
            for (budget, batch) in [(33, 1), (34, 2), (50, 2), (51, 3)] {
                assert_eq!(batch_len(&ix, 0..4, &(0..4), budget), batch, "{budget}");
            }
        });
    }
}
