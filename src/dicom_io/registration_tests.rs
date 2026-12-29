//! Registration against synthetic anatomy with KNOWN transforms, for every CT / MR / PT pairing.
//!
//! The phantom is a torso defined analytically in the FIXED patient frame (body with a
//! subcutaneous fat layer, two unequal lungs, heart, liver, kidneys, segmented spine, bladder,
//! and for CT a table under the patient). Each modality renders it its own way: CT in HU, MR with
//! a T1-like contrast, a smooth bias field and noise, PET as blurred uptake (counts, not SUV)
//! with multiplicative noise on a coarse 4 mm grid. A moving volume is the same anatomy seen
//! through a known rigid transform T (moving -> fixed): its voxel at moving-patient point p shows
//! the anatomy at T p. Volumes differ in voxel size, slice thickness, field of view and (for one
//! MR) orientation, so the tests exercise anisotropy and resampling, not just the optimizer.
//!
//! Errors are reported as the rotation angle of `T_est * T_true^-1` and the target registration
//! error (TRE) at landmarks spread through the torso.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use rayon::prelude::*;

use super::registration::{
    estimate_translation, mat_inverse, mat_mul, register_rigid, register_rigid_monitored,
    rigid_about, rotation_angle_deg, transform_point, translation_matrix, Initialization, Mat4,
    MetricChoice, MetricKind, RegistrationError, RegistrationMonitor, RegistrationOptions,
    RegistrationProgress, RegistrationResult, StopReason, TranslationOptions,
};
use super::volume::Volume;

type Vec3 = [f64; 3];

/// The default options without the wall-clock time limit. These tests measure accuracy, and a
/// time limit makes the result depend on machine load: a CPU-starved run (the whole suite in
/// parallel) stops at the limit with an unconverged transform. The time-limit test sets its own.
fn untimed() -> RegistrationOptions {
    RegistrationOptions {
        time_limit: None,
        ..Default::default()
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Modality {
    Ct,
    Mr,
    Pt,
}

impl Modality {
    fn code(self) -> &'static str {
        match self {
            Self::Ct => "CT",
            Self::Mr => "MR",
            Self::Pt => "PT",
        }
    }
}

/// Soft membership of an axis-aligned ellipsoid, edge width `w` mm.
fn ellipsoid(p: Vec3, c: Vec3, s: Vec3, w: f64) -> f64 {
    let q = ((p[0] - c[0]) / s[0]).powi(2)
        + ((p[1] - c[1]) / s[1]).powi(2)
        + ((p[2] - c[2]) / s[2]).powi(2);
    let d = (q.sqrt() - 1.0) * s[0].min(s[1]).min(s[2]);
    (0.5 - d / w).clamp(0.0, 1.0)
}

fn ellipse_cylinder(p: Vec3, c: [f64; 2], a: f64, b: f64, w: f64) -> f64 {
    let q = ((p[0] - c[0]) / a).powi(2) + ((p[1] - c[1]) / b).powi(2);
    let d = (q.sqrt() - 1.0) * a.min(b);
    (0.5 - d / w).clamp(0.0, 1.0)
}

/// Tissue fractions at a fixed-frame point.
struct Tissues {
    body: f64,
    fat: f64,
    lung: f64,
    heart: f64,
    liver: f64,
    kidney: f64,
    bladder: f64,
    bone: f64,
    marrow_wave: f64,
    table: f64,
}

fn tissues(p: Vec3, w: f64) -> Tissues {
    let z = p[2];
    let a = 160.0 + 15.0 * (z / 70.0).sin();
    let b = 108.0 + 8.0 * (z / 90.0).cos();
    let caps = ((z + 230.0) / w + 0.5).clamp(0.0, 1.0) * ((210.0 - z) / w + 0.5).clamp(0.0, 1.0);
    let body = ellipse_cylinder(p, [0.0, 0.0], a, b, w) * caps;
    let inner = ellipse_cylinder(p, [0.0, 0.0], a - 16.0, b - 14.0, w) * caps;
    let heart = ellipsoid(p, [25.0, 5.0, 20.0], [45.0, 40.0, 42.0], w);
    let lung = (ellipsoid(p, [82.0, 0.0, 65.0], [45.0, 55.0, 85.0], w)
        + ellipsoid(p, [-75.0, -5.0, 75.0], [52.0, 62.0, 92.0], w))
    .min(1.0)
        * (1.0 - heart);
    let liver = ellipsoid(p, [-62.0, 8.0, -42.0], [75.0, 60.0, 55.0], w) * (1.0 - lung);
    let kidney = (ellipsoid(p, [66.0, 55.0, -92.0], [22.0, 18.0, 45.0], w)
        + ellipsoid(p, [-64.0, 58.0, -100.0], [21.0, 17.0, 44.0], w))
    .min(1.0);
    let bladder = ellipsoid(p, [0.0, -10.0, -185.0], [40.0, 35.0, 30.0], w);
    // Spine, plus the non-periodic bone a real torso has: scapulae and sternum up top, iliac
    // wings below (a spine alone is periodic every vertebra, ~28 mm).
    let spine = ellipse_cylinder(p, [0.0, 78.0], 17.0, 15.0, w) * caps;
    let girdle = ellipsoid(p, [-105.0, 70.0, 112.0], [30.0, 12.0, 38.0], w)
        + ellipsoid(p, [108.0, 68.0, 108.0], [28.0, 12.0, 40.0], w)
        + ellipsoid(p, [0.0, -95.0, 70.0], [12.0, 7.0, 55.0], w)
        + ellipsoid(p, [-92.0, 45.0, -128.0], [38.0, 30.0, 26.0], w)
        + ellipsoid(p, [95.0, 42.0, -132.0], [36.0, 30.0, 25.0], w);
    let bone = (spine + girdle.min(1.0) * body).min(1.0);
    let marrow_wave = 0.5 + 0.5 * (2.0 * std::f64::consts::PI * z / 28.0).cos();
    let table = if (p[0].abs() < 220.0) && p[1] > 126.0 && p[1] < 138.0 {
        1.0
    } else {
        0.0
    };
    Tissues {
        body,
        fat: (body - inner).max(0.0),
        lung,
        heart,
        liver,
        kidney,
        bladder,
        bone,
        marrow_wave,
        table,
    }
}

fn noise(seed: u64, index: usize) -> f64 {
    // Sum of four uniforms: roughly Gaussian, unit variance.
    let mut total = 0.0;
    for k in 0..4u64 {
        let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ (index as u64).wrapping_mul(0xBF58_476D_1CE4_E5B9)
            ^ k.wrapping_mul(0x94D0_49BB_1331_11EB);
        x ^= x >> 31;
        x = x.wrapping_mul(0xD6E8_FEB8_6659_FD93);
        x ^= x >> 32;
        total += (x >> 11) as f64 / (1u64 << 53) as f64;
    }
    (total - 2.0) * (3.0f64).sqrt()
}

fn value(modality: Modality, p: Vec3, seed: u64, index: usize) -> f64 {
    match modality {
        Modality::Ct => {
            let t = tissues(p, 1.0);
            let soft = 45.0;
            let mut v = -1000.0 * (1.0 - t.body) + t.body * soft;
            v += t.fat * (-100.0 - soft);
            v += t.lung * (-850.0 - soft) * t.body;
            v += t.liver * 20.0 + t.heart * (-5.0) + t.kidney * (-10.0) + t.bladder * (-35.0);
            v += t.bone * (300.0 + 450.0 * t.marrow_wave);
            v += t.table * (1.0 - t.body) * 1300.0;
            v + 8.0 * noise(seed, index)
        }
        Modality::Mr => {
            let t = tissues(p, 1.5);
            let mut v = t.body * 380.0;
            v += t.fat * (950.0 - 380.0);
            v += t.lung * (40.0 - 380.0) * t.body;
            v += t.liver * 120.0 + t.heart * (-160.0) + t.kidney * (-60.0) + t.bladder * (-300.0);
            v += t.bone * (120.0 + 350.0 * t.marrow_wave - 380.0);
            let bias =
                1.0 + 0.25 * (p[0] / 150.0).sin() * (p[2] / 200.0).cos() + 0.1 * (p[1] / 120.0);
            (v * bias + 15.0 * noise(seed, index)).max(0.0)
        }
        Modality::Pt => {
            let t = tissues(p, 7.0);
            let mut suv = t.body * 1.0;
            suv += t.fat * (0.4 - 1.0);
            suv += t.lung * (0.35 - 1.0) * t.body;
            suv += t.liver * 1.5 + t.heart * 3.0 + t.kidney * 4.0 + t.bladder * 11.0 + t.bone * 0.3;
            let counts = suv * 4200.0; // Bq/ml for a 70 kg patient; nothing assumes SUV
            (counts * (1.0 + 0.12 * noise(seed, index))).max(0.0)
        }
    }
}

struct Grid {
    cols: u32,
    rows: u32,
    slices: u32,
    col_spacing: f64,
    row_spacing: f64,
    slice_spacing: f64,
    origin: Vec3,
    row_vector: Vec3,
    col_vector: Vec3,
}

fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

/// An axial grid centred on `center` (moving-patient coordinates).
fn axial(
    cols: u32,
    rows: u32,
    slices: u32,
    spacing: f64,
    slice_spacing: f64,
    center: Vec3,
) -> Grid {
    Grid {
        cols,
        rows,
        slices,
        col_spacing: spacing,
        row_spacing: spacing,
        slice_spacing,
        origin: [
            center[0] - (cols - 1) as f64 * spacing / 2.0,
            center[1] - (rows - 1) as f64 * spacing / 2.0,
            center[2] - (slices - 1) as f64 * slice_spacing / 2.0,
        ],
        row_vector: [1.0, 0.0, 0.0],
        col_vector: [0.0, 1.0, 0.0],
    }
}

/// The anatomy seen through `moving_to_fixed`, sampled on `grid` (moving-patient coordinates).
fn synthetic_volume(modality: Modality, grid: &Grid, moving_to_fixed: &Mat4, seed: u64) -> Volume {
    let normal = cross(grid.row_vector, grid.col_vector);
    let plane = (grid.cols * grid.rows) as usize;
    let mut samples = vec![0f32; plane * grid.slices as usize];
    samples
        .par_chunks_mut(plane)
        .enumerate()
        .for_each(|(k, out)| {
            for r in 0..grid.rows as usize {
                for c in 0..grid.cols as usize {
                    let p = [0, 1, 2].map(|a| {
                        grid.origin[a]
                            + grid.row_vector[a] * c as f64 * grid.col_spacing
                            + grid.col_vector[a] * r as f64 * grid.row_spacing
                            + normal[a] * k as f64 * grid.slice_spacing
                    });
                    let index = k * plane + r * grid.cols as usize + c;
                    out[r * grid.cols as usize + c] =
                        value(modality, transform_point(moving_to_fixed, p), seed, index) as f32;
                }
            }
        });
    let z0 = normal[0] * grid.origin[0] + normal[1] * grid.origin[1] + normal[2] * grid.origin[2];
    Volume {
        samples,
        rows: grid.rows,
        cols: grid.cols,
        num_slices: grid.slices,
        origin: grid.origin,
        row_vector: grid.row_vector,
        col_vector: grid.col_vector,
        slice_normal: normal,
        col_spacing_mm: grid.col_spacing,
        row_spacing_mm: grid.row_spacing,
        slice_zs: (0..grid.slices)
            .map(|k| z0 + k as f64 * grid.slice_spacing)
            .collect(),
        modality: Some(modality.code().to_owned()),
        frame_of_reference_uid: None,
        series_instance_uid: None,
        study_instance_uid: None,
        gantry_tilt_deg: 0.0,
        desheared: false,
        warning: None,
    }
}

fn fixed_grid(modality: Modality) -> Grid {
    match modality {
        Modality::Ct => axial(256, 256, 90, 1.5, 3.0, [0.0, 10.0, 0.0]),
        Modality::Mr => axial(224, 192, 52, 1.8, 5.0, [0.0, 0.0, -10.0]),
        Modality::Pt => axial(110, 110, 72, 4.0, 4.0, [0.0, 0.0, 0.0]),
    }
}

/// Moving grids: different voxel sizes, fields of view and centres; the MR is CORONAL.
fn moving_grid(modality: Modality) -> Grid {
    match modality {
        Modality::Ct => axial(240, 240, 110, 1.7, 2.5, [5.0, 25.0, 20.0]),
        Modality::Mr => {
            // Coronal: columns along patient left, rows head -> foot, slices anterior -> posterior.
            let (cols, rows, slices, spacing, slice_spacing) = (200u32, 170u32, 56u32, 2.0, 4.0);
            Grid {
                cols,
                rows,
                slices,
                col_spacing: spacing,
                row_spacing: spacing,
                slice_spacing,
                origin: [-((cols - 1) as f64) * spacing / 2.0, -110.0, 150.0],
                row_vector: [1.0, 0.0, 0.0],
                col_vector: [0.0, 0.0, -1.0],
            }
        }
        Modality::Pt => axial(100, 100, 80, 4.0, 3.27, [10.0, 15.0, 30.0]),
    }
}

/// The known moving -> fixed transform: 3 / -4 / 6 degrees about a point off-centre, plus a
/// 14 / -11 / 32 mm shift (the 32 mm S-I offset is the current/prior case).
fn known_transform() -> Mat4 {
    rigid_about(
        3f64.to_radians(),
        -4f64.to_radians(),
        6f64.to_radians(),
        [14.0, -11.0, 32.0],
        [10.0, 20.0, 0.0],
    )
}

/// Landmarks in the fixed frame, spread through the torso the fixed and moving scans share.
const LANDMARKS: [Vec3; 9] = [
    [0.0, 0.0, 0.0],
    [80.0, 0.0, 60.0],
    [-75.0, -5.0, 70.0],
    [25.0, 5.0, 20.0],
    [-60.0, 8.0, -40.0],
    [66.0, 55.0, -80.0],
    [0.0, 78.0, 40.0],
    [-120.0, -40.0, -20.0],
    [110.0, 60.0, 10.0],
];

struct Errors {
    rotation_deg: f64,
    tre_mean: f64,
    tre_max: f64,
}

fn errors(estimated: &Mat4, truth: &Mat4) -> Errors {
    let residual = mat_mul(estimated, &mat_inverse(truth).unwrap());
    let truth_inverse = mat_inverse(truth).unwrap();
    let tre: Vec<f64> = LANDMARKS
        .iter()
        .map(|&p_fixed| {
            let p_moving = transform_point(&truth_inverse, p_fixed);
            let e = transform_point(estimated, p_moving);
            ((e[0] - p_fixed[0]).powi(2)
                + (e[1] - p_fixed[1]).powi(2)
                + (e[2] - p_fixed[2]).powi(2))
            .sqrt()
        })
        .collect();
    Errors {
        rotation_deg: rotation_angle_deg(&residual),
        tre_mean: tre.iter().sum::<f64>() / tre.len() as f64,
        tre_max: tre.iter().cloned().fold(0.0, f64::max),
    }
}

fn run_pair(fixed: Modality, moving: Modality) -> (RegistrationResult, Errors) {
    run_pair_with(fixed, moving, known_transform())
}

fn run_pair_with(fixed: Modality, moving: Modality, truth: Mat4) -> (RegistrationResult, Errors) {
    let identity = translation_matrix([0.0; 3]);
    let fixed_volume = synthetic_volume(fixed, &fixed_grid(fixed), &identity, 1);
    let moving_volume = synthetic_volume(moving, &moving_grid(moving), &truth, 2);
    let result = register_rigid(&fixed_volume, &moving_volume, &untimed()).unwrap();
    let e = errors(&result.matrix, &truth);
    eprintln!(
        "{}->{}: metric {} {:.4} (start {:.4}) quality {:.2} {} | rotation error {:.3} deg, TRE mean {:.2} mm max {:.2} mm | init {} | {} iterations, {} evaluations, {:.0} ms, {:.0} MB working",
        moving.code(),
        fixed.code(),
        result.metric.as_str(),
        result.metric_value,
        result.initial_metric_value,
        result.quality,
        result.quality_label,
        e.rotation_deg,
        e.tre_mean,
        e.tre_max,
        result.initialization,
        result.iterations,
        result.metric_evaluations,
        result.timing_ms,
        result.working_bytes as f64 / 1e6,
    );
    (result, e)
}

fn assert_recovered(fixed: Modality, moving: Modality, max_rotation_deg: f64, max_tre_mm: f64) {
    let (result, e) = run_pair(fixed, moving);
    let expected_metric = if fixed == moving {
        MetricKind::Ncc
    } else {
        MetricKind::MattesMi
    };
    assert_eq!(result.metric, expected_metric);
    assert!(
        e.rotation_deg < max_rotation_deg && e.tre_max < max_tre_mm,
        "{}->{}: rotation error {:.3} deg, TRE max {:.2} mm",
        moving.code(),
        fixed.code(),
        e.rotation_deg,
        e.tre_max
    );
    assert!(
        result.quality >= 0.4,
        "quality {} for a correct registration",
        result.quality
    );
}

#[test]
fn ct_to_ct_recovers_a_known_rigid_transform() {
    assert_recovered(Modality::Ct, Modality::Ct, 0.5, 1.5);
}

#[test]
fn mr_to_mr_recovers_a_known_rigid_transform_from_a_coronal_stack() {
    assert_recovered(Modality::Mr, Modality::Mr, 0.75, 2.0);
}

#[test]
fn pt_to_pt_recovers_a_known_rigid_transform() {
    assert_recovered(Modality::Pt, Modality::Pt, 1.0, 3.0);
}

#[test]
fn pt_to_ct_recovers_a_known_rigid_transform() {
    assert_recovered(Modality::Ct, Modality::Pt, 1.5, 4.0);
}

#[test]
fn mr_to_ct_recovers_a_known_rigid_transform() {
    assert_recovered(Modality::Ct, Modality::Mr, 1.0, 3.0);
}

#[test]
fn pt_to_mr_recovers_a_known_rigid_transform() {
    assert_recovered(Modality::Mr, Modality::Pt, 1.5, 4.0);
}

#[test]
fn ct_to_mr_recovers_a_known_rigid_transform() {
    assert_recovered(Modality::Mr, Modality::Ct, 1.0, 3.0);
}

/// Capture range: a 12 degree in-plane rotation plus 6 / -5 degrees out of plane and a 55 mm
/// S-I offset, from the automatic initialization (translation only).
#[test]
fn large_rotations_are_recovered_for_same_and_cross_modality() {
    let truth = rigid_about(
        6f64.to_radians(),
        -5f64.to_radians(),
        12f64.to_radians(),
        [-18.0, 9.0, 55.0],
        [0.0, 30.0, 10.0],
    );
    for (fixed, moving, max_rotation, max_tre) in [
        (Modality::Ct, Modality::Ct, 0.5, 1.5),
        (Modality::Ct, Modality::Pt, 1.5, 4.0),
        (Modality::Mr, Modality::Mr, 0.75, 2.0),
    ] {
        let (_, e) = run_pair_with(fixed, moving, truth);
        assert!(
            e.rotation_deg < max_rotation && e.tre_max < max_tre,
            "{}->{}: {:.3} deg, {:.2} mm",
            moving.code(),
            fixed.code(),
            e.rotation_deg,
            e.tre_max
        );
    }
}

#[test]
fn translation_estimate_finds_a_large_si_offset_and_table_shift() {
    for (fixed, moving) in [
        (Modality::Ct, Modality::Ct),
        (Modality::Mr, Modality::Mr),
        (Modality::Pt, Modality::Pt),
        (Modality::Ct, Modality::Pt),
    ] {
        let truth = translation_matrix([6.0, -14.0, 41.0]);
        let f = synthetic_volume(fixed, &fixed_grid(fixed), &translation_matrix([0.0; 3]), 3);
        let m = synthetic_volume(moving, &moving_grid(moving), &truth, 4);
        let estimate = estimate_translation(&f, &m, &TranslationOptions::default()).unwrap();
        let e = errors(&estimate.matrix, &truth);
        eprintln!(
            "translation {}->{}: [{:.2}, {:.2}, {:.2}] (truth [6, -14, 41]) confidence {:.2} peak {:.3} second {:.3} profiles {:?} {:.0} ms",
            moving.code(),
            fixed.code(),
            estimate.translation_mm[0],
            estimate.translation_mm[1],
            estimate.translation_mm[2],
            estimate.confidence,
            estimate.peak_correlation,
            estimate.second_peak_correlation,
            estimate.profiles,
            estimate.timing_ms
        );
        assert!(
            (estimate.translation_mm[2] - 41.0).abs() < 2.0,
            "{}->{} dz {}",
            moving.code(),
            fixed.code(),
            estimate.translation_mm[2]
        );
        assert!(
            e.tre_max < 4.0,
            "{}->{} TRE {}",
            moving.code(),
            fixed.code(),
            e.tre_max
        );
        assert!(
            estimate.confidence > 0.3,
            "confidence {}",
            estimate.confidence
        );
    }
}

#[test]
fn registration_is_deterministic_across_runs_and_thread_counts() {
    let f = synthetic_volume(
        Modality::Ct,
        &fixed_grid(Modality::Ct),
        &translation_matrix([0.0; 3]),
        5,
    );
    let m = synthetic_volume(
        Modality::Ct,
        &moving_grid(Modality::Ct),
        &known_transform(),
        6,
    );
    let options = RegistrationOptions {
        levels_mm: vec![8.0, 4.0],
        ..untimed()
    };
    let a = register_rigid(&f, &m, &options).unwrap();
    let b = rayon::ThreadPoolBuilder::new()
        .num_threads(1)
        .build()
        .unwrap()
        .install(|| register_rigid(&f, &m, &options).unwrap());
    let c = rayon::ThreadPoolBuilder::new()
        .num_threads(3)
        .build()
        .unwrap()
        .install(|| register_rigid(&f, &m, &options).unwrap());
    assert_eq!(a.matrix.map(f64::to_bits), b.matrix.map(f64::to_bits));
    assert_eq!(a.matrix.map(f64::to_bits), c.matrix.map(f64::to_bits));
    assert_eq!(a.metric_evaluations, c.metric_evaluations);
}

#[test]
fn identical_volumes_register_to_identity() {
    let f = synthetic_volume(
        Modality::Ct,
        &fixed_grid(Modality::Ct),
        &translation_matrix([0.0; 3]),
        7,
    );
    let result = register_rigid(&f, &f, &untimed()).unwrap();
    let e = errors(&result.matrix, &translation_matrix([0.0; 3]));
    assert!(
        e.rotation_deg < 0.05 && e.tre_max < 0.2,
        "rotation {} TRE {}",
        e.rotation_deg,
        e.tre_max
    );
    assert!(result.normalized_metric > 0.99);
    assert_eq!(result.quality_label, "good");
}

#[test]
fn cancel_and_time_limit_stop_the_registration() {
    let f = synthetic_volume(
        Modality::Pt,
        &fixed_grid(Modality::Pt),
        &translation_matrix([0.0; 3]),
        8,
    );
    let m = synthetic_volume(
        Modality::Pt,
        &moving_grid(Modality::Pt),
        &known_transform(),
        9,
    );
    let cancel = Arc::new(AtomicBool::new(true));
    let cancelled = register_rigid(
        &f,
        &m,
        &RegistrationOptions {
            cancel: Some(cancel),
            ..untimed()
        },
    );
    assert!(matches!(cancelled, Err(RegistrationError::Cancelled)));

    let limited = register_rigid(
        &f,
        &m,
        &RegistrationOptions {
            time_limit: Some(Duration::from_millis(1)),
            initialization: Initialization::None,
            ..untimed()
        },
    )
    .unwrap();
    assert_eq!(limited.stop_reason, StopReason::TimeLimit);
    assert!(!limited.converged);
    // Stopped at the (wrong) identity start: the quality must say so.
    assert_eq!(
        limited.quality_label, "poor",
        "quality {} at a 32 mm misregistration",
        limited.quality
    );
}

/// Says stop the `stop_at`-th time a first pyramid level starts (0: never), and records the levels.
struct StopAtFirstLevel {
    stop_at: usize,
    levels: std::cell::RefCell<Vec<usize>>,
}

impl RegistrationMonitor for StopAtFirstLevel {
    fn elapsed(&self) -> Duration {
        Duration::ZERO
    }

    fn proceed(&self, progress: &RegistrationProgress) -> bool {
        let mut levels = self.levels.borrow_mut();
        if levels.last() != Some(&progress.level) {
            levels.push(progress.level);
        }
        self.stop_at == 0 || levels.iter().filter(|&&l| l == 1).count() < self.stop_at
    }
}

/// An MR pair that NCC can't match is tried again with mutual information, and several starts run
/// one after another: a stop during any of them is a cancelled registration, not a result.
#[test]
fn a_monitor_stops_a_retry_and_a_later_start() {
    let grid = axial(96, 96, 45, 4.0, 6.0, [0.0, 10.0, 0.0]);
    let f = synthetic_volume(Modality::Mr, &grid, &translation_matrix([0.0; 3]), 21);
    let mut m = synthetic_volume(Modality::Mr, &grid, &known_transform(), 22);
    m.samples.iter_mut().for_each(|v| *v = -*v);
    let retried = RegistrationOptions {
        mask: super::registration::MaskMode::None,
        levels_mm: vec![16.0, 12.0, 8.0],
        ..untimed()
    };
    let several = RegistrationOptions {
        metric: MetricChoice::MattesMi,
        initialization: Initialization::Multi,
        starts: vec![translation_matrix([40.0, 0.0, 0.0])],
        ..retried.clone()
    };
    for options in [retried, several] {
        let run = |stop_at| {
            let monitor = StopAtFirstLevel {
                stop_at,
                levels: Default::default(),
            };
            let result = register_rigid_monitored(&f, &m, &options, &monitor);
            (result, monitor.levels.into_inner())
        };
        let (result, levels) = run(0);
        result.unwrap();
        assert_eq!(levels[..3], [0, 1, 2]);
        let begun = levels.iter().filter(|&&l| l == 1).count();
        assert!(begun >= 2, "{levels:?}");
        for stop_at in 1..=begun {
            let (result, _) = run(stop_at);
            assert!(
                matches!(result, Err(RegistrationError::Cancelled)),
                "{stop_at}"
            );
        }
    }
}

#[test]
fn an_initial_matrix_is_used_and_invalid_options_are_rejected() {
    let f = synthetic_volume(
        Modality::Pt,
        &fixed_grid(Modality::Pt),
        &translation_matrix([0.0; 3]),
        10,
    );
    let m = synthetic_volume(
        Modality::Pt,
        &moving_grid(Modality::Pt),
        &known_transform(),
        11,
    );
    // A rough initial guess (the viewer's translation) close enough for the pyramid.
    let initial = translation_matrix([12.0, -8.0, 30.0]);
    let result = register_rigid(
        &f,
        &m,
        &RegistrationOptions {
            initial_matrix: Some(initial),
            ..untimed()
        },
    )
    .unwrap();
    assert_eq!(result.initialization, "matrix");
    assert!(errors(&result.matrix, &known_transform()).tre_max < 3.0);

    for bad in [
        RegistrationOptions {
            levels_mm: vec![],
            ..untimed()
        },
        RegistrationOptions {
            histogram_bins: 2,
            ..untimed()
        },
        RegistrationOptions {
            initial_matrix: Some([0.0; 16]),
            ..untimed()
        },
    ] {
        assert!(matches!(
            register_rigid(&f, &m, &bad),
            Err(RegistrationError::InvalidOption(_))
        ));
    }
    // A cap may coarsen a level, but not until anything looks like a match.
    // What was asked for as coarse and fits is not the cap's doing.
    for (max_memory_bytes, level, refused) in [
        (0, 8.0, true),
        (100_000, 8.0, true),
        (1, 1e-320, true),
        (400_000, 30.0, false),
    ] {
        let capped = RegistrationOptions {
            levels_mm: vec![level],
            max_memory_bytes,
            ..untimed()
        };
        let result = register_rigid(&f, &m, &capped);
        assert_eq!(
            matches!(result, Err(RegistrationError::MemoryCap)),
            refused,
            "{max_memory_bytes} bytes, {level} mm"
        );
    }
    // The last cap that works is the one 16 mm fits in, though 13 mm grows past it in one step.
    let mut max_memory_bytes = 4_000_000;
    let last = loop {
        let result = register_rigid(
            &f,
            &m,
            &RegistrationOptions {
                levels_mm: vec![13.0],
                max_iterations: 1,
                initial_matrix: Some(initial),
                max_memory_bytes,
                ..untimed()
            },
        );
        match result {
            Err(RegistrationError::MemoryCap) => break None,
            result => {
                let spacing = result.unwrap().levels[0].spacing_mm;
                if spacing > 13.0 {
                    break Some(spacing);
                }
            }
        }
        max_memory_bytes = max_memory_bytes * 19 / 20;
    };
    assert_eq!(last, Some(16.0));
    assert!(register_rigid(
        &f,
        &m,
        &RegistrationOptions {
            metric: MetricChoice::Ncc,
            mask: super::registration::MaskMode::None,
            ..untimed()
        }
    )
    .is_ok());
}

/// The render-server-sized benchmark: a 512 x 512 x 300 CT (0.78 mm pixels, 1.25 mm slices)
/// against a prior of the same size. `cargo test --release -p dcmnorm --lib registration_benchmark -- --ignored --nocapture`
#[test]
#[ignore]
fn registration_benchmark_512x512x300_ct() {
    let started = std::time::Instant::now();
    let f = synthetic_volume(
        Modality::Ct,
        &axial(512, 512, 300, 0.78, 1.25, [0.0, 10.0, 0.0]),
        &translation_matrix([0.0; 3]),
        12,
    );
    let m = synthetic_volume(
        Modality::Ct,
        &axial(512, 512, 300, 0.78, 1.25, [5.0, 25.0, 20.0]),
        &known_transform(),
        13,
    );
    eprintln!(
        "synthesized two 512x512x300 volumes in {:.1} s ({} MB each)",
        started.elapsed().as_secs_f64(),
        f.samples.len() * 4 / 1_000_000
    );
    let estimate = estimate_translation(&f, &m, &TranslationOptions::default()).unwrap();
    eprintln!(
        "estimate_translation: {:.0} ms, confidence {:.2}, TRE max {:.2} mm against the rigid truth (translation only, so the rotation remains)",
        estimate.timing_ms,
        estimate.confidence,
        errors(&estimate.matrix, &known_transform()).tre_max
    );
    for threads in [1usize, 4, 0] {
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .build()
            .unwrap();
        let result = pool.install(|| register_rigid(&f, &m, &untimed()).unwrap());
        let e = errors(&result.matrix, &known_transform());
        eprintln!(
            "register_rigid threads={}: {:.0} ms, {} evaluations, levels {:?}, rotation error {:.3} deg, TRE max {:.2} mm, working {:.0} MB",
            if threads == 0 { rayon::current_num_threads() } else { threads },
            result.timing_ms,
            result.metric_evaluations,
            result.levels.iter().map(|l| (l.spacing_mm, l.metric_evaluations)).collect::<Vec<_>>(),
            e.rotation_deg,
            e.tre_max,
            result.working_bytes as f64 / 1e6
        );
    }
}

/// Enhanced multi-frame objects go through `build_volume` like classic series: an Enhanced CT
/// fixed and an Enhanced PET / Enhanced MR moving, each one file, register to the known transform.
#[test]
fn enhanced_multi_frame_volumes_register() {
    use super::test_support::{write_synthetic_enhanced, SyntheticStack};
    use super::volume::build_volume;
    let stack = |modality: &'static str,
                 n: usize,
                 spacing: f64,
                 slices: usize,
                 slice_spacing: f64,
                 center: Vec3| {
        let half = (n - 1) as f64 * spacing / 2.0;
        let z0 = center[2] - (slices - 1) as f64 * slice_spacing / 2.0;
        SyntheticStack {
            rows: n as u16,
            cols: n as u16,
            row_vector: [1.0, 0.0, 0.0],
            col_vector: [0.0, 1.0, 0.0],
            pixel_spacing: [spacing, spacing],
            positions: (0..slices)
                .map(|k| {
                    [
                        center[0] - half,
                        center[1] - half,
                        z0 + k as f64 * slice_spacing,
                    ]
                })
                .collect(),
            modality,
            frame_of_reference_uid: super::volume_export::generate_uid(),
            study_instance_uid: super::volume_export::generate_uid(),
            series_instance_uid: super::volume_export::generate_uid(),
        }
    };
    let truth = known_transform();
    let identity = translation_matrix([0.0; 3]);
    let reversed = |n: usize| (0..n).rev().collect::<Vec<_>>();
    let fixed_stack = stack("CT", 160, 2.4, 70, 4.0, [0.0, 10.0, 0.0]);
    let fixed_path = write_synthetic_enhanced(&fixed_stack, &reversed(70), |p| {
        value(Modality::Ct, transform_point(&identity, p), 1, 0)
    });
    let fixed = build_volume(&[&fixed_path]).unwrap();
    for (code, modality, scale_to_int16) in [("PT", Modality::Pt, 0.5), ("MR", Modality::Mr, 1.0)] {
        let moving_stack = stack(code, 100, 4.0, 70, 4.0, [10.0, 15.0, 30.0]);
        let moving_path = write_synthetic_enhanced(&moving_stack, &reversed(70), |p| {
            value(modality, transform_point(&truth, p), 2, 0) * scale_to_int16
        });
        let moving = build_volume(&[&moving_path]).unwrap();
        std::fs::remove_dir_all(moving_path.parent().unwrap()).ok();
        assert_eq!(moving.modality.as_deref(), Some(code));
        let result = register_rigid(&fixed, &moving, &untimed()).unwrap();
        let e = errors(&result.matrix, &truth);
        eprintln!(
            "enhanced {code}->CT: rotation error {:.3} deg, TRE max {:.2} mm, {:.0} ms",
            e.rotation_deg, e.tre_max, result.timing_ms
        );
        assert_eq!(result.metric, MetricKind::MattesMi);
        assert!(
            e.rotation_deg < 1.5 && e.tre_max < 4.0,
            "enhanced {code}->CT: {:.3} deg, {:.2} mm",
            e.rotation_deg,
            e.tre_max
        );
        let estimate =
            estimate_translation(&fixed, &moving, &TranslationOptions::default()).unwrap();
        assert!(
            (estimate.translation_mm[2] - truth[11]).abs() < 6.0,
            "enhanced {code} dz {}",
            estimate.translation_mm[2]
        );
    }
    std::fs::remove_dir_all(fixed_path.parent().unwrap()).ok();
}

// ---------------------------------------------------------------------------------------------
// Robustness: truncation by a smaller reconstruction field of view, cropped ends, wrong seeds
// (the failure modes measured on public TCIA pairs; benchmarks/registration).
// ---------------------------------------------------------------------------------------------

/// Sets every voxel outside an in-plane disc of `radius` mm around the grid's centre to `value`:
/// what a scan reconstructed with a smaller field of view than the patient looks like.
fn truncate_to_fov(volume: &mut Volume, radius: f64, value: f32) {
    let (cols, rows) = (volume.cols as usize, volume.rows as usize);
    let (cx, cy) = ((cols - 1) as f64 / 2.0, (rows - 1) as f64 / 2.0);
    for (index, v) in volume.samples.iter_mut().enumerate() {
        let (c, r) = (
            (index % (cols * rows)) % cols,
            (index % (cols * rows)) / cols,
        );
        let (dx, dy) = (
            (c as f64 - cx) * volume.col_spacing_mm,
            (r as f64 - cy) * volume.row_spacing_mm,
        );
        if dx * dx + dy * dy > radius * radius {
            *v = value;
        }
    }
}

/// The CT moving grid with its top `crop` mm of slices removed.
fn cropped_ct_grid(crop: f64) -> Grid {
    let full = moving_grid(Modality::Ct);
    let dropped = (crop / full.slice_spacing).round() as u32;
    Grid {
        slices: full.slices - dropped,
        ..full
    }
}

#[test]
fn translation_estimate_survives_fov_truncation_and_a_cropped_end() {
    let truth = translation_matrix([6.0, -14.0, 41.0]);
    let fixed = synthetic_volume(
        Modality::Ct,
        &fixed_grid(Modality::Ct),
        &translation_matrix([0.0; 3]),
        21,
    );
    let mut moving = synthetic_volume(Modality::Ct, &cropped_ct_grid(60.0), &truth, 22);
    // The phantom is 320 mm wide: a 230 mm FOV cuts off both flanks and opens the lungs.
    truncate_to_fov(&mut moving, 115.0, -1000.0);
    let estimate = estimate_translation(&fixed, &moving, &TranslationOptions::default()).unwrap();
    let t = estimate.translation_mm;
    eprintln!("truncated + cropped CT: {:?} (truth [6, -14, 41]) confidence {:.2} agreement {:.2} xy {:.2}", t, estimate.confidence, estimate.channel_agreement, estimate.xy_correlation);
    assert!(
        (t[2] - 41.0).abs() < 3.0 && (t[0] - 6.0).abs() < 4.0 && (t[1] + 14.0).abs() < 4.0,
        "estimate {t:?}"
    );
    assert!(
        estimate.confidence >= 0.3,
        "confidence {}",
        estimate.confidence
    );

    // The rigid registration from it is correct, and its quality says so: the anatomy the moving
    // scan never saw does not count against it.
    let result = register_rigid(&fixed, &moving, &untimed()).unwrap();
    let e = errors(&result.matrix, &truth);
    eprintln!("truncated + cropped CT rigid: TRE max {:.2} mm, quality {:.2} {} (body metric {:.3}, NCC {:.3})", e.tre_max, result.quality, result.quality_label, result.body_metric, result.normalized_metric);
    assert!(e.tre_max < 3.0, "TRE {}", e.tre_max);
    assert_eq!(result.quality_label, "good", "quality {}", result.quality);
    assert!(result.plausible && result.consistent.is_none() && result.starts.is_empty());
}

#[test]
fn translation_estimate_matches_short_mr_slabs() {
    // Two 65 mm axial MR slabs 20 mm apart: 45 mm of overlap, under the old fixed 60 mm minimum.
    let slab = |center: Vec3| axial(224, 192, 14, 1.8, 5.0, center);
    let truth = translation_matrix([4.0, -6.0, 20.0]);
    let fixed = synthetic_volume(
        Modality::Mr,
        &slab([0.0, 0.0, -150.0]),
        &translation_matrix([0.0; 3]),
        23,
    );
    let moving = synthetic_volume(Modality::Mr, &slab([0.0, 0.0, -150.0]), &truth, 24);
    let estimate = estimate_translation(&fixed, &moving, &TranslationOptions::default()).unwrap();
    eprintln!(
        "MR slabs: {:?} confidence {:.2} min overlap {:.0} mm",
        estimate.translation_mm, estimate.confidence, estimate.min_overlap_mm
    );
    assert!(estimate.min_overlap_mm < 45.0);
    assert!(
        (estimate.translation_mm[2] - 20.0).abs() < 3.0,
        "dz {}",
        estimate.translation_mm[2]
    );
    // An explicit minimum without the fraction is still honoured.
    let strict = TranslationOptions {
        min_overlap_mm: 60.0,
        min_overlap_fraction: None,
        ..Default::default()
    };
    assert!(
        estimate_translation(&fixed, &moving, &strict).map_or(true, |e| (e.translation_mm[2]
            - 20.0)
            .abs()
            > 3.0
            || e.overlap_mm >= 60.0)
    );
}

#[test]
fn translation_confidence_is_low_without_matching_anatomy() {
    // A featureless water cylinder against the torso: nothing to match, whatever the shift.
    let fixed = synthetic_volume(
        Modality::Ct,
        &fixed_grid(Modality::Ct),
        &translation_matrix([0.0; 3]),
        25,
    );
    let mut moving = synthetic_volume(
        Modality::Ct,
        &moving_grid(Modality::Ct),
        &translation_matrix([0.0; 3]),
        26,
    );
    let (cols, rows) = (moving.cols as usize, moving.rows as usize);
    for (index, v) in moving.samples.iter_mut().enumerate() {
        let (c, r) = (
            (index % (cols * rows)) % cols,
            (index % (cols * rows)) / cols,
        );
        let (dx, dy) = (
            (c as f64 - cols as f64 / 2.0) * 1.7,
            (r as f64 - rows as f64 / 2.0) * 1.7,
        );
        *v = if dx * dx + dy * dy < 120.0 * 120.0 {
            10.0
        } else {
            -1000.0
        };
    }
    let estimate = estimate_translation(&fixed, &moving, &TranslationOptions::default()).unwrap();
    eprintln!("featureless: confidence {:.2}", estimate.confidence);
    assert!(
        estimate.confidence < 0.3,
        "confidence {}",
        estimate.confidence
    );
}

#[test]
fn multi_start_recovers_from_a_wrong_seed_and_reports_consistency() {
    let truth = known_transform();
    let fixed = synthetic_volume(
        Modality::Ct,
        &fixed_grid(Modality::Ct),
        &translation_matrix([0.0; 3]),
        27,
    );
    let moving = synthetic_volume(Modality::Ct, &moving_grid(Modality::Ct), &truth, 28);
    // A seed 150 mm off in S-I (a capture-on-link of the wrong slices).
    let seed = mat_mul(&translation_matrix([0.0, 0.0, 150.0]), &truth);
    let single = register_rigid(
        &fixed,
        &moving,
        &RegistrationOptions {
            initial_matrix: Some(seed),
            ..untimed()
        },
    );
    if let Ok(single) = &single {
        let e = errors(&single.matrix, &truth);
        eprintln!(
            "wrong seed, single start: TRE max {:.1} mm, quality {:.2} {}",
            e.tre_max, single.quality, single.quality_label
        );
        if e.tre_max > 10.0 {
            assert_eq!(
                single.quality_label, "poor",
                "a divergent result must be poor (quality {})",
                single.quality
            );
        }
    }
    let multi = register_rigid(
        &fixed,
        &moving,
        &RegistrationOptions {
            initial_matrix: Some(seed),
            initialization: Initialization::Multi,
            ..untimed()
        },
    )
    .unwrap();
    let e = errors(&multi.matrix, &truth);
    eprintln!(
        "wrong seed, multi-start: TRE max {:.2} mm, {} {:.2}, consistent {:?}, starts {:?}, {:.0} ms",
        e.tre_max,
        multi.quality_label,
        multi.quality,
        multi.consistent,
        multi.starts.iter().map(|s| (s.start.as_str(), s.quality_label, s.agrees, s.refined)).collect::<Vec<_>>(),
        multi.timing_ms
    );
    assert!(
        e.tre_max < 1.5 && e.rotation_deg < 0.5,
        "TRE {} rotation {}",
        e.tre_max,
        e.rotation_deg
    );
    assert_eq!(multi.consistent, Some(true));
    assert_eq!(multi.quality_label, "good");
    assert!(multi.starts.len() >= 3 && multi.starts[0].refined && multi.starts[0].agrees);
    assert!(multi.starts.iter().any(|s| s.start == "matrix"));
    // Extra starts are accepted and named.
    let with_starts = register_rigid(
        &fixed,
        &moving,
        &RegistrationOptions {
            starts: vec![seed],
            ..untimed()
        },
    )
    .unwrap();
    assert!(with_starts.starts.iter().any(|s| s.start == "start-1"));
    assert!(errors(&with_starts.matrix, &truth).tre_max < 1.5);
}

#[test]
fn implausible_rotations_are_flagged_poor() {
    let fixed = synthetic_volume(
        Modality::Ct,
        &fixed_grid(Modality::Ct),
        &translation_matrix([0.0; 3]),
        29,
    );
    let moving = synthetic_volume(
        Modality::Ct,
        &moving_grid(Modality::Ct),
        &known_transform(),
        30,
    );
    // Upside down: the optimizer stays near 180 degrees.
    let flipped = mat_mul(
        &rigid_about(std::f64::consts::PI, 0.0, 0.0, [0.0; 3], [0.0, 10.0, 0.0]),
        &known_transform(),
    );
    let result = register_rigid(
        &fixed,
        &moving,
        &RegistrationOptions {
            initial_matrix: Some(flipped),
            max_iterations: 10,
            ..untimed()
        },
    )
    .unwrap();
    eprintln!(
        "flipped: rotation {:.1} deg, plausible {}, {} {:.2}",
        result.rotation_angle_deg, result.plausible, result.quality_label, result.quality
    );
    assert!(result.rotation_angle_deg > 30.0);
    assert!(!result.plausible);
    assert_eq!(result.quality_label, "poor");
    // Asked not to limit it, the same result is labelled by its metric alone (still poor here).
    let unlimited = register_rigid(
        &fixed,
        &moving,
        &RegistrationOptions {
            initial_matrix: Some(flipped),
            max_iterations: 10,
            max_rotation_deg: None,
            ..untimed()
        },
    )
    .unwrap();
    assert!(unlimited.plausible);
    assert!(register_rigid(
        &fixed,
        &moving,
        &RegistrationOptions {
            max_rotation_deg: Some(-1.0),
            ..untimed()
        }
    )
    .is_err());
}

// ---------------------------------------------------------------------------------------------
// The translation estimate over many pairs: voxel sizes, fields of view, scan ranges, positions
// and noise drawn from a fixed seed.
// ---------------------------------------------------------------------------------------------

/// A fixed-seed sequence of numbers in 0..1.
struct Draw(u64);

impl Draw {
    fn unit(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut x = self.0;
        x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((x ^ (x >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    }

    fn between(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * self.unit()
    }

    fn pick<T: Copy>(&mut self, from: &[T]) -> T {
        from[(self.unit() * from.len() as f64) as usize]
    }
}

/// Heights (phantom z, mm) of the phantom's ends.
const PHANTOM_Z: [f64; 2] = [-230.0, 210.0];

const PAIRINGS: [[Modality; 2]; 6] = [
    [Modality::Ct, Modality::Ct],
    [Modality::Mr, Modality::Mr],
    [Modality::Pt, Modality::Pt],
    [Modality::Ct, Modality::Pt],
    [Modality::Ct, Modality::Mr],
    [Modality::Mr, Modality::Pt],
];

/// Two scans of the phantom at drawn heights, positions, voxel sizes and fields of view.
struct DrawnPair {
    name: String,
    fixed: Volume,
    moving: Volume,
    /// Moving -> fixed.
    truth: Mat4,
    /// The middle of what both scans show (or of the gap between them), moving patient mm.
    middle: Vec3,
}

impl DrawnPair {
    /// How far `matrix` is off in the middle of what both scans show: [x, y, z], mm.
    fn error(&self, matrix: &Mat4) -> Vec3 {
        let (a, b) = (
            transform_point(matrix, self.middle),
            transform_point(&self.truth, self.middle),
        );
        [0, 1, 2].map(|i| a[i] - b[i])
    }
}

/// Where a scan of `range` (phantom z) puts the phantom: patient -> phantom. On half of them the
/// table was set so that the scan's middle is near z = 0, so that two scans of different anatomy
/// overlap as they are.
fn drawn_place(draw: &mut Draw, range: [f64; 2], centred: bool, degrees: f64) -> Mat4 {
    let z = if centred {
        (range[0] + range[1]) / 2.0 + draw.between(-15.0, 15.0)
    } else {
        draw.between(-200.0, 200.0)
    };
    let angles = [0, 1, 2].map(|_| draw.between(-degrees, degrees).to_radians());
    let shift = [draw.between(-30.0, 30.0), draw.between(-30.0, 30.0), z];
    rigid_about(angles[0], angles[1], angles[2], shift, [0.0; 3])
}

/// Slice distances to draw from, mm.
const STEPS_MM: [f64; 6] = [2.0, 2.5, 3.0, 3.27, 4.0, 5.0];

/// A scan of the phantom, `size` times as large as a torso, over `range`, its grid a little off
/// the phantom's axis (and an MR's often oblique).
#[allow(clippy::too_many_arguments)]
fn drawn_scan(
    draw: &mut Draw,
    modality: Modality,
    range: [f64; 2],
    spacing: f64,
    size: f64,
    steps: &[f64],
    place: &Mat4,
    seed: u64,
) -> Volume {
    let step = draw.pick(steps);
    let cells = (size * draw.between(370.0, 480.0) / spacing) as u32;
    let middle = [
        size * draw.between(-12.0, 12.0),
        size * draw.between(-5.0, 18.0),
        (range[0] + range[1]) / 2.0,
    ];
    let center = transform_point(&mat_inverse(place).unwrap(), middle);
    let slices = ((range[1] - range[0]) / step) as u32 + 1;
    let mut grid = axial(cells, cells, slices, spacing, step, center);
    let tilt = [0, 1, 2].map(|_| draw.between(-12.0, 12.0).to_radians());
    if modality == Modality::Mr && draw.unit() < 0.5 {
        let turn = rigid_about(tilt[0], tilt[1], tilt[2], [0.0; 3], center);
        let direction = |v: Vec3| {
            let (a, b) = (transform_point(&turn, v), transform_point(&turn, [0.0; 3]));
            [0, 1, 2].map(|i| a[i] - b[i])
        };
        grid.origin = transform_point(&turn, grid.origin);
        grid.row_vector = direction(grid.row_vector);
        grid.col_vector = direction(grid.col_vector);
    }
    let mut to_phantom = *place;
    to_phantom[..12].iter_mut().for_each(|v| *v /= size);
    synthetic_volume(modality, &grid, &to_phantom, seed)
}

/// `shared`: whether the scans have anatomy in common (100 mm or more) or none (40 mm between).
fn drawn_pair(
    seed: u64,
    pairing: [Modality; 2],
    spacings: Option<[f64; 2]>,
    shared: bool,
) -> DrawnPair {
    let mut draw = Draw(seed);
    let drawn_spacings = [0, 1].map(|_| draw.between(2.02, 4.4));
    let spacings = spacings.unwrap_or(drawn_spacings);
    let ranges = if shared {
        let length = draw.between(140.0, 300.0);
        let start = draw.between(PHANTOM_Z[0] - 10.0, PHANTOM_Z[1] + 10.0 - length);
        let other = draw.between(140.0, 300.0);
        let offset = draw.between(100.0 - other, length - 100.0);
        [
            [start, start + length],
            [start + offset, start + offset + other],
        ]
    } else {
        let gap = draw.between(-60.0, 10.0);
        let below = [draw.between(-240.0, -200.0), gap - 20.0];
        let above = [gap + 20.0, draw.between(180.0, 215.0)];
        if draw.unit() < 0.5 {
            [below, above]
        } else {
            [above, below]
        }
    };
    let name = format!("seed {seed}");
    scanned_pair(
        draw, name, seed, pairing, ranges, spacings, 1.0, &STEPS_MM, 2.0,
    )
}

/// What is scanned, and how much of it.
struct Site {
    name: &'static str,
    /// Against the torso.
    size: f64,
    /// Heights of the fixed and of the moving scan, mm (either may be the one or the other).
    heights: [f64; 2],
    steps: &'static [f64],
}

impl Site {
    /// Two scans of this site: with 70 % or more of the lower one in common, turned by up to 4
    /// degrees, or with nothing in common (15 mm or more between them). `None` when it isn't high
    /// enough for that.
    fn pair(&self, seed: u64, pairing: [Modality; 2], shared: bool) -> Option<DrawnPair> {
        let mut draw = Draw(seed);
        let spacings = [0, 1].map(|_| draw.between(2.02, 4.4) * self.size.max(0.5));
        let ends = PHANTOM_Z.map(|z| z * self.size);
        let mut heights = self.heights;
        if draw.unit() < 0.5 {
            heights.swap(0, 1);
        }
        let [a, b] = heights;
        let ranges = if shared {
            let least = 0.7 * a.min(b);
            let start = draw.between(ends[0], ends[1] - a);
            let other = draw.between(
                (start + least - b).max(ends[0]),
                (start + a - least).min(ends[1] - b),
            );
            [[start, start + a], [other, other + b]]
        } else {
            let room = ends[1] - ends[0] - a - b - 15.0;
            if room < 0.0 {
                return None;
            }
            // The fixed scan below the moving one, or above it.
            let fixed_low = draw.unit() < 0.5;
            let [lower, upper] = if fixed_low { [a, b] } else { [b, a] };
            let low = ends[0] + draw.between(0.0, room);
            let high = draw.between(low + lower + 15.0, ends[1] - upper);
            let (low, high) = ([low, low + lower], [high, high + upper]);
            if fixed_low {
                [low, high]
            } else {
                [high, low]
            }
        };
        let name = format!("{} seed {seed}", self.name);
        let (size, steps) = (self.size, self.steps);
        Some(scanned_pair(
            draw, name, seed, pairing, ranges, spacings, size, steps, 4.0,
        ))
    }
}

#[allow(clippy::too_many_arguments)]
fn scanned_pair(
    mut draw: Draw,
    name: String,
    seed: u64,
    pairing: [Modality; 2],
    ranges: [[f64; 2]; 2],
    spacings: [f64; 2],
    size: f64,
    steps: &[f64],
    degrees: f64,
) -> DrawnPair {
    let centred = draw.unit() < 0.5;
    let fixed_place = drawn_place(&mut draw, ranges[0], centred, 0.0);
    let moving_place = drawn_place(&mut draw, ranges[1], centred, degrees);
    let mut scan = |i: usize, place: &Mat4| {
        drawn_scan(
            &mut draw,
            pairing[i],
            ranges[i],
            spacings[i],
            size,
            steps,
            place,
            seed * 2 + i as u64,
        )
    };
    let (fixed, moving) = (scan(0, &fixed_place), scan(1, &moving_place));
    let lo = ranges[0][0].max(ranges[1][0]).max(PHANTOM_Z[0] * size);
    let hi = ranges[0][1].min(ranges[1][1]).min(PHANTOM_Z[1] * size);
    DrawnPair {
        name: format!(
            "{}->{} {name}, {:.2} and {:.2} mm, {:.0} mm in common{}",
            pairing[1].code(),
            pairing[0].code(),
            spacings[1],
            spacings[0],
            hi - lo,
            if centred { ", tables centred" } else { "" },
        ),
        fixed,
        moving,
        truth: mat_mul(&mat_inverse(&fixed_place).unwrap(), &moving_place),
        middle: transform_point(
            &mat_inverse(&moving_place).unwrap(),
            [0.0, 0.0, (lo + hi) / 2.0],
        ),
    }
}

/// Two scans of a patient with their own proportions, the phantom stretched by 0.85 to 1.18 along
/// each axis: with 60 % or more of the lower one in common, or with nothing in common. `None` when
/// the phantom isn't high enough for that.
fn stretched_pair(
    seed: u64,
    pairing: [Modality; 2],
    size: f64,
    heights: [f64; 2],
    shared: bool,
) -> Option<DrawnPair> {
    let mut draw = Draw(seed.wrapping_mul(0x5851_F42D) ^ 0x1234_5678_9ABC);
    let stretch = [0, 1, 2].map(|_| size * draw.between(0.85, 1.18));
    let ends = PHANTOM_Z.map(|z| z * stretch[2]);
    let [a, b] = if draw.unit() < 0.5 {
        heights
    } else {
        [heights[1], heights[0]]
    };
    let ranges = if shared {
        if a.max(b) > ends[1] - ends[0] {
            return None;
        }
        let least = 0.6 * a.min(b);
        let start = draw.between(ends[0], ends[1] - a);
        let other = draw.between(
            (start + least - b).max(ends[0]),
            (start + a - least).min(ends[1] - b),
        );
        [[start, start + a], [other, other + b]]
    } else {
        let room = ends[1] - ends[0] - a - b - 10.0;
        if room < 0.0 {
            return None;
        }
        let low = ends[0] + draw.between(0.0, room);
        let high = draw.between(low + a + 10.0, ends[1] - b);
        if draw.unit() < 0.5 {
            [[low, low + a], [high, high + b]]
        } else {
            let high = draw.between(low + b + 10.0, ends[1] - a);
            [[high, high + a], [low, low + b]]
        }
    };
    let centred = draw.unit() < 0.5;
    let places = [0.0, 5.0].map(|degrees| {
        let range = ranges[usize::from(degrees > 0.0)];
        drawn_place(&mut draw, range, centred, degrees)
    });
    let [fixed, moving] = [0, 1].map(|i| {
        let spacing = (draw.between(0.7, 4.6) * size.max(0.6)).max(1.3);
        let step = draw.pick(&[1.5, 2.5, 3.5, 4.5, 6.0]);
        let [low, high] = ranges[i];
        let middle = [
            draw.between(-10.0, 10.0) * size,
            draw.between(-10.0, 10.0) * size,
            (low + high) / 2.0,
        ];
        let n = (size * draw.between(360.0, 500.0) / spacing) as u32;
        let geometry = axial(
            n,
            n,
            ((high - low) / step) as u32 + 1,
            spacing,
            step,
            transform_point(&mat_inverse(&places[i]).unwrap(), middle),
        );
        let mut to_phantom = places[i];
        for row in 0..3 {
            for column in 0..4 {
                to_phantom[row * 4 + column] /= stretch[row];
            }
        }
        synthetic_volume(pairing[i], &geometry, &to_phantom, seed * 2 + i as u64)
    });
    let from = ranges[0][0].max(ranges[1][0]);
    let to = ranges[0][1].min(ranges[1][1]);
    let from_place = mat_inverse(&places[1]).unwrap();
    Some(DrawnPair {
        name: format!(
            "{}->{} stretched {size} seed {seed}, {:.0} mm in common",
            pairing[1].code(),
            pairing[0].code(),
            to - from
        ),
        fixed,
        moving,
        truth: mat_mul(&mat_inverse(&places[0]).unwrap(), &places[1]),
        middle: transform_point(&from_place, [0.0, 0.0, (from + to) / 2.0]),
    })
}

/// The estimate over drawn pairs, counted.
#[derive(Default)]
struct EstimateTally {
    pairs: usize,
    within_5_mm: usize,
    off_20_mm: usize,
    off_20_mm_sideways: usize,
    confident: usize,
    confident_and_wrong: usize,
}

impl EstimateTally {
    fn add(&mut self, pair: &DrawnPair) {
        self.add_within(pair, None);
    }

    fn add_within(&mut self, pair: &DrawnPair, max_shift_mm: Option<f64>) {
        let options = TranslationOptions {
            max_shift_mm,
            ..TranslationOptions::default()
        };
        let (error, confidence) = match estimate_translation(&pair.fixed, &pair.moving, &options) {
            Ok(estimate) => (pair.error(&estimate.matrix), estimate.confidence),
            Err(_) => ([f64::INFINITY; 3], 0.0),
        };
        let sideways = error[0].hypot(error[1]);
        let off = sideways.hypot(error[2]);
        self.pairs += 1;
        self.within_5_mm += usize::from(off <= 5.0);
        self.off_20_mm += usize::from(off > 20.0);
        self.off_20_mm_sideways += usize::from(sideways > 20.0);
        self.confident += usize::from(confidence >= 0.3);
        if confidence >= 0.3 && off > 20.0 {
            self.confident_and_wrong += 1;
            eprintln!(
                "  wrong, confidence {confidence:.2}: {error:.1?} {}",
                pair.name
            );
        }
    }

    fn print(&self, what: &str) {
        let percent = |n: usize| 100.0 * n as f64 / self.pairs as f64;
        eprintln!(
            "{what}: {} pairs, within 5 mm {:.1}%, off by 20 mm {:.1}% (sideways {:.1}%), confident {:.1}%, confident and wrong {:.1}%",
            self.pairs,
            percent(self.within_5_mm),
            percent(self.off_20_mm),
            percent(self.off_20_mm_sideways),
            percent(self.confident),
            percent(self.confident_and_wrong),
        );
    }
}

/// The estimate's accuracy per voxel size and per modality pair, as a table.
/// `cargo test --release -p dcmnorm --lib estimate_accuracy_table -- --ignored --nocapture`
#[test]
#[ignore]
fn estimate_accuracy_table() {
    for s in [
        [2.1, 2.1],
        [2.5, 2.5],
        [3.0, 3.0],
        [3.2, 3.2],
        [3.4, 3.4],
        [3.7, 3.7],
        [4.0, 4.0],
        [4.4, 4.4],
        [2.5, 3.2],
    ] {
        let mut tally = EstimateTally::default();
        for seed in 0..36 {
            let pairing = PAIRINGS[seed as usize % 3];
            tally.add(&drawn_pair(2000 + seed, pairing, Some(s), true));
        }
        tally.print(&format!("{s:?} mm"));
    }
    for shared in [true, false] {
        let mut all = EstimateTally::default();
        for pairing in PAIRINGS {
            let mut tally = EstimateTally::default();
            for seed in 0..60 {
                let pair = drawn_pair(3000 + seed, pairing, None, shared);
                tally.add(&pair);
                all.add(&pair);
            }
            tally.print(&format!("{}-{}", pairing[0].code(), pairing[1].code()));
        }
        all.print(if shared { "all" } else { "nothing in common" });
    }
}

/// Parts and slabs for `multi_start_table`: none of these seeds was used to set the limits.
const SITES: [Site; 6] = [
    Site {
        name: "torso, 35 mm",
        size: 1.0,
        heights: [35.0, 35.0],
        steps: &[2.0, 3.0],
    },
    Site {
        name: "torso, 75 mm",
        size: 1.0,
        heights: [75.0, 75.0],
        steps: &STEPS_MM,
    },
    Site {
        name: "torso, 55 mm in 180",
        size: 1.0,
        heights: [55.0, 180.0],
        steps: &STEPS_MM,
    },
    Site {
        name: "0.8 torso, 130 mm",
        size: 0.8,
        heights: [130.0, 130.0],
        steps: &STEPS_MM,
    },
    Site {
        name: "0.45 torso, 85 mm",
        size: 0.45,
        heights: [85.0, 85.0],
        steps: &[2.0, 3.0],
    },
    Site {
        name: "0.35 torso, 65 mm",
        size: 0.35,
        heights: [65.0, 65.0],
        steps: &[1.5, 2.0, 3.0],
    },
];

/// The estimate's confidence where there is little to compare: thin slabs, small parts and narrow
/// searches.
/// `cargo test --release -p dcmnorm --lib short_scan_confidence_table -- --ignored --nocapture`
#[test]
#[ignore]
fn short_scan_confidence_table() {
    let pairings = || (0u64..).zip(PAIRINGS);
    for height in [25.0, 35.0, 40.0, 45.0, 60.0, 90.0] {
        let site = Site {
            name: "slab",
            size: 1.0,
            heights: [height; 2],
            steps: &STEPS_MM,
        };
        let mut overlapping = EstimateTally::default();
        let mut apart = EstimateTally::default();
        let mut apart_ct = EstimateTally::default();
        for (p, pairing) in pairings() {
            for seed in 0..15 {
                let seed = 70000 + 1000 * p + 10 * height as u64 + seed;
                overlapping.add(&site.pair(seed, pairing, true).unwrap());
                // 30 to 70 mm from the one to the other.
                let mut draw = Draw(seed);
                let spacings = [0, 1].map(|_| draw.between(2.02, 4.4));
                let between = draw.between(30.0, 70.0);
                let low = draw.between(PHANTOM_Z[0], PHANTOM_Z[1] - height - between);
                let mut ranges = [low, low + between].map(|z| [z, z + height]);
                if draw.unit() < 0.5 {
                    ranges.swap(0, 1);
                }
                let name = format!("{height} mm slabs {between:.0} mm apart, seed {seed}");
                let pair = scanned_pair(
                    draw, name, seed, pairing, ranges, spacings, 1.0, &STEPS_MM, 2.0,
                );
                apart.add(&pair);
                if pairing == [Modality::Ct; 2] {
                    apart_ct.add(&pair);
                }
            }
        }
        overlapping.print(&format!("{height} mm slabs, 70% or more in common"));
        apart.print(&format!("{height} mm slabs, 30 to 70 mm apart"));
        apart_ct.print("  the CT-CT ones of these");
    }
    for site in &SITES {
        let mut tally = EstimateTally::default();
        for (p, pairing) in pairings() {
            for seed in 0..10 {
                tally.add(&site.pair(77000 + 100 * p + seed, pairing, true).unwrap());
            }
        }
        tally.print(site.name);
    }
    for max_shift_mm in [None, Some(15.0), Some(30.0), Some(60.0)] {
        let mut tally = EstimateTally::default();
        for (p, pairing) in pairings() {
            for seed in 0..15 {
                let pair = drawn_pair(78000 + 100 * p + seed, pairing, None, true);
                tally.add_within(&pair, max_shift_mm);
            }
        }
        tally.print(&format!("torso, shifts up to {max_shift_mm:?} mm"));
    }
}

#[test]
fn translation_estimate_does_not_follow_the_voxel_grids() {
    // Two scans with the same voxels, their grids half a pattern of voxels against cells apart.
    for (spacing, apart) in [(3.2, 24.0), (3.4, 25.0), (4.4, 18.0), (2.5, 7.0)] {
        let scan = |x: f64, seed: u64| {
            synthetic_volume(
                Modality::Mr,
                &axial(
                    (400.0 / spacing) as u32,
                    (400.0 / spacing) as u32,
                    60,
                    spacing,
                    3.0,
                    [x, 0.0, 0.0],
                ),
                &translation_matrix([0.0; 3]),
                seed,
            )
        };
        let (fixed, moving) = (scan(0.0, 31), scan(apart, 32));
        let estimate =
            estimate_translation(&fixed, &moving, &TranslationOptions::default()).unwrap();
        eprintln!(
            "{spacing} mm voxels, grids {apart} mm apart: {:.2?}, confidence {:.2}, xy {:.2}",
            estimate.translation_mm, estimate.confidence, estimate.xy_correlation
        );
        assert!(
            estimate.translation_mm.iter().all(|t| t.abs() < 1.0),
            "{spacing} mm: {:?}",
            estimate.translation_mm
        );
        assert!(estimate.xy_correlation > 0.95);
    }
}

#[test]
fn translation_estimate_is_right_sideways_and_unsure_when_wrong() {
    let mut tally = EstimateTally::default();
    for pairing in PAIRINGS {
        for (seed, spacing) in (3000..).zip([3.2, 3.4, 3.7, 4.4]) {
            let spacings = Some([spacing; 2]);
            tally.add(&drawn_pair(seed, pairing, spacings, true));
        }
    }
    tally.print("equal voxels");
    assert_eq!(tally.off_20_mm_sideways, 0);
    assert_eq!(tally.confident_and_wrong, 0);
    assert!(tally.confident >= 6, "{} confident", tally.confident);
}

#[test]
fn translation_estimate_is_unsure_when_the_search_is_too_narrow_to_tell() {
    // No shift farther than 20 mm from the answer to compare it with, or the truth out of reach.
    for pairing in PAIRINGS {
        let pair = drawn_pair(3000, pairing, None, true);
        for max_shift_mm in [5.0, 10.0] {
            let options = TranslationOptions {
                max_shift_mm: Some(max_shift_mm),
                ..Default::default()
            };
            if let Ok(estimate) = estimate_translation(&pair.fixed, &pair.moving, &options) {
                assert!(estimate.confidence < 0.3, "{}", pair.name);
                assert_eq!(estimate.second_peak_correlation, 0.0);
            }
        }
    }
    // CT slabs of 30 mm, 30 to 70 mm apart: the smallest overlap allowed is 20 mm, so the search
    // can't reach the truth.
    for seed in 0..12 {
        let mut draw = Draw(700 + seed);
        let (low, apart) = (draw.between(-200.0, 100.0), draw.between(30.0, 70.0));
        let ranges = [[low, low + 30.0], [low + apart, low + apart + 30.0]];
        let name = format!("slabs, seed {seed}");
        let spacings = [3.2, 2.6];
        let pair = scanned_pair(
            draw,
            name,
            seed,
            PAIRINGS[0],
            ranges,
            spacings,
            1.0,
            &STEPS_MM,
            2.0,
        );
        let options = TranslationOptions::default();
        let estimate = estimate_translation(&pair.fixed, &pair.moving, &options).unwrap();
        let confidence = estimate.confidence;
        assert!(confidence < 0.3, "{confidence:.2}: {}", pair.name);
    }
}

#[test]
fn translation_estimate_works_far_from_the_patient_origin() {
    let pair = drawn_pair(3001, PAIRINGS[0], None, true);
    let options = TranslationOptions::default();
    let near = estimate_translation(&pair.fixed, &pair.moving, &options).unwrap();
    for far in [1e7, 1e8] {
        let mut moved = drawn_pair(3001, PAIRINGS[0], None, true);
        for volume in [&mut moved.fixed, &mut moved.moving] {
            // A whole number of cells: the same voxels in the same cells.
            volume.origin[0] += 3.0 * far;
            volume.origin[1] -= 3.0 * far;
        }
        let estimate = estimate_translation(&moved.fixed, &moved.moving, &options).unwrap();
        for a in 0..3 {
            let off = estimate.translation_mm[a] - near.translation_mm[a];
            assert!(off.abs() < 0.1, "{far}: {off} mm off along {a}");
        }
        assert!((estimate.confidence - near.confidence).abs() < 0.01);
    }
}

#[test]
fn a_rigid_registration_starts_from_an_unsure_estimate_on_the_right_peak() {
    // PT against CT: the body's outline alone gives a broad peak, so little confidence.
    let pair = drawn_pair(3005, PAIRINGS[3], None, true);
    let options = TranslationOptions::default();
    let estimate = estimate_translation(&pair.fixed, &pair.moving, &options).unwrap();
    assert!(estimate.confidence < 0.3, "{}", estimate.confidence);
    let result = register_rigid(&pair.fixed, &pair.moving, &untimed()).unwrap();
    assert_eq!(result.initialization, "translation");
    assert!(pair.error(&result.matrix).iter().all(|e| e.abs() < 5.0));
}

fn register_from_several(pair: &DrawnPair) -> RegistrationResult {
    let options = RegistrationOptions {
        initialization: Initialization::Multi,
        ..untimed()
    };
    register_rigid(&pair.fixed, &pair.moving, &options).unwrap()
}

#[test]
fn starts_near_each_other_do_not_make_a_result_consistent() {
    // Pelvis against chest in PET: the estimate and the centroids begin 30 mm apart and slide into
    // the same wrong minimum.
    for seed in [4020, 4024] {
        let result = register_from_several(&drawn_pair(seed, PAIRINGS[2], None, false));
        assert!(result.starts.iter().filter(|s| s.agrees).count() > 1);
        assert_eq!(result.consistent, Some(false), "seed {seed}");
    }
    // Two scans already aligned: every start is near the others, and the result is still confirmed.
    let scan = |seed| {
        synthetic_volume(
            Modality::Ct,
            &axial(128, 128, 60, 3.2, 4.0, [0.0; 3]),
            &translation_matrix([0.0; 3]),
            seed,
        )
    };
    let options = RegistrationOptions {
        initialization: Initialization::Multi,
        starts: vec![translation_matrix([3.0, 0.0, 0.0])],
        ..untimed()
    };
    let result = register_rigid(&scan(41), &scan(42), &options).unwrap();
    assert!(result.starts.len() > 1);
    assert_eq!(result.consistent, Some(true));
}

#[test]
fn a_contradicted_result_is_not_consistent() {
    // Nothing in common. The best result is mostly found again from a little way off, but another
    // start ended elsewhere, about as well matched.
    for (seed, pairing) in [
        (95010, PAIRINGS[2]),
        (95002, PAIRINGS[2]),
        (95004, PAIRINGS[2]),
        (96003, PAIRINGS[2]),
        (95015, PAIRINGS[1]),
    ] {
        let pair = drawn_pair(seed, pairing, None, false);
        let result = register_from_several(&pair);
        assert!(result.starts[1..].iter().any(|s| !s.agrees));
        assert_eq!(result.consistent, Some(false), "{}", pair.name);
    }
}

#[test]
fn a_result_no_other_start_agrees_with_is_not_consistent() {
    // Nothing in common. The other starts ended elsewhere and score about half as well, but the
    // best one is wrong too: 227 mm off, "good", and found again from a little way off.
    let pair = stretched_pair(432002, PAIRINGS[2], 1.0, [200.0, 170.0], false).unwrap();
    let result = register_from_several(&pair);
    assert_eq!(result.quality_label, "good");
    assert!(result.starts.len() > 1);
    assert!(result.starts[1..].iter().all(|s| !s.agrees));
    assert_eq!(result.consistent, Some(false));
}

#[test]
fn small_parts_are_confirmed_and_slabs_too_thin_for_it_are_not() {
    let scan = |size, height, seed, shared| {
        let site = Site {
            name: "part",
            size,
            heights: [height; 2],
            steps: &[4.0],
        };
        register_from_several(&site.pair(seed, PAIRINGS[0], shared).unwrap())
    };
    // 90 mm of something half the size of a torso: the starts are all near each other, and 45 mm
    // along z would leave next to nothing in common.
    let confirmed = (0..4)
        .filter(|&seed| scan(0.5, 90.0, 300 + seed, true).consistent == Some(true))
        .count();
    assert!(confirmed >= 3, "{confirmed} of 4");
    // Nothing in common.
    for seed in 300..304 {
        let result = scan(0.5, 90.0, seed, false);
        assert!(result.consistent == Some(false) || result.quality_label == "poor");
    }
    // 35 mm in common: no distance is both a departure and leaves an overlap.
    let thin = scan(1.0, 36.0, 310, true);
    assert_eq!(thin.quality_label, "good");
    assert_eq!(thin.consistent, Some(false));
}

/// Sizes and heights of `stretched_pair` for `multi_start_table`.
const STRETCHED: [(f64, [f64; 2]); 5] = [
    (1.0, [190.0, 160.0]),
    (1.0, [150.0, 150.0]),
    (1.0, [105.0, 105.0]),
    (0.6, [120.0, 100.0]),
    (0.4, [85.0, 70.0]),
];

/// Multi-start results over drawn pairs, counted.
#[derive(Default)]
struct StartsTally {
    pairs: usize,
    right: usize,
    confirmed: usize,
    wrong_consistent: usize,
    wrong_confirmed: usize,
    ms: f64,
}

impl StartsTally {
    fn add(&mut self, pair: &DrawnPair) {
        let result = register_from_several(pair);
        let error = pair.error(&result.matrix);
        let off = error.iter().map(|e| e * e).sum::<f64>().sqrt();
        let consistent = result.consistent == Some(true);
        let accepted = consistent && result.quality_label != "poor";
        self.pairs += 1;
        self.ms += result.timing_ms;
        self.right += usize::from(off <= 5.0);
        self.confirmed += usize::from(off <= 5.0 && accepted);
        if off > 15.0 && consistent {
            self.wrong_consistent += 1;
            self.wrong_confirmed += usize::from(accepted);
            eprintln!(
                "  wrong by {off:.0} mm, {} {:.2}, rotation {:.0}: {}",
                result.quality_label, result.quality, result.rotation_angle_deg, pair.name
            );
        }
    }

    fn print(&self, what: &str, shared: bool) {
        eprintln!(
            "{what}, {}: {} pairs, {} of {} right ones confirmed, wrong ones: {} consistent, {} confirmed, {:.0} ms each",
            if shared { "in common" } else { "nothing in common" },
            self.pairs,
            self.confirmed,
            self.right,
            self.wrong_consistent,
            self.wrong_confirmed,
            self.ms / self.pairs as f64
        );
    }
}

/// Multi-start results over drawn pairs: how many are confirmed (`consistent`, not "poor"), right
/// and wrong. `cargo test --release -p dcmnorm --lib multi_start_table -- --ignored --nocapture`
#[test]
#[ignore]
fn multi_start_table() {
    for shared in [true, false] {
        for pairing in PAIRINGS {
            let mut tally = StartsTally::default();
            for seed in 720000..720020 {
                tally.add(&drawn_pair(seed, pairing, None, shared));
            }
            let what = format!("{}-{}", pairing[0].code(), pairing[1].code());
            tally.print(&what, shared);
        }
        for site in &SITES {
            let mut tally = StartsTally::default();
            for (p, pairing) in (0..).zip(PAIRINGS) {
                for seed in 0..6 {
                    let pair = site.pair(730000 + 100 * p + seed, pairing, shared);
                    tally.add(&pair.expect("the phantom is high enough"));
                }
            }
            tally.print(site.name, shared);
        }
        for (size, heights) in STRETCHED {
            let mut tally = StartsTally::default();
            for (p, pairing) in (0..).zip(PAIRINGS) {
                for seed in 0..10 {
                    let seed = 740000 + 100 * p + seed;
                    if let Some(pair) = stretched_pair(seed, pairing, size, heights, shared) {
                        tally.add(&pair);
                    }
                }
            }
            tally.print(&format!("stretched {size}, {heights:?} mm"), shared);
        }
    }
}
