//! Native video support for dcmnorm: frames, colour conversion and (in later
//! stages) the codecs. DICOM-free, no C, no unsafe.

#![forbid(unsafe_code)]

mod bits;
mod color;
pub mod container;
mod frame;
mod mpeg2;
mod segment;

pub use color::{from_grey8, from_rgb8, to_grey8, to_rgb8};
pub use frame::{ChromaFormat, ColorInfo, Frame, FrameStatus, Matrix, Plane, Rational, Samples};

pub use segment::{AccessUnit, Segment};

use thiserror::Error;

/// The video codecs dcmnorm handles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum VideoCodec {
    Mpeg2,
    H264,
    Hevc,
}

/// Why a video operation failed.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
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
    /// The frame size is beyond what is accepted.
    #[error("video frames of {width}x{height} are too large")]
    TooLarge { width: u32, height: u32 },
    /// The caller passed something unusable (zero size, wrong buffer length).
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

/// The largest frame `index` accepts, checked before anything sized by the frame is allocated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_width: u32,
    pub max_height: u32,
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
