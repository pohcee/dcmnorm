//! `readSurfaceSegmentation` and `writeSurfaceSegmentation`: segments as surfaces of triangles.
//!
//! Every error is a JS `Error` with a `code`: `DV_SURFACE_CLASS` (another kind of object),
//! `DV_SURFACE_IO` (the source's `read` failed), `DV_SURFACE_INVALID` (can't be read or written).

use dcmnorm::dicom_io::{build_surface_segmentation, read_surface_segmentation};
use js_sys::{Float32Array, Object, Uint32Array};
use wasm_bindgen::prelude::*;

use crate::dataset::JsDatasetSource;
use crate::frames::set;
use crate::objects::{
    build_env, file_of, json_of, json_to_js, read_points, sources_of, PointCodes,
};
use crate::segmentation::JsSourceHeaders;

#[wasm_bindgen(typescript_custom_section)]
const SURFACE_TS_TYPES: &'static str = r##"
/** One surface of a segment. */
export interface SegmentSurface {
  number: number;
  /** The number of its segment. */
  segment: number | null;
  comments: string | null;
  /** How many points and triangles it has, and the first of them in the lists of all. */
  points: number; firstPoint: number; triangles: number; firstTriangle: number;
  /** What the file says: whether it is closed, and whether it is a surface everywhere. */
  finiteVolume: 'YES' | 'NO' | 'UNKNOWN' | null; manifold: 'YES' | 'NO' | 'UNKNOWN' | null;
  /** In cubic centimetres, of the triangles; null when they aren't closed. */
  volume: number | null;
  color: string | null;
  /** 0 to 1. */
  opacity: number | null; presentation: 'SURFACE' | 'WIREFRAME' | 'POINTS' | string | null;
  /** What was done to it after it was made, such as smoothing; null: nothing. */
  processing: string | null;
  /** How it was made. */
  algorithmName: string | null; algorithmVersion: string | null; algorithmFamily: SegmentationCode | null;
  /** The images it was made of, as indices of `references`. */
  sources: number[];
}

/** What `dcmnorm --seg-info` prints of a surface segmentation: see "Surface segmentations" in docs/cli.md. */
export interface SurfaceSegmentationDescription {
  sopClassUid: string; sopInstanceUid: string | null; seriesInstanceUid: string | null; studyInstanceUid: string | null;
  transferSyntaxUid: string; frameOfReferenceUid: string | null; patientId: string | null;
  contentLabel: string | null; contentDescription: string | null; contentCreator: string | null;
  contentDate: string | null; contentTime: string | null; seriesDescription: string | null; manufacturer: string | null;
  /** `surfaces`: the numbers of its surfaces. */
  segments: (Omit<SegmentationSegment, 'frames'> & { surfaces: number[] })[];
  surfaces: SegmentSurface[];
  references: { sopClassUid: string | null; sopInstanceUid: string; seriesInstanceUid: string | null }[];
  warnings: string[];
}

export interface SurfaceSegmentation {
  description: SurfaceSegmentationDescription;
  /** x, y and z of every point in the patient (millimetres), surface after surface. */
  points: Float32Array;
  /** Three points for each triangle, counted from 0 in `points`; anticlockwise as seen from outside. */
  triangles: Uint32Array;
}

/** What `writeSurfaceSegmentation` writes, in the words of `SurfaceSegmentationDescription`: one that was read can be written again. */
export interface SurfaceSegmentationSpec extends NewObjectSpec {
  /** Default: that of the first source image. */
  frameOfReferenceUid?: string | null;
  segments: SegmentationSegmentSpec[];
  /** Their points and triangles follow each other. `color`: default that of the segment. */
  surfaces: ({ segment: number; points: number; triangles: number } & Partial<Omit<SegmentSurface, 'segment' | 'points' | 'triangles'>>)[];
  /** Default: the source images, in their order. */
  references?: { sopClassUid?: string | null; sopInstanceUid: string; seriesInstanceUid?: string | null }[] | null;
}
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "SurfaceSegmentation")]
    pub type JsSurfaceSegmentation;

    #[wasm_bindgen(typescript_type = "SurfaceSegmentationSpec | string")]
    pub type JsSurfaceSegmentationSpec;
}

const CODES: PointCodes = PointCodes {
    class: "DV_SURFACE_CLASS",
    io: "DV_SURFACE_IO",
    invalid: "DV_SURFACE_INVALID",
};

/// Reads a surface segmentation (1.2.840.10008.5.1.4.1.1.66.5) from `source`: a `Uint8Array`, an
/// `ArrayBuffer` or a random-access `{ size, read(offset, length) }`. Strips, fans and facets become
/// triangles. What is wrong with parts of it is in the description's `warnings`.
#[wasm_bindgen(js_name = readSurfaceSegmentation)]
pub fn read_surface_segmentation_js(
    source: JsDatasetSource,
) -> Result<JsSurfaceSegmentation, JsValue> {
    let read = read_points(&source.into(), &CODES, read_surface_segmentation)?;
    let out = Object::new();
    set(
        &out,
        "description",
        json_to_js(&read.description, CODES.invalid)?,
    );
    set(&out, "points", Float32Array::from(read.points.as_slice()));
    set(
        &out,
        "triangles",
        Uint32Array::from(read.triangles.as_slice()),
    );
    Ok(out.unchecked_into())
}

/// Writes a surface segmentation and returns the file. `spec` says what it is in the words of the
/// description that `readSurfaceSegmentation` gives; `sources` are the headers of the images that it was
/// made of, for the patient, the study and the Frame of Reference; `points` and `triangles` are the
/// surfaces as `readSurfaceSegmentation` gives them, and as `maskToMesh` gives one.
#[wasm_bindgen(js_name = writeSurfaceSegmentation)]
pub fn write_surface_segmentation_js(
    spec: JsSurfaceSegmentationSpec,
    sources: JsSourceHeaders,
    points: &[f32],
    triangles: &[u32],
) -> Result<Vec<u8>, JsValue> {
    let spec = json_of(&spec.into(), "spec", CODES.invalid)?;
    let sources = sources_of(&sources.into(), CODES.invalid)?;
    let object = build_surface_segmentation(&spec, &sources, &build_env(), points, triangles)
        .map_err(|error| CODES.error(&error))?;
    file_of(object, CODES.invalid)
}
