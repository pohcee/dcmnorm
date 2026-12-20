//! Region-of-interest rendering (`RenderPipelineOptions::region`, `plane_params_for_region`)
//! and whole slide image stitching (`super::wsi`), against fixtures whose pixels are known at
//! every coordinate - the synthetic slides in test/files/wsi_synth (see its README.md) and
//! the real CPTAC-derived test/files/wsi.dcm.

use std::path::PathBuf;

use super::io::read_dicom_file;
use super::region::{plane_params_for_region, Region};
#[cfg(feature = "render")]
use super::render::{render_all_dicom_frames, render_all_dicom_video_frames};
use super::render::{
    render_dicom_frame, render_dicom_frame_pixels, RenderFrameOutput, RenderOutputFormat,
    RenderPipelineOptions,
};
use super::test_support::{remove_stack, write_synthetic_stack, SyntheticStack};
use super::types::RenderError;
use super::volume::{
    build_volume, reformat_plane_pixels, Interpolation, PlaneParams, SlabProjection,
};
#[cfg(feature = "render")]
use super::wsi::render_wsi_files;
use super::wsi::{
    describe_wsi, describe_wsi_files, is_whole_slide_file, is_whole_slide_object, render_wsi,
    WsiDimensionOrganization, WsiRenderOptions,
};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files")
        .join(name)
}

fn synth(name: &str) -> PathBuf {
    fixture("wsi_synth").join(name)
}

fn pyramid_paths() -> Vec<PathBuf> {
    // Deliberately not base-first: the level order comes from the matrix sizes.
    vec![
        synth("pyramid_l2_native.dcm"),
        synth("pyramid_l0_jpeg.dcm"),
        synth("pyramid_l1_jpeg.dcm"),
    ]
}

/// The pixel at (x, y) of rendered 8-bit output.
fn pixel(frame: &RenderFrameOutput, x: u32, y: u32) -> &[u8] {
    let spp = usize::from(frame.samples_per_pixel);
    let start = (y as usize * usize::from(frame.width) + x as usize) * spp;
    &frame.bytes[start..start + spp]
}

/// Crops `w x h` at (x, y) out of rendered 8-bit output.
fn crop(frame: &RenderFrameOutput, x: u32, y: u32, w: u32, h: u32) -> Vec<u8> {
    let spp = usize::from(frame.samples_per_pixel);
    let mut out = Vec::new();
    for row in y..y + h {
        let start = (row as usize * usize::from(frame.width) + x as usize) * spp;
        out.extend_from_slice(&frame.bytes[start..start + w as usize * spp]);
    }
    out
}

fn assert_close(actual: &[u8], expected: [u8; 3], tolerance: u8, context: &str) {
    for (channel, (&a, &e)) in actual.iter().zip(expected.iter()).enumerate() {
        assert!(
            a.abs_diff(e) <= tolerance,
            "{context}: channel {channel} is {a}, expected {e} +/- {tolerance} (pixel {actual:?})"
        );
    }
}

fn with_region(region: Region) -> RenderPipelineOptions {
    RenderPipelineOptions {
        region: Some(region),
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------------------------
// Region parsing and clamping
// ---------------------------------------------------------------------------------------------

#[test]
fn region_parses_and_rejects_malformed_text() {
    assert_eq!(
        "10,-5,30,40".parse::<Region>().unwrap(),
        Region::new(10, -5, 30, 40)
    );
    assert_eq!(
        " 1 , 2 , 3 , 4 ".parse::<Region>().unwrap(),
        Region::new(1, 2, 3, 4)
    );
    for bad in [
        "",
        "1,2,3",
        "1,2,3,4,5",
        "a,2,3,4",
        "1,2,0,4",
        "1,2,3,-4",
        "1.5,2,3,4",
    ] {
        assert!(
            matches!(bad.parse::<Region>(), Err(RenderError::InvalidRegion(_))),
            "'{bad}' should be rejected"
        );
    }
}

#[test]
fn region_clamps_to_the_image_and_rejects_empty_or_outside_regions() {
    assert_eq!(
        Region::new(-10, -20, 50, 60).clamp_to(100, 100).unwrap(),
        Region::new(0, 0, 40, 40)
    );
    assert_eq!(
        Region::new(90, 95, 50, 50).clamp_to(100, 100).unwrap(),
        Region::new(90, 95, 10, 5)
    );
    assert!(Region::new(100, 0, 5, 5).clamp_to(100, 100).is_err());
    assert!(Region::new(-5, 0, 5, 5).clamp_to(100, 100).is_err());
    assert!(Region::new(0, 0, 0, 5).clamp_to(100, 100).is_err());
}

// ---------------------------------------------------------------------------------------------
// 2D rendering
// ---------------------------------------------------------------------------------------------

#[test]
fn region_crops_a_2d_render_to_exactly_the_source_pixels() {
    for name in ["mr.dcm", "us.dcm"] {
        let object = read_dicom_file(fixture(name)).unwrap();
        let full = render_dicom_frame_pixels(&object, &RenderPipelineOptions::default()).unwrap();
        let region = Region::new(37, 51, 120, 77);
        let cropped = render_dicom_frame_pixels(&object, &with_region(region)).unwrap();
        assert_eq!((cropped.width, cropped.height), (120, 77), "{name}");
        assert_eq!(cropped.samples_per_pixel, full.samples_per_pixel);
        assert_eq!(cropped.bytes, crop(&full, 37, 51, 120, 77), "{name}");
    }
}

#[cfg(feature = "render")]
#[test]
fn region_is_applied_before_output_scaling_and_padding() {
    let object = read_dicom_file(fixture("mr.dcm")).unwrap();
    let options = RenderPipelineOptions {
        region: Some(Region::new(100, 200, 200, 100)),
        scale_max_size: Some(512),
        ..Default::default()
    };
    let scaled = render_dicom_frame_pixels(&object, &options).unwrap();
    assert_eq!((scaled.width, scaled.height), (512, 256));

    let padded = render_dicom_frame_pixels(
        &object,
        &RenderPipelineOptions {
            pad: true,
            pad_color: [10, 20, 30],
            ..options.clone()
        },
    )
    .unwrap();
    assert_eq!((padded.width, padded.height), (512, 512));

    let exact = render_dicom_frame_pixels(
        &object,
        &RenderPipelineOptions {
            region: Some(Region::new(0, 0, 64, 64)),
            output_width: Some(32),
            output_height: Some(16),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!((exact.width, exact.height), (32, 16));

    // Encoded output carries the cropped+scaled size too.
    let png = render_dicom_frame(&object, RenderOutputFormat::Png, &options).unwrap();
    let decoded = image::load_from_memory(&png.bytes).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (512, 256));
}

#[test]
fn region_partly_outside_is_clamped_and_fully_outside_is_an_error() {
    let object = read_dicom_file(fixture("mr.dcm")).unwrap();
    let full = render_dicom_frame_pixels(&object, &RenderPipelineOptions::default()).unwrap();
    let clamped =
        render_dicom_frame_pixels(&object, &with_region(Region::new(-30, 480, 100, 100))).unwrap();
    assert_eq!((clamped.width, clamped.height), (70, 32));
    assert_eq!(clamped.bytes, crop(&full, 0, 480, 70, 32));

    let error =
        render_dicom_frame_pixels(&object, &with_region(Region::new(600, 0, 10, 10))).unwrap_err();
    assert!(matches!(error, RenderError::InvalidRegion(_)), "{error}");
}

#[test]
fn region_crops_raw_stored_pixel_output() {
    let object = read_dicom_file(fixture("mr.dcm")).unwrap();
    let full = render_dicom_frame(&object, RenderOutputFormat::Raw, &Default::default()).unwrap();
    assert_eq!(full.bits_allocated, 16);
    let region = Region::new(5, 7, 11, 13);
    let raw = render_dicom_frame(&object, RenderOutputFormat::Raw, &with_region(region)).unwrap();
    assert_eq!((raw.width, raw.height), (11, 13));
    let mut expected = Vec::new();
    for row in 7..20usize {
        let start = (row * 512 + 5) * 2;
        expected.extend_from_slice(&full.bytes[start..start + 22]);
    }
    assert_eq!(raw.bytes, expected);
}

#[test]
fn region_crops_planar_raw_output_plane_by_plane() {
    // rgb_planar.dcm and rgb_interleaved.dcm hold the same 256x120 RGB image; Raw output is the
    // stored bytes, so it keeps each file's own layout (R plane, G plane, B plane vs RGBRGB...).
    let planar = read_dicom_file(fixture("rgb_planar.dcm")).unwrap();
    let interleaved = read_dicom_file(fixture("rgb_interleaved.dcm")).unwrap();
    let region = Region::new(17, 9, 40, 30);
    let options = with_region(region);
    let planar_crop = render_dicom_frame(&planar, RenderOutputFormat::Raw, &options).unwrap();
    let interleaved_crop =
        render_dicom_frame(&interleaved, RenderOutputFormat::Raw, &options).unwrap();
    assert_eq!((planar_crop.width, planar_crop.height), (40, 30));
    assert_eq!(planar_crop.bytes.len(), 40 * 30 * 3);
    let plane = 40 * 30;
    for pixel in 0..plane {
        for sample in 0..3 {
            assert_eq!(
                planar_crop.bytes[sample * plane + pixel],
                interleaved_crop.bytes[pixel * 3 + sample],
                "pixel {pixel} sample {sample}"
            );
        }
    }
    // And the planar crop is the matching sub-rectangle of each full plane.
    let full = render_dicom_frame(&planar, RenderOutputFormat::Raw, &Default::default()).unwrap();
    let full_plane = 256 * 120;
    let mut expected = Vec::new();
    for sample in 0..3 {
        for row in 9..39usize {
            let start = sample * full_plane + row * 256 + 17;
            expected.extend_from_slice(&full.bytes[start..start + 40]);
        }
    }
    assert_eq!(planar_crop.bytes, expected);
}

#[test]
fn region_crop_rejects_a_rendered_buffer_shorter_than_its_dimensions() {
    use super::region::crop_rendered_frame;
    use super::render::RenderedFramePixels;
    // 3x1 RGB needs 9 bytes; only 6 are present.
    let frame = RenderedFramePixels {
        width: 3,
        height: 1,
        samples_per_pixel: 3,
        bytes: vec![0; 6],
    };
    let error = crop_rendered_frame(frame, Some(&Region::new(2, 0, 1, 1))).unwrap_err();
    assert!(
        matches!(
            error,
            RenderError::InvalidPixelDataLength {
                expected: 9,
                actual: 6
            }
        ),
        "{error}"
    );
    // A consistent buffer still crops.
    let frame = RenderedFramePixels {
        width: 3,
        height: 1,
        samples_per_pixel: 3,
        bytes: (0..9).collect(),
    };
    let cropped = crop_rendered_frame(frame, Some(&Region::new(2, 0, 1, 1))).unwrap();
    assert_eq!(cropped.bytes, vec![6, 7, 8]);
}

#[cfg(feature = "render")]
#[test]
fn region_applies_to_one_frame_of_a_multi_frame_image_and_to_every_frame() {
    // wsi.dcm: 96 JPEG Baseline frames of 240x240.
    let object = read_dicom_file(fixture("wsi.dcm")).unwrap();
    let frame_options = |region| RenderPipelineOptions {
        frame_index: 17,
        region,
        ..Default::default()
    };
    let full = render_dicom_frame_pixels(&object, &frame_options(None)).unwrap();
    let region = Region::new(200, 10, 100, 50);
    let cropped = render_dicom_frame_pixels(&object, &frame_options(Some(region))).unwrap();
    assert_eq!((cropped.width, cropped.height), (40, 50));
    assert_eq!(cropped.bytes, crop(&full, 200, 10, 40, 50));

    let mr = read_dicom_file(fixture("mr.dcm")).unwrap();
    let all = render_all_dicom_frames(&mr, RenderOutputFormat::Raw, &with_region(region)).unwrap();
    assert!(all
        .iter()
        .all(|frame| (frame.width, frame.height) == (100, 50)));

    let video = render_all_dicom_video_frames(
        &object,
        &RenderPipelineOptions {
            region: Some(Region::new(0, 0, 120, 90)),
            scale_max_size: Some(60),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(video.len(), 96);
    assert!(video
        .iter()
        .all(|frame| (frame.width, frame.height) == (60, 45)));
}

// ---------------------------------------------------------------------------------------------
// MPR
// ---------------------------------------------------------------------------------------------

#[test]
fn mpr_region_samples_exactly_the_matching_part_of_the_full_plane() {
    let stack = SyntheticStack {
        rows: 48,
        cols: 40,
        row_vector: [1.0, 0.0, 0.0],
        col_vector: [0.0, 1.0, 0.0],
        pixel_spacing: [1.0, 1.0],
        positions: (0..24).map(|k| [-20.0, -24.0, k as f64 * 2.0]).collect(),
        modality: "CT",
        frame_of_reference_uid: "2.25.7001".into(),
        study_instance_uid: "2.25.7002".into(),
        series_instance_uid: "2.25.7003".into(),
    };
    let paths = write_synthetic_stack(&stack, |p| 10.0 * p[0] + 3.0 * p[1] + 7.0 * p[2]);
    let volume = build_volume(&paths).unwrap();
    remove_stack(&paths);

    // A coronal plane through the middle, wider than the volume so part of it is background.
    let full = PlaneParams {
        origin: volume.center(),
        row_dir: [1.0, 0.0, 0.0],
        col_dir: [0.0, 0.0, -1.0],
        output_width: 64,
        output_height: 50,
        spacing_mm: 0.75,
        window_center: Some(0.0),
        window_width: Some(800.0),
        interpolation: Interpolation::Trilinear,
        slab_thickness_mm: 0.0,
        slab_projection: SlabProjection::MaximumIntensity,
    };
    let full_pixels = reformat_plane_pixels(&volume, &full).unwrap();
    let region = Region::new(9, 13, 30, 21);
    let sub = plane_params_for_region(&full, &region).unwrap();
    assert_eq!((sub.output_width, sub.output_height), (30, 21));
    let sub_pixels = reformat_plane_pixels(&volume, &sub).unwrap();
    for row in 0..21usize {
        for col in 0..30usize {
            let expected = full_pixels[(row + 13) * 64 + col + 9];
            let actual = sub_pixels[row * 30 + col];
            assert!(
                expected.abs_diff(actual) <= 1,
                "({col},{row}): region {actual} vs full {expected}"
            );
        }
    }

    // Clamped at the plane edge, error when outside.
    let edge = plane_params_for_region(&full, &Region::new(50, -5, 30, 10)).unwrap();
    assert_eq!((edge.output_width, edge.output_height), (14, 5));
    assert!(plane_params_for_region(&full, &Region::new(64, 0, 5, 5)).is_err());
}

// ---------------------------------------------------------------------------------------------
// Whole slide images
// ---------------------------------------------------------------------------------------------

/// sparse_native.dcm's position code (see make_fixtures.py).
fn sparse_expected(x: u32, y: u32) -> [u8; 3] {
    [
        (x % 256) as u8,
        (y % 256) as u8,
        (((x + 2 * y) / 16) % 256) as u8,
    ]
}

/// Tiles absent from sparse_native.dcm, as (tile column, tile row) of its 128px grid.
fn sparse_missing(x: u32, y: u32) -> bool {
    matches!((x / 128, y / 128), (1, 1) | (4, 0) | (2, 2))
}

fn wsi_raw(
    objects: &[&dcmnorm_object::DefaultDicomObject],
    options: &WsiRenderOptions,
) -> super::wsi::WsiRenderOutput {
    render_wsi(objects, RenderOutputFormat::Raw, options).unwrap()
}

#[test]
fn wsi_fixtures_are_recognized_and_described() {
    let sparse = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    assert!(is_whole_slide_object(&sparse));
    assert!(is_whole_slide_file(synth("pyramid_l0_jpeg.dcm")));
    assert!(!is_whole_slide_file(fixture("mr.dcm")));

    let levels = describe_wsi(&[&sparse]).unwrap();
    assert_eq!(levels.len(), 1);
    let level = &levels[0];
    assert_eq!((level.total_columns, level.total_rows), (520, 330));
    assert_eq!((level.tile_columns, level.tile_rows), (128, 128));
    assert_eq!(level.number_of_frames, 13);
    assert_eq!(
        level.dimension_organization,
        WsiDimensionOrganization::TiledSparse
    );
    assert_eq!(level.pixel_spacing_mm, Some([0.0005, 0.0005]));

    let mono = describe_wsi_files(&[synth("full_mono_2planes.dcm")]).unwrap();
    assert_eq!(mono[0].focal_planes, 2);
    assert_eq!(
        mono[0].dimension_organization,
        WsiDimensionOrganization::TiledFull
    );
}

#[test]
fn wsi_tiled_sparse_stitches_every_tile_in_place_with_background_for_missing_tiles() {
    let object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let output = wsi_raw(&[&object], &WsiRenderOptions::default());
    let frame = &output.frame;
    // Partial edge tiles are clipped: the output is exactly the total pixel matrix.
    assert_eq!((frame.width, frame.height), (520, 330));
    assert_eq!(frame.samples_per_pixel, 3);
    assert_eq!(output.tiles_decoded, 13);
    for y in 0..330 {
        for x in 0..520 {
            let expected = if sparse_missing(x, y) {
                [255, 255, 255]
            } else {
                sparse_expected(x, y)
            };
            assert_eq!(pixel(frame, x, y), expected, "pixel ({x},{y})");
        }
    }
}

#[test]
fn wsi_region_across_tile_boundaries_decodes_only_the_tiles_it_touches() {
    let object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let options = WsiRenderOptions {
        render: with_region(Region::new(100, 100, 200, 100)),
        background_color: [1, 2, 3],
        ..Default::default()
    };
    let output = wsi_raw(&[&object], &options);
    assert_eq!((output.frame.width, output.frame.height), (200, 100));
    assert_eq!(output.region, Region::new(100, 100, 200, 100));
    for y in 0..100 {
        for x in 0..200 {
            let (sx, sy) = (x + 100, y + 100);
            let expected = if sparse_missing(sx, sy) {
                [1, 2, 3]
            } else {
                sparse_expected(sx, sy)
            };
            assert_eq!(pixel(&output.frame, x, y), expected, "pixel ({sx},{sy})");
        }
    }
    // Tiles (0,0) (1,0) (2,0) (0,1) (2,1) and the off-grid overlap tile at x=192 - (1,1) is
    // missing and nothing to the right of x=300 or below y=200 is touched.
    assert_eq!(output.tiles_decoded, 6);

    // Inside one tile: only that tile is decoded.
    let one = wsi_raw(
        &[&object],
        &WsiRenderOptions {
            render: with_region(Region::new(10, 140, 20, 20)),
            ..Default::default()
        },
    );
    assert_eq!(one.tiles_decoded, 1);
    assert_eq!(pixel(&one.frame, 0, 0), sparse_expected(10, 140));
}

#[test]
fn wsi_region_is_clamped_to_the_matrix_and_rejected_outside_it() {
    let object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let output = wsi_raw(
        &[&object],
        &WsiRenderOptions {
            render: with_region(Region::new(500, 300, 100, 100)),
            ..Default::default()
        },
    );
    assert_eq!(output.region, Region::new(500, 300, 20, 30));
    assert_eq!((output.frame.width, output.frame.height), (20, 30));
    // The bottom-right corner of the partial edge tile (4, 2), right up to the matrix edge.
    assert_eq!(pixel(&output.frame, 19, 29), sparse_expected(519, 329));

    let error = render_wsi(
        &[&object],
        RenderOutputFormat::Raw,
        &WsiRenderOptions {
            render: with_region(Region::new(520, 0, 10, 10)),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(matches!(error, RenderError::InvalidRegion(_)), "{error}");
}

#[test]
fn wsi_tiled_full_monochrome_selects_the_focal_plane_by_frame_order() {
    let object = read_dicom_file(synth("full_mono_2planes.dcm")).unwrap();
    for plane in 0..2 {
        let output = wsi_raw(
            &[&object],
            &WsiRenderOptions {
                focal_plane_index: plane,
                ..Default::default()
            },
        );
        let frame = &output.frame;
        assert_eq!(
            (frame.width, frame.height, frame.samples_per_pixel),
            (300, 200, 1)
        );
        assert_eq!(output.tiles_decoded, 20);
        for y in 0..200u32 {
            for x in 0..300u32 {
                let v = ((x + 3 * y) % 251) as u8;
                let expected = if plane == 0 { v } else { 255 - v };
                assert_eq!(pixel(frame, x, y), [expected], "plane {plane} ({x},{y})");
            }
        }
    }
    let error = render_wsi(
        &[&object],
        RenderOutputFormat::Raw,
        &WsiRenderOptions {
            focal_plane_index: 2,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(error.to_string().contains("focal plane 2"), "{error}");
}

#[test]
fn wsi_tiled_full_jpeg_level_places_markers_across_tile_boundaries() {
    // pyramid_l0_jpeg.dcm: YBR_FULL_422 JPEG tiles of 256, matrix 1000x750.
    let object = read_dicom_file(synth("pyramid_l0_jpeg.dcm")).unwrap();
    let output = wsi_raw(&[&object], &WsiRenderOptions::default());
    let frame = &output.frame;
    assert_eq!((frame.width, frame.height), (1000, 750));
    assert_eq!(output.tiles_decoded, 12);
    // The blue marker spans x=232..280 across the tile column boundary at x=256: both sides.
    assert_close(
        pixel(frame, 240, 64),
        [0, 0, 255],
        12,
        "blue left of boundary",
    );
    assert_close(
        pixel(frame, 270, 64),
        [0, 0, 255],
        12,
        "blue right of boundary",
    );
    assert_close(
        pixel(frame, 290, 64),
        [238, 234, 242],
        12,
        "glass right of blue",
    );
    // The red marker spans y=480..544 across the row boundary at y=512.
    assert_close(
        pixel(frame, 512, 490),
        [220, 0, 0],
        12,
        "red above boundary",
    );
    assert_close(
        pixel(frame, 512, 535),
        [220, 0, 0],
        12,
        "red below boundary",
    );
    // The green marker sits in the partial bottom-right tile (768..1000 x 512..750).
    assert_close(
        pixel(frame, 932, 710),
        [0, 200, 0],
        12,
        "green in edge tile",
    );
    // The edge tiles' magenta padding must never show.
    assert_close(
        pixel(frame, 999, 749),
        [238, 234, 242],
        12,
        "bottom-right corner",
    );
}

#[cfg(feature = "render")]
#[test]
fn wsi_tiles_are_identical_to_their_frames_in_a_real_slide() {
    // wsi.dcm (CPTAC, TILED_FULL JPEG): 3610x1367 in 240px tiles, 16 per row - the last column
    // is 10px wide, the last row 167px tall.
    let object = read_dicom_file(fixture("wsi.dcm")).unwrap();
    let render_frame = |frame_index, apply_icc_profile| {
        render_dicom_frame_pixels(
            &object,
            &RenderPipelineOptions {
                frame_index,
                show_overlays: false,
                apply_icc_profile,
                ..Default::default()
            },
        )
        .unwrap()
    };
    let frame_pixels = |frame_index| render_frame(frame_index, false);
    let region = |x, y, w, h, apply_icc_profile| WsiRenderOptions {
        render: RenderPipelineOptions {
            apply_icc_profile,
            ..with_region(Region::new(x, y, w, h))
        },
        ..Default::default()
    };
    // Tile (1, 2) = frame 2 * 16 + 1. With ICC disabled on the stitcher, tiles match raw frame
    // renders byte for byte; with ICC enabled, the OpticalPathSequence Lab LUT profile applies.
    let stitched = wsi_raw(&[&object], &region(240, 480, 240, 240, false));
    assert_eq!(stitched.tiles_decoded, 1);
    assert_eq!(stitched.frame.bytes, frame_pixels(33).bytes);
    let color_managed = wsi_raw(&[&object], &region(240, 480, 240, 240, true));
    assert_eq!(color_managed.tiles_decoded, 1);
    assert_ne!(
        color_managed.frame.bytes, stitched.frame.bytes,
        "wsi.dcm OpticalPathSequence Lab LUT ICC profile should be applied"
    );
    // Applied once: the colour-managed tile is the colour-managed frame render, byte for byte.
    assert_eq!(color_managed.frame.bytes, render_frame(33, true).bytes);
    // The partial last column of row 0 (frame 15): only its first 10 columns are in the slide.
    let edge = wsi_raw(&[&object], &region(3600, 0, 50, 240, false));
    assert_eq!((edge.frame.width, edge.frame.height), (10, 240));
    assert_eq!(edge.frame.bytes, crop(&frame_pixels(15), 0, 0, 10, 240));
    // A region straddling four tiles matches the four frames' corners.
    let quad = wsi_raw(&[&object], &region(230, 230, 20, 20, false));
    assert_eq!(quad.tiles_decoded, 4);
    assert_eq!(pixel(&quad.frame, 0, 0), pixel(&frame_pixels(0), 230, 230));
    assert_eq!(pixel(&quad.frame, 19, 0), pixel(&frame_pixels(1), 9, 230));
    assert_eq!(pixel(&quad.frame, 0, 19), pixel(&frame_pixels(16), 230, 9));
    assert_eq!(pixel(&quad.frame, 19, 19), pixel(&frame_pixels(17), 9, 9));
}

#[cfg(feature = "render")]
#[test]
fn wsi_pyramid_levels_are_ordered_and_chosen_by_output_size() {
    let levels = describe_wsi_files(&pyramid_paths()).unwrap();
    let sizes: Vec<_> = levels
        .iter()
        .map(|level| (level.total_columns, level.total_rows, level.input_index))
        .collect();
    assert_eq!(sizes, vec![(1000, 750, 1), (500, 375, 2), (250, 188, 0)]);
    assert_eq!(levels[0].image_type[0], "ORIGINAL");
    assert_eq!(levels[1].image_type[3], "RESAMPLED");
    assert_eq!(levels[2].downsample, 4.0);

    let render = |render: RenderPipelineOptions| {
        render_wsi_files(
            &pyramid_paths(),
            RenderOutputFormat::Raw,
            &WsiRenderOptions {
                render,
                ..Default::default()
            },
        )
        .unwrap()
    };
    let scaled = |max| RenderPipelineOptions {
        scale_max_size: Some(max),
        ..Default::default()
    };
    // Native size: the base level. 500px wide: exactly level 1. 300px: level 1 is the coarsest
    // with enough resolution. 250 and 100: level 2.
    for (options, expected_level, expected_size) in [
        (RenderPipelineOptions::default(), 0, (1000, 750)),
        (scaled(500), 1, (500, 375)),
        (scaled(300), 1, (300, 225)),
        (scaled(250), 2, (250, 188)),
        (scaled(100), 2, (100, 75)),
    ] {
        let output = render(options);
        assert_eq!(output.level.index, expected_level);
        assert_eq!((output.frame.width, output.frame.height), expected_size);
    }

    // A region maps onto the chosen level by the matrix ratio: base (800,600)+200x150 at 50px
    // wide needs 4x - level 2, level region (200,150)+50x38 (rounded outward).
    let output = render(RenderPipelineOptions {
        region: Some(Region::new(800, 600, 200, 150)),
        output_width: Some(50),
        ..Default::default()
    });
    assert_eq!(output.level.index, 2);
    assert_eq!(output.level_region, Region::new(200, 150, 50, 38));
    assert_eq!((output.frame.width, output.frame.height), (50, 38));
    // The green marker (base 900..964 x 680..740) lands at ~(25..41, 20..35).
    assert_close(
        pixel(&output.frame, 33, 27),
        [0, 200, 0],
        16,
        "green at level 2",
    );

    // A forced level ignores the output size for selection.
    let forced = render_wsi_files(
        &pyramid_paths(),
        RenderOutputFormat::Raw,
        &WsiRenderOptions {
            render: scaled(100),
            level: Some(0),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(forced.level.index, 0);
    assert_eq!((forced.frame.width, forced.frame.height), (100, 75));
}

#[cfg(feature = "render")]
#[test]
fn wsi_levels_agree_on_the_same_region() {
    let objects: Vec<_> = pyramid_paths()
        .iter()
        .map(|path| read_dicom_file(path).unwrap())
        .collect();
    let refs: Vec<_> = objects.iter().collect();
    let at_level = |level| {
        wsi_raw(
            &refs,
            &WsiRenderOptions {
                render: RenderPipelineOptions {
                    region: Some(Region::new(200, 0, 400, 300)),
                    output_width: Some(100),
                    output_height: Some(75),
                    ..Default::default()
                },
                level: Some(level),
                ..Default::default()
            },
        )
        .frame
    };
    let base = at_level(0);
    for level in 1..3 {
        let other = at_level(level);
        let mean_error = base
            .bytes
            .iter()
            .zip(other.bytes.iter())
            .map(|(a, b)| f64::from(a.abs_diff(*b)))
            .sum::<f64>()
            / base.bytes.len() as f64;
        assert!(
            mean_error < 8.0,
            "level {level} differs by {mean_error:.2} on average"
        );
    }
}

#[cfg(feature = "render")]
#[test]
fn wsi_whole_slide_downsample_from_a_single_level_box_averages_tiles() {
    let object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    // 520x330 -> 52x33: a decimation of exactly 10, so every output pixel is the mean of a
    // 10x10 block, background-filled where tiles are missing.
    let output = wsi_raw(
        &[&object],
        &WsiRenderOptions {
            render: RenderPipelineOptions {
                output_width: Some(52),
                ..Default::default()
            },
            ..Default::default()
        },
    );
    assert_eq!((output.frame.width, output.frame.height), (52, 33));
    let block_mean = |bx: u32, by: u32| {
        let mut sums = [0u32; 3];
        for y in by * 10..by * 10 + 10 {
            for x in bx * 10..bx * 10 + 10 {
                let value = if sparse_missing(x, y) {
                    [255, 255, 255]
                } else {
                    sparse_expected(x, y)
                };
                for channel in 0..3 {
                    sums[channel] += u32::from(value[channel]);
                }
            }
        }
        sums.map(|sum| ((sum + 50) / 100) as u8)
    };
    for (bx, by) in [(0, 0), (5, 3), (15, 15), (30, 30), (51, 32), (20, 13)] {
        assert_eq!(
            pixel(&output.frame, bx, by),
            block_mean(bx, by),
            "block ({bx},{by})"
        );
    }

    // The real slide, whole, to a 512px thumbnail.
    let real = read_dicom_file(fixture("wsi.dcm")).unwrap();
    let thumbnail = render_wsi(
        &[&real],
        RenderOutputFormat::Png,
        &WsiRenderOptions {
            render: RenderPipelineOptions {
                scale_max_size: Some(512),
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!((thumbnail.frame.width, thumbnail.frame.height), (512, 194));
    assert_eq!(thumbnail.tiles_decoded, 96);
    assert!(image::load_from_memory(&thumbnail.frame.bytes).is_ok());
}

#[cfg(feature = "render")]
#[test]
fn wsi_output_size_is_capped() {
    let object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let error = render_wsi(
        &[&object],
        RenderOutputFormat::Raw,
        &WsiRenderOptions {
            max_output_pixels: 10_000,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(error.to_string().contains("over the limit"), "{error}");
    // Asking for a smaller output fits.
    let small = render_wsi(
        &[&object],
        RenderOutputFormat::Raw,
        &WsiRenderOptions {
            max_output_pixels: 10_000,
            render: RenderPipelineOptions {
                scale_max_size: Some(100),
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!((small.frame.width, small.frame.height), (100, 63));
}

#[test]
fn wsi_rejects_mixed_series_and_bad_level() {
    let a = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let b = read_dicom_file(synth("full_mono_2planes.dcm")).unwrap();
    let error = describe_wsi(&[&a, &b]).unwrap_err();
    assert!(error.to_string().contains("different series"), "{error}");
    let error = render_wsi(
        &[&a],
        RenderOutputFormat::Raw,
        &WsiRenderOptions {
            level: Some(3),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(error.to_string().contains("level 3"), "{error}");
}

/// sparse_native.dcm with its TotalPixelMatrix enlarged to `size` x `size`: the same 13 tiles
/// in the top-left corner of a mostly empty (background) slide.
fn enlarged_sparse_slide(size: u32) -> dcmnorm_object::DefaultDicomObject {
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::tags;
    let mut object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    for tag in [
        tags::TOTAL_PIXEL_MATRIX_COLUMNS,
        tags::TOTAL_PIXEL_MATRIX_ROWS,
    ] {
        object.put(DataElement::new(tag, VR::UL, PrimitiveValue::from(size)));
    }
    object
}

#[test]
fn wsi_huge_mostly_background_bins_do_not_overflow_the_box_average() {
    // A 20000x20000 slide downsampled to 4x4 averages 5000x5000 = 25M source pixels into each
    // output pixel: 25M x 255 is far past u32::MAX.
    let object = enlarged_sparse_slide(20_000);
    let output = wsi_raw(
        &[&object],
        &WsiRenderOptions {
            render: RenderPipelineOptions {
                output_width: Some(4),
                output_height: Some(4),
                ..Default::default()
            },
            ..Default::default()
        },
    );
    assert_eq!((output.frame.width, output.frame.height), (4, 4));
    assert_eq!(output.frame.samples_per_pixel, 3);
    // Every bin but the top-left holds only background.
    for y in 0..4 {
        for x in 0..4 {
            if (x, y) != (0, 0) {
                assert_eq!(pixel(&output.frame, x, y), [255, 255, 255], "bin ({x},{y})");
            }
        }
    }
    // The top-left bin: the 640x384 tile grid at full resolution, background elsewhere.
    let corner = wsi_raw(
        &[&object],
        &WsiRenderOptions {
            render: with_region(Region::new(0, 0, 640, 384)),
            ..Default::default()
        },
    );
    assert_eq!((corner.frame.width, corner.frame.height), (640, 384));
    let bin = 5000u64 * 5000;
    let covered = 640u64 * 384;
    for channel in 0..3 {
        let sum: u64 = corner.frame.bytes[channel..]
            .iter()
            .step_by(3)
            .map(|&value| u64::from(value))
            .sum::<u64>()
            + (bin - covered) * 255;
        let expected = ((sum + bin / 2) / bin) as u8;
        let actual = pixel(&output.frame, 0, 0)[channel];
        assert!(
            actual.abs_diff(expected) <= 1,
            "channel {channel}: {actual} vs {expected}"
        );
    }
}

#[cfg(feature = "render")]
#[test]
fn wsi_applies_the_optical_path_icc_profile_and_falls_back_to_top_level() {
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::tags;
    let p3 = moxcms::ColorProfile::new_display_p3().encode().unwrap();
    let icc = || DataElement::new(tags::ICC_PROFILE, VR::OB, PrimitiveValue::from(p3.clone()));
    let options = |apply_icc_profile| WsiRenderOptions {
        render: RenderPipelineOptions {
            region: Some(Region::new(100, 20, 200, 90)),
            apply_icc_profile,
            ..Default::default()
        },
        ..Default::default()
    };

    let plain = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let reference = wsi_raw(&[&plain], &options(true)).frame;
    // The profile applied to the stitched pixels, as render.rs applies it to a single frame.
    let mut expected = reference.bytes.clone();
    super::render::icc_profile_to_srgb_transform(&p3)
        .unwrap()
        .unwrap()
        .transform(&mut expected)
        .unwrap();
    assert_ne!(expected, reference.bytes);

    // WSI keeps ICCProfile in the OpticalPathSequence item, not at the top level.
    let mut in_path = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    in_path
        .get_mut(tags::OPTICAL_PATH_SEQUENCE)
        .and_then(|element| element.items_mut())
        .unwrap()[0]
        .put(icc());
    assert!(in_path.get(tags::ICC_PROFILE).is_none());
    assert!(
        wsi_raw(&[&in_path], &options(true)).frame.bytes == expected,
        "the optical path's ICC profile was not applied"
    );
    assert!(
        wsi_raw(&[&in_path], &options(false)).frame.bytes == reference.bytes,
        "apply_icc_profile = false still applied a profile"
    );

    // No optical path profile: a top-level one is still used.
    let mut top_level = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    top_level.put(icc());
    assert!(
        wsi_raw(&[&top_level], &options(true)).frame.bytes == expected,
        "the top-level ICC profile was not applied"
    );
}

#[test]
fn wsi_anisotropic_downsample_box_averages_each_axis_separately() {
    // 520x330 -> 520x11: no decimation across, 30 rows per output pixel down. The intermediate
    // canvas must follow each axis's own ratio (here exactly the output), not the smaller one
    // (which would stitch the whole region at full resolution first).
    let object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let output = wsi_raw(
        &[&object],
        &WsiRenderOptions {
            render: RenderPipelineOptions {
                output_width: Some(520),
                output_height: Some(11),
                ..Default::default()
            },
            ..Default::default()
        },
    );
    assert_eq!((output.frame.width, output.frame.height), (520, 11));
    let column_mean = |x: u32, by: u32| {
        let mut sums = [0u32; 3];
        for y in by * 30..by * 30 + 30 {
            let value = if sparse_missing(x, y) {
                [255, 255, 255]
            } else {
                sparse_expected(x, y)
            };
            for channel in 0..3 {
                sums[channel] += u32::from(value[channel]);
            }
        }
        sums.map(|sum| ((sum + 15) / 30) as u8)
    };
    // Rows below 150 and columns outside 192..320 avoid the duplicated (overlapping) tile.
    for (x, by) in [
        (0, 0),
        (100, 2),
        (140, 5),
        (200, 6),
        (333, 8),
        (519, 10),
        (450, 0),
    ] {
        assert_eq!(
            pixel(&output.frame, x, by),
            column_mean(x, by),
            "pixel ({x},{by})"
        );
    }

    // An extreme aspect ratio of a huge, mostly empty slide stitches into a canvas the size of
    // the output (50000x1), not 50000x50000.
    let huge = enlarged_sparse_slide(50_000);
    let strip = wsi_raw(
        &[&huge],
        &WsiRenderOptions {
            render: RenderPipelineOptions {
                output_width: Some(50_000),
                output_height: Some(1),
                ..Default::default()
            },
            ..Default::default()
        },
    );
    assert_eq!((strip.frame.width, strip.frame.height), (50_000, 1));
    assert_eq!(pixel(&strip.frame, 49_999, 0), [255, 255, 255]);
}

#[test]
fn wsi_tiled_full_crop_of_a_huge_declared_grid_enumerates_only_its_tiles() {
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::tags;
    let reference = read_dicom_file(synth("pyramid_l2_native.dcm")).unwrap();
    let expected = wsi_raw(
        &[&reference],
        &WsiRenderOptions {
            render: with_region(Region::new(10, 20, 100, 90)),
            ..Default::default()
        },
    );
    // A 4e9 x 4e9 matrix of 128px tiles declares ~1e15 frames; enumerating (or reserving) the
    // whole grid before the region filter would exhaust memory. The region touches tile 0 only.
    let mut object = read_dicom_file(synth("pyramid_l2_native.dcm")).unwrap();
    let side = 4_000_000_000u32;
    for tag in [
        tags::TOTAL_PIXEL_MATRIX_COLUMNS,
        tags::TOTAL_PIXEL_MATRIX_ROWS,
    ] {
        object.put(DataElement::new(tag, VR::UL, PrimitiveValue::from(side)));
    }
    let tiles = u64::from(side.div_ceil(128));
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from((tiles * tiles).to_string()),
    ));
    let output = wsi_raw(
        &[&object],
        &WsiRenderOptions {
            render: with_region(Region::new(10, 20, 100, 90)),
            ..Default::default()
        },
    );
    assert_eq!(output.tiles_decoded, 1);
    assert_eq!(output.frame.bytes, expected.frame.bytes);
}

#[test]
fn wsi_tiled_full_region_keeps_frame_order_and_decodes_only_intersecting_tiles() {
    let object = read_dicom_file(synth("full_mono_2planes.dcm")).unwrap();
    // 64px tiles, 5x4 per plane: x 100..200 touches tile columns 1..=3, y 70..130 rows 1..=2.
    let options = |focal_plane_index| WsiRenderOptions {
        render: with_region(Region::new(100, 70, 100, 60)),
        focal_plane_index,
        ..Default::default()
    };
    for plane in 0..2 {
        let output = wsi_raw(&[&object], &options(plane));
        assert_eq!(output.tiles_decoded, 6, "plane {plane}");
        for (x, y) in [(0u32, 0u32), (27, 13), (99, 59), (50, 30)] {
            let value = ((100 + x) + 3 * (70 + y)) % 251;
            let value = if plane == 0 { value } else { 255 - value };
            assert_eq!(
                pixel(&output.frame, x, y),
                [value as u8],
                "plane {plane} ({x},{y})"
            );
        }
    }
}

#[cfg(feature = "render")]
#[test]
fn wsi_output_size_cap_includes_square_padding() {
    let object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    // 520x330 -> 100x63 (6300 pixels) fits 8000, but padding it to 100x100 doesn't.
    let options = |pad| WsiRenderOptions {
        max_output_pixels: 8_000,
        render: RenderPipelineOptions {
            scale_max_size: Some(100),
            pad,
            ..Default::default()
        },
        ..Default::default()
    };
    let unpadded = wsi_raw(&[&object], &options(false));
    assert_eq!((unpadded.frame.width, unpadded.frame.height), (100, 63));
    let error = render_wsi(&[&object], RenderOutputFormat::Raw, &options(true)).unwrap_err();
    assert!(error.to_string().contains("100x100"), "{error}");
    assert!(error.to_string().contains("over the limit"), "{error}");
}

#[test]
fn wsi_rejects_an_unsupported_samples_per_pixel_even_when_no_tile_intersects() {
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::tags;
    let mut object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    object.put(DataElement::new(
        tags::SAMPLES_PER_PIXEL,
        VR::US,
        PrimitiveValue::from(4u16),
    ));
    // Inside the missing tile (1, 1): no tile is decoded, so only the header says 4 samples.
    let error = render_wsi(
        &[&object],
        RenderOutputFormat::Raw,
        &WsiRenderOptions {
            render: with_region(Region::new(140, 140, 50, 50)),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(error.to_string().contains("SamplesPerPixel 4"), "{error}");
}

/// sparse_native.dcm with a second optical path ("2") declared.
fn two_path_sparse_slide() -> dcmnorm_object::DefaultDicomObject {
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::tags;
    let mut object = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let paths = object
        .get_mut(tags::OPTICAL_PATH_SEQUENCE)
        .and_then(|element| element.items_mut())
        .unwrap();
    let mut second = paths[0].clone();
    second.put(DataElement::new(
        tags::OPTICAL_PATH_IDENTIFIER,
        VR::SH,
        PrimitiveValue::from("2"),
    ));
    paths.push(second);
    object.put(DataElement::new(
        tags::NUMBER_OF_OPTICAL_PATHS,
        VR::UL,
        PrimitiveValue::from(2u32),
    ));
    object
}

#[test]
fn wsi_multi_optical_path_sparse_slides_match_frames_by_identifier_only() {
    use dcmnorm_dictionary::tags;
    let single = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    let reference = wsi_raw(&[&single], &WsiRenderOptions::default());
    let path = |object: &dcmnorm_object::DefaultDicomObject, optical_path_index| {
        render_wsi(
            &[object],
            RenderOutputFormat::Raw,
            &WsiRenderOptions {
                optical_path_index,
                ..Default::default()
            },
        )
    };

    // Every frame names path "1" (shared functional group): path 0 has every tile, path 1 none.
    let object = two_path_sparse_slide();
    let first = path(&object, 0).unwrap();
    assert_eq!(first.tiles_decoded, 13);
    assert_eq!(first.frame.bytes, reference.frame.bytes);
    let second = path(&object, 1).unwrap();
    assert_eq!(second.tiles_decoded, 0);
    assert!(second.frame.bytes.iter().all(|&value| value == 255));

    // Frames with no identifier can't be assigned to either path: an error, not every tile in
    // every path.
    let mut unidentified = two_path_sparse_slide();
    unidentified
        .get_mut(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE)
        .and_then(|element| element.items_mut())
        .unwrap()[0]
        .remove_element(tags::OPTICAL_PATH_IDENTIFICATION_SEQUENCE);
    for index in 0..2 {
        let error = path(&unidentified, index).unwrap_err().to_string();
        assert!(
            error.contains("OpticalPathIdentificationSequence"),
            "{error}"
        );
    }

    // One optical path: frames without an identifier still belong to it.
    let mut single_unidentified = read_dicom_file(synth("sparse_native.dcm")).unwrap();
    single_unidentified
        .get_mut(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE)
        .and_then(|element| element.items_mut())
        .unwrap()[0]
        .remove_element(tags::OPTICAL_PATH_IDENTIFICATION_SEQUENCE);
    let output = path(&single_unidentified, 0).unwrap();
    assert_eq!(output.frame.bytes, reference.frame.bytes);
}
