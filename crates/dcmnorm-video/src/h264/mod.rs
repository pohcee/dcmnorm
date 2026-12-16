//! H.264 (ISO/IEC 14496-10).

mod buffer;
mod decode;
pub mod encode;
mod index;
mod segment;

#[doc(hidden)]
pub use index::index_with_all_states;
pub(crate) use index::{index, StreamState};
#[doc(hidden)]
pub use segment::decoded_pictures;
pub(crate) use segment::{joined, SegmentDecoder};

use std::borrow::Cow;

use crate::VideoError;
use decode::DecodeError;

/// The content of a NAL unit, or of a part of one, as it was before bytes were put in to keep start
/// codes out of it.
#[doc(hidden)] // only for dcmnorm
pub fn unescaped(unit: &[u8]) -> Cow<'_, [u8]> {
    decode::remove_emulation_prevention(unit)
}

fn video_error(error: DecodeError) -> VideoError {
    match error {
        DecodeError::Unsupported(what) => VideoError::Unsupported(format!("H.264 {what}")),
        other => VideoError::Damaged {
            frame: None,
            reason: other.to_string(),
        },
    }
}
