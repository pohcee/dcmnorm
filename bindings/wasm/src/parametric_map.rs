//! `readParametricMap`: a Parametric Map described from its header, and the real values of its frames one
//! at a time from the bytes that the page reads for them. `writeParametricMap`: a new one.
//!
//! Every error is a JS `Error` with the library's message and a `code`: `DV_PM_CLASS` (another kind of
//! object), `DV_PM_IO` (the source's `read` failed; `cause` is what it threw), `DV_PM_INVALID` (can't be
//! read or written), `DV_PM_FRAME` (no such map or frame, or its bytes or values are no good).

use std::io::ErrorKind;

use dcmnorm::dicom_io::{
    build_parametric_map, read_parametric_map, values_per_frame, ParametricMap, ParametricMapError,
    ReadError,
};
use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::dataset::{Failure, JsDatasetSource, SourceInput};
use crate::frames::{coded, message_of, number_from_0};
use crate::objects::{build_env, file_of, json_of, sources_of};
use crate::segmentation::{JsFrameRange, JsSourceHeaders};

#[wasm_bindgen(typescript_custom_section)]
const PARAMETRIC_MAP_TS_TYPES: &'static str = r##"
/** One map of a Parametric Map object, which can hold several of one place. */
export interface ParametricMapInfo {
  /** The quantity's name, else the mapping's explanation or label. */
  name: string | null; label: string | null; explanation: string | null;
  quantity: SegmentationCode | null;
  /** null: the file has no real world values for these frames, and the values are the stored ones. */
  unit: SegmentationCode | null;
  /** What tells it from the other maps of the same place, such as a time. A name can be empty. */
  distinction: { name: string; value: string }[];
  /** Its values come from a table, not from a slope and an intercept. */
  isTable: boolean;
  /** The values that the file wants its colours, or else its window, to span. */
  range: [number, number] | null;
  /** The object's frames that are of it. */
  frames: number[];
}

/** What `dcmnorm --pm-info` prints: see "Describe a parametric map" in docs/cli.md. */
export interface ParametricMapDescription extends Omit<SegmentationDescription,
  'type' | 'bytesPerPixel' | 'fractionalType' | 'maxFractionalValue' | 'background' | 'segmentsOverlap' | 'segments' | 'frames'> {
  /** How the file has its values. */
  stored: 'integer' | 'float' | 'double';
  maps: ParametricMapInfo[];
  imageType: string[]; contentQualification: string | null;
  /** The file's own colours as "#rrggbb", from the lowest value of a range to the highest. */
  palette: string[] | null;
  paletteName: 'HOT_IRON' | 'PET' | 'HOT_METAL_BLUE' | 'PET_20_STEP' | 'SPRING' | 'SUMMER' | 'FALL' | 'WINTER' | null;
  /** One entry per frame in each list: -1 is none, and all count from 0. */
  frames: Omit<SegmentationDescription['frames'], 'segment'>;
}

/** A map to write. All that is left out is made up from the rest: a unit is "no units", a range that of the values. */
export interface ParametricMapInfoSpec {
  name?: string | null; quantity?: SegmentationCode | null;
  /** A code of UCUM, such as `{codeValue: "mm2/s", codingSchemeDesignator: "UCUM", codeMeaning: "mm2/s"}`. */
  unit?: SegmentationCode | null;
  /** Up to 16 characters, and another one for each map. */
  label?: string | null;
  /** Up to 64 characters. */
  explanation?: string | null;
  distinction?: { name: string; value: string }[] | null;
  range?: [number, number] | null;
  /** Its frames; each frame is of one map. Default, of a single map: all. */
  frames?: number[] | null;
}

/**
 * What `writeParametricMap` writes, in the words of `ParametricMapDescription`. See "Write a parametric
 * map" in docs/cli.md.
 */
export interface ParametricMapSpec extends NewObjectSpec, Pick<SegmentationSpec,
  'layout' | 'rows' | 'columns' | 'planes' | 'references' | 'frameOfReferenceUid' | 'pixelSpacing' | 'sliceThickness' |
  'spacingBetweenSlices' | 'totalPixelMatrix' | 'spatialLocationsPreserved'> {
  maps: ParametricMapInfoSpec[];
  /** Bits of a value: 32 unless it is "double". */
  stored?: 'integer' | 'float' | 'double' | null;
  /** One entry per frame in each list. `column` and `row` on a slide only. */
  frames: Omit<SegmentationSpec['frames'], 'segment'>;
  contentQualification?: 'PRODUCT' | 'RESEARCH' | 'SERVICE' | null;
}
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "ParametricMapDescription")]
    pub type JsParametricMapDescription;

    #[wasm_bindgen(typescript_type = "ParametricMapSpec | string")]
    pub type JsParametricMapSpec;

    #[wasm_bindgen(
        typescript_type = "Float32Array | Float64Array | ((frame: number) => Float32Array | Float64Array)"
    )]
    pub type JsFrameValues;
}

fn parametric_map_error(error: &ParametricMapError) -> JsValue {
    let code = match error {
        ParametricMapError::NotAParametricMap(_) => "DV_PM_CLASS",
        ParametricMapError::NoSuchFrame { .. }
        | ParametricMapError::NoSuchMap { .. }
        | ParametricMapError::Frame { .. } => "DV_PM_FRAME",
        ParametricMapError::Read(ReadError::Io { source, .. })
            if !matches!(
                source.kind(),
                ErrorKind::UnexpectedEof | ErrorKind::InvalidData
            ) =>
        {
            "DV_PM_IO"
        }
        _ => "DV_PM_INVALID",
    };
    coded(code, &error.to_string())
}

/// A parametric map that `readParametricMap` read. It holds no pixels: read a frame's bytes yourself
/// (`frameRange`) and hand them to `decodeFrame`. `free()` it when done.
#[wasm_bindgen(js_name = ParametricMap)]
pub struct JsParametricMap {
    map: ParametricMap,
}

#[wasm_bindgen(js_class = ParametricMap)]
impl JsParametricMap {
    /// What the file says of itself, its maps and its frames. Made anew at every call.
    pub fn describe(&self) -> Result<JsParametricMapDescription, JsValue> {
        self.map
            .to_json()
            .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
            .map(JsValue::unchecked_into)
            .map_err(|error| coded("DV_PM_INVALID", &error.to_string()))
    }

    /// The `[offset, length]` of the source's bytes that frame `frame` (from 0) is decoded from. `null`
    /// when no bytes are needed, because the file is deflated as a whole and was read at once: then give
    /// `decodeFrame` an empty array.
    #[wasm_bindgen(js_name = frameRange)]
    pub fn frame_range(&self, frame: f64) -> Result<JsFrameRange, JsValue> {
        let frame = number_from_0(frame, "frame", "DV_PM_FRAME")?;
        let range = self
            .map
            .frame_range(frame)
            .map_err(|error| parametric_map_error(&error))?;
        let range = range.map_or(JsValue::NULL, |(offset, length)| {
            js_sys::Array::of2(&(offset as f64).into(), &(length as f64).into()).into()
        });
        Ok(range.unchecked_into())
    }

    /// The values of frame `frame` in map `map` (its number in `maps`), row by row, from the bytes of the
    /// frame's `frameRange`, in the map's unit. NaN where there is no value, infinity where a value of a
    /// `double` map doesn't fit in 32 bits: `decodeFrameF64` has it.
    #[wasm_bindgen(js_name = decodeFrame)]
    pub fn decode_frame(&self, map: f64, frame: f64, bytes: &[u8]) -> Result<Vec<f32>, JsValue> {
        let map = number_from_0(map, "map", "DV_PM_FRAME")?;
        let frame = number_from_0(frame, "frame", "DV_PM_FRAME")?;
        self.map
            .decode_frame(map, frame, bytes)
            .map_err(|error| parametric_map_error(&error))
    }

    /// `decodeFrame` with all 64 bits of each value: to write them again.
    #[wasm_bindgen(js_name = decodeFrameF64)]
    pub fn decode_frame_f64(
        &self,
        map: f64,
        frame: f64,
        bytes: &[u8],
    ) -> Result<Vec<f64>, JsValue> {
        let map = number_from_0(map, "map", "DV_PM_FRAME")?;
        let frame = number_from_0(frame, "frame", "DV_PM_FRAME")?;
        self.map
            .decode_frame_f64(map, frame, bytes)
            .map_err(|error| parametric_map_error(&error))
    }
}

/// Reads the header of a Parametric Map (1.2.840.10008.5.1.4.1.1.30) from `source`: a `Uint8Array`, an
/// `ArrayBuffer` or a random-access `{ size, read(offset, length) }`. The pixels aren't read, except of a
/// file that is deflated as a whole.
#[wasm_bindgen(js_name = readParametricMap)]
pub fn read_parametric_map_js(source: JsDatasetSource) -> Result<JsParametricMap, JsValue> {
    let failure = Failure::default();
    let mut input = SourceInput::parse(&source.into(), &failure, "source")
        .map_err(|error| coded("DV_PM_INVALID", &message_of(&error)))?;
    let result = read_parametric_map(&mut *input.reader());
    if let Some(error) = failure.take_error(|message| coded("DV_PM_IO", message)) {
        return Err(error);
    }
    let map = result.map_err(|error| parametric_map_error(&error))?;
    Ok(JsParametricMap { map })
}

/// Values as an array of numbers has them, from `start` on, `count` of them; or all.
fn values_in(array: &JsValue, part: Option<(u32, u32)>) -> Option<Vec<f64>> {
    if let Some(floats) = array.dyn_ref::<js_sys::Float32Array>() {
        let part = part.map(|(start, end)| floats.subarray(start, end));
        let floats = part.as_ref().unwrap_or(floats).to_vec();
        return Some(floats.into_iter().map(f64::from).collect());
    }
    let doubles = array.dyn_ref::<js_sys::Float64Array>()?;
    let part = part.map(|(start, end)| doubles.subarray(start, end));
    Some(part.as_ref().unwrap_or(doubles).to_vec())
}

/// Writes a parametric map and returns the file. `spec` says what it is in the words of `describe()`;
/// `sources` are the headers of the images that it is of, for the patient, the study and the geometry.
/// `data` is the real values, in the units that `spec` says, one frame after the other and each row by row,
/// or a function that gives those of one frame. NaN stands for no value; infinity is refused. A wrong `spec` or `sources` is
/// `DV_PM_INVALID`, wrong values are `DV_PM_FRAME`.
#[wasm_bindgen(js_name = writeParametricMap)]
pub fn write_parametric_map_js(
    spec: JsParametricMapSpec,
    sources: JsSourceHeaders,
    data: JsFrameValues,
) -> Result<Vec<u8>, JsValue> {
    const CODE: &str = "DV_PM_INVALID";
    const WANTED: &str = "must be a Float32Array or a Float64Array";
    let spec = json_of(&spec.into(), "spec", CODE)?;
    let sources = sources_of(&sources.into(), CODE)?;
    let data: JsValue = data.into();
    let ask = data.dyn_ref::<js_sys::Function>();
    let mut length = 0;
    if ask.is_none() {
        let total = js_sys::Reflect::get(&data, &"length".into()).ok();
        let total = total.and_then(|n| n.as_f64()).unwrap_or(0.0) as usize;
        if values_in(&data, Some((0, 0))).is_none() {
            return Err(coded(CODE, &format!("data {WANTED}, or a function")));
        }
        length = values_per_frame(&spec, total).map_err(|error| parametric_map_error(&error))?;
    }
    let values = |at: usize| {
        let Some(ask) = ask else {
            let part = ((at * length) as u32, ((at + 1) * length) as u32);
            return Ok(values_in(&data, Some(part)).unwrap_or_default());
        };
        let given = ask
            .call1(&JsValue::NULL, &JsValue::from_f64(at as f64))
            .map_err(|error| message_of(&error))?;
        values_in(&given, None).ok_or_else(|| format!("what data(frame) returns {WANTED}"))
    };
    let object = build_parametric_map(&spec, &sources, &build_env(), values)
        .map_err(|error| parametric_map_error(&error))?;
    file_of(object, CODE)
}
