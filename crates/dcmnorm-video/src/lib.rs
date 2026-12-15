//! Native video support for dcmnorm: frames, colour conversion and (in later
//! stages) the codecs. DICOM-free, no C, no unsafe.

#![forbid(unsafe_code)]

mod color;
pub mod container;
mod frame;

pub use color::{from_grey8, from_rgb8, to_grey8, to_rgb8};
pub use frame::{ChromaFormat, ColorInfo, Frame, FrameStatus, Matrix, Plane, Rational, Samples};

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
