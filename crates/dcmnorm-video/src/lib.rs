//! Native video support for dcmnorm: frames, colour conversion and the codecs
//! (MPEG-2 so far). DICOM-free, no C, no unsafe.

#![forbid(unsafe_code)]

mod bits;
mod color;
pub mod container;
mod frame;
pub mod mpeg2;
mod segment;

pub use color::{from_grey8, from_rgb8, to_grey8, to_rgb8};
pub use frame::{ChromaFormat, ColorInfo, Frame, FrameStatus, Matrix, Plane, Rational, Samples};

pub use segment::{AccessUnit, Segment};

use std::ops::Range;

use thiserror::Error;

/// The video codecs dcmnorm handles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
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

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_width: 8192,
            max_height: 8192,
        }
    }
}

/// Everything known about a stream without decoding any pixels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoIndex {
    pub codec: VideoCodec,
    pub width: u32,
    pub height: u32,
    pub frame_rate: Option<Rational>,
    pub color: ColorInfo,
    pub interlaced: bool,
    /// One per frame, in decode order.
    pub units: Vec<AccessUnit>,
    pub segments: Vec<Segment>,
    /// In stream order: where the headers that pictures depend on are.
    headers: Vec<mpeg2::HeadersInForce>,
}

impl VideoIndex {
    /// How many frames the stream holds (two fields of one frame count once).
    pub fn frame_count(&self) -> u32 {
        self.units.len() as u32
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
/// Only MPEG-2 is indexed so far; H.264 and HEVC are `Unsupported`.
pub fn index(stream: &[u8], codec: VideoCodec, limits: &Limits) -> Result<VideoIndex, VideoError> {
    match codec {
        VideoCodec::Mpeg2 => mpeg2::index(stream, limits),
        VideoCodec::H264 => Err(VideoError::Unsupported("H.264 indexing".into())),
        VideoCodec::Hevc => Err(VideoError::Unsupported("HEVC indexing".into())),
    }
}

/// Compiles the example in the README.
#[cfg(doctest)]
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
        if batch.len() > 1 {
            for (frames, result) in decode_batch(stream, index, batch.clone(), &wanted) {
                for (n, frame) in frames {
                    sink(n, frame)?;
                }
                result?;
            }
        } else {
            for item in segment_frames(stream, index, next, &wanted)? {
                let (n, frame) = item?;
                sink(n, frame)?;
            }
        }
        next = batch.end;
    }
    Ok(())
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

/// Decodes one segment frame by frame, each with its number.
fn segment_frames<'a>(
    stream: &'a [u8],
    index: &'a VideoIndex,
    segment: usize,
    wanted: &Range<u32>,
) -> Result<mpeg2::SegmentDecoder<'a>, VideoError> {
    let segment = index
        .segments
        .get(segment)
        .ok_or_else(|| VideoError::InvalidInput(format!("there is no segment {segment}")))?;
    match index.codec {
        VideoCodec::Mpeg2 => mpeg2::SegmentDecoder::new(stream, index, segment, wanted),
        VideoCodec::H264 => Err(VideoError::Unsupported("H.264 decoding".into())),
        VideoCodec::Hevc => Err(VideoError::Unsupported("HEVC decoding".into())),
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
    // Three planes of 4:2:0.
    let [width, height] = [index.width, index.height].map(u64::from);
    let frame_bytes = width * height + 2 * width.div_ceil(2) * height.div_ceil(2);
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

/// The numbered frames of a segment up to its end or its first error.
type SegmentResult = (Vec<(u32, Frame)>, Result<(), VideoError>);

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
        let mut frames = Vec::new();
        let result = segment_frames(stream, index, segment, wanted).and_then(|items| {
            for item in items {
                frames.push(item?);
            }
            Ok(())
        });
        (frames, result)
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
