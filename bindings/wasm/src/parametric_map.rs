//! `readParametricMap`: a Parametric Map described from its header, and the real values of its frames one
//! at a time from the bytes that the page reads for them.
//!
//! Every error is a JS `Error` with the library's message and a `code`: `DV_PM_CLASS` (another kind of
//! object), `DV_PM_IO` (the source's `read` failed; `cause` is what it threw), `DV_PM_INVALID` (can't be
//! read), `DV_PM_FRAME` (no such map or frame, or its bytes can't be decoded).

use std::io::ErrorKind;

use dcmnorm::dicom_io::{read_parametric_map, ParametricMap, ParametricMapError, ReadError};
use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::dataset::{Failure, JsDatasetSource, SourceInput};
use crate::frames::{coded, message_of};
use crate::segmentation::JsFrameRange;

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
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "ParametricMapDescription")]
    pub type JsParametricMapDescription;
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
    pub fn frame_range(&self, frame: u32) -> Result<JsFrameRange, JsValue> {
        let range = self
            .map
            .frame_range(frame as usize)
            .map_err(|error| parametric_map_error(&error))?;
        let range = range.map_or(JsValue::NULL, |(offset, length)| {
            js_sys::Array::of2(&(offset as f64).into(), &(length as f64).into()).into()
        });
        Ok(range.unchecked_into())
    }

    /// The values of frame `frame` in map `map` (its number in `maps`), row by row, from the bytes of the
    /// frame's `frameRange`, in the map's unit. NaN where there is no value.
    #[wasm_bindgen(js_name = decodeFrame)]
    pub fn decode_frame(&self, map: u32, frame: u32, bytes: &[u8]) -> Result<Vec<f32>, JsValue> {
        self.map
            .decode_frame(map as usize, frame as usize, bytes)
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
