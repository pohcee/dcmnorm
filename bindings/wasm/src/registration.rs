//! Registration of two volumes: `estimateTranslation` and `registerVolumes` (the Node binding's,
//! over samples the page already holds), and `writeSpatialRegistration` (PS3.3 A.39), the builder
//! of the Node binding's `writeSpatialRegistration` with the clock and the UIDs supplied by the
//! caller.
//!
//! An error of the first two is an `Error` with the native library's message and a `code`:
//!
//! | code | meaning |
//! |---|---|
//! | `DV_REGISTRATION_ARGUMENT` | a bad option, or samples that don't fit their dimensions |
//! | `DV_REGISTRATION_GEOMETRY` | the slices make no volume (one slice, too sheared, NaN, ...) |
//! | `DV_REGISTRATION_MEMORY` | the two volumes don't fit in wasm memory |
//! | `DV_REGISTRATION_EMPTY` | a volume has no body in it |
//! | `DV_REGISTRATION_NO_OVERLAP` | the volumes don't overlap at the start |
//! | `DV_REGISTRATION_CANCELLED` | `onProgress` returned `false` |

use std::cell::{Cell, RefCell};
use std::time::Duration;

use dcmnorm::dicom_io::{
    build_spatial_registration_in, estimate_translation, plan_volume_from_geometry,
    read_dicom_bytes, register_rigid_monitored, registration_memory_bytes,
    write_dicom_json_with_options, DicomJsonFormat, DicomJsonKeyStyle, DicomJsonWriteOptions,
    Initialization, MaskMode, Mat4, MetricChoice, RegistrationBuildEnv, RegistrationError,
    RegistrationMonitor, RegistrationOptions, RegistrationProgress, SliceStackGeometry,
    TranslationOptions, Volume, VolumeFramePlan,
};
use js_sys::{Array, Float64Array, Function, Int16Array, Object, Reflect, Uint16Array};
use serde_json::Value as Json;
use wasm_bindgen::prelude::*;

use crate::dataset::get;
use crate::frames::{coded, set};

#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &'static str = r#"
/** A Spatial Registration instance built by `writeSpatialRegistration`. */
export interface WrittenSpatialRegistration {
  /** The instance as standard DICOM JSON (PS3.18 F.2, hex keys), for `writeJson(dataset, {format: 'standard'})`. */
  dataset: string;
  sopInstanceUid: string;
  seriesInstanceUid: string;
}

/**
 * One series for `estimateTranslation` and `registerVolumes`: stored samples, slice after slice,
 * and where they are in the patient (LPS mm). The names are those of `VolumePlan` and of the
 * texture exports' metadata, so `{ ...plan, samples }` or `{ ...meta, samples }` will do.
 */
export interface RegistrationVolume {
  /** `width * height * depth` values; `sample * rescaleSlope + rescaleIntercept` is the modality value. */
  samples: Int16Array | Uint16Array;
  width: number; height: number; depth: number;
  rowSpacingMm: number; colSpacingMm: number;
  /** The first slice's ImagePositionPatient. Not read when `positions` is given. */
  origin?: number[];
  /** From slice to slice along `normalDir`. Not read when `positions` is given. */
  sliceSpacingMm?: number;
  /**
   * ImageOrientationPatient: along a row, and down a column. Unit vectors at right angles, to
   * 0.002 (three decimals are enough).
   */
  rowDir: number[]; colDir: number[];
  /**
   * A unit vector at right angles to both, pointing from the first slice to the last. Default:
   * rowDir x colDir. Leave it out when `positions` are in no order along it.
   */
  normalDir?: number[];
  /**
   * Each slice's ImagePositionPatient, flattened, in the samples' order (any order): for uneven
   * gaps and gantry tilt. A `VolumePlan`'s are in the order of its `slices`, so the samples must be
   * too. Leave it out for a volume `finishVolume` has resampled.
   */
  positions?: ArrayLike<number>;
  /** One for all, or one per slice. Default 1 and 0. */
  rescaleSlope?: number | ArrayLike<number>;
  rescaleIntercept?: number | ArrayLike<number>;
  /** 'CT', 'MR', 'PT', ...: picks the body mask and the metric. The modality options override it. */
  modality?: string;
}

/** The Node binding's `EstimateTranslationOptions`. */
export interface EstimateTranslationOptions {
  fixedModality?: string; movingModality?: string;
  /** Smallest S-I overlap, mm (default 60, an upper bound under minOverlapFraction). */
  minOverlapMm?: number;
  maxShiftMm?: number;
  /** Default 0.4 without minOverlapMm; 0 turns it off. */
  minOverlapFraction?: number;
}

/** The Node binding's `TranslationEstimate`. Matrices: 16 numbers, row-major, moving -> fixed. */
export interface TranslationEstimate {
  matrix: number[]; translationMm: number[];
  /**
   * 0..1; below 0.3 the answer may be wrong (and across modalities it is often right all the same).
   * Above, most are right, but not for short scans taken at different heights (about 50 to 110 mm
   * long, sharing little or nothing): there more than half can be wrong, some with 1.0. Don't use
   * the estimate alone there.
   */
  confidence: number;
  peakCorrelation: number; secondPeakCorrelation: number; overlapMm: number;
  profiles: string[]; timingMs: number; channelAgreement: number; xyCorrelation: number; minOverlapMm: number;
}

/** The Node binding's `RegisterVolumesOptions`, with its defaults. */
export interface RegisterVolumesOptions {
  metric?: 'auto' | 'ncc' | 'mattes-mi';
  fixedModality?: string; movingModality?: string;
  /** A starting moving -> fixed matrix. */
  initialMatrix?: ArrayLike<number>;
  initialize?: 'translation' | 'centroid' | 'none' | 'multi';
  starts?: ArrayLike<number>[];
  maxRotationDeg?: number;
  levelsMm?: number[];
  maxIterations?: number;
  /** Default 30000: then the best result so far, with stopReason 'time-limit'. */
  timeLimitMs?: number;
  mask?: 'auto' | 'none';
  roiMinMm?: number[]; roiMaxMm?: number[];
  histogramBins?: number; maxSamples?: number; maxMemoryBytes?: number;
}

/** One start of several. */
export interface RegistrationStart {
  start: string; matrix: number[]; normalizedMetric: number; quality: number; qualityLabel: 'good' | 'fair' | 'poor';
  rotationAngleDeg: number; plausible: boolean; agrees: boolean; refined: boolean;
}

/** The Node binding's `RegistrationResult`. */
export interface RegistrationResult {
  /** Moving -> fixed patient, row-major 4x4. */
  matrix: number[];
  rotationDeg: number[]; translationMm: number[]; centerMm: number[];
  metric: 'ncc' | 'mattes-mi'; metricValue: number; initialMetricValue: number; normalizedMetric: number;
  overlapFraction: number;
  /** 0..1. Show it, and never apply a 'poor' result silently. */
  quality: number; qualityLabel: 'good' | 'fair' | 'poor';
  iterations: number; metricEvaluations: number;
  levels: { spacingMm: number; iterations: number; metricEvaluations: number; metricValue: number }[];
  initialization: string; converged: boolean; stopReason: 'converged' | 'max-iterations' | 'time-limit';
  timingMs: number; workingBytes: number; bodyMetric: number; bodyOverlapFraction: number;
  rotationAngleDeg: number; plausible: boolean;
  /**
   * Several starts only: reached by a start from 40 mm away or more, or, when only nearer ones
   * agree or no other gave a result, found again from just 12 to 25 mm off (up to 45 mm in z).
   * False when other starts ran and none of them agrees. Often false for short scans and small
   * parts even when right, and false when the time limit ended the test. No proof: two scans with
   * no anatomy in common can pass, above all PET.
   */
  consistent?: boolean;
  starts: RegistrationStart[];
}

export interface RegistrationProgress {
  /** The pyramid level, from 1; 0 while the start is looked for. Each of several starts begins at 1 again. */
  level: number;
  levels: number;
  spacingMm: number;
  evaluations: number;
  elapsedMs: number;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "WrittenSpatialRegistration")]
    pub type JsWrittenSpatialRegistration;

    #[wasm_bindgen(typescript_type = "RegistrationVolume")]
    pub type JsRegistrationVolume;

    #[wasm_bindgen(typescript_type = "EstimateTranslationOptions | undefined")]
    pub type JsEstimateTranslationOptions;

    #[wasm_bindgen(typescript_type = "TranslationEstimate")]
    pub type JsTranslationEstimate;

    #[wasm_bindgen(typescript_type = "RegisterVolumesOptions | undefined")]
    pub type JsRegisterVolumesOptions;

    #[wasm_bindgen(typescript_type = "RegistrationResult")]
    pub type JsRegistrationResult;

    #[wasm_bindgen(
        typescript_type = "((progress: RegistrationProgress) => boolean | void) | undefined"
    )]
    pub type JsOnProgress;
}

/// A built Spatial Registration: its standard DICOM JSON and its two new UIDs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrittenRegistration {
    /// Standard DICOM JSON (PS3.18 F.2), hex keys. No private elements are added.
    pub dataset: String,
    pub sop_instance_uid: String,
    pub series_instance_uid: String,
}

/// Builds a Spatial Registration from `spec_json` (the Node binding's `writeSpatialRegistration`
/// spec, which must carry `sopInstanceUid` and `seriesInstanceUid`: there is no UID generator
/// here) with the UTC `date` (`YYYYMMDD`) and `time` (`HHMMSS`). `copy_from` is the DICOM bytes of
/// one instance of the fixed study, for the patient and study attributes.
pub fn write_spatial_registration_impl(
    spec_json: &str,
    copy_from: Option<&[u8]>,
    date: &str,
    time: &str,
) -> Result<WrittenRegistration, String> {
    let spec: Json =
        serde_json::from_str(spec_json).map_err(|error| format!("spec: invalid JSON: {error}"))?;
    let source = copy_from
        .map(read_dicom_bytes)
        .transpose()
        .map_err(|error| format!("copyFrom: not a readable DICOM instance: {error}"))?;
    let env = RegistrationBuildEnv {
        date: date.to_owned(),
        time: time.to_owned(),
        new_uid: None,
    };
    let object = build_spatial_registration_in(&spec, source.as_ref(), &env)
        .map_err(|error| error.to_string())?;
    let dataset = write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            key_style: DicomJsonKeyStyle::Hex,
            ..Default::default()
        },
    )
    .map_err(|error| error.to_string())?;
    let text = |tag| {
        object
            .element(tag)
            .ok()
            .and_then(|element| element.to_str().ok())
            .map(|value| value.trim_end_matches(['\0', ' ']).to_owned())
            .unwrap_or_default()
    };
    Ok(WrittenRegistration {
        dataset,
        sop_instance_uid: text(dcmnorm_dictionary::tags::SOP_INSTANCE_UID),
        series_instance_uid: text(dcmnorm_dictionary::tags::SERIES_INSTANCE_UID),
    })
}

/// Builds a Spatial Registration instance (SOP Class 1.2.840.10008.5.1.4.1.1.66.1) from the
/// spec JSON. The spec must carry `sopInstanceUid` and `seriesInstanceUid`. `copyFrom` is the
/// DICOM bytes of one instance of the fixed study (patient and study attributes). `date`
/// (`YYYYMMDD`) and `time` (`HHMMSS`) date the instance (InstanceCreation, Series and Content
/// date and time) in the caller's convention; either left out is now, in UTC. Returns the
/// instance as standard DICOM JSON plus its UIDs; a spec that would not make a conformant object,
/// or a malformed date or time, throws.
#[wasm_bindgen(js_name = writeSpatialRegistration)]
pub fn write_spatial_registration(
    spec_json: &str,
    copy_from: Option<Vec<u8>>,
    date: Option<String>,
    time: Option<String>,
) -> Result<JsWrittenSpatialRegistration, JsError> {
    let now = js_sys::Date::new_0();
    let date = date.unwrap_or_else(|| {
        format!(
            "{:04}{:02}{:02}",
            now.get_utc_full_year(),
            now.get_utc_month() + 1,
            now.get_utc_date()
        )
    });
    let time = time.unwrap_or_else(|| {
        format!(
            "{:02}{:02}{:02}",
            now.get_utc_hours(),
            now.get_utc_minutes(),
            now.get_utc_seconds()
        )
    });
    let written = write_spatial_registration_impl(spec_json, copy_from.as_deref(), &date, &time)
        .map_err(|message| JsError::new(&message))?;
    let out = Object::new();
    for (key, value) in [
        ("dataset", &written.dataset),
        ("sopInstanceUid", &written.sop_instance_uid),
        ("seriesInstanceUid", &written.series_instance_uid),
    ] {
        Reflect::set(&out, &JsValue::from_str(key), &JsValue::from_str(value))
            .map_err(|_| JsError::new("failed to build the result object"))?;
    }
    Ok(out.unchecked_into())
}

// -------------------------------------------------------------------------------------------
// estimateTranslation / registerVolumes
// -------------------------------------------------------------------------------------------

fn argument(message: impl AsRef<str>) -> JsValue {
    coded("DV_REGISTRATION_ARGUMENT", message.as_ref())
}

fn geometry(message: impl std::fmt::Display) -> JsValue {
    coded("DV_REGISTRATION_GEOMETRY", &message.to_string())
}

fn registration_error(error: &RegistrationError) -> JsValue {
    let code = match error {
        RegistrationError::EmptyMask(_) => "DV_REGISTRATION_EMPTY",
        RegistrationError::NoOverlap => "DV_REGISTRATION_NO_OVERLAP",
        RegistrationError::InvalidOption(_) => "DV_REGISTRATION_ARGUMENT",
        RegistrationError::MemoryCap => "DV_REGISTRATION_MEMORY",
        RegistrationError::Cancelled => "DV_REGISTRATION_CANCELLED",
    };
    coded(code, &error.to_string())
}

/// Numbers, NaN included: what reads them says which are refused.
fn number(object: &JsValue, key: &str) -> Result<Option<f64>, JsValue> {
    get(object, key)?
        .map(|value| {
            value
                .as_f64()
                .ok_or_else(|| argument(format!("{key} must be a number")))
        })
        .transpose()
}

fn whole(object: &JsValue, key: &str) -> Result<Option<u32>, JsValue> {
    number(object, key)?
        .map(|value| {
            if value.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(&value) {
                Ok(value as u32)
            } else {
                Err(argument(format!("{key} must be a whole number from 0")))
            }
        })
        .transpose()
}

fn text(object: &JsValue, key: &str) -> Result<Option<String>, JsValue> {
    get(object, key)?
        .map(|value| {
            value
                .as_string()
                .ok_or_else(|| argument(format!("{key} must be a string")))
        })
        .transpose()
}

fn list(value: &JsValue, key: &str) -> Result<Vec<f64>, JsValue> {
    if let Some(typed) = value.dyn_ref::<Float64Array>() {
        return Ok(typed.to_vec());
    }
    let wrong = || argument(format!("{key} must be an array of numbers"));
    if !value.is_object() {
        return Err(wrong());
    }
    Array::from(value)
        .iter()
        .map(|entry| entry.as_f64().ok_or_else(wrong))
        .collect()
}

fn numbers(object: &JsValue, key: &str) -> Result<Option<Vec<f64>>, JsValue> {
    get(object, key)?.map(|value| list(&value, key)).transpose()
}

fn vec3(object: &JsValue, key: &str) -> Result<Option<[f64; 3]>, JsValue> {
    numbers(object, key)?
        .map(|values| {
            <[f64; 3]>::try_from(values)
                .map_err(|_| argument(format!("{key} must have exactly 3 values (x, y, z)")))
        })
        .transpose()
}

fn matrix(value: &JsValue, key: &str) -> Result<Mat4, JsValue> {
    Mat4::try_from(list(value, key)?)
        .ok()
        .filter(|m| m.iter().all(|v| v.is_finite()))
        .ok_or_else(|| argument(format!("{key} must be 16 finite numbers (row-major 4x4)")))
}

/// Stored samples, left in the page's memory: copied one slice at a time.
enum Samples {
    Signed(Int16Array),
    Unsigned(Uint16Array),
}

/// A volume with its arguments checked, before any sample is copied.
struct Input {
    samples: Samples,
    geometry: SliceStackGeometry,
    slopes: Vec<f64>,
    intercepts: Vec<f64>,
    modality: Option<String>,
}

impl Input {
    /// `which`: "fixed" or "moving".
    fn parse(value: &JsValue, which: &str) -> Result<Self, JsValue> {
        if !value.is_object() {
            return Err(argument(format!("{which} must be a volume object")));
        }
        let required = |key: &str| argument(format!("{which}.{key} is required"));
        let size = |key: &str| -> Result<u16, JsValue> {
            whole(value, key)?
                .and_then(|v| u16::try_from(v).ok())
                .ok_or_else(|| {
                    argument(format!(
                        "{which}.{key} must be a whole number from 0 to 65535"
                    ))
                })
        };
        let (cols, rows, depth) = (size("width")?, size("height")?, size("depth")?);
        let array = get(value, "samples")?.ok_or_else(|| required("samples"))?;
        let (samples, length) = if let Some(signed) = array.dyn_ref::<Int16Array>() {
            (Samples::Signed(signed.clone()), signed.length())
        } else if let Some(unsigned) = array.dyn_ref::<Uint16Array>() {
            (Samples::Unsigned(unsigned.clone()), unsigned.length())
        } else {
            return Err(argument(format!(
                "{which}.samples must be an Int16Array or a Uint16Array"
            )));
        };
        let expected = u64::from(cols) * u64::from(rows) * u64::from(depth);
        if u64::from(length) != expected {
            return Err(argument(format!(
                "{which}.samples holds {length} values, not width * height * depth = {expected}"
            )));
        }
        let row_dir = vec3(value, "rowDir")?.ok_or_else(|| required("rowDir"))?;
        let col_dir = vec3(value, "colDir")?.ok_or_else(|| required("colDir"))?;
        let normal_dir = vec3(value, "normalDir")?;
        let directions = Directions::check(which, row_dir, col_dir, normal_dir)?;
        let positions = match numbers(value, "positions")? {
            Some(flat) if flat.len() == usize::from(depth) * 3 => flat.as_chunks::<3>().0.to_vec(),
            Some(_) => {
                return Err(argument(format!(
                    "{which}.positions must hold 3 numbers per slice"
                )))
            }
            None => {
                let origin = vec3(value, "origin")?.ok_or_else(|| required("origin"))?;
                let spacing =
                    number(value, "sliceSpacingMm")?.ok_or_else(|| required("sliceSpacingMm"))?;
                let normal = directions.normal;
                (0..depth)
                    .map(|k| {
                        [0, 1, 2].map(|axis| origin[axis] + f64::from(k) * spacing * normal[axis])
                    })
                    .collect()
            }
        };
        directions.check_order(which, &positions)?;
        let per_slice = |key: &str, default: f64| -> Result<Vec<f64>, JsValue> {
            let values = match get(value, key)? {
                None => vec![default; usize::from(depth)],
                Some(one) if one.as_f64().is_some() => {
                    vec![one.as_f64().unwrap_or(default); usize::from(depth)]
                }
                Some(many) => list(&many, key)?,
            };
            // The bound keeps the largest modality value well inside f32.
            if values.len() != usize::from(depth) || !values.iter().all(|v| v.abs() < 1e30) {
                return Err(argument(format!(
                    "{which}.{key} must be a finite number, or one per slice"
                )));
            }
            Ok(values)
        };
        let spacing = |key: &str| number(value, key)?.ok_or_else(|| required(key));
        Ok(Self {
            samples,
            slopes: per_slice("rescaleSlope", 1.0)?,
            intercepts: per_slice("rescaleIntercept", 0.0)?,
            modality: text(value, "modality")?,
            geometry: SliceStackGeometry {
                rows,
                cols,
                row_vector: directions.row,
                col_vector: directions.col,
                positions,
                row_spacing_mm: spacing("rowSpacingMm")?,
                col_spacing_mm: spacing("colSpacingMm")?,
            },
        })
    }

    fn volume(self, plan: &VolumeFramePlan) -> Result<Volume, JsValue> {
        let plane = plan.width as usize * plan.height as usize;
        let mut values: Vec<f32> = Vec::new();
        values
            .try_reserve_exact(plane * plan.slices.len())
            .map_err(|_| memory_error())?;
        let mut signed = vec![0i16; plane];
        let mut unsigned = vec![0u16; plane];
        for &(_, slice) in &plan.slices {
            let (begin, end) = ((slice * plane) as u32, ((slice + 1) * plane) as u32);
            let (slope, intercept) = (self.slopes[slice], self.intercepts[slice]);
            let value = |stored: f64| (stored * slope + intercept) as f32;
            match &self.samples {
                Samples::Signed(samples) => {
                    samples.subarray(begin, end).copy_to(&mut signed);
                    values.extend(signed.iter().map(|&v| value(f64::from(v))));
                }
                Samples::Unsigned(samples) => {
                    samples.subarray(begin, end).copy_to(&mut unsigned);
                    values.extend(unsigned.iter().map(|&v| value(f64::from(v))));
                }
            }
        }
        plan.build_volume(values, self.modality).map_err(geometry)
    }
}

/// A volume's directions, exactly orthonormal.
struct Directions {
    row: [f64; 3],
    col: [f64; 3],
    normal: [f64; 3],
    /// Whether the page gave the normal, so that it must agree with the slices' order.
    given: bool,
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

impl Directions {
    /// How far a length may be from 1, and the cosine of a right angle from 0. Three decimals, as
    /// some scanners write, change them by 0.0017 at most.
    const TOLERANCE: f64 = 2e-3;

    /// A direction's length would otherwise act as a scale on the slices' distances, and axes that
    /// lean as a shear, both with a result that looks good. What is within the tolerance is made
    /// exact. An orientation that is no direction at all (NaN, zero) is left to the plan and its
    /// message.
    fn check(
        which: &str,
        row: [f64; 3],
        col: [f64; 3],
        normal: Option<[f64; 3]>,
    ) -> Result<Self, JsValue> {
        let unit = |key: &str, v: [f64; 3]| {
            let length = dot(v, v).sqrt();
            if (length - 1.0).abs() <= Self::TOLERANCE {
                Ok(v.map(|x| x / length))
            } else {
                Err(geometry(format!(
                    "{which}.{key} must be a unit vector, not {length} long"
                )))
            }
        };
        let direction = |key: &str, v: [f64; 3]| {
            if v.iter().all(|x| x.is_finite()) && v != [0.0; 3] {
                unit(key, v)
            } else {
                Ok(v)
            }
        };
        let (mut row, mut col) = (direction("rowDir", row)?, direction("colDir", col)?);
        if dot(row, col).abs() > Self::TOLERANCE {
            return Err(geometry(format!(
                "{which}.rowDir and colDir are not at right angles"
            )));
        }
        let normal = normal
            .map(|normal| {
                let normal = unit("normalDir", normal)?;
                if dot(normal, row).abs().max(dot(normal, col).abs()) > Self::TOLERANCE {
                    return Err(geometry(format!(
                        "{which}.normalDir is not at right angles to rowDir and colDir"
                    )));
                }
                Ok(normal)
            })
            .transpose()?;
        // Half the skew off each: what is left is its cube, so twice is exact.
        for _ in 0..2 {
            let half = dot(row, col) / 2.0;
            let square = |v: [f64; 3], other: [f64; 3]| {
                let v = [0, 1, 2].map(|a| v[a] - half * other[a]);
                v.map(|x| x / dot(v, v).sqrt())
            };
            (row, col) = (square(row, col), square(col, row));
        }
        let cross = [
            row[1] * col[2] - row[2] * col[1],
            row[2] * col[0] - row[0] * col[2],
            row[0] * col[1] - row[1] * col[0],
        ];
        let length = dot(cross, cross).sqrt();
        let mut out = Self {
            row,
            col,
            normal: cross.map(|x| x / length),
            given: normal.is_some(),
        };
        if let Some(normal) = normal {
            if dot(normal, out.normal) < 0.0 {
                out.normal = out.normal.map(|x| -x);
            }
        }
        Ok(out)
    }

    fn check_order(&self, which: &str, positions: &[[f64; 3]]) -> Result<(), JsValue> {
        let (Some(first), Some(last)) = (positions.first(), positions.last()) else {
            return Ok(());
        };
        let along = [0, 1, 2].map(|a| last[a] - first[a]);
        if self.given && dot(along, self.normal) < 0.0 {
            return Err(geometry(format!(
                "{which}.normalDir points the other way than the slices, which go from the first to the last"
            )));
        }
        Ok(())
    }
}

fn memory_error() -> JsValue {
    coded(
        "DV_REGISTRATION_MEMORY",
        "the two volumes don't fit in memory",
    )
}

/// For the instance itself: code's data, the stack, what a small call allocates.
const INSTANCE_BYTES: u64 = 16 * 1024 * 1024;

/// Both volumes, refused before the copy when they and the work on them (`options`: `None` for the
/// estimate alone) can't fit in wasm32's 4 GiB: an allocation that fails later would end the
/// instance. A straightened copy is counted next to its source, for both volumes: what the first
/// one's source leaves free need not fit the second.
fn volumes(
    fixed: &JsValue,
    moving: &JsValue,
    options: Option<&RegistrationOptions>,
) -> Result<(Volume, Volume), JsValue> {
    let (fixed, moving) = (
        Input::parse(fixed, "fixed")?,
        Input::parse(moving, "moving")?,
    );
    let plan = |input: &Input| plan_volume_from_geometry(&input.geometry).map_err(geometry);
    let (fixed_plan, moving_plan) = (plan(&fixed)?, plan(&moving)?);
    let built = |plan: &VolumeFramePlan| plan.built_geometry().map_err(geometry);
    let (fixed_built, moving_built) = (built(&fixed_plan)?, built(&moving_plan)?);
    let bytes = |cols: u32, rows: u32, slices: u32| {
        u64::from(cols) * u64::from(rows) * u64::from(slices) * 4
    };
    let mut need = registration_memory_bytes(&fixed_built, &moving_built, options)
        .saturating_add(INSTANCE_BYTES);
    for (plan, built) in [(&fixed_plan, &fixed_built), (&moving_plan, &moving_built)] {
        need = need.saturating_add(bytes(plan.width, plan.height, plan.depth));
        if plan.needs_deshear {
            need = need.saturating_add(bytes(built.cols, built.rows, built.num_slices));
        }
    }
    if need > u64::from(u32::MAX) {
        return Err(memory_error());
    }
    Ok((fixed.volume(&fixed_plan)?, moving.volume(&moving_plan)?))
}

fn object_or_nothing(options: JsValue) -> Result<JsValue, JsValue> {
    if options.is_undefined() || options.is_null() || options.is_object() {
        Ok(options)
    } else {
        Err(argument("options must be an object"))
    }
}

/// As the Node binding reads `EstimateTranslationOptions`.
fn translation_options(options: &JsValue) -> Result<TranslationOptions, JsValue> {
    let defaults = TranslationOptions::default();
    let min_overlap_mm = number(options, "minOverlapMm")?;
    Ok(TranslationOptions {
        fixed_modality: text(options, "fixedModality")?,
        moving_modality: text(options, "movingModality")?,
        min_overlap_mm: min_overlap_mm.unwrap_or(defaults.min_overlap_mm),
        max_shift_mm: number(options, "maxShiftMm")?,
        // An explicit minOverlapMm alone means exactly that; 0 turns the fraction off.
        min_overlap_fraction: match (number(options, "minOverlapFraction")?, min_overlap_mm) {
            (Some(f), _) if f <= 0.0 => None,
            (Some(f), _) => Some(f),
            (None, Some(_)) => None,
            (None, None) => defaults.min_overlap_fraction,
        },
    })
}

/// As the Node binding reads `RegisterVolumesOptions`.
fn registration_options(options: &JsValue) -> Result<RegistrationOptions, JsValue> {
    let defaults = RegistrationOptions::default();
    let metric = match text(options, "metric")?.as_deref() {
        None | Some("auto") => MetricChoice::Auto,
        Some("ncc") => MetricChoice::Ncc,
        Some("mattes-mi") | Some("mi") => MetricChoice::MattesMi,
        Some(other) => {
            return Err(argument(format!(
                "invalid metric '{other}'; expected 'auto', 'ncc' or 'mattes-mi'"
            )))
        }
    };
    let initialization = match text(options, "initialize")?.as_deref() {
        None | Some("translation") => Initialization::Translation,
        Some("centroid") => Initialization::Centroid,
        Some("none") => Initialization::None,
        Some("multi") => Initialization::Multi,
        Some(other) => {
            return Err(argument(format!(
            "invalid initialize '{other}'; expected 'translation', 'centroid', 'none' or 'multi'"
        )))
        }
    };
    let mask = match text(options, "mask")?.as_deref() {
        None | Some("auto") => MaskMode::Auto,
        Some("none") => MaskMode::None,
        Some(other) => {
            return Err(argument(format!(
                "invalid mask '{other}'; expected 'auto' or 'none'"
            )))
        }
    };
    let roi = match (vec3(options, "roiMinMm")?, vec3(options, "roiMaxMm")?) {
        (None, None) => None,
        (Some(lo), Some(hi)) => Some((lo, hi)),
        _ => return Err(argument("roiMinMm and roiMaxMm go together")),
    };
    let time_limit = match number(options, "timeLimitMs")? {
        None => defaults.time_limit,
        Some(ms) if ms.is_finite() && ms > 0.0 => {
            Some(Duration::try_from_secs_f64(ms / 1000.0).unwrap_or(Duration::MAX))
        }
        Some(_) => return Err(argument("timeLimitMs must be a positive number")),
    };
    let starts = match get(options, "starts")? {
        None => Vec::new(),
        Some(starts) => starts
            .dyn_into::<Array>()
            .map_err(|_| argument("starts must be an array of matrices"))?
            .iter()
            .enumerate()
            .map(|(index, start)| matrix(&start, &format!("starts[{index}]")))
            .collect::<Result<_, _>>()?,
    };
    Ok(RegistrationOptions {
        metric,
        fixed_modality: text(options, "fixedModality")?,
        moving_modality: text(options, "movingModality")?,
        initial_matrix: get(options, "initialMatrix")?
            .map(|value| matrix(&value, "initialMatrix"))
            .transpose()?,
        initialization,
        levels_mm: numbers(options, "levelsMm")?.unwrap_or(defaults.levels_mm),
        max_iterations: whole(options, "maxIterations")?.unwrap_or(defaults.max_iterations),
        time_limit,
        cancel: None,
        mask,
        roi,
        histogram_bins: whole(options, "histogramBins")?
            .map_or(defaults.histogram_bins, |bins| bins as usize),
        max_samples: whole(options, "maxSamples")?
            .map_or(defaults.max_samples, |samples| samples as usize),
        max_memory_bytes: match number(options, "maxMemoryBytes")? {
            None => defaults.max_memory_bytes,
            Some(bytes) if bytes > 0.0 => bytes as u64,
            Some(_) => return Err(argument("maxMemoryBytes must be a positive number")),
        },
        starts,
        max_rotation_deg: match number(options, "maxRotationDeg")? {
            None => defaults.max_rotation_deg,
            Some(degrees) if degrees.is_finite() && degrees > 0.0 => Some(degrees),
            Some(_) => None,
        },
    })
}

/// Milliseconds since it was made: `performance.now()`, or the date where there is none.
struct Clock {
    performance: Option<(JsValue, Function)>,
    started: f64,
}

impl Clock {
    fn start() -> Self {
        let performance = get(&js_sys::global(), "performance")
            .ok()
            .flatten()
            .and_then(|performance| {
                let now = get(&performance, "now").ok()??.dyn_into().ok()?;
                Some((performance, now))
            });
        let mut clock = Self {
            performance,
            started: 0.0,
        };
        clock.started = clock.now();
        clock
    }

    fn now(&self) -> f64 {
        self.performance
            .as_ref()
            .and_then(|(performance, now)| now.call0(performance).ok()?.as_f64())
            .unwrap_or_else(js_sys::Date::now)
    }

    fn elapsed_ms(&self) -> f64 {
        (self.now() - self.started).max(0.0)
    }
}

/// `onProgress` is called at each new level and after this many metric evaluations.
const PROGRESS_EVALUATIONS: u32 = 10;

struct Monitor {
    clock: Clock,
    on_progress: Option<Function>,
    /// What was last reported.
    reported: Cell<Option<(usize, u32)>>,
    /// Once the page said to stop it isn't called again.
    stopped: Cell<bool>,
    /// What `onProgress` threw: the call's error.
    thrown: RefCell<Option<JsValue>>,
}

impl RegistrationMonitor for Monitor {
    fn elapsed(&self) -> Duration {
        Duration::from_secs_f64(self.clock.elapsed_ms() / 1000.0)
    }

    fn proceed(&self, progress: &RegistrationProgress) -> bool {
        let Some(on_progress) = &self.on_progress else {
            return true;
        };
        if self.stopped.get() {
            return false;
        }
        if self.reported.get().is_some_and(|(level, evaluations)| {
            level == progress.level && progress.evaluations - evaluations < PROGRESS_EVALUATIONS
        }) {
            return true;
        }
        self.reported
            .set(Some((progress.level, progress.evaluations)));
        let event = Object::new();
        set(&event, "level", progress.level as f64);
        set(&event, "levels", progress.levels as f64);
        set(&event, "spacingMm", progress.spacing_mm);
        set(&event, "evaluations", progress.evaluations);
        set(&event, "elapsedMs", self.clock.elapsed_ms());
        let stop = match on_progress.call1(&JsValue::UNDEFINED, &event) {
            Ok(answer) => answer.as_bool() == Some(false),
            Err(error) => {
                *self.thrown.borrow_mut() = Some(error);
                true
            }
        };
        self.stopped.set(stop);
        !stop
    }
}

fn js_numbers(values: &[f64]) -> Array {
    values.iter().map(|&v| JsValue::from_f64(v)).collect()
}

/// A fast moving -> fixed translation of two volumes the page holds: the Node binding's
/// `estimateTranslation`, with its options, result and messages. Synchronous: call it in a worker.
#[wasm_bindgen(js_name = estimateTranslation)]
pub fn estimate_translation_js(
    fixed: &JsRegistrationVolume,
    moving: &JsRegistrationVolume,
    options: Option<JsEstimateTranslationOptions>,
) -> Result<JsTranslationEstimate, JsValue> {
    let clock = Clock::start();
    let options = object_or_nothing(options.map_or(JsValue::UNDEFINED, JsValue::from))?;
    let options = translation_options(&options)?;
    let (fixed, moving) = volumes(fixed, moving, None)?;
    let estimate = estimate_translation(&fixed, &moving, &options)
        .map_err(|error| registration_error(&error))?;
    let out = Object::new();
    set(&out, "matrix", js_numbers(&estimate.matrix));
    set(&out, "translationMm", js_numbers(&estimate.translation_mm));
    set(&out, "confidence", estimate.confidence);
    set(&out, "peakCorrelation", estimate.peak_correlation);
    set(
        &out,
        "secondPeakCorrelation",
        estimate.second_peak_correlation,
    );
    set(&out, "overlapMm", estimate.overlap_mm);
    let profiles: Array = estimate
        .profiles
        .iter()
        .map(|&p| JsValue::from(p))
        .collect();
    set(&out, "profiles", profiles);
    set(&out, "timingMs", clock.elapsed_ms());
    set(&out, "channelAgreement", estimate.channel_agreement);
    set(&out, "xyCorrelation", estimate.xy_correlation);
    set(&out, "minOverlapMm", estimate.min_overlap_mm);
    Ok(out.unchecked_into())
}

/// Rigid (6-DOF) registration of `moving` onto `fixed`, two volumes the page holds: the Node
/// binding's `registerVolumes`, with its options, result and messages. Synchronous: call it in a
/// worker. `onProgress` is called before the first level, at each level and every 10 metric
/// evaluations; when it returns `false` the call throws (code `DV_REGISTRATION_CANCELLED`), and
/// what it throws is thrown on.
#[wasm_bindgen(js_name = registerVolumes)]
pub fn register_volumes_js(
    fixed: &JsRegistrationVolume,
    moving: &JsRegistrationVolume,
    options: Option<JsRegisterVolumesOptions>,
    #[wasm_bindgen(js_name = onProgress)] on_progress: Option<JsOnProgress>,
) -> Result<JsRegistrationResult, JsValue> {
    let options = object_or_nothing(options.map_or(JsValue::UNDEFINED, JsValue::from))?;
    let options = registration_options(&options)?;
    let on_progress = on_progress
        .map(|value| JsValue::from(value).dyn_into::<Function>())
        .transpose()
        .map_err(|_| argument("onProgress must be a function"))?;
    let (fixed, moving) = volumes(fixed, moving, Some(&options))?;
    let monitor = Monitor {
        clock: Clock::start(),
        on_progress,
        reported: Cell::new(None),
        stopped: Cell::new(false),
        thrown: RefCell::new(None),
    };
    let result = register_rigid_monitored(&fixed, &moving, &options, &monitor);
    if let Some(error) = monitor.thrown.take() {
        return Err(error);
    }
    let result = result.map_err(|error| registration_error(&error))?;

    let out = Object::new();
    for (key, values) in [
        ("matrix", &result.matrix[..]),
        ("rotationDeg", &result.rotation_deg),
        ("translationMm", &result.translation_mm),
        ("centerMm", &result.center_mm),
    ] {
        set(&out, key, js_numbers(values));
    }
    for (key, value) in [
        ("metricValue", result.metric_value),
        ("initialMetricValue", result.initial_metric_value),
        ("normalizedMetric", result.normalized_metric),
        ("overlapFraction", result.overlap_fraction),
        ("quality", result.quality),
        ("iterations", f64::from(result.iterations)),
        ("metricEvaluations", f64::from(result.metric_evaluations)),
        ("timingMs", result.timing_ms),
        ("workingBytes", result.working_bytes as f64),
        ("bodyMetric", result.body_metric),
        ("bodyOverlapFraction", result.body_overlap_fraction),
        ("rotationAngleDeg", result.rotation_angle_deg),
    ] {
        set(&out, key, value);
    }
    for (key, value) in [
        ("metric", result.metric.as_str()),
        ("qualityLabel", result.quality_label),
        ("initialization", result.initialization),
        ("stopReason", result.stop_reason.as_str()),
    ] {
        set(&out, key, value);
    }
    set(&out, "converged", result.converged);
    set(&out, "plausible", result.plausible);
    if let Some(consistent) = result.consistent {
        set(&out, "consistent", consistent);
    }
    let levels: Array = result
        .levels
        .iter()
        .map(|level| {
            let entry = Object::new();
            set(&entry, "spacingMm", level.spacing_mm);
            set(&entry, "iterations", level.iterations);
            set(&entry, "metricEvaluations", level.metric_evaluations);
            set(&entry, "metricValue", level.metric_value);
            JsValue::from(entry)
        })
        .collect();
    set(&out, "levels", levels);
    let starts: Array = result
        .starts
        .iter()
        .map(|start| {
            let entry = Object::new();
            set(&entry, "start", start.start.as_str());
            set(&entry, "matrix", js_numbers(&start.matrix));
            set(&entry, "normalizedMetric", start.normalized_metric);
            set(&entry, "quality", start.quality);
            set(&entry, "qualityLabel", start.quality_label);
            set(&entry, "rotationAngleDeg", start.rotation_angle_deg);
            set(&entry, "plausible", start.plausible);
            set(&entry, "agrees", start.agrees);
            set(&entry, "refined", start.refined);
            JsValue::from(entry)
        })
        .collect();
    set(&out, "starts", starts);
    Ok(out.unchecked_into())
}

#[cfg(test)]
mod tests {
    use dcmnorm::dicom_io::{
        read_dicom_json_with_options, read_spatial_registration, DicomJsonFormat,
        DicomJsonReadOptions, SPATIAL_REGISTRATION_SOP_CLASS_UID,
    };
    use serde_json::{json, Value as Json};

    use super::write_spatial_registration_impl;

    const CT: &str = "1.2.840.10008.5.1.4.1.1.2";
    const FIXED_FOR: &str = "2.25.111111111111111111111111111111111111";
    const MOVING_FOR: &str = "2.25.222222222222222222222222222222222222";

    fn matrix() -> Vec<f64> {
        let (c, s) = (0.1f64.cos(), 0.1f64.sin());
        vec![
            c, -s, 0.0, 12.5, s, c, 0.0, -3.25, 0.0, 0.0, 1.0, 7.0, 0.0, 0.0, 0.0, 1.0,
        ]
    }

    fn spec() -> Json {
        json!({
            "sopInstanceUid": "2.25.7001",
            "seriesInstanceUid": "2.25.7002",
            "matrix": matrix(),
            "registrationType": "manual",
            "fixed": {
                "frameOfReferenceUid": FIXED_FOR, "studyInstanceUid": "2.25.3001",
                "seriesInstanceUid": "2.25.5001",
                "instances": [ { "sopClassUid": CT, "sopInstanceUid": "2.25.5001001" } ]
            },
            "moving": {
                "frameOfReferenceUid": MOVING_FOR, "studyInstanceUid": "2.25.3001",
                "seriesInstanceUid": "2.25.6001",
                "instances": [ { "sopClassUid": CT, "sopInstanceUid": "2.25.6001001" } ]
            },
            "patient": { "patientName": "SYNTHETIC^PATIENT", "patientId": "SYN-REG-W" }
        })
    }

    #[test]
    fn impl_round_trips() {
        let written =
            write_spatial_registration_impl(&spec().to_string(), None, "20261212", "101500")
                .unwrap();
        assert_eq!(written.sop_instance_uid, "2.25.7001");
        assert_eq!(written.series_instance_uid, "2.25.7002");
        let parsed: Json = serde_json::from_str(&written.dataset).unwrap();
        assert_eq!(
            parsed["00080016"]["Value"][0],
            SPATIAL_REGISTRATION_SOP_CLASS_UID
        );
        assert_eq!(parsed["00080018"]["Value"][0], "2.25.7001");
        assert_eq!(parsed["00080023"]["Value"][0], "20261212");
        assert_eq!(parsed["00080033"]["Value"][0], "101500");
        // No private marker: the viewer adds its own before encoding.
        assert!(parsed
            .as_object()
            .unwrap()
            .keys()
            .all(|k| u16::from_str_radix(&k[..4], 16).unwrap() % 2 == 0));
        let object = read_dicom_json_with_options(
            &written.dataset,
            DicomJsonReadOptions {
                format: DicomJsonFormat::Standard,
                ..Default::default()
            },
        )
        .unwrap();
        let registration = read_spatial_registration(&object).unwrap();
        let items = registration["registrations"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["isIdentity"], true);
        assert_eq!(items[1]["frameOfReferenceUid"], MOVING_FOR);
        let read: Vec<f64> = items[1]["matrix"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap())
            .collect();
        assert_eq!(read.len(), 16);
        for (a, b) in read.iter().zip(matrix()) {
            assert!((a - b).abs() < 1e-9, "{read:?}");
        }
    }

    #[test]
    fn impl_rejects_same_frame() {
        let mut s = spec();
        s["moving"]["frameOfReferenceUid"] = json!(FIXED_FOR);
        let error = write_spatial_registration_impl(&s.to_string(), None, "20261212", "101500")
            .unwrap_err();
        assert!(error.contains("already registered"), "{error}");
    }

    #[test]
    fn impl_requires_uids_without_a_generator() {
        let mut s = spec();
        s.as_object_mut().unwrap().remove("sopInstanceUid");
        let error = write_spatial_registration_impl(&s.to_string(), None, "20261212", "101500")
            .unwrap_err();
        assert!(
            error.contains("sopInstanceUid is required here (no UID generator)"),
            "{error}"
        );
    }

    #[test]
    fn impl_rejects_bad_json_and_bad_copy_from() {
        let error =
            write_spatial_registration_impl("{not json", None, "20261212", "101500").unwrap_err();
        assert!(error.contains("spec"), "{error}");
        let error = write_spatial_registration_impl(
            &spec().to_string(),
            Some(b"not dicom"),
            "20261212",
            "101500",
        )
        .unwrap_err();
        assert!(error.contains("copyFrom"), "{error}");
        // A few bytes read as an empty dataset: refused for having no study, not used as a blank source.
        let error = write_spatial_registration_impl(
            &spec().to_string(),
            Some(b"abc"),
            "20261212",
            "101500",
        )
        .unwrap_err();
        assert!(error.contains("StudyInstanceUID"), "{error}");
    }
}
