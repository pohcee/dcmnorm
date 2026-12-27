//! Masks as shapes and back, for a page to run in a worker: `maskToContours`, `contoursToMask`,
//! `joinHoles`, `removeIslands`, `fillHoles`, `smoothMask`, `interpolateSlices`, `maskToMesh`.
//!
//! Every error is a JS `Error` with the code `DV_SHAPES_ARGUMENT`: the arrays don't fit each other.

use dcmnorm::dicom_io::shapes::{self, Contours, Keep, Mesh, ShapeError};
use js_sys::{Array, Float32Array, Float64Array, Int32Array, Object, Uint32Array};
use wasm_bindgen::prelude::*;

use crate::dataset::get;
use crate::frames::{coded, set};

#[wasm_bindgen(typescript_custom_section)]
const SHAPES_TS_TYPES: &'static str = r##"
/** Columns, rows and slices of a mask: one byte per pixel, row by row and slice by slice, anything but 0 is inside. */
export type MaskSize = [columns: number, rows: number, slices: number];

/** Closed lines, one after the other. */
export interface Contours {
  /** x and y of every point, from the outer corner of the first pixel: its centre is (0.5, 0.5). */
  points: Float64Array;
  /** Where each line begins, counted in points, and where the last one ends: one more than there are lines. */
  offsets: Uint32Array;
  /** For a hole the number of the line that it is in, else -1. */
  parents: Int32Array;
}

export interface MaskMesh {
  /** x, y and z of every corner. */
  positions: Float32Array;
  /** Three corners for each triangle, anticlockwise as seen from outside. */
  triangles: Uint32Array;
  /** Of the closed surface, in the units of `toPatient` (mm³, mm²). */
  volume: number; area: number;
}
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "Contours")]
    pub type JsContours;

    #[wasm_bindgen(typescript_type = "MaskMesh")]
    pub type JsMaskMesh;

    #[wasm_bindgen(typescript_type = "MaskSize")]
    pub type JsMaskSize;

    #[wasm_bindgen(typescript_type = "ArrayLike<number>")]
    pub type JsNumbers;

    #[wasm_bindgen(
        typescript_type = "{ flat?: boolean; keep?: 'largest' | number } | null | undefined"
    )]
    pub type JsIslandOptions;

    #[wasm_bindgen(typescript_type = "{ flat?: boolean; most?: number } | null | undefined")]
    pub type JsHoleOptions;

    #[wasm_bindgen(
        typescript_type = "{ toPatient?: ArrayLike<number>; smoothing?: number } | null | undefined"
    )]
    pub type JsMeshOptions;
}

fn argument(message: impl std::fmt::Display) -> JsValue {
    coded("DV_SHAPES_ARGUMENT", &message.to_string())
}

fn refused(error: ShapeError) -> JsValue {
    argument(error)
}

fn numbers(value: &JsValue, what: &str) -> Result<Vec<f64>, JsValue> {
    let list = Array::from(value);
    let numbers: Option<Vec<f64>> = list.iter().map(|v| v.as_f64()).collect();
    numbers.ok_or_else(|| argument(format!("{what} must be numbers")))
}

fn size_of(size: JsMaskSize) -> Result<[usize; 3], JsValue> {
    let size = numbers(&size.into(), "size")?;
    let whole = |v: &f64| v.fract() == 0.0 && (0.0..4294967296.0).contains(v);
    match size[..] {
        [columns, rows, slices] if size.iter().all(whole) => {
            Ok([columns as usize, rows as usize, slices as usize])
        }
        _ => Err(argument("size must be [columns, rows, slices]")),
    }
}

/// A member of `options` that is a number, if there.
fn number(options: &JsValue, key: &str) -> Result<Option<f64>, JsValue> {
    let value = member(options, key)?;
    value
        .map(|value| {
            value
                .as_f64()
                .filter(|v| v.is_finite() && *v >= 0.0)
                .ok_or_else(|| argument(format!("{key} must be a number of 0 or more")))
        })
        .transpose()
}

fn member(options: &JsValue, key: &str) -> Result<Option<JsValue>, JsValue> {
    if options.is_null() || options.is_undefined() {
        return Ok(None);
    }
    get(options, key)
}

fn flat(options: &JsValue) -> Result<bool, JsValue> {
    Ok(member(options, "flat")?.is_some_and(|value| value.is_truthy()))
}

fn hand_over(contours: &Contours) -> JsContours {
    let out = Object::new();
    set(
        &out,
        "points",
        Float64Array::from(contours.points.as_slice()),
    );
    set(
        &out,
        "offsets",
        Uint32Array::from(contours.offsets.as_slice()),
    );
    set(
        &out,
        "parents",
        Int32Array::from(contours.parents.as_slice()),
    );
    out.unchecked_into()
}

/// The outlines of a mask of one slice, along the edges of its pixels: outer lines clockwise on the
/// screen, holes the other way round. Pixels that only touch at a corner are shapes of their own.
/// `contoursToMask` of the result is the mask again.
#[wasm_bindgen(js_name = maskToContours)]
pub fn mask_to_contours(mask: &[u8], columns: u32, rows: u32) -> Result<JsContours, JsValue> {
    let found = shapes::mask_to_contours(mask, columns as usize, rows as usize);
    Ok(hand_over(&found.map_err(refused)?))
}

/// Fills closed lines, all together by the even-odd rule, so a line inside another is a hole. A pixel is
/// inside when its centre is; a centre exactly on an edge counts for the shape to its right or below.
#[wasm_bindgen(js_name = contoursToMask)]
pub fn contours_to_mask(
    points: &[f64],
    offsets: &[u32],
    columns: u32,
    rows: u32,
) -> Result<Vec<u8>, JsValue> {
    shapes::contours_to_mask(points, offsets, columns as usize, rows as usize).map_err(refused)
}

/// Joins each hole to the line around it by a channel of no width, so that one line says it all. The
/// result has the outer lines only, and fills to the same mask.
#[wasm_bindgen(js_name = joinHoles)]
pub fn join_holes(points: &[f64], offsets: &[u32], parents: &[i32]) -> Result<JsContours, JsValue> {
    let joined = shapes::join_holes(points, offsets, parents).map_err(refused)?;
    Ok(hand_over(&joined))
}

/// Leaves out small pieces: all but the largest one, or with `keep` a number all of fewer voxels. With
/// `flat` each slice is looked at alone.
#[wasm_bindgen(js_name = removeIslands)]
pub fn remove_islands(
    mask: &[u8],
    size: JsMaskSize,
    options: JsIslandOptions,
) -> Result<Vec<u8>, JsValue> {
    let options = options.into();
    let keep = match member(&options, "keep")? {
        Some(keep) if keep.as_string().as_deref() == Some("largest") => Keep::Largest,
        Some(_) => Keep::AtLeast(number(&options, "keep").map(|n| n.unwrap_or(0.0).ceil() as u64)?),
        None => Keep::Largest,
    };
    shapes::remove_islands(mask, size_of(size)?, flat(&options)?, keep).map_err(refused)
}

/// Fills holes: what is outside and can't be reached from the border. With `flat` each slice is looked at
/// alone. Holes of more than `most` voxels stay.
#[wasm_bindgen(js_name = fillHoles)]
pub fn fill_holes(
    mask: &[u8],
    size: JsMaskSize,
    options: JsHoleOptions,
) -> Result<Vec<u8>, JsValue> {
    let options = options.into();
    let most = number(&options, "most")?.map(|most| most as u64);
    shapes::fill_holes(mask, size_of(size)?, flat(&options)?, most).map_err(refused)
}

/// Rounds the shape off: a Gaussian of `sigma` voxels along each axis (columns, rows, slices), and what is
/// at least half inside then. 0 for the slices keeps each by itself. Thin parts vanish.
#[wasm_bindgen(js_name = smoothMask)]
pub fn smooth_mask(mask: &[u8], size: JsMaskSize, sigma: JsNumbers) -> Result<Vec<u8>, JsValue> {
    let sigma: [f64; 3] = numbers(&sigma.into(), "sigma")?
        .try_into()
        .map_err(|_| argument("sigma must be three numbers"))?;
    shapes::smooth_mask(mask, size_of(size)?, sigma).map_err(refused)
}

/// Fills the empty slices between two with something on them. `pixelSpacing` is as in DICOM, the distance of
/// the rows and then of the columns; `heights` is where each slice lies along the normal, rising or falling.
#[wasm_bindgen(js_name = interpolateSlices)]
pub fn interpolate_slices(
    mask: &[u8],
    size: JsMaskSize,
    #[wasm_bindgen(js_name = pixelSpacing)] pixel_spacing: JsNumbers,
    heights: JsNumbers,
) -> Result<Vec<u8>, JsValue> {
    let [down, across]: [f64; 2] = numbers(&pixel_spacing.into(), "pixelSpacing")?
        .try_into()
        .map_err(|_| argument("pixelSpacing must be two numbers"))?;
    let heights = numbers(&heights.into(), "heights")?;
    shapes::interpolate_slices(mask, size_of(size)?, [across, down], &heights).map_err(refused)
}

/// The closed surface of a mask. `toPatient` is twelve numbers, three rows of four, from a voxel's indices
/// (column, row, slice; its centre) to millimetres; without it the indices are the places. `smoothing`
/// (default 10, 0 for none) rounds the steps between voxels off that many times and keeps the volume.
#[wasm_bindgen(js_name = maskToMesh)]
pub fn mask_to_mesh(
    mask: &[u8],
    size: JsMaskSize,
    options: JsMeshOptions,
) -> Result<JsMaskMesh, JsValue> {
    let options = options.into();
    let way = match member(&options, "toPatient")? {
        Some(value) => {
            let way = numbers(&value, "toPatient")?;
            if way.len() != 12 {
                return Err(argument("toPatient must be twelve numbers"));
            }
            [0, 4, 8].map(|row| [0, 1, 2, 3].map(|i| way[row + i]))
        }
        None => [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
        ],
    };
    let smoothing = number(&options, "smoothing")?.unwrap_or(10.0) as u32;
    let mesh = shapes::mask_to_mesh(mask, size_of(size)?, &way, smoothing).map_err(refused)?;
    Ok(mesh_object(&mesh).unchecked_into())
}

fn mesh_object(mesh: &Mesh) -> Object {
    let out = Object::new();
    set(
        &out,
        "positions",
        Float32Array::from(mesh.positions.as_slice()),
    );
    set(
        &out,
        "triangles",
        Uint32Array::from(mesh.triangles.as_slice()),
    );
    set(&out, "volume", mesh.volume());
    set(&out, "area", mesh.area());
    out
}
