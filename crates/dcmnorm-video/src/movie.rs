//! Movie files made of frames that the caller draws.

pub use crate::container::write::MovieFormat;

use crate::h264::encode::{H264Config, H264Encoder, Level, DEFAULT_QUANTISER};
use crate::{from_grey8, from_rgb8, Rational, VideoError};

/// Writes an H.264 movie, one frame at a time.
///
/// It keeps the encoded video and the frames it is working on: up to a second of them for each
/// thread, less if they are large, and only one where there is a single thread, as in WebAssembly.
pub struct MovieWriter {
    encoder: H264Encoder,
    width: usize,
    height: usize,
    format: MovieFormat,
}

impl MovieWriter {
    /// For frames of `width` x `height`. An odd size is padded to an even one by repeating the last
    /// column or row. For the frame rate see `Rational::frame_rate`.
    pub fn new(
        width: u32,
        height: u32,
        frame_rate: Rational,
        format: MovieFormat,
    ) -> Result<Self, VideoError> {
        let encoder = H264Encoder::new(&H264Config {
            width,
            height,
            frame_rate,
            quantiser: DEFAULT_QUANTISER,
            highest_level: Level::L6_2,
        })?;
        Ok(MovieWriter {
            encoder,
            width: width as usize,
            height: height as usize,
            format,
        })
    }

    /// Adds a frame: interleaved 8-bit RGB, row by row without padding.
    pub fn add_rgb(&mut self, rgb: &[u8]) -> Result<(), VideoError> {
        self.encoder.add(&from_rgb8(rgb, self.width, self.height)?)
    }

    /// Adds a frame of 8-bit grey.
    pub fn add_grey(&mut self, grey: &[u8]) -> Result<(), VideoError> {
        self.encoder
            .add(&from_grey8(grey, self.width, self.height)?)
    }

    /// The file. An error if no frame was added.
    pub fn finish(self) -> Result<Vec<u8>, VideoError> {
        Ok(self.encoder.finish()?.to_movie(self.format))
    }
}
