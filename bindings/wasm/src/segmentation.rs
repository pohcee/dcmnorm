//! `readSegmentation`: a DICOM segmentation (SEG or label map) described from its header, and its
//! frames one at a time from the bytes that the page reads for them. `writeSegmentation`: a new one.
//!
//! Every error is a JS `Error` with the library's message and a `code`: `DV_SEG_CLASS` (another kind
//! of object), `DV_SEG_IO` (the source's `read` failed; `cause` is what it threw), `DV_SEG_INVALID`
//! (can't be read), `DV_SEG_FRAME` (no such frame, or its bytes can't be decoded).

use std::io::ErrorKind;

use dcmnorm::dicom_io::{
    build_segmentation, read_segmentation, segmentation_frame_length, ReadError, Segmentation,
    SegmentationError,
};
use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::dataset::{Failure, JsDatasetSource, SourceInput};
use crate::frames::{coded, message_of, number_from_0};
use crate::objects::{build_env, file_of, json_of, sources_of, FrameSource};

#[wasm_bindgen(typescript_custom_section)]
const SEGMENTATION_TS_TYPES: &'static str = r##"
/** A code: null where the file has none. */
export interface SegmentationCode { codeValue: string | null; codingSchemeDesignator: string | null; codeMeaning: string | null }

export interface SegmentationSegment {
  number: number; label: string | null; description: string | null;
  category: SegmentationCode | null; type: SegmentationCode | null; anatomicRegion: SegmentationCode | null;
  /** Of the property type: right, left, both or one of them. */
  laterality: 'R' | 'L' | 'B' | 'U' | null;
  algorithmType: string | null; algorithmName: string | null; algorithmVersion: string | null;
  algorithmFamily: SegmentationCode | null;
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

/** A data set in standard DICOM JSON, or with keywords for keys and plain values. */
export type DicomJsonObject = Record<string, unknown>;

/** What a new object of any kind says of itself. Everything but the two UIDs has a default. */
export interface NewObjectSpec {
  sopInstanceUid: string; seriesInstanceUid: string;
  /** Default: that of the first source image. */
  studyInstanceUid?: string | null;
  seriesNumber?: number | null; seriesDescription?: string | null; instanceNumber?: number | null;
  /** A code string: upper case, up to 16 characters. */
  contentLabel?: string | null; contentDescription?: string | null; contentCreator?: string | null;
  /** YYYYMMDD and HHMMSS; default: now, in UTC. */
  contentDate?: string | null; contentTime?: string | null;
  manufacturer?: string | null; manufacturerModelName?: string | null; deviceSerialNumber?: string | null; softwareVersions?: string | null;
  /** Default: those of the first source image. */
  patient?: { patientName?: string; patientId?: string; patientBirthDate?: string; patientSex?: string } | null;
  study?: { studyDate?: string; studyTime?: string; accessionNumber?: string; referringPhysicianName?: string; studyId?: string; studyDescription?: string } | null;
  /** More attributes of the data set, in standard DICOM JSON. They can't replace what the object is made of. */
  attributes?: Record<string, { vr: string; Value?: unknown[]; InlineBinary?: string }> | null;
}

/** A segment to write: `number` and `label`, and of the rest what is known. Default type: Tissue. */
export type SegmentationSegmentSpec = Pick<SegmentationSegment, 'number'> & { label: string } & Partial<Omit<SegmentationSegment, 'number' | 'label' | 'frames'>>;

/**
 * What `writeSegmentation` writes, in the words of `SegmentationDescription`: a description that was read
 * can be written again. See "Write a segmentation" in docs/cli.md.
 */
export interface SegmentationSpec extends NewObjectSpec {
  type: 'binary' | 'fractional' | 'labelmap';
  layout: 'planes' | 'image' | 'slide';
  /** Default: those of the first source image. */
  rows?: number | null; columns?: number | null;
  /** In a label map: 2 for segment numbers over 255. Default 1. */
  bytesPerPixel?: 1 | 2 | null;
  /** In a fractional one. Default PROBABILITY and 255. */
  fractionalType?: string | null; maxFractionalValue?: number | null;
  /** Numbered 1, 2, 3 except in a label map, where 0 is the background. */
  segments: SegmentationSegmentSpec[];
  /** Where frames lie. A plane with `source` (a number of `references`) takes what it doesn't say from that image. */
  planes: { source?: number | null; sourceFrame?: number | null; position?: number[] | null; orientation?: number[] | null; zOffset?: number | null }[];
  /** Default: the source images, in their order. */
  references?: { sopClassUid?: string | null; sopInstanceUid: string; seriesInstanceUid?: string | null }[] | null;
  /** One entry per frame in each list. `segment` not in a label map; `column` and `row` on a slide only. */
  frames: {
    segment?: number[] | null; plane: number[]; column?: number[] | null; row?: number[] | null;
    source?: number[] | null; sourceFrame?: number[] | null;
  };
  frameOfReferenceUid?: string | null;
  pixelSpacing?: number[] | null; sliceThickness?: number | null; spacingBetweenSlices?: number | null;
  totalPixelMatrix?: { columns?: number; rows?: number; origin?: number[] | null; orientation?: number[] | null } | null;
  /** Whether each frame's pixels are those of its source image. Default: found out from the sources. */
  spatialLocationsPreserved?: boolean | null;
}
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "SegmentationDescription")]
    pub type JsSegmentationDescription;

    #[wasm_bindgen(typescript_type = "[offset: number, length: number] | null")]
    pub type JsFrameRange;

    #[wasm_bindgen(typescript_type = "SegmentationSpec | string")]
    pub type JsSegmentationSpec;

    #[wasm_bindgen(typescript_type = "(DicomJsonObject | string)[] | null | undefined")]
    pub type JsSourceHeaders;

    #[wasm_bindgen(typescript_type = "Uint8Array | ((frame: number) => Uint8Array)")]
    pub type JsFrameData;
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
    pub fn frame_range(&self, frame: f64) -> Result<JsFrameRange, JsValue> {
        let frame = number_from_0(frame, "frame", "DV_SEG_FRAME")?;
        let range = self
            .segmentation
            .frame_range(frame)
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
    pub fn decode_frame(&self, frame: f64, bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
        let frame = number_from_0(frame, "frame", "DV_SEG_FRAME")?;
        self.segmentation
            .decode_frame(frame, bytes)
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

/// Writes a segmentation (SEG or label map) and returns the file. `spec` says what it is in the words of
/// `describe()`; `sources` are the headers of the images that it is of, for the patient, the study and
/// the geometry. `data` is the pixels as `decodeFrame` gives them, one frame after the other, or a
/// function that gives those of one frame. A wrong `spec` or `sources` is `DV_SEG_INVALID`, wrong
/// pixels are `DV_SEG_FRAME`.
#[wasm_bindgen(js_name = writeSegmentation)]
pub fn write_segmentation_js(
    spec: JsSegmentationSpec,
    sources: JsSourceHeaders,
    data: JsFrameData,
) -> Result<Vec<u8>, JsValue> {
    const CODE: &str = "DV_SEG_INVALID";
    let spec = json_of(&spec.into(), "spec", CODE)?;
    let sources = sources_of(&sources.into(), CODE)?;
    let data: JsValue = data.into();
    let (data, length) = match data.dyn_into::<js_sys::Uint8Array>() {
        Ok(bytes) => {
            let length = segmentation_frame_length(&spec, bytes.length() as usize)
                .map_err(|error| segmentation_error(&error))?;
            (FrameSource::Whole(bytes), length)
        }
        Err(data) => match data.dyn_into() {
            Ok(function) => (FrameSource::Asked(function), 0),
            Err(_) => {
                return Err(coded(CODE, "data must be a Uint8Array or a function"));
            }
        },
    };
    let object = build_segmentation(&spec, &sources, &build_env(), |at| data.frame(at, length))
        .map_err(|error| segmentation_error(&error))?;
    file_of(object, CODE)
}
