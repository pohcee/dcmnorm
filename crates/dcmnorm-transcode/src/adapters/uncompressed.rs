//! Support for encapsulated uncompressed via pixel data adapter.

use dcmnorm_core::{
    ops::{AttributeAction, AttributeOp},
    PrimitiveValue, Tag,
};
use dcmnorm_encoding::{
    adapters::{
        decode_error, encode_error, DecodeResult, EncodeOptions, EncodeResult, PixelDataObject,
        PixelDataReader, PixelDataWriter,
    },
    snafu::OptionExt,
};

use crate::one_bit;

/// Adapter for [Encapsulated Uncompressed Explicit VR Little Endian][1]
/// [1]: https://dicom.nema.org/medical/dicom/2023c/output/chtml/part05/sect_A.4.11.html
#[derive(Debug, Copy, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct UncompressedAdapter;

/// The bytes of one frame, without the one byte that pads a frame of odd length to a fragment.
fn without_padding<'a>(src: &dyn PixelDataObject, frame: &'a [u8]) -> &'a [u8] {
    let length = || {
        usize::from(src.rows()?)
            .checked_mul(usize::from(src.cols()?))?
            .checked_mul(usize::from(src.samples_per_pixel()?))?
            .checked_mul(usize::from(src.bits_allocated()?))
            .map(|bits| bits.div_ceil(8))
    };
    match length() {
        Some(length) if length % 2 == 1 && frame.len() == length + 1 => &frame[..length],
        _ => frame,
    }
}

impl PixelDataReader for UncompressedAdapter {
    fn decode(&self, src: &dyn PixelDataObject, dst: &mut Vec<u8>) -> DecodeResult<()> {
        // just flatten all fragments into the output vector
        let pixeldata = src
            .raw_pixel_data()
            .context(decode_error::MissingAttributeSnafu { name: "Pixel Data" })?;

        // A fragment is a whole frame (PS3.5 A.4.11), so that is what may be padded.
        for fragment in pixeldata.fragments {
            dst.extend_from_slice(without_padding(src, &fragment));
        }

        Ok(())
    }

    fn decode_frame(
        &self,
        src: &dyn PixelDataObject,
        frame: u32,
        dst: &mut Vec<u8>,
    ) -> DecodeResult<()> {
        // `fragment()` is zero-copy (`Cow::Borrowed`) - unlike `raw_pixel_data()`, which clones
        // every fragment just to let a per-frame caller index into one of them. That matters
        // here: this is called once per frame for a multi-frame series (see
        // `decode_pixel_data_parallel_frames` in dcmnorm's own `io.rs`), so going through
        // `raw_pixel_data()` would clone the *entire* pixel buffer on every single frame call -
        // O(frames^2) total bytes copied for an N-frame series where O(N) would do.
        let fragment = src
            .fragment(frame as usize)
            .context(decode_error::FrameRangeOutOfBoundsSnafu)?;

        dst.extend_from_slice(without_padding(src, &fragment));

        Ok(())
    }
}

impl PixelDataWriter for UncompressedAdapter {
    fn encode_frame(
        &self,
        src: &dyn PixelDataObject,
        frame: u32,
        _options: EncodeOptions,
        dst: &mut Vec<u8>,
    ) -> EncodeResult<Vec<AttributeOp>> {
        let cols = src
            .cols()
            .context(encode_error::MissingAttributeSnafu { name: "Columns" })?;
        let rows = src
            .rows()
            .context(encode_error::MissingAttributeSnafu { name: "Rows" })?;
        let samples_per_pixel =
            src.samples_per_pixel()
                .context(encode_error::MissingAttributeSnafu {
                    name: "SamplesPerPixel",
                })?;
        let bits_allocated = src
            .bits_allocated()
            .context(encode_error::MissingAttributeSnafu {
                name: "BitsAllocated",
            })?;

        let bytes_per_sample = (bits_allocated / 8) as usize;
        let frame_size =
            cols as usize * rows as usize * samples_per_pixel as usize * bytes_per_sample;

        // identify frame data using the frame index. Zero-copy - see decode_frame's doc comment
        // above for why this matters (called once per frame for a multi-frame series).
        let pixeldata_uncompressed = src
            .fragment(0)
            .context(encode_error::MissingAttributeSnafu { name: "Pixel Data" })?;

        let one_bit_frame;
        let frame_data = if bits_allocated == 1 {
            let pixels = cols as usize * rows as usize * samples_per_pixel as usize;
            one_bit_frame =
                one_bit::frame(&pixeldata_uncompressed, pixels * frame as usize, pixels)
                    .whatever_context("Frame index out of bounds")?;
            one_bit_frame.as_slice()
        } else {
            pixeldata_uncompressed
                .get(frame_size * frame as usize..frame_size * (frame as usize + 1))
                .whatever_context("Frame index out of bounds")?
        };

        // Copy the data to the output
        dst.extend_from_slice(frame_data);

        // provide attribute changes
        Ok(vec![
            // Encapsulated Pixel Data Value Total Length
            AttributeOp::new(
                Tag(0x7FE0, 0x0003),
                AttributeAction::Set(PrimitiveValue::from(frame_data.len() as u64)),
            ),
        ])
    }
}
