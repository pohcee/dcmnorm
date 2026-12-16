//! HEVC (ISO/IEC 23008-2, H.265) decoding.

mod decode;
mod index;
mod segment;

pub(crate) use index::{index, StreamState};
#[doc(hidden)]
pub use segment::decoded_pictures;
pub(crate) use segment::SegmentDecoder;

use std::borrow::Cow;

use crate::{Limits, VideoError};
use decode::{parse_annex_b, DecodeError, Decoder, Picture, PixelData};

/// The samples of a frame: Y, Cb, Cr.
#[doc(hidden)]
pub type Planes<'a> = [&'a [u8]; 3];

/// Decodes a bare stream from its start and gives `sink` the planes (Y, Cb, Cr) of every frame in
/// display order, each without padding; when a component has more than 8 bits, the samples of all
/// three take two bytes, little-endian. The first error ends it.
///
/// Only to check the others against, in `examples/hevc_planes.rs` and the tests: unlike an index, it
/// takes streams whose format changes, and it finds the pictures and their order by itself.
#[doc(hidden)]
pub fn decode_stream(
    stream: &[u8],
    limits: &Limits,
    sink: &mut dyn FnMut(Planes) -> Result<(), VideoError>,
) -> Result<(), VideoError> {
    let mut decoder = Decoder::new(*limits);
    let mut show = |decoder: &mut Decoder| {
        while let Some(Picture {
            y, u, v, damage, ..
        }) = decoder.next_output()
        {
            if let Some(reason) = damage {
                return Err(VideoError::Damaged {
                    frame: None,
                    reason,
                });
            }
            let [y, u, v] = [&y, &u, &v].map(bytes);
            sink([&y, &u, &v])?;
        }
        Ok(())
    };
    for nal in &parse_annex_b(stream) {
        decoder.decode_nal(nal).map_err(video_error)?;
        show(&mut decoder)?;
    }
    decoder.finish().map_err(video_error)?;
    show(&mut decoder)
}

fn bytes(plane: &PixelData) -> Cow<'_, [u8]> {
    match plane {
        PixelData::U8(samples) => samples.into(),
        PixelData::U16(samples) => samples.iter().flat_map(|s| s.to_le_bytes()).collect(),
    }
}

fn video_error(error: DecodeError) -> VideoError {
    match error {
        DecodeError::Unsupported(what) => VideoError::Unsupported(format!("HEVC {what}")),
        DecodeError::TooLarge { width, height } => VideoError::TooLarge { width, height },
        other => VideoError::Damaged {
            frame: None,
            reason: other.to_string(),
        },
    }
}
