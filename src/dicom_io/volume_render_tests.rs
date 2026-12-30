//! Volume rendering (`super::volume_render`) against analytic phantoms with known geometry: a
//! bright sphere at a known patient position must project to the predicted pixel for every
//! canonical view, rotation, orbit, perspective camera, anisotropic spacing and oblique
//! acquisition; MinIP / average values are checked against closed forms; composite rendering
//! against a transfer function that isolates the sphere; plus crop boxes, option validation and
//! transfer-function parsing, and real-decode runs through `build_volume` (synthetic DICOM
//! stacks, an Enhanced multi-frame object, and the repository's `ct.dcm` fixture).

use std::path::PathBuf;

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;

use super::io::{read_dicom_file, write_dicom_file};
use super::render::RenderOutputFormat;
use super::test_support::{
    remove_stack, unique_dir, write_synthetic_enhanced, write_synthetic_stack, SyntheticStack, Vec3,
};
use super::volume::{build_volume, Volume};
use super::volume_export::generate_uid;
use super::volume_render::{
    orbit_basis, orbit_basis_about, render_volume, render_volume_pixels, render_volume_values,
    render_volume_views, resolve_turntable_volume_render_params,
    resolve_turntable_volume_render_params_about, resolve_volume_render_params,
    volume_render_preset_names, volume_render_view_basis, OrbitAxis, TransferFunction,
    VolumeRenderError, VolumeRenderMode, VolumeRenderOptions, VolumeRenderParams,
    VOLUME_RENDER_PRESETS,
};

fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn add(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
fn scale(a: Vec3, s: f64) -> Vec3 {
    [a[0] * s, a[1] * s, a[2] * s]
}
fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn normalize(a: Vec3) -> Vec3 {
    scale(a, 1.0 / dot(a, a).sqrt())
}

/// Builds an in-memory volume whose voxel centers are `origin + c*col_sp*row_vec +
/// r*row_sp*col_vec + slice_zs[k]*normal` (with `slice_zs[0] == 0`), each holding `phantom` at
/// that patient point.
struct Grid {
    cols: u32,
    rows: u32,
    row_vector: Vec3,
    col_vector: Vec3,
    col_spacing: f64,
    row_spacing: f64,
    slice_zs: Vec<f64>,
    center: Vec3,
}

impl Grid {
    fn axial(cols: u32, rows: u32, slices: u32, spacing: [f64; 3]) -> Self {
        Self {
            cols,
            rows,
            row_vector: [1.0, 0.0, 0.0],
            col_vector: [0.0, 1.0, 0.0],
            col_spacing: spacing[0],
            row_spacing: spacing[1],
            slice_zs: (0..slices).map(|k| k as f64 * spacing[2]).collect(),
            center: [0.0, 0.0, 0.0],
        }
    }

    fn build(&self, modality: &str, phantom: impl Fn(Vec3) -> f64) -> Volume {
        let normal = normalize(cross(self.row_vector, self.col_vector));
        let half = [
            (self.cols - 1) as f64 * self.col_spacing / 2.0,
            (self.rows - 1) as f64 * self.row_spacing / 2.0,
            self.slice_zs[self.slice_zs.len() - 1] / 2.0,
        ];
        let origin = sub(
            self.center,
            add(
                add(
                    scale(self.row_vector, half[0]),
                    scale(self.col_vector, half[1]),
                ),
                scale(normal, half[2]),
            ),
        );
        let mut samples =
            Vec::with_capacity(self.cols as usize * self.rows as usize * self.slice_zs.len());
        for &z in &self.slice_zs {
            for r in 0..self.rows {
                for c in 0..self.cols {
                    let world = add(
                        add(
                            add(origin, scale(self.row_vector, c as f64 * self.col_spacing)),
                            scale(self.col_vector, r as f64 * self.row_spacing),
                        ),
                        scale(normal, z),
                    );
                    samples.push(phantom(world) as f32);
                }
            }
        }
        Volume {
            samples,
            rows: self.rows,
            cols: self.cols,
            num_slices: self.slice_zs.len() as u32,
            origin,
            row_vector: self.row_vector,
            col_vector: self.col_vector,
            slice_normal: normal,
            col_spacing_mm: self.col_spacing,
            row_spacing_mm: self.row_spacing,
            slice_zs: self.slice_zs.clone(),
            modality: Some(modality.to_owned()),
            frame_of_reference_uid: None,
            series_instance_uid: None,
            study_instance_uid: None,
            gantry_tilt_deg: 0.0,
            desheared: false,
            warning: None,
        }
    }
}

/// A smooth ball: 1000 inside radius `radius` around `at`, falling to 0 over 1.5 mm.
fn ball(at: Vec3, radius: f64) -> impl Fn(Vec3) -> f64 {
    move |p| {
        let d = dot(sub(p, at), sub(p, at)).sqrt();
        1000.0 * (1.0 - ((d - radius) / 1.5).clamp(0.0, 1.0))
    }
}

/// The sphere sits on the patient's RIGHT (-x), ANTERIOR (-y) and SUPERIOR (+z) side, so every
/// canonical view puts it somewhere distinct.
const SPHERE: Vec3 = [-12.0, -10.0, 15.0];

fn options(mode: &str) -> VolumeRenderOptions {
    VolumeRenderOptions {
        mode: Some(mode.to_owned()),
        ..Default::default()
    }
}

/// Value-weighted centroid (in pixels) of the samples above half the image maximum.
fn bright_centroid(values: &[f32], width: usize) -> (f64, f64) {
    let max = values.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let min = values.iter().copied().fold(f32::INFINITY, f32::min);
    let threshold = min + (max - min) * 0.5;
    let (mut sx, mut sy, mut sw) = (0.0, 0.0, 0.0);
    for (index, &value) in values.iter().enumerate() {
        if value > threshold {
            let w = f64::from(value - threshold);
            sx += w * (index % width) as f64;
            sy += w * (index / width) as f64;
            sw += w;
        }
    }
    assert!(sw > 0.0, "nothing bright in the rendering");
    (sx / sw, sy / sw)
}

/// Where an orthographic camera puts world point `p`, in (fractional) pixels.
fn expected_pixel(params: &VolumeRenderParams, p: Vec3) -> (f64, f64) {
    let rel = sub(p, params.center);
    (
        params.output_width as f64 / 2.0 + dot(rel, normalize(params.row_dir)) / params.spacing_mm,
        params.output_height as f64 / 2.0 + dot(rel, normalize(params.col_dir)) / params.spacing_mm,
    )
}

fn assert_sphere_projects(volume: &Volume, opts: &VolumeRenderOptions, at: Vec3, label: &str) {
    let params = resolve_volume_render_params(volume, opts).unwrap();
    let values = render_volume_values(volume, &params).unwrap();
    let (cx, cy) = bright_centroid(&values, params.output_width as usize);
    let (ex, ey) = expected_pixel(&params, at);
    assert!(
        (cx - ex).abs() < 1.0 && (cy - ey).abs() < 1.0,
        "{label}: sphere at ({cx:.2}, {cy:.2}), expected ({ex:.2}, {ey:.2})"
    );
}

#[test]
fn mip_places_the_sphere_correctly_for_every_canonical_view() {
    let volume = Grid::axial(64, 64, 48, [1.0, 1.0, 1.0]).build("CT", ball(SPHERE, 5.0));
    for view in [
        "anterior",
        "posterior",
        "left",
        "right",
        "superior",
        "inferior",
        "coronal",
        "sagittal",
        "axial",
    ] {
        let opts = VolumeRenderOptions {
            view: Some(view.to_owned()),
            ..options("mip")
        };
        assert_sphere_projects(&volume, &opts, SPHERE, view);
    }
}

#[test]
fn anterior_view_has_patient_right_on_image_left_and_head_up() {
    let volume = Grid::axial(64, 64, 48, [1.0, 1.0, 1.0]).build("CT", ball(SPHERE, 5.0));
    let params = resolve_volume_render_params(&volume, &options("mip")).unwrap();
    let values = render_volume_values(&volume, &params).unwrap();
    let (cx, cy) = bright_centroid(&values, params.output_width as usize);
    // The sphere is on the patient's right (-x) and superior (+z).
    assert!(cx < params.output_width as f64 / 2.0 - 5.0, "x = {cx}");
    assert!(cy < params.output_height as f64 / 2.0 - 5.0, "y = {cy}");

    // From behind, the patient's right is on the image right; from the left side, anterior is
    // on the image left; from below, anterior is up and the patient's right on the left.
    let check = |view: &str, right_half: bool, top_half: bool| {
        let opts = VolumeRenderOptions {
            view: Some(view.to_owned()),
            ..options("mip")
        };
        let params = resolve_volume_render_params(&volume, &opts).unwrap();
        let values = render_volume_values(&volume, &params).unwrap();
        let (cx, cy) = bright_centroid(&values, params.output_width as usize);
        assert_eq!(
            cx > params.output_width as f64 / 2.0,
            right_half,
            "{view} x={cx}"
        );
        assert_eq!(
            cy < params.output_height as f64 / 2.0,
            top_half,
            "{view} y={cy}"
        );
    };
    check("posterior", true, true);
    check("left", false, true);
    check("right", true, true);
    check("inferior", false, true);
    check("superior", true, true);
}

#[test]
fn mip_tracks_arbitrary_rotations_and_orbits() {
    let volume = Grid::axial(64, 64, 48, [1.0, 1.0, 1.0]).build("CT", ball(SPHERE, 5.0));
    for (rotation, orbit) in [
        ([30.0, 0.0, 0.0], 0.0),
        ([0.0, 25.0, 0.0], 0.0),
        ([0.0, 0.0, -40.0], 0.0),
        ([30.0, 20.0, 10.0], 0.0),
        ([0.0, 0.0, 0.0], 45.0),
        ([10.0, -15.0, 5.0], 200.0),
    ] {
        let opts = VolumeRenderOptions {
            rotation_deg: Some(rotation),
            orbit_deg: Some(orbit),
            ..options("mip")
        };
        assert_sphere_projects(
            &volume,
            &opts,
            SPHERE,
            &format!("{rotation:?} orbit {orbit}"),
        );
    }
}

#[test]
fn orbiting_half_a_turn_from_anterior_is_the_posterior_view() {
    let volume = Grid::axial(32, 32, 24, [1.0, 1.0, 1.0]).build("CT", ball(SPHERE, 4.0));
    let (row, col) = volume_render_view_basis("anterior", &volume).unwrap();
    let (orbit_row, orbit_col) = orbit_basis(row, col, 180.0);
    let (posterior_row, posterior_col) = volume_render_view_basis("posterior", &volume).unwrap();
    for axis in 0..3 {
        assert!((orbit_row[axis] - posterior_row[axis]).abs() < 1e-9);
        assert!((orbit_col[axis] - posterior_col[axis]).abs() < 1e-9);
    }
}

#[test]
fn a_quarter_turn_about_either_axis_is_the_view_from_there() {
    let volume = Grid::axial(8, 8, 8, [1.0, 1.0, 1.0]).build("CT", |_| 0.0);
    let (row, col) = volume_render_view_basis("anterior", &volume).unwrap();
    for (axis, degrees, view) in [
        (OrbitAxis::Vertical, 90.0, "right"),
        (OrbitAxis::Vertical, -90.0, "left"),
        (OrbitAxis::Horizontal, 90.0, "inferior"),
        (OrbitAxis::Horizontal, 360.0, "anterior"),
    ] {
        let found = orbit_basis_about(axis, row, col, degrees);
        let (row, col) = volume_render_view_basis(view, &volume).unwrap();
        for n in 0..3 {
            assert!((found.0[n] - row[n]).abs() < 1e-9, "{view}: {found:?}");
            assert!((found.1[n] - col[n]).abs() < 1e-9, "{view}: {found:?}");
        }
    }
    assert_eq!(
        orbit_basis_about(OrbitAxis::Vertical, row, col, 33.0),
        orbit_basis(row, col, 33.0)
    );
}

#[test]
fn anisotropic_spacing_does_not_distort_the_sphere() {
    // 0.5 x 1.0 x 3.0 mm voxels: a 10 mm sphere must still be round in mm on screen.
    let volume =
        Grid::axial(120, 60, 24, [0.5, 1.0, 3.0]).build("CT", ball([4.0, -3.0, 6.0], 10.0));
    for view in ["anterior", "left", "inferior"] {
        let opts = VolumeRenderOptions {
            view: Some(view.to_owned()),
            spacing_mm: Some(0.5),
            ..options("mip")
        };
        let params = resolve_volume_render_params(&volume, &opts).unwrap();
        let values = render_volume_values(&volume, &params).unwrap();
        let width = params.output_width as usize;
        let (mut min_x, mut max_x, mut min_y, mut max_y) = (usize::MAX, 0, usize::MAX, 0);
        for (index, &value) in values.iter().enumerate() {
            if value > 500.0 {
                let (x, y) = (index % width, index / width);
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                min_y = min_y.min(y);
                max_y = max_y.max(y);
            }
        }
        let diameter_x = (max_x - min_x + 1) as f64 * params.spacing_mm;
        let diameter_y = (max_y - min_y + 1) as f64 * params.spacing_mm;
        // Ball radius 10 + half the 1.5 mm ramp -> ~21.5 mm across at the 500 level.
        for diameter in [diameter_x, diameter_y] {
            assert!(
                (diameter - 21.5).abs() < 2.0,
                "{view}: diameters {diameter_x:.2} x {diameter_y:.2} mm"
            );
        }
        assert_sphere_projects(&volume, &opts, [4.0, -3.0, 6.0], view);
    }
}

#[test]
fn oblique_acquisitions_render_in_patient_space() {
    // A stack whose rows/cols/slices are all oblique to the patient axes, centered off-origin.
    let row = normalize([0.9, 0.3, 0.1]);
    let col = normalize(sub(
        [-0.2, 0.8, 0.5],
        scale(row, dot([-0.2, 0.8, 0.5], row)),
    ));
    let grid = Grid {
        cols: 70,
        rows: 60,
        row_vector: row,
        col_vector: col,
        col_spacing: 0.8,
        row_spacing: 0.9,
        slice_zs: (0..40).map(|k| k as f64 * 1.5).collect(),
        center: [20.0, -30.0, 100.0],
    };
    let at = [14.0, -36.0, 108.0];
    let volume = grid.build("CT", ball(at, 5.0));
    for view in ["anterior", "left", "superior"] {
        let opts = VolumeRenderOptions {
            view: Some(view.to_owned()),
            ..options("mip")
        };
        assert_sphere_projects(&volume, &opts, at, view);
    }
}

#[test]
fn irregular_slice_spacing_is_sampled_by_real_position() {
    let mut grid = Grid::axial(40, 40, 30, [1.0, 1.0, 1.0]);
    // Gaps of 1 mm, then 2.5 mm from slice 12 on - a stack assembled from two ranges.
    grid.slice_zs = (0..30)
        .map(|k| {
            if k < 12 {
                k as f64
            } else {
                11.0 + (k - 11) as f64 * 2.5
            }
        })
        .collect();
    let at = [3.0, -2.0, 12.0];
    let volume = grid.build("CT", ball(at, 4.0));
    assert!(volume.has_irregular_spacing());
    for view in ["anterior", "left"] {
        let opts = VolumeRenderOptions {
            view: Some(view.to_owned()),
            ..options("mip")
        };
        assert_sphere_projects(&volume, &opts, at, view);
    }
}

#[test]
fn perspective_magnifies_what_is_nearer_the_camera() {
    let volume =
        Grid::axial(64, 64, 64, [1.0, 1.0, 1.0]).build("CT", ball([-15.0, -20.0, 0.0], 4.0));
    let ortho = resolve_volume_render_params(&volume, &options("mip")).unwrap();
    let ortho_x = bright_centroid(
        &render_volume_values(&volume, &ortho).unwrap(),
        ortho.output_width as usize,
    )
    .0;
    let opts = VolumeRenderOptions {
        perspective_fov_deg: Some(40.0),
        ..options("mip")
    };
    let perspective = resolve_volume_render_params(&volume, &opts).unwrap();
    let values = render_volume_values(&volume, &perspective).unwrap();
    let perspective_x = bright_centroid(&values, perspective.output_width as usize).0;
    // Each image's own center (perspective framing is wider: it fits the near face).
    let ortho_center = ortho.output_width as f64 / 2.0;
    let center = perspective.output_width as f64 / 2.0;
    // The sphere is 20 mm in front of the center plane (anterior = toward an anterior camera), so
    // perspective pushes it further from the image center than the orthographic projection does.
    assert!(
        (center - perspective_x) > (ortho_center - ortho_x) + 1.0,
        "ortho x {ortho_x:.2} (center {ortho_center}), perspective x {perspective_x:.2}, center {center}"
    );
}

#[test]
fn minip_and_average_match_closed_forms() {
    // Background 100 HU with a -500 HU slab 10 mm thick across y in [-5, 5): every anterior ray
    // (traveling along +y through all 64 mm) crosses it.
    let volume = Grid::axial(32, 64, 16, [1.0, 1.0, 1.0]).build("CT", |p| {
        if p[1] >= -5.0 && p[1] < 5.0 {
            -500.0
        } else {
            100.0
        }
    });
    let minip = resolve_volume_render_params(&volume, &options("minip")).unwrap();
    let values = render_volume_values(&volume, &minip).unwrap();
    let mid = (minip.output_height as usize / 2) * minip.output_width as usize
        + minip.output_width as usize / 2;
    assert!((values[mid] + 500.0).abs() < 1e-3, "minip {}", values[mid]);

    let mip = resolve_volume_render_params(&volume, &options("mip")).unwrap();
    let values = render_volume_values(&volume, &mip).unwrap();
    assert!((values[mid] - 100.0).abs() < 1e-3, "mip {}", values[mid]);

    let average = resolve_volume_render_params(&volume, &options("average")).unwrap();
    let values = render_volume_values(&volume, &average).unwrap();
    // 10 of the 64 mm at -500, the rest at 100 (trilinear edges blur this by about a voxel).
    let expected = (100.0 * 54.0 - 500.0 * 10.0) / 64.0;
    assert!(
        (f64::from(values[mid]) - expected).abs() < 12.0,
        "average {} vs {expected}",
        values[mid]
    );
}

#[cfg(feature = "render")]
#[test]
fn composite_with_a_sphere_only_transfer_function_shows_its_color() {
    let volume = Grid::axial(48, 48, 48, [1.0, 1.0, 1.0]).build("CT", ball([0.0, 0.0, 0.0], 8.0));
    let opts = VolumeRenderOptions {
        transfer_function: Some(
            "0:255,0,0,0;500:255,0,0,0;900:255,0,0,1;3000:255,0,0,1".to_owned(),
        ),
        shading: Some(false),
        ..options("composite")
    };
    let params = resolve_volume_render_params(&volume, &opts).unwrap();
    let rendered = render_volume_pixels(&volume, &params).unwrap();
    assert_eq!(rendered.samples_per_pixel, 4);
    let width = params.output_width as usize;
    let pixel = |x: usize, y: usize| {
        let i = (y * width + x) * 4;
        &rendered.pixels[i..i + 4]
    };
    let center = pixel(width / 2, params.output_height as usize / 2);
    assert_eq!(center, &[255, 0, 0, 255], "center {center:?}");
    assert_eq!(pixel(1, 1)[3], 0, "corner must be transparent");

    // Shading darkens the rim relative to the face-on center and keeps the hue red.
    let shaded_opts = VolumeRenderOptions {
        shading: Some(true),
        ..opts.clone()
    };
    let shaded_params = resolve_volume_render_params(&volume, &shaded_opts).unwrap();
    let shaded = render_volume_pixels(&volume, &shaded_params).unwrap();
    let shaded_pixel = |x: usize, y: usize| {
        let i = (y * width + x) * 4;
        shaded.pixels[i..i + 4].to_vec()
    };
    let middle = shaded_pixel(width / 2, params.output_height as usize / 2);
    let rim = shaded_pixel(width / 2 + 8, params.output_height as usize / 2);
    assert!(
        middle[0] > middle[1] && middle[0] > rim[0],
        "middle {middle:?} rim {rim:?}"
    );

    // Encoded output composites over the background color: RGB, corner = background.
    let encoded_opts = VolumeRenderOptions {
        background: Some([10, 20, 30]),
        ..opts
    };
    let encoded_params = resolve_volume_render_params(&volume, &encoded_opts).unwrap();
    let raw = render_volume(&volume, &encoded_params, RenderOutputFormat::Raw, 90).unwrap();
    assert_eq!(raw.samples_per_pixel, 3);
    assert_eq!(&raw.bytes[0..3], &[10, 20, 30]);
    let png = render_volume(&volume, &encoded_params, RenderOutputFormat::Png, 90).unwrap();
    assert_eq!(&png.bytes[1..4], b"PNG");
}

#[test]
fn composite_brightness_does_not_depend_on_the_step() {
    let volume = Grid::axial(32, 32, 32, [1.0, 1.0, 1.0]).build("CT", |_| 1000.0);
    let alpha_at = |step: f64| {
        let opts = VolumeRenderOptions {
            transfer_function: Some("0:255,255,255,0.02;3000:255,255,255,0.02".to_owned()),
            shading: Some(false),
            step_mm: Some(step),
            ..options("composite")
        };
        let params = resolve_volume_render_params(&volume, &opts).unwrap();
        let pixels = render_volume_pixels(&volume, &params).unwrap();
        let mid = ((params.output_height as usize / 2) * params.output_width as usize
            + params.output_width as usize / 2)
            * 4;
        f64::from(pixels.pixels[mid + 3])
    };
    // 32 mm of 2%-per-mm opacity: 1 - 0.98^32 = 0.476.
    for step in [0.25, 0.5, 1.0, 2.0] {
        let alpha = alpha_at(step) / 255.0;
        assert!((alpha - 0.476).abs() < 0.03, "step {step}: alpha {alpha}");
    }
}

#[test]
fn crop_boxes_clip_the_rendered_region() {
    let volume = Grid::axial(64, 64, 48, [1.0, 1.0, 1.0]).build("CT", ball(SPHERE, 5.0));
    let max_of = |opts: &VolumeRenderOptions| {
        let params = resolve_volume_render_params(&volume, opts).unwrap();
        render_volume_values(&volume, &params)
            .unwrap()
            .into_iter()
            .fold(f32::NEG_INFINITY, f32::max)
    };
    assert!(max_of(&options("mip")) > 900.0);
    // The sphere is at x = -12 mm (voxel column ~19.5); keep only columns 32..63 (x >= 0).
    let voxel_crop = VolumeRenderOptions {
        crop_voxels: Some([32.0, 63.0, 0.0, 63.0, 0.0, 47.0]),
        ..options("mip")
    };
    assert!(max_of(&voxel_crop) < 1.0);
    let mm_crop = VolumeRenderOptions {
        crop_mm: Some([-100.0, 100.0, -100.0, 100.0, -100.0, 0.0]),
        ..options("mip")
    };
    assert!(max_of(&mm_crop) < 1.0);
    let keeps_sphere = VolumeRenderOptions {
        crop_mm: Some([-20.0, -5.0, -20.0, 0.0, 5.0, 25.0]),
        ..options("mip")
    };
    assert!(max_of(&keeps_sphere) > 900.0);
    // The default framing follows the crop box: centered on it, sized to it.
    let params = resolve_volume_render_params(&volume, &keeps_sphere).unwrap();
    assert!(
        (params.center[0] + 12.5).abs() < 1e-6,
        "{:?}",
        params.center
    );
    assert!(params.output_width < 30, "{}", params.output_width);
    assert_sphere_projects(&volume, &keeps_sphere, SPHERE, "cropped");
}

#[test]
fn default_framing_covers_the_volume_and_honors_overrides() {
    let volume = Grid::axial(64, 40, 30, [1.0, 1.0, 2.0]).build("CT", |_| 0.0);
    let params = resolve_volume_render_params(&volume, &options("mip")).unwrap();
    // Anterior: 64 mm wide, 60 mm tall (30 slices x 2 mm).
    assert!(
        params.output_width >= 64 && params.output_width <= 68,
        "{}",
        params.output_width
    );
    assert!(
        params.output_height >= 60 && params.output_height <= 64,
        "{}",
        params.output_height
    );
    assert!((params.step_mm - 0.5).abs() < 1e-9);

    let capped = VolumeRenderOptions {
        max_dim: Some(32),
        ..options("mip")
    };
    let params = resolve_volume_render_params(&volume, &capped).unwrap();
    assert!(params.output_width <= 32 && params.output_height <= 32);
    assert!(params.spacing_mm > 1.9);

    let zoomed = VolumeRenderOptions {
        zoom: Some(2.0),
        output_width: Some(100),
        output_height: Some(50),
        ..options("mip")
    };
    let params = resolve_volume_render_params(&volume, &zoomed).unwrap();
    assert_eq!((params.output_width, params.output_height), (100, 50));
    assert!((params.spacing_mm - 0.5).abs() < 1e-9);
}

#[test]
fn option_validation_rejects_conflicts_and_bad_values() {
    let volume = Grid::axial(16, 16, 8, [1.0, 1.0, 1.0]).build("CT", |_| 0.0);
    let rejects = |opts: VolumeRenderOptions, needle: &str| {
        let error = resolve_volume_render_params(&volume, &opts).unwrap_err();
        assert!(
            error.to_string().contains(needle),
            "expected '{needle}' in '{error}'"
        );
    };
    rejects(options("glow"), "unknown volume render mode");
    rejects(
        VolumeRenderOptions {
            view: Some("sideways".into()),
            ..options("mip")
        },
        "unknown volume render view",
    );
    rejects(
        VolumeRenderOptions {
            preset: Some("ct-bone".into()),
            ..options("mip")
        },
        "only applies to composite",
    );
    rejects(
        VolumeRenderOptions {
            shading: Some(true),
            ..options("average")
        },
        "shading only applies",
    );
    rejects(
        VolumeRenderOptions {
            window_center: Some(40.0),
            window_width: Some(400.0),
            ..options("composite")
        },
        "window center/width only apply",
    );
    rejects(
        VolumeRenderOptions {
            window_center: Some(40.0),
            ..options("mip")
        },
        "must be given together",
    );
    rejects(
        VolumeRenderOptions {
            preset: Some("ct-bone".into()),
            transfer_function: Some("0:0,0,0,0".into()),
            ..options("composite")
        },
        "not both",
    );
    rejects(
        VolumeRenderOptions {
            preset: Some("ct-glow".into()),
            ..options("composite")
        },
        "unknown volume render preset",
    );
    rejects(
        VolumeRenderOptions {
            step_mm: Some(0.0),
            ..options("mip")
        },
        "step must be greater than zero",
    );
    rejects(
        VolumeRenderOptions {
            perspective_fov_deg: Some(180.0),
            ..options("mip")
        },
        "field of view",
    );
    rejects(
        VolumeRenderOptions {
            crop_voxels: Some([10.0, 5.0, 0.0, 1.0, 0.0, 1.0]),
            ..options("mip")
        },
        "MIN <= MAX",
    );
    rejects(
        VolumeRenderOptions {
            zoom: Some(-1.0),
            ..options("mip")
        },
        "zoom",
    );
    let error = resolve_volume_render_params(
        &volume,
        &VolumeRenderOptions {
            output_width: Some(0),
            ..options("mip")
        },
    )
    .unwrap_err();
    assert!(matches!(error, VolumeRenderError::InvalidOutputDimensions));
    // Composite rejects the values entry point.
    let params = resolve_volume_render_params(&volume, &options("composite")).unwrap();
    assert!(render_volume_values(&volume, &params).is_err());
}

#[test]
fn transfer_function_parsing() {
    let function =
        TransferFunction::parse(" -1000:0,0,0,0 ; 40%:255,128,0,0.5;3000:255,255,255,1; ").unwrap();
    assert_eq!(function.points.len(), 3);
    assert_eq!(function.points[0].value, -1000.0);
    assert!(!function.points[0].relative);
    assert!(function.points[1].relative);
    assert_eq!(function.points[1].color, [255, 128, 0]);
    assert_eq!(function.points[1].opacity, 0.5);
    let round_trip = TransferFunction::parse(&function.to_spec_string()).unwrap();
    assert_eq!(round_trip, function);

    for (spec, needle) in [
        ("", "no points"),
        (";;", "no points"),
        ("100", "missing ':'"),
        ("abc:1,2,3,0.5", "VALUE is not a number"),
        ("100:1,2,3", "four comma-separated"),
        ("100:1,2,3,4,5", "four comma-separated"),
        ("100:256,0,0,0.5", "0 to 255"),
        ("100:0,-1,0,0.5", "0 to 255"),
        ("100:0,0,0,1.5", "0 to 1"),
        ("100:0,0,0,x", "0 to 1"),
        ("inf:0,0,0,0", "VALUE is not a number"),
    ] {
        let error = TransferFunction::parse(spec).unwrap_err();
        assert!(
            error.to_string().contains(needle),
            "'{spec}': expected '{needle}' in '{error}'"
        );
    }

    assert_eq!(
        volume_render_preset_names().len(),
        VOLUME_RENDER_PRESETS.len()
    );
    for name in volume_render_preset_names() {
        assert!(TransferFunction::preset(name).unwrap().points.len() >= 2);
    }
    assert_eq!(
        TransferFunction::default_for_modality(Some("CT")),
        TransferFunction::preset("ct-bone").unwrap()
    );
    assert_eq!(
        TransferFunction::default_for_modality(Some("MR")),
        TransferFunction::preset("mr-default").unwrap()
    );
    assert_eq!(
        VolumeRenderMode::parse("AVG").unwrap(),
        VolumeRenderMode::Average
    );
    assert_eq!(
        VolumeRenderMode::parse("dvr").unwrap(),
        VolumeRenderMode::Composite
    );
}

#[test]
fn relative_transfer_function_points_follow_the_value_range() {
    // An MR-like volume (0..2000): with "50%" the sphere (2000) is opaque, the background (0) not.
    let volume = Grid::axial(40, 40, 40, [1.0, 1.0, 1.0])
        .build("MR", |p| 2.0 * ball([0.0, 0.0, 0.0], 6.0)(p));
    let opts = VolumeRenderOptions {
        transfer_function: Some("0%:0,0,0,0;50%:0,0,0,0;60%:0,255,0,1".to_owned()),
        shading: Some(false),
        ..options("composite")
    };
    let params = resolve_volume_render_params(&volume, &opts).unwrap();
    let rendered = render_volume_pixels(&volume, &params).unwrap();
    let width = params.output_width as usize;
    let mid = ((params.output_height as usize / 2) * width + width / 2) * 4;
    assert_eq!(&rendered.pixels[mid..mid + 4], &[0, 255, 0, 255]);
    assert_eq!(rendered.pixels[3], 0);
    // The default composite preset for MR is the range-relative one, and renders something.
    let default_params = resolve_volume_render_params(&volume, &options("composite")).unwrap();
    let default_render = render_volume_pixels(&volume, &default_params).unwrap();
    assert!(default_render.pixels[mid + 3] > 0);
}

#[test]
fn nearest_interpolation_and_window_produce_grayscale_pixels() {
    let volume = Grid::axial(32, 32, 32, [1.0, 1.0, 1.0]).build("CT", ball([0.0, 0.0, 0.0], 6.0));
    let opts = VolumeRenderOptions {
        interpolation: Some("nearest".into()),
        window_center: Some(500.0),
        window_width: Some(1000.0),
        ..options("mip")
    };
    let params = resolve_volume_render_params(&volume, &opts).unwrap();
    let pixels = render_volume_pixels(&volume, &params).unwrap();
    assert_eq!(pixels.samples_per_pixel, 1);
    let width = params.output_width as usize;
    let mid = (params.output_height as usize / 2) * width + width / 2;
    assert_eq!(pixels.pixels[mid], 255);
    assert_eq!(pixels.pixels[0], 0);
    assert_eq!(pixels.to_rgba().len(), pixels.pixels.len() * 4);
}

fn sphere_stack(modality: &'static str) -> SyntheticStack {
    SyntheticStack {
        rows: 48,
        cols: 56,
        row_vector: [1.0, 0.0, 0.0],
        col_vector: [0.0, 1.0, 0.0],
        pixel_spacing: [0.9, 0.8],
        positions: (0..30)
            .map(|k| [-22.0, -21.0, -20.0 + 1.5 * k as f64])
            .collect(),
        modality,
        frame_of_reference_uid: generate_uid(),
        study_instance_uid: generate_uid(),
        series_instance_uid: generate_uid(),
    }
}

#[test]
fn renders_a_series_built_from_dicom_files() {
    let at = [-8.0, -6.0, 10.0];
    let stack = sphere_stack("CT");
    let paths = write_synthetic_stack(&stack, ball(at, 5.0));
    let volume = build_volume(&paths).unwrap();
    remove_stack(&paths);
    assert_sphere_projects(&volume, &options("mip"), at, "dicom series anterior");
    let left = VolumeRenderOptions {
        view: Some("left".into()),
        ..options("mip")
    };
    assert_sphere_projects(&volume, &left, at, "dicom series left");

    // Composite with the CT default (bone) preset: the 1000 HU sphere is visible and opaque.
    let params = resolve_volume_render_params(&volume, &options("composite")).unwrap();
    let rendered = render_volume_pixels(&volume, &params).unwrap();
    let (ex, ey) = expected_pixel(&params, at);
    let index = (ey.round() as usize * params.output_width as usize + ex.round() as usize) * 4;
    assert!(
        rendered.pixels[index + 3] > 200,
        "{:?}",
        &rendered.pixels[index..index + 4]
    );
}

#[test]
fn renders_an_enhanced_multi_frame_object() {
    let at = [5.0, 4.0, 2.0];
    let stack = sphere_stack("MR");
    let order: Vec<usize> = (0..stack.positions.len()).rev().collect();
    let path = write_synthetic_enhanced(&stack, &order, ball(at, 5.0));
    let volume = build_volume(std::slice::from_ref(&path)).unwrap();
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
    assert_sphere_projects(&volume, &options("mip"), at, "enhanced anterior");
    let superior = VolumeRenderOptions {
        view: Some("superior".into()),
        ..options("mip")
    };
    assert_sphere_projects(&volume, &superior, at, "enhanced superior");
}

/// The repository's real CT slice (`test/files/ct.dcm`, 512x512) stacked into a short series -
/// the same stand-in the MPR tests use - rendered in every mode.
#[test]
fn renders_the_real_ct_fixture_stacked_into_a_series() {
    let base = read_dicom_file(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test/files/ct.dcm"))
        .unwrap();
    let dir = unique_dir("vr-ct-fixture");
    let paths: Vec<PathBuf> = (0..12)
        .map(|index| {
            let mut object = base.clone();
            let z = 1115.0 + index as f64 * 2.0;
            object.put(DataElement::new(
                tags::IMAGE_POSITION_PATIENT,
                VR::DS,
                PrimitiveValue::from(format!("-151.493508\\-36.6564417\\{z}")),
            ));
            let path = dir.join(format!("slice-{index}.dcm"));
            write_dicom_file(&mut object, &path).unwrap();
            path
        })
        .collect();
    let volume = build_volume(&paths).unwrap();
    std::fs::remove_dir_all(&dir).ok();

    // Through the stack ("axial", from below) every mode shows the slice itself; from the front
    // the MIP shows the slice's per-column maxima.
    for (mode, view) in [
        ("mip", "anterior"),
        ("mip", "axial"),
        ("minip", "axial"),
        ("average", "axial"),
        ("composite", "axial"),
        ("composite", "anterior"),
    ] {
        let opts = VolumeRenderOptions {
            view: Some(view.into()),
            max_dim: Some(128),
            ..options(mode)
        };
        let params = resolve_volume_render_params(&volume, &opts).unwrap();
        let rendered = render_volume(&volume, &params, RenderOutputFormat::Raw, 90).unwrap();
        let distinct: std::collections::BTreeSet<u8> = rendered.bytes.iter().copied().collect();
        assert!(
            distinct.len() > 16,
            "{mode} {view}: only {} distinct values",
            distinct.len()
        );
    }
}

#[test]
fn an_explicit_window_maps_projections_strictly() {
    // MIP of a ball: values 0 (background) up to 1000 (the ball).
    let volume = Grid::axial(32, 32, 32, [1.0, 1.0, 1.0]).build("CT", ball([0.0, 0.0, 0.0], 6.0));
    let render = |mode: &str, center: Option<f64>, width: Option<f64>| {
        let opts = VolumeRenderOptions {
            window_center: center,
            window_width: width,
            ..options(mode)
        };
        let params = resolve_volume_render_params(&volume, &opts).unwrap();
        render_volume_pixels(&volume, &params).unwrap().pixels
    };
    for mode in ["mip", "minip", "average"] {
        // A window entirely above the data is black everywhere, not re-normalized.
        assert!(
            render(mode, Some(5000.0), Some(20.0))
                .iter()
                .all(|&byte| byte == 0),
            "{mode}"
        );
        // Entirely below: white everywhere.
        assert!(
            render(mode, Some(-5000.0), Some(20.0))
                .iter()
                .all(|&byte| byte == 255),
            "{mode}"
        );
    }
    // A narrow window touching only the ball's brightest samples still maps strictly: the
    // background stays black and the ball's core white.
    let narrow = render("mip", Some(990.0), Some(20.0));
    assert_eq!(narrow[0], 0);
    assert_eq!(narrow.iter().max(), Some(&255));
    // Unset: the projection's own range.
    let auto = render("mip", None, None);
    assert_eq!(auto.iter().min(), Some(&0));
    assert_eq!(auto.iter().max(), Some(&255));
}

#[test]
fn a_voxel_crop_outside_the_volume_is_rejected() {
    // 16 columns x 4 rows x 8 slices, every voxel bright.
    let volume = Grid::axial(16, 4, 8, [1.0, 1.0, 1.0]).build("CT", |_| 1000.0);
    let empty = VolumeRenderOptions {
        crop_voxels: Some([0.0, 15.0, 5.0, 6.0, 0.0, 7.0]),
        ..options("mip")
    };
    let error = resolve_volume_render_params(&volume, &empty).unwrap_err();
    assert!(
        matches!(error, VolumeRenderError::InvalidOptions(_)) && error.to_string().contains("crop"),
        "{error}"
    );
    // Caller-built parameters with the same crop are rejected at render time too.
    let mut params = resolve_volume_render_params(&volume, &options("mip")).unwrap();
    params.crop_voxels = Some([0.0, 15.0, 5.0, 6.0, 0.0, 7.0]);
    assert!(render_volume_values(&volume, &params).is_err());
    assert!(render_volume_pixels(&volume, &params).is_err());
    params.mode = VolumeRenderMode::Composite;
    params.transfer_function = Some(TransferFunction::parse("0:255,255,255,1").unwrap());
    assert!(render_volume_pixels(&volume, &params).is_err());

    // A crop that only partly overlaps renders its intersection.
    let partial = VolumeRenderOptions {
        crop_voxels: Some([-4.0, 3.0, 2.0, 10.0, 0.0, 7.0]),
        ..options("mip")
    };
    let params = resolve_volume_render_params(&volume, &partial).unwrap();
    let values = render_volume_values(&volume, &params).unwrap();
    assert!(values.iter().any(|&value| value > 999.0));
}

/// A three-slice stack at z = `zs` (mm from the first slice) whose middle slice alone is
/// bright; returns it with the world z of each slice.
fn middle_slice_stack(zs: [f64; 3]) -> (Volume, [f64; 3]) {
    let mut grid = Grid::axial(8, 8, 3, [1.0, 1.0, 1.0]);
    grid.slice_zs = zs.to_vec();
    let half = zs[2] / 2.0;
    let world = zs.map(|z| z - half);
    let volume = grid.build("CT", move |p| {
        if (p[2] - world[1]).abs() < 1e-6 {
            1000.0
        } else {
            0.0
        }
    });
    assert!(volume.has_irregular_spacing());
    (volume, world)
}

#[test]
fn closely_spaced_irregular_slices_are_sampled_at_their_exact_positions() {
    let (volume, world) = middle_slice_stack([0.0, 1.0, 100.0]);
    // Looking from the side with the image center exactly on the middle slice (1 mm above the
    // first, 99 mm below the last): nearest sampling must read that slice.
    let at = |z: f64| {
        let opts = VolumeRenderOptions {
            view: Some("left".into()),
            center: Some([0.0, 0.0, z]),
            spacing_mm: Some(0.1),
            output_width: Some(8),
            output_height: Some(8),
            interpolation: Some("nearest".into()),
            ..options("mip")
        };
        let params = resolve_volume_render_params(&volume, &opts).unwrap();
        render_volume_values(&volume, &params).unwrap()[4 * 8 + 4]
    };
    assert_eq!(at(world[1]), 1000.0);
    // Nearest switches slices halfway between their real positions: 0.5 mm and 50.5 mm.
    assert_eq!(at(world[1] - 0.6), 0.0);
    assert_eq!(at(world[1] + 0.4), 1000.0);
    assert_eq!(at(world[1] + 60.0), 0.0);
}

#[test]
fn a_slice_crop_on_an_irregular_stack_uses_real_slice_positions() {
    let (volume, world) = middle_slice_stack([0.0, 1.0, 10.0]);
    let opts = VolumeRenderOptions {
        crop_voxels: Some([0.0, 7.0, 0.0, 7.0, 1.0, 1.0]),
        step_mm: Some(0.25),
        ..options("mip")
    };
    let params = resolve_volume_render_params(&volume, &opts).unwrap();
    // Slice 1's footprint runs halfway to each neighbor: 0.5 mm .. 5.5 mm above the first.
    let expected_center = world[0] + 3.0;
    assert!(
        (params.center[2] - expected_center).abs() < 1e-6,
        "{:?} vs {expected_center}",
        params.center
    );
    let max = render_volume_values(&volume, &params)
        .unwrap()
        .into_iter()
        .fold(f32::NEG_INFINITY, f32::max);
    assert!(max > 990.0, "{max}");
}

#[test]
fn sample_steps_and_output_sizes_beyond_the_work_budget_are_rejected() {
    let volume = Grid::axial(16, 16, 16, [1.0, 1.0, 1.0]).build("CT", |_| 0.0);
    // A tiny positive step would overflow the per-ray sample count.
    let tiny = VolumeRenderOptions {
        step_mm: Some(1e-20),
        ..options("average")
    };
    let error = resolve_volume_render_params(&volume, &tiny).unwrap_err();
    assert!(error.to_string().contains("sample step"), "{error}");
    let mut params = resolve_volume_render_params(&volume, &options("average")).unwrap();
    params.step_mm = 1e-20;
    assert!(render_volume_values(&volume, &params).is_err());
    // A fine but sane step still renders.
    params.step_mm = 0.01;
    assert!(render_volume_values(&volume, &params).is_ok());

    // An output far above the pixel budget fails cleanly instead of allocating gigabytes.
    let huge = VolumeRenderOptions {
        output_width: Some(32768),
        output_height: Some(32768),
        ..options("composite")
    };
    let error = resolve_volume_render_params(&volume, &huge).unwrap_err();
    assert!(error.to_string().contains("pixels"), "{error}");
    let mut params = resolve_volume_render_params(&volume, &options("composite")).unwrap();
    params.output_width = 32768;
    params.output_height = 32768;
    assert!(render_volume_pixels(&volume, &params).is_err());
    params.mode = VolumeRenderMode::MaximumIntensity;
    assert!(render_volume_values(&volume, &params).is_err());
}

/// Where `params`' camera (orthographic or perspective) puts world point `p`, in pixels.
fn projected_pixel(params: &VolumeRenderParams, p: Vec3) -> (f64, f64) {
    let row = normalize(params.row_dir);
    let col = normalize(params.col_dir);
    let view = normalize(cross(row, col));
    let rel = sub(p, params.center);
    let magnification = match params.perspective_fov_deg {
        None => 1.0,
        Some(fov) => {
            let distance = params.output_height as f64 * params.spacing_mm
                / 2.0
                / (fov.to_radians() / 2.0).tan();
            let depth = distance + dot(rel, view);
            assert!(depth > 0.0, "point behind the camera");
            distance / depth
        }
    };
    (
        params.output_width as f64 / 2.0 + dot(rel, row) * magnification / params.spacing_mm,
        params.output_height as f64 / 2.0 + dot(rel, col) * magnification / params.spacing_mm,
    )
}

/// The world corners of `volume`'s voxel footprint.
fn footprint_corners(volume: &Volume) -> Vec<Vec3> {
    let mut corners = Vec::new();
    let slices = volume.slice_zs.len();
    let slice_spacing = volume.slice_zs[slices - 1] / (slices - 1) as f64;
    for x in [-0.5, volume.cols as f64 - 0.5] {
        for y in [-0.5, volume.rows as f64 - 0.5] {
            for z in [-0.5, slices as f64 - 0.5] {
                corners.push(add(
                    add(
                        add(
                            volume.origin,
                            scale(volume.row_vector, x * volume.col_spacing_mm),
                        ),
                        scale(volume.col_vector, y * volume.row_spacing_mm),
                    ),
                    scale(volume.slice_normal, z * slice_spacing),
                ));
            }
        }
    }
    corners
}

/// Asserts every footprint corner lands inside the image (pixel `i` samples offset
/// `i - size / 2`, so the image spans `-0.5 ..= size - 0.5`), and - checking the camera model
/// against the renderer - that a composite rendering with an everywhere-opaque transfer function
/// is opaque at the center and transparent along the top row and left column.
fn assert_fully_framed(volume: &Volume, params: &VolumeRenderParams, label: &str) {
    for corner in footprint_corners(volume) {
        let (x, y) = projected_pixel(params, corner);
        let slack = 1e-9;
        assert!(
            x >= -0.5 - slack
                && y >= -0.5 - slack
                && x <= params.output_width as f64 - 0.5 + slack
                && y <= params.output_height as f64 - 0.5 + slack,
            "{label}: corner {corner:?} projects to ({x:.1}, {y:.1}) outside {}x{}",
            params.output_width,
            params.output_height
        );
    }
    let composite = VolumeRenderParams {
        mode: VolumeRenderMode::Composite,
        transfer_function: Some(TransferFunction::parse("0:255,255,255,1").unwrap()),
        shading: false,
        ..params.clone()
    };
    let rgba = render_volume_pixels(volume, &composite).unwrap().pixels;
    let (width, height) = (params.output_width as usize, params.output_height as usize);
    let alpha = |x: usize, y: usize| rgba[(y * width + x) * 4 + 3];
    assert!(alpha(width / 2, height / 2) > 200, "{label}: center empty");
    for x in 0..width {
        assert_eq!(alpha(x, 0), 0, "{label}: top row clipped at x={x}");
    }
    for y in 0..height {
        assert_eq!(alpha(0, y), 0, "{label}: left column clipped at y={y}");
    }
}

#[test]
fn perspective_default_framing_fits_the_near_face() {
    let volume = Grid::axial(32, 32, 32, [1.0, 1.0, 1.0]).build("CT", |_| 1000.0);
    for fov in [20.0, 40.0, 90.0] {
        for view in ["anterior", "left", "superior"] {
            let opts = VolumeRenderOptions {
                perspective_fov_deg: Some(fov),
                view: Some(view.into()),
                ..options("mip")
            };
            let params = resolve_volume_render_params(&volume, &opts).unwrap();
            assert_fully_framed(&volume, &params, &format!("fov {fov} {view}"));
        }
    }
    // Orthographic framing is unchanged: exactly the footprint plus one pixel.
    let params = resolve_volume_render_params(&volume, &options("mip")).unwrap();
    assert_eq!((params.output_width, params.output_height), (33, 33));
    assert_fully_framed(&volume, &params, "orthographic");

    // An explicit output height can put the camera inside the volume (a fly-through); the
    // default width then falls back to the orthographic extent instead of failing.
    let inside = VolumeRenderOptions {
        perspective_fov_deg: Some(40.0),
        output_height: Some(8),
        ..options("mip")
    };
    let params = resolve_volume_render_params(&volume, &inside).unwrap();
    assert_eq!((params.output_width, params.output_height), (33, 8));
    assert!(render_volume_values(&volume, &params).is_ok());
}

#[test]
fn turntable_framing_fits_every_orbit_angle() {
    // Long front-to-back (96 mm along y), narrow side to side (16 mm along x).
    let volume = Grid::axial(16, 96, 24, [1.0, 1.0, 1.0]).build("CT", |_| 1000.0);
    for fov in [None, Some(30.0)] {
        let opts = VolumeRenderOptions {
            perspective_fov_deg: fov,
            ..options("mip")
        };
        // A single anterior frame fits the narrow side only ...
        let single = resolve_volume_render_params(&volume, &opts).unwrap();
        let params = resolve_turntable_volume_render_params(&volume, &opts).unwrap();
        assert!(params.output_width > single.output_width + 50);
        // ... the turntable framing fits every frame, including the 90 degree side view.
        for degrees in [0.0, 45.0, 90.0, 135.0, 180.0, 270.0] {
            let (row_dir, col_dir) = orbit_basis(params.row_dir, params.col_dir, degrees);
            let frame = VolumeRenderParams {
                row_dir,
                col_dir,
                ..params.clone()
            };
            assert_fully_framed(&volume, &frame, &format!("{fov:?} at {degrees} degrees"));
        }
    }
    // About the horizontal axis it is the height that must fit the long side, and the width fits
    // as the narrow volume tips towards the camera.
    for fov in [None, Some(30.0), Some(90.0)] {
        let opts = VolumeRenderOptions {
            perspective_fov_deg: fov,
            ..options("mip")
        };
        let single = resolve_volume_render_params(&volume, &opts).unwrap();
        let axis = OrbitAxis::Horizontal;
        let params = resolve_turntable_volume_render_params_about(axis, &volume, &opts).unwrap();
        assert!(params.output_height > single.output_height);
        for degrees in (0..360).step_by(15).map(f64::from) {
            let (row_dir, col_dir) =
                orbit_basis_about(axis, params.row_dir, params.col_dir, degrees);
            let frame = VolumeRenderParams {
                row_dir,
                col_dir,
                ..params.clone()
            };
            let label = format!("{fov:?} at {degrees} degrees, horizontal");
            assert_fully_framed(&volume, &frame, &label);
        }
    }
    // Explicit size, spacing and zoom are kept as given.
    let opts = VolumeRenderOptions {
        output_width: Some(40),
        output_height: Some(30),
        spacing_mm: Some(2.0),
        zoom: Some(2.0),
        ..options("mip")
    };
    let params = resolve_turntable_volume_render_params(&volume, &opts).unwrap();
    assert_eq!((params.output_width, params.output_height), (40, 30));
    assert!((params.spacing_mm - 1.0).abs() < 1e-12);
}

/// A slab 24 mm wide and 8 mm deep, in which `scale` is the value of the ball at its front.
fn lopsided(scale: f64) -> Volume {
    let ball = ball([-6.0, -2.0, 0.0], 3.0);
    Grid::axial(24, 8, 16, [1.0, 1.0, 1.0]).build("PT", move |p| ball(p) * scale / 1000.0)
}

/// The views of a turn in `steps`.
fn turn(volume: &Volume, opts: &VolumeRenderOptions, steps: u32) -> Vec<VolumeRenderParams> {
    let params = resolve_turntable_volume_render_params(volume, opts).unwrap();
    let view = |step: u32| {
        let degrees = 360.0 * f64::from(step) / f64::from(steps);
        let (row_dir, col_dir) = orbit_basis(params.row_dir, params.col_dir, degrees);
        VolumeRenderParams {
            row_dir,
            col_dir,
            ..params.clone()
        }
    };
    (0..steps).map(view).collect()
}

fn views_as_bytes(volume: &Volume, views: &[VolumeRenderParams]) -> Vec<Vec<u8>> {
    let mut frames = Vec::new();
    render_volume_views(volume, views, RenderOutputFormat::Raw, 90, &mut |frame| {
        frames.push(frame.bytes);
        Ok(())
    })
    .unwrap();
    frames
}

#[test]
fn the_views_of_a_turn_without_a_window_share_one() {
    for (scale, mode) in [
        (1000.0, "average"),
        (1000.0, "mip"),
        (0.2, "average"), // such as SUV: the whole range is below 1
    ] {
        let volume = lopsided(scale);
        let views = turn(&volume, &options(mode), 4);
        let values: Vec<Vec<f32>> = views
            .iter()
            .map(|view| render_volume_values(&volume, view).unwrap())
            .collect();
        let all = || values.iter().flatten().copied().map(f64::from);
        let low = all().fold(f64::INFINITY, f64::min);
        let high = all().fold(f64::NEG_INFINITY, f64::max);

        let frames = views_as_bytes(&volume, &views);
        assert_eq!(frames.len(), 4);
        for (view, (frame, values)) in frames.iter().zip(&values).enumerate() {
            for (&shown, &value) in frame.iter().zip(values) {
                let expected = (f64::from(value) - low) / (high - low) * 255.0;
                assert!(
                    (f64::from(shown) - expected).abs() <= 1.0,
                    "{mode} up to {scale}, view {view}: {value} is {shown}, not {expected}"
                );
            }
        }
    }
}

/// A cylinder of 300 in air, with a ball of 1500 in it.
fn cylinder_in_air() -> Volume {
    Grid::axial(64, 64, 40, [1.0, 1.0, 1.0]).build("CT", |p| {
        let ball = sub(p, [8.0, 0.0, 0.0]);
        if dot(ball, ball) < 36.0 {
            1500.0
        } else if p[0].hypot(p[1]) < 25.0 {
            300.0
        } else {
            -1000.0
        }
    })
}

fn cropped(mode: &str, crop: [f64; 6]) -> VolumeRenderOptions {
    VolumeRenderOptions {
        crop_voxels: Some(crop),
        ..options(mode)
    }
}

const OFF_CENTRE_CROP: [f64; 6] = [22.0, 56.0, 24.0, 40.0, 5.0, 35.0];

#[test]
fn outside_the_volume_is_black_in_every_view_of_a_turn() {
    let volume = cylinder_in_air();
    for mode in ["mip", "average", "minip"] {
        let views = turn(&volume, &cropped(mode, OFF_CENTRE_CROP), 12);
        let frames = views_as_bytes(&volume, &views);
        let corners: Vec<u8> = frames.iter().map(|frame| frame[0]).collect();
        assert_eq!(corners, [0; 12], "{mode}");
        let brightest = frames.iter().flatten().max();
        assert!(brightest >= Some(&254), "{mode}: {brightest:?}");
    }
}

#[test]
fn a_view_that_shows_nothing_does_not_change_the_others() {
    // All values are far from 0, which is what a view without any hit has for a value.
    let volume = lopsided(1000.0);
    let volume = Volume {
        samples: volume.samples.iter().map(|value| value + 5000.0).collect(),
        ..volume
    };
    let views = turn(&volume, &options("average"), 4);
    let mut away = views[0].clone();
    away.center = [5000.0, 0.0, 0.0];
    let alone = views_as_bytes(&volume, &views);
    let with_it = [&[away.clone()], &views[..]].concat();
    let frames = views_as_bytes(&volume, &with_it);
    assert!(frames[0].iter().all(|&shown| shown == 0));
    assert!(frames[1..] == alone);

    let nothing = views_as_bytes(&volume, &[away.clone(), away]);
    assert!(nothing.iter().flatten().all(|&shown| shown == 0));
}

#[test]
fn a_turn_of_a_constant_volume_is_black() {
    let volume = Grid::axial(24, 8, 16, [1.0, 1.0, 1.0]).build("CT", |_| 700.0);
    for mode in ["mip", "minip"] {
        let frames = views_as_bytes(&volume, &turn(&volume, &options(mode), 4));
        assert!(frames.iter().flatten().all(|&shown| shown == 0), "{mode}");
    }
}

#[test]
fn views_with_a_window_composite_ones_and_a_single_one_are_what_each_is_alone() {
    let volume = cylinder_in_air();
    let windowed = VolumeRenderOptions {
        window_center: Some(300.0),
        window_width: Some(3000.0),
        ..cropped("mip", OFF_CENTRE_CROP)
    };
    for (opts, steps) in [
        (windowed, 12),
        (cropped("composite", OFF_CENTRE_CROP), 4),
        (cropped("average", OFF_CENTRE_CROP), 1),
    ] {
        let views = turn(&volume, &opts, steps);
        let alone = views.iter().map(|view| {
            let frame = render_volume(&volume, view, RenderOutputFormat::Raw, 90);
            frame.unwrap().bytes
        });
        let alone: Vec<Vec<u8>> = alone.collect();
        assert!(views_as_bytes(&volume, &views) == alone, "{:?}", opts.mode);
    }
}
