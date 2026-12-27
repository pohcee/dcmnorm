//! `readAnnotations` and `writeAnnotations`: slide annotations (Microscopy Bulk Simple Annotations) as a
//! description and one list of points.
//!
//! Every error is a JS `Error` with a `code`: `DV_ANN_CLASS` (another kind of object), `DV_ANN_IO` (the
//! source's `read` failed), `DV_ANN_INVALID` (can't be read or written).

use dcmnorm::dicom_io::{build_annotations, read_annotations};
use js_sys::{Float32Array, Float64Array, Object, Uint32Array};
use wasm_bindgen::prelude::*;

use crate::dataset::JsDatasetSource;
use crate::frames::{coded, set};
use crate::objects::{
    build_env, file_of, json_of, json_to_js, read_points, sources_of, PointCodes,
};
use crate::segmentation::JsSourceHeaders;

#[wasm_bindgen(typescript_custom_section)]
const ANNOTATIONS_TS_TYPES: &'static str = r##"
export type AnnotationGraphicType = 'POINT' | 'POLYLINE' | 'POLYGON' | 'ELLIPSE' | 'RECTANGLE';

/** A measure of the shapes of a group. */
export interface AnnotationMeasurement {
  type: SegmentationCode | null; unit: SegmentationCode | null;
  /** null: that shape has none. */
  values: (number | null)[];
  /** The shapes that the values are of, counted in the group from 0; null: all, in their order. */
  shapes: number[] | null;
}

/** Shapes of one type and meaning, in the words of `SegmentationSegment`. */
export type AnnotationGroup = Omit<SegmentationSegment, 'frames' | 'trackingId' | 'trackingUid'> & {
  uid: string | null;
  graphicType: AnnotationGraphicType | string | null;
  /** How many it has, and the first of them in `offsets`. */
  shapes: number; firstShape: number;
  /** What the file has: 32 or 64 bits for each coordinate. */
  coordinates: 'float' | 'double';
  /** Identifiers of the optical paths that it is of; null: all. */
  opticalPaths: string[] | null;
  allZPlanes: boolean | null;
  /** The z that all points have, and other planes that it is of (millimetres); null: see the points. */
  zPlanes: number[] | null;
  measurements: AnnotationMeasurement[];
};

/** What `dcmnorm --seg-info` prints of slide annotations: see "Slide annotations" in docs/cli.md. */
export interface AnnotationsDescription {
  sopClassUid: string; sopInstanceUid: string | null; seriesInstanceUid: string | null; studyInstanceUid: string | null;
  transferSyntaxUid: string; frameOfReferenceUid: string | null; patientId: string | null;
  contentLabel: string | null; contentDescription: string | null; contentCreator: string | null;
  contentDate: string | null; contentTime: string | null; seriesDescription: string | null; manufacturer: string | null;
  /** 2: columns and rows of the image; 3: millimetres in the slide's coordinates. */
  dimensions: 2 | 3;
  /** What a point of 2 is counted from: the total pixel matrix, or `frame` alone. */
  pixelOrigin: 'VOLUME' | 'FRAME' | null; frame: number | null;
  references: { sopClassUid: string | null; sopInstanceUid: string; seriesInstanceUid: string | null }[];
  groups: AnnotationGroup[];
  warnings: string[];
}

export interface Annotations {
  description: AnnotationsDescription;
  /** The coordinates of every point, `dimensions` each, shape after shape. Float64Array when a group has 64 bits. */
  points: Float32Array | Float64Array;
  /** Where each shape begins, counted in points, and where the last one ends. */
  offsets: Uint32Array;
}

/** A group to write: its name, type and number of shapes, and of the rest what is known. Default type: Tissue. */
export type AnnotationGroupSpec = { label: string; graphicType: AnnotationGraphicType; shapes: number } & Partial<Omit<AnnotationGroup, 'number' | 'label' | 'graphicType' | 'shapes' | 'firstShape'>>;

/** What `writeAnnotations` writes, in the words of `AnnotationsDescription`: one that was read can be written again. */
export interface AnnotationsSpec extends NewObjectSpec {
  /** Default 2. */
  dimensions?: 2 | 3; pixelOrigin?: 'VOLUME' | 'FRAME' | null; frame?: number | null;
  /** With 3 dimensions; default: that of the image. */
  frameOfReferenceUid?: string | null;
  /** The one image that the shapes are on; default: `sources`. */
  references?: { sopClassUid?: string | null; sopInstanceUid: string; seriesInstanceUid?: string | null }[] | null;
  groups: AnnotationGroupSpec[];
}
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "Annotations")]
    pub type JsAnnotations;

    #[wasm_bindgen(typescript_type = "AnnotationsSpec | string")]
    pub type JsAnnotationsSpec;

    #[wasm_bindgen(typescript_type = "Float32Array | Float64Array")]
    pub type JsPoints;
}

const CODES: PointCodes = PointCodes {
    class: "DV_ANN_CLASS",
    io: "DV_ANN_IO",
    invalid: "DV_ANN_INVALID",
};

/// Reads slide annotations (1.2.840.10008.5.1.4.1.1.91.1) from `source`: a `Uint8Array`, an `ArrayBuffer`
/// or a random-access `{ size, read(offset, length) }`. What is wrong with parts of them is in the
/// description's `warnings`.
#[wasm_bindgen(js_name = readAnnotations)]
pub fn read_annotations_js(source: JsDatasetSource) -> Result<JsAnnotations, JsValue> {
    let read = read_points(&source.into(), &CODES, read_annotations)?;
    let groups = read.description["groups"].as_array();
    let double = groups.is_some_and(|groups| {
        let mut groups = groups.iter();
        groups.any(|group| group["coordinates"] == "double" || !group["zPlanes"].is_null())
    });
    let out = Object::new();
    set(
        &out,
        "description",
        json_to_js(&read.description, CODES.invalid)?,
    );
    if double {
        set(&out, "points", Float64Array::from(read.points.as_slice()));
    } else {
        let points: Vec<f32> = read.points.iter().map(|&v| v as f32).collect();
        set(&out, "points", Float32Array::from(points.as_slice()));
    }
    set(&out, "offsets", Uint32Array::from(read.offsets.as_slice()));
    Ok(out.unchecked_into())
}

/// Writes slide annotations and returns the file. `spec` says what they are in the words of the
/// description that `readAnnotations` gives; `sources` is the header of the image that they are on, the
/// base level of the slide; `points` and `offsets` are the shapes as `readAnnotations` gives them.
/// Refuses a polygon with a hole, a channel to one, or lines that cross.
#[wasm_bindgen(js_name = writeAnnotations)]
pub fn write_annotations_js(
    spec: JsAnnotationsSpec,
    sources: JsSourceHeaders,
    points: JsPoints,
    offsets: &[u32],
) -> Result<Vec<u8>, JsValue> {
    let spec = json_of(&spec.into(), "spec", CODES.invalid)?;
    let sources = sources_of(&sources.into(), CODES.invalid)?;
    let points: JsValue = points.into();
    let points: Vec<f64> = if let Some(points) = points.dyn_ref::<Float64Array>() {
        points.to_vec()
    } else if let Some(points) = points.dyn_ref::<Float32Array>() {
        points.to_vec().into_iter().map(f64::from).collect()
    } else {
        let why = "points must be a Float32Array or a Float64Array";
        return Err(coded(CODES.invalid, why));
    };
    let object = build_annotations(&spec, &sources, &build_env(), &points, offsets)
        .map_err(|error| CODES.error(&error))?;
    file_of(object, CODES.invalid)
}
