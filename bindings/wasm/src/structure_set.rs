//! `readStructureSet` and `writeStructureSet`: RT Structure Sets as a description and one list of points.
//!
//! Every error is a JS `Error` with a `code`: `DV_RTSTRUCT_CLASS` (another kind of object),
//! `DV_RTSTRUCT_IO` (the source's `read` failed), `DV_RTSTRUCT_INVALID` (can't be read or written).

use dcmnorm::dicom_io::{build_structure_set, read_structure_set};
use js_sys::{Float64Array, Object, Uint32Array};
use wasm_bindgen::prelude::*;

use crate::dataset::JsDatasetSource;
use crate::frames::set;
use crate::objects::{
    build_env, file_of, json_of, json_to_js, read_points, sources_of, PointCodes,
};
use crate::segmentation::JsSourceHeaders;

#[wasm_bindgen(typescript_custom_section)]
const STRUCTURE_SET_TS_TYPES: &'static str = r##"
export type ContourType = 'POINT' | 'OPEN_PLANAR' | 'OPEN_NONPLANAR' | 'CLOSED_PLANAR' | 'CLOSEDPLANAR_XOR';

/** A region of interest, in the words of `SegmentationSegment`. */
export type StructureSetRoi = Omit<SegmentationSegment, 'frames'> & {
  /** RT ROI Interpreted Type, such as ORGAN, PTV or EXTERNAL. */
  interpretedType: string | null;
  /** In cubic centimetres. */
  volume: number | null;
  frameOfReferenceUid: string | null;
  /** How many it has. */
  contours: number;
};

/** What `dcmnorm --seg-info` prints of a structure set: see "Structure sets" in docs/cli.md. */
export interface StructureSetDescription {
  sopClassUid: string; sopInstanceUid: string | null; seriesInstanceUid: string | null; studyInstanceUid: string | null;
  transferSyntaxUid: string; frameOfReferenceUid: string | null; patientId: string | null;
  /** Structure Set Label, Name and Description, and who drew it. */
  contentLabel: string | null; structureSetName: string | null; contentDescription: string | null; contentCreator: string | null;
  contentDate: string | null; contentTime: string | null; seriesDescription: string | null; manufacturer: string | null;
  approvalStatus: string | null;
  rois: StructureSetRoi[];
  references: { sopClassUid: string | null; sopInstanceUid: string; seriesInstanceUid: string | null }[];
  /** One entry per contour in each list: the number of its region, its type, and the image that it was drawn on, -1 for none. */
  contours: { roi: number[]; type: (ContourType | string | null)[]; source: number[]; sourceFrame: number[] };
  warnings: string[];
}

export interface StructureSet {
  description: StructureSetDescription;
  /** x, y and z of every point in the patient (millimetres), contour after contour. */
  points: Float64Array;
  /** Where each contour begins, counted in points, and where the last one ends. */
  offsets: Uint32Array;
}

/** What `writeStructureSet` writes, in the words of `StructureSetDescription`: one that was read can be written again. */
export interface StructureSetSpec extends Omit<NewObjectSpec, 'contentLabel'> {
  /** Up to 16 characters. */
  contentLabel?: string | null; structureSetName?: string | null;
  /** Default: that of the first source image. */
  frameOfReferenceUid?: string | null;
  rois: (Pick<StructureSetRoi, 'number'> & { label: string } & Partial<Omit<StructureSetRoi, 'number' | 'label' | 'contours'>>)[];
  /** Default: the source images, in their order. */
  references?: { sopClassUid?: string | null; sopInstanceUid: string; seriesInstanceUid?: string | null }[] | null;
  /** `type`: CLOSED_PLANAR by default. Without `source` each contour is given the source image that it lies on. */
  contours: { roi: number[]; type?: (ContourType | null)[] | null; source?: number[] | null; sourceFrame?: number[] | null };
}
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "StructureSet")]
    pub type JsStructureSet;

    #[wasm_bindgen(typescript_type = "StructureSetSpec | string")]
    pub type JsStructureSetSpec;
}

const CODES: PointCodes = PointCodes {
    class: "DV_RTSTRUCT_CLASS",
    io: "DV_RTSTRUCT_IO",
    invalid: "DV_RTSTRUCT_INVALID",
};

/// Reads an RT Structure Set (1.2.840.10008.5.1.4.1.1.481.3) from `source`: a `Uint8Array`, an
/// `ArrayBuffer` or a random-access `{ size, read(offset, length) }`. What is wrong with parts of it is in
/// the description's `warnings`.
#[wasm_bindgen(js_name = readStructureSet)]
pub fn read_structure_set_js(source: JsDatasetSource) -> Result<JsStructureSet, JsValue> {
    let read = read_points(&source.into(), &CODES, read_structure_set)?;
    let out = Object::new();
    set(
        &out,
        "description",
        json_to_js(&read.description, CODES.invalid)?,
    );
    set(&out, "points", Float64Array::from(read.points.as_slice()));
    set(&out, "offsets", Uint32Array::from(read.offsets.as_slice()));
    Ok(out.unchecked_into())
}

/// Writes an RT Structure Set and returns the file. `spec` says what it is in the words of the
/// description that `readStructureSet` gives; `sources` are the headers of the images that it is about, for
/// the patient, the study and the Frame of Reference; `points` and `offsets` are the contours as
/// `readStructureSet` gives them.
#[wasm_bindgen(js_name = writeStructureSet)]
pub fn write_structure_set_js(
    spec: JsStructureSetSpec,
    sources: JsSourceHeaders,
    points: &[f64],
    offsets: &[u32],
) -> Result<Vec<u8>, JsValue> {
    let spec = json_of(&spec.into(), "spec", CODES.invalid)?;
    let sources = sources_of(&sources.into(), CODES.invalid)?;
    let object = build_structure_set(&spec, &sources, &build_env(), points, offsets)
        .map_err(|error| CODES.error(&error))?;
    file_of(object, CODES.invalid)
}
