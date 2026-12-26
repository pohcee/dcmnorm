//! `readSegmentation`: a DICOM segmentation (SEG or label map) described from its header, and its
//! frames one at a time from the bytes that the page reads for them.
//!
//! Every error is a JS `Error` with the library's message and a `code`: `DV_SEG_CLASS` (another kind
//! of object), `DV_SEG_IO` (the source's `read` failed; `cause` is what it threw), `DV_SEG_INVALID`
//! (can't be read), `DV_SEG_FRAME` (no such frame, or its bytes can't be decoded).

use std::io::ErrorKind;

use dcmnorm::dicom_io::{read_segmentation, ReadError, Segmentation, SegmentationError};
use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::dataset::{Failure, JsDatasetSource, SourceInput};
use crate::frames::{coded, message_of};

#[wasm_bindgen(typescript_custom_section)]
const SEGMENTATION_TS_TYPES: &'static str = r##"
/** A code: null where the file has none. */
export interface SegmentationCode { codeValue: string | null; codingSchemeDesignator: string | null; codeMeaning: string | null }

export interface SegmentationSegment {
  number: number; label: string | null; description: string | null;
  category: SegmentationCode | null; type: SegmentationCode | null; anatomicRegion: SegmentationCode | null;
  algorithmType: string | null; algorithmName: string | null; algorithmVersion: string | null;
  /** "#rrggbb", from the file's CIELab value or palette. */
  color: string | null;
  trackingId: string | null; trackingUid: string | null;
  /** How many frames it has; null in a label map, whose frames are of all segments. */
  frames: number | null;
}

/** What `dcmnorm --seg-info` prints: see "Describe a segmentation" in docs/cli.md. */
export interface SegmentationDescription {
  type: 'binary' | 'fractional' | 'labelmap';
  sopClassUid: string; sopInstanceUid: string | null; seriesInstanceUid: string | null; studyInstanceUid: string | null;
  frameOfReferenceUid: string | null; transferSyntaxUid: string; patientId: string | null;
  contentLabel: string | null; contentDescription: string | null; contentCreator: string | null;
  contentDate: string | null; contentTime: string | null; seriesDescription: string | null; manufacturer: string | null;
  rows: number; columns: number; numberOfFrames: number;
  /** Of a decoded frame: 2 (little-endian) in a label map of 16 bits, else 1. */
  bytesPerPixel: 1 | 2;
  fractionalType: string | null; maxFractionalValue: number | null; background: number | null;
  segmentsOverlap: string | null;
  segments: SegmentationSegment[];
  /** Slices in the patient, frames of an image, or tiles of a slide; null: see problem. */
  layout: 'planes' | 'image' | 'slide' | null;
  problem: string | null;
  /** Millimetres between rows, and between columns. */
  pixelSpacing: [number, number] | null; sliceThickness: number | null; spacingBetweenSlices: number | null;
  totalPixelMatrix: { columns: number; rows: number; origin: [number, number] | null; orientation: number[] | null } | null;
  /** By layout: planes, image, slide. */
  planes: ({ position: number[]; orientation: number[] } | { source: number; sourceFrame: number } | { zOffset: number | null })[];
  references: { sopClassUid: string | null; sopInstanceUid: string; seriesInstanceUid: string | null }[];
  /** One entry per frame in each list: -1 is none, and all count from 0 except segment, which is a segment's number. */
  frames: {
    segment: number[]; plane: number[]; column: number[] | null; row: number[] | null;
    source: number[]; sourceFrame: number[];
  };
  warnings: string[];
}
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "SegmentationDescription")]
    pub type JsSegmentationDescription;

    #[wasm_bindgen(typescript_type = "[offset: number, length: number] | null")]
    pub type JsFrameRange;
}

fn segmentation_error(error: &SegmentationError) -> JsValue {
    let code = match error {
        SegmentationError::NotASegmentation(_) => "DV_SEG_CLASS",
        SegmentationError::NoSuchFrame { .. } | SegmentationError::Frame { .. } => "DV_SEG_FRAME",
        SegmentationError::Read(ReadError::Io { source, .. })
            if !matches!(
                source.kind(),
                ErrorKind::UnexpectedEof | ErrorKind::InvalidData
            ) =>
        {
            "DV_SEG_IO"
        }
        _ => "DV_SEG_INVALID",
    };
    coded(code, &error.to_string())
}

/// A segmentation that `readSegmentation` read. It holds no pixels: read a frame's bytes yourself
/// (`frameRange`) and hand them to `decodeFrame`. `free()` it when done.
#[wasm_bindgen(js_name = Segmentation)]
pub struct JsSegmentation {
    segmentation: Segmentation,
}

#[wasm_bindgen(js_class = Segmentation)]
impl JsSegmentation {
    /// What the file says of itself, its segments and its frames. Made anew at every call.
    pub fn describe(&self) -> Result<JsSegmentationDescription, JsValue> {
        self.segmentation
            .to_json()
            .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
            .map(JsValue::unchecked_into)
            .map_err(|error| coded("DV_SEG_INVALID", &error.to_string()))
    }

    /// The `[offset, length]` of the source's bytes that frame `frame` (from 0) is decoded from. Two
    /// frames of one-bit pixels can share a byte. `null` when no bytes are needed, because the file is
    /// deflated as a whole and was read at once: then give `decodeFrame` an empty array.
    #[wasm_bindgen(js_name = frameRange)]
    pub fn frame_range(&self, frame: u32) -> Result<JsFrameRange, JsValue> {
        let range = self
            .segmentation
            .frame_range(frame as usize)
            .map_err(|error| segmentation_error(&error))?;
        let range = range.map_or(JsValue::NULL, |(offset, length)| {
            js_sys::Array::of2(&(offset as f64).into(), &(length as f64).into()).into()
        });
        Ok(range.unchecked_into())
    }

    /// The pixels of frame `frame`, row by row, from the bytes of its `frameRange`: 0 or 1 in a binary
    /// segmentation, 0 to `maxFractionalValue` in a fractional one, segment numbers in a label map
    /// (`bytesPerPixel` each).
    #[wasm_bindgen(js_name = decodeFrame)]
    pub fn decode_frame(&self, frame: u32, bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.segmentation
            .decode_frame(frame as usize, bytes)
            .map_err(|error| segmentation_error(&error))
    }
}

/// Reads a segmentation's header (SEG 1.2.840.10008.5.1.4.1.1.66.4 or label map .66.7) from `source`:
/// a `Uint8Array`, an `ArrayBuffer` or a random-access `{ size, read(offset, length) }`. The pixels
/// aren't read, except of a file that is deflated as a whole.
#[wasm_bindgen(js_name = readSegmentation)]
pub fn read_segmentation_js(source: JsDatasetSource) -> Result<JsSegmentation, JsValue> {
    let failure = Failure::default();
    let mut input = SourceInput::parse(&source.into(), &failure, "source")
        .map_err(|error| coded("DV_SEG_INVALID", &message_of(&error)))?;
    let result = read_segmentation(&mut *input.reader());
    if let Some(error) = failure.take_error(|message| coded("DV_SEG_IO", message)) {
        return Err(error);
    }
    let segmentation = result.map_err(|error| segmentation_error(&error))?;
    Ok(JsSegmentation { segmentation })
}
