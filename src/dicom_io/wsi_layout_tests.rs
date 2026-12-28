//! describe_wsi_layout against the synthetic slides in test/files/wsi_synth and in-memory edits of them
//! (LABEL / OVERVIEW / THUMBNAIL ImageType, two optical paths, a huge TILED_FULL header).
use std::path::PathBuf;

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};

use super::io::read_dicom_file;
use super::wsi::{
    describe_wsi_layout, WsiExtraKind, WsiLevelLayout, WsiOpticalPathInfo, WsiTileLayout,
};

fn synth(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files/wsi_synth")
        .join(name)
}
fn open(name: &str) -> DefaultDicomObject {
    read_dicom_file(synth(name)).unwrap()
}
fn strs(values: &[&str]) -> PrimitiveValue {
    PrimitiveValue::Strs(values.iter().map(|s| s.to_string()).collect())
}
fn retype(object: &mut DefaultDicomObject, value3: &str, sop: &str) {
    object.put(DataElement::new(
        tags::IMAGE_TYPE,
        VR::CS,
        strs(&["ORIGINAL", "PRIMARY", value3, "NONE"]),
    ));
    object.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        PrimitiveValue::from(sop),
    ));
}

#[test]
fn full_level_is_a_grid_and_frame_at_follows_the_ordering_rule() {
    let l0 = open("pyramid_l0_jpeg.dcm");
    let layout = describe_wsi_layout(&[&l0]).unwrap();
    assert_eq!(layout.levels.len(), 1);
    let level = &layout.levels[0];
    assert_eq!(
        (level.level.total_columns, level.level.total_rows),
        (1000, 750)
    );
    assert_eq!(
        level.tiles,
        WsiTileLayout::Full {
            tiles_across: 4,
            tiles_down: 3
        }
    );
    assert_eq!(level.frame_at(0, 0, 0, 0), Some(0));
    assert_eq!(level.frame_at(3, 2, 0, 0), Some(11));
    assert_eq!(level.frame_at(4, 0, 0, 0), None);
}

#[test]
fn two_focal_planes_offset_by_a_whole_plane() {
    let mono = open("full_mono_2planes.dcm");
    let level = &describe_wsi_layout(&[&mono]).unwrap().levels[0];
    assert_eq!(
        level.tiles,
        WsiTileLayout::Full {
            tiles_across: 5,
            tiles_down: 4
        }
    );
    assert_eq!(level.level.focal_planes, 2);
    assert_eq!(level.frame_at(0, 0, 1, 0), Some(20));
}

#[test]
fn missing_sparse_tiles_are_absent_and_every_frame_is_listed() {
    let sparse = open("sparse_native.dcm");
    let level = &describe_wsi_layout(&[&sparse]).unwrap().levels[0];
    let WsiTileLayout::Sparse { frames } = &level.tiles else {
        panic!("expected sparse, got {:?}", level.tiles)
    };
    assert_eq!(frames.len(), 13);
    let on_grid: std::collections::HashSet<(u32, u32)> = frames
        .iter()
        .filter(|t| t.column_px % 128 == 0 && t.row_px % 128 == 0)
        .map(|t| (t.column_px / 128, t.row_px / 128))
        .collect();
    for hole in [(1, 1), (4, 0), (2, 2)] {
        assert!(!on_grid.contains(&hole), "hole {hole:?} has a frame");
        assert_eq!(level.frame_at(hole.0, hole.1, 0, 0), None);
    }
    // The off-grid tile keeps its own position and is not snapped to a cell.
    assert!(frames.iter().any(|t| (t.column_px, t.row_px) == (192, 0)));
}

#[test]
fn label_overview_and_thumbnail_are_classified_always_even_alone() {
    let l0 = open("pyramid_l0_jpeg.dcm");
    let l1 = open("pyramid_l1_jpeg.dcm");
    let mut thumb = open("pyramid_l2_native.dcm");
    retype(&mut thumb, "THUMBNAIL", "2.25.101");
    let mut label = open("pyramid_l2_native.dcm");
    retype(&mut label, "LABEL", "2.25.102");
    let mut overview = open("pyramid_l1_jpeg.dcm");
    retype(&mut overview, "OVERVIEW", "2.25.103");
    let layout = describe_wsi_layout(&[&label, &l1, &thumb, &overview, &l0]).unwrap();
    let columns: Vec<u32> = layout
        .levels
        .iter()
        .map(|l| l.level.total_columns)
        .collect();
    assert_eq!(columns, vec![1000, 500, 250]);
    assert!(layout.levels[2]
        .level
        .image_type
        .iter()
        .any(|v| v == "THUMBNAIL"));
    let extras: Vec<(WsiExtraKind, usize)> = layout
        .extras
        .iter()
        .map(|e| (e.kind.clone(), e.input_index))
        .collect();
    assert_eq!(
        extras,
        vec![(WsiExtraKind::Label, 0), (WsiExtraKind::Overview, 3)]
    );
    // A lone label is an extra, never a level.
    let alone = describe_wsi_layout(&[&label]).unwrap();
    assert!(alone.levels.is_empty());
    assert_eq!(alone.extras.len(), 1);
}

#[test]
fn a_level_without_a_total_pixel_matrix_is_skipped_not_fatal() {
    let l0 = open("pyramid_l0_jpeg.dcm");
    let mut broken = open("pyramid_l1_jpeg.dcm");
    broken.remove_element(tags::TOTAL_PIXEL_MATRIX_COLUMNS);
    let layout = describe_wsi_layout(&[&l0, &broken]).unwrap();
    assert_eq!(layout.levels.len(), 1);
    assert_eq!(layout.skipped.len(), 1);
    assert_eq!(layout.skipped[0].input_index, 1);
}

#[test]
fn optical_paths_carry_identifier_objective_power_and_icc() {
    // full_mono_2planes relabelled as 1 focal plane x 2 optical paths (40 frames = 20 tiles x 2).
    let mut two = open("full_mono_2planes.dcm");
    two.put(DataElement::new(
        tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES,
        VR::UL,
        PrimitiveValue::from(1_u32),
    ));
    two.put(DataElement::new(
        tags::NUMBER_OF_OPTICAL_PATHS,
        VR::UL,
        PrimitiveValue::from(2_u32),
    ));
    let path = |id: &str, power: Option<&str>| {
        let mut item = InMemDicomObject::new_empty();
        item.put(DataElement::new(
            tags::OPTICAL_PATH_IDENTIFIER,
            VR::SH,
            PrimitiveValue::from(id),
        ));
        if let Some(p) = power {
            item.put(DataElement::new(
                tags::OBJECTIVE_LENS_POWER,
                VR::DS,
                PrimitiveValue::from(p),
            ));
        }
        item
    };
    two.put(DataElement::new(
        tags::OPTICAL_PATH_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![path("1", Some("20")), path("2", None)]),
    ));
    let layout = describe_wsi_layout(&[&two]).unwrap();
    let ids: Vec<&str> = layout
        .optical_paths
        .iter()
        .map(|p| p.identifier.as_str())
        .collect();
    assert_eq!(ids, vec!["1", "2"]);
    assert_eq!(layout.optical_paths[0].objective_lens_power, Some(20.0));
    assert_eq!(layout.levels[0].frame_at(0, 0, 0, 1), Some(20));
}

#[test]
fn full_layout_of_a_huge_slide_is_compact() {
    // Review focus 1: 100 000 x 100 000 at 256 px tiles = 391 x 391 = 152 881 frames, described by two numbers.
    let mut huge = open("pyramid_l0_jpeg.dcm");
    huge.put(DataElement::new(
        tags::TOTAL_PIXEL_MATRIX_COLUMNS,
        VR::UL,
        PrimitiveValue::from(100_000_u32),
    ));
    huge.put(DataElement::new(
        tags::TOTAL_PIXEL_MATRIX_ROWS,
        VR::UL,
        PrimitiveValue::from(100_000_u32),
    ));
    huge.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from("152881"),
    ));
    let level = &describe_wsi_layout(&[&huge]).unwrap().levels[0];
    assert_eq!(
        level.tiles,
        WsiTileLayout::Full {
            tiles_across: 391,
            tiles_down: 391
        }
    );
    assert_eq!(level.frame_at(390, 390, 0, 0), Some(152_880));
}

#[test]
fn a_sparse_level_with_truncated_per_frame_items_is_skipped_and_the_rest_describe() {
    let l0 = open("pyramid_l0_jpeg.dcm");
    let series = l0
        .get(tags::SERIES_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .into_owned();
    let mut sparse = open("sparse_native.dcm");
    sparse.put(DataElement::new(
        tags::SERIES_INSTANCE_UID,
        VR::UI,
        PrimitiveValue::from(series.as_str()),
    ));
    // A same-size copy whose PerFrameFunctionalGroupsSequence lost all but three items,
    // given first so it would win the same-size dedup if it weren't skipped before it.
    let mut broken = sparse.clone();
    broken.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        PrimitiveValue::from("2.25.104"),
    ));
    let kept: Vec<InMemDicomObject> = broken
        .get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
        .unwrap()
        .value()
        .items()
        .unwrap()[..3]
        .to_vec();
    broken.put(DataElement::new(
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(kept),
    ));
    let layout = describe_wsi_layout(&[&broken, &l0, &sparse]).unwrap();
    assert_eq!(layout.skipped.len(), 1);
    assert_eq!(layout.skipped[0].input_index, 0);
    assert_eq!(layout.skipped[0].sop_instance_uid, "2.25.104");
    assert!(
        layout.skipped[0]
            .reason
            .contains("PerFrameFunctionalGroupsSequence"),
        "{}",
        layout.skipped[0].reason
    );
    let inputs: Vec<usize> = layout.levels.iter().map(|l| l.level.input_index).collect();
    assert_eq!(inputs, vec![1, 2]);
    let WsiTileLayout::Sparse { frames } = &layout.levels[1].tiles else {
        panic!("expected sparse, got {:?}", layout.levels[1].tiles)
    };
    assert_eq!(frames.len(), 13);
}

// Fixtures for test/wsi_layout/expected.json: the shapes the real and synthetic slides never
// reach (extras, a skipped instance, two optical paths with a description, a level without pixel
// spacing or UIDs). They are headers of
// the wsi_synth files with a few bytes of pixel data, so each is a few KB. Regenerate with
// DCMNORM_WRITE_WSI_LAYOUT_FIXTURES=1 cargo test --lib wsi_layout_fixtures; without it the test
// checks the committed files are exactly what the generator writes.
/// A few bytes of Pixel Data that are valid for the object's transfer syntax: native bytes, or (PS3.5 A.4) one
/// small non-empty fragment per frame when the syntax is encapsulated.
fn small_pixel_data(object: &mut DefaultDicomObject) {
    let encapsulated = object
        .meta()
        .transfer_syntax()
        .trim_end_matches(['\0', ' '])
        .starts_with("1.2.840.10008.1.2.4.");
    if encapsulated {
        let frames = object
            .get(tags::NUMBER_OF_FRAMES)
            .and_then(|e| e.to_int::<usize>().ok())
            .unwrap_or(1)
            .max(1);
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            dcmnorm_core::value::PixelFragmentSequence::new(
                Vec::<u32>::new(),
                vec![vec![0_u8; 4]; frames],
            ),
        ));
        return;
    }
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::from(vec![0_u8; 4]),
    ));
}

fn layout_fixtures() -> Vec<(&'static str, DefaultDicomObject)> {
    let mut label = open("pyramid_l2_native.dcm");
    retype(&mut label, "LABEL", "2.25.4001");
    small_pixel_data(&mut label);
    let mut overview = open("pyramid_l1_jpeg.dcm");
    retype(&mut overview, "OVERVIEW", "2.25.4002");
    small_pixel_data(&mut overview);
    // A level candidate that can't be described: no TotalPixelMatrixColumns.
    let mut skipped = open("pyramid_l1_jpeg.dcm");
    skipped.remove_element(tags::TOTAL_PIXEL_MATRIX_COLUMNS);
    skipped.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        PrimitiveValue::from("2.25.4003"),
    ));
    small_pixel_data(&mut skipped);
    // full_mono_2planes relabelled as 1 focal plane x 2 optical paths; the second path has a
    // description and no objective power.
    let mut two = open("full_mono_2planes.dcm");
    two.put(DataElement::new(
        tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES,
        VR::UL,
        PrimitiveValue::from(1_u32),
    ));
    two.put(DataElement::new(
        tags::NUMBER_OF_OPTICAL_PATHS,
        VR::UL,
        PrimitiveValue::from(2_u32),
    ));
    let path = |id: &str, power: Option<&str>, description: Option<&str>| {
        let mut item = InMemDicomObject::new_empty();
        item.put(DataElement::new(
            tags::OPTICAL_PATH_IDENTIFIER,
            VR::SH,
            PrimitiveValue::from(id),
        ));
        if let Some(p) = power {
            item.put(DataElement::new(
                tags::OBJECTIVE_LENS_POWER,
                VR::DS,
                PrimitiveValue::from(p),
            ));
        }
        if let Some(d) = description {
            item.put(DataElement::new(
                tags::OPTICAL_PATH_DESCRIPTION,
                VR::ST,
                PrimitiveValue::from(d),
            ));
        }
        item
    };
    two.put(DataElement::new(
        tags::OPTICAL_PATH_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![
            path("1", Some("20"), None),
            path("2", None, Some("Fluorescence DAPI")),
        ]),
    ));
    small_pixel_data(&mut two);
    // A level with none of the optional values: no pixel spacing (no PixelMeasuresSequence) and no SOP or series
    // instance UID, so the JSON leaves pixelSpacingMm, sopInstanceUid and seriesInstanceUid out.
    let mut bare = open("pyramid_l2_native.dcm");
    bare.remove_element(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE);
    bare.remove_element(tags::SOP_INSTANCE_UID);
    bare.remove_element(tags::SERIES_INSTANCE_UID);
    small_pixel_data(&mut bare);
    vec![
        ("layout_label_small.dcm", label),
        ("layout_overview_small.dcm", overview),
        ("layout_skipped_no_matrix_small.dcm", skipped),
        ("layout_two_paths_small.dcm", two),
        ("layout_bare_level_small.dcm", bare),
    ]
}

#[test]
fn wsi_layout_fixtures_are_what_the_generator_writes() {
    let write = std::env::var("DCMNORM_WRITE_WSI_LAYOUT_FIXTURES").as_deref() == Ok("1");
    for (name, mut object) in layout_fixtures() {
        let bytes = super::io::write_dicom_bytes(&mut object).unwrap();
        if write {
            std::fs::write(synth(name), &bytes).unwrap();
        } else {
            assert_eq!(
                std::fs::read(synth(name)).unwrap(),
                bytes,
                "{name} differs from the generator: DCMNORM_WRITE_WSI_LAYOUT_FIXTURES=1 rewrites it"
            );
        }
    }
}

#[test]
fn wsi_layout_json_has_exactly_the_documented_keys() {
    use serde_json::Value;
    fn keys(value: &Value) -> Vec<&str> {
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        keys
    }
    let l0 = open("pyramid_l0_jpeg.dcm");
    let mut label = open("pyramid_l2_native.dcm");
    retype(&mut label, "LABEL", "2.25.5001");
    let mut broken = open("pyramid_l1_jpeg.dcm");
    broken.remove_element(tags::TOTAL_PIXEL_MATRIX_COLUMNS);
    let full = super::wsi::wsi_layout_json(&describe_wsi_layout(&[&l0, &label, &broken]).unwrap());
    assert_eq!(keys(&full), ["extras", "levels", "opticalPaths", "skipped"]);
    assert_eq!(keys(&full["levels"][0]), ["level", "tiles"]);
    assert_eq!(
        keys(&full["levels"][0]["level"]),
        [
            "dimensionOrganization",
            "downsample",
            "focalPlanes",
            "imageType",
            "index",
            "inputIndex",
            "numberOfFrames",
            "opticalPaths",
            "photometricInterpretation",
            "pixelSpacingMm",
            "samplesPerPixel",
            "seriesInstanceUid",
            "sopInstanceUid",
            "tileColumns",
            "tileRows",
            "totalColumns",
            "totalRows",
            "transferSyntaxUid",
        ]
    );
    assert_eq!(
        keys(&full["levels"][0]["tiles"]),
        ["frameOrder", "kind", "tilesAcross", "tilesDown"]
    );
    assert_eq!(full["levels"][0]["tiles"]["kind"], "full");
    assert_eq!(
        keys(&full["extras"][0]),
        ["columns", "inputIndex", "kind", "rows", "sopInstanceUid"]
    );
    assert_eq!(full["extras"][0]["kind"], "LABEL");
    assert_eq!(
        keys(&full["skipped"][0]),
        ["inputIndex", "reason", "sopInstanceUid"]
    );
    assert_eq!(
        keys(&full["opticalPaths"][0]),
        ["hasIccProfile", "identifier"]
    );

    let sparse = open("sparse_native.dcm");
    let sparse = super::wsi::wsi_layout_json(&describe_wsi_layout(&[&sparse]).unwrap());
    assert_eq!(sparse["levels"][0]["tiles"]["kind"], "sparse");
    assert_eq!(keys(&sparse["levels"][0]["tiles"]), ["frames", "kind"]);
    assert_eq!(
        keys(&sparse["levels"][0]["tiles"]["frames"][0]),
        ["columnPx", "focalPlane", "frame", "opticalPath", "rowPx"]
    );

    // A level with no pixel spacing and no UIDs leaves those keys out.
    let bare = layout_fixtures().remove(4).1;
    let bare = super::wsi::wsi_layout_json(&describe_wsi_layout(&[&bare]).unwrap());
    let level_keys = keys(&bare["levels"][0]["level"]);
    for absent in ["pixelSpacingMm", "seriesInstanceUid", "sopInstanceUid"] {
        assert!(!level_keys.contains(&absent), "{absent} in {level_keys:?}");
    }

    // The optional keys when present: description and objectiveLensPower.
    let two = layout_fixtures().remove(3).1;
    let two = super::wsi::wsi_layout_json(&describe_wsi_layout(&[&two]).unwrap());
    assert_eq!(
        keys(&two["opticalPaths"][0]),
        ["hasIccProfile", "identifier", "objectiveLensPower"]
    );
    assert_eq!(
        keys(&two["opticalPaths"][1]),
        ["description", "hasIccProfile", "identifier"]
    );
}

/// Every output for one frame of a slide agrees on colour: the public frame render, the whole-file texture export
/// and the lone-frame route (`single_frame_part10`, the optical path's profile promoted to the top level) all apply
/// the frame's optical-path ICC profile; with ICC off the frame render is raw.
#[cfg(feature = "render")]
#[test]
fn slide_frame_colour_agrees_across_routes() {
    use super::frame_decoder::single_frame_part10;
    use super::frame_index::{index_frames, IndexFramesOptions};
    use super::io::read_dicom_bytes;
    use super::render::{
        decode_frame_texture_rgb_values, render_dicom_frame_pixels, RenderPipelineOptions,
    };

    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test/files/wsi.dcm");
    let file = std::fs::read(&path).unwrap();
    let object = read_dicom_bytes(&file).unwrap();
    let render = |object: &DefaultDicomObject, apply_icc_profile: bool| {
        render_dicom_frame_pixels(
            object,
            &RenderPipelineOptions {
                apply_icc_profile,
                show_overlays: false,
                ..Default::default()
            },
        )
        .unwrap()
        .bytes
    };
    for frame in [0_usize, 33] {
        let options = |apply_icc_profile| RenderPipelineOptions {
            frame_index: frame,
            apply_icc_profile,
            show_overlays: false,
            ..Default::default()
        };
        let rendered = render_dicom_frame_pixels(&object, &options(true))
            .unwrap()
            .bytes;
        let raw = render_dicom_frame_pixels(&object, &options(false))
            .unwrap()
            .bytes;
        assert!(rendered != raw, "frame {frame}: the profile changes colour");
        let texture = {
            let (_, bytes) = decode_frame_texture_rgb_values(&object, frame).unwrap();
            bytes
        };
        assert!(texture == rendered, "frame {frame}: texture export");

        let index = index_frames(
            &mut std::io::Cursor::new(&file),
            &IndexFramesOptions::default(),
        )
        .unwrap();
        let (offset, length) = index.spans.as_ref().unwrap()[frame];
        let lone = single_frame_part10(
            &index.header,
            frame,
            &file[offset as usize..(offset + length) as usize],
            index.pixel.as_ref().unwrap(),
        )
        .unwrap();
        let lone = render(&read_dicom_bytes(&lone).unwrap(), true);
        assert!(lone == rendered, "frame {frame}: lone-frame route");
    }
}

/// sparse_native with frame `to`'s position replaced by frame `from`'s: two frames at one cell.
fn sparse_with_frame_moved(from: usize, to: usize) -> DefaultDicomObject {
    let mut sparse = open("sparse_native.dcm");
    let mut per_frame: Vec<InMemDicomObject> = sparse
        .get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
        .unwrap()
        .value()
        .items()
        .unwrap()
        .to_vec();
    let position = per_frame[from]
        .get(tags::PLANE_POSITION_SLIDE_SEQUENCE)
        .unwrap()
        .clone();
    per_frame[to].put(position);
    sparse.put(DataElement::new(
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(per_frame),
    ));
    sparse
}

#[test]
fn a_sparse_cell_covered_twice_is_the_later_frame_as_render_wsi_and_the_viewer_draw_it() {
    // Frame 0 sits at column 385, row 129 (1-based): cell (3, 1) of the 128 px grid. Frame 5 is moved onto it.
    let sparse = sparse_with_frame_moved(0, 5);
    let level = &describe_wsi_layout(&[&sparse]).unwrap().levels[0];
    let WsiTileLayout::Sparse { frames } = &level.tiles else {
        panic!("expected sparse, got {:?}", level.tiles)
    };
    let at_cell: Vec<u32> = frames
        .iter()
        .filter(|t| (t.column_px, t.row_px) == (384, 128))
        .map(|t| t.frame)
        .collect();
    assert_eq!(at_cell, vec![0, 5]);
    assert_eq!(level.frame_at(3, 1, 0, 0), Some(5));
}

#[test]
fn a_multi_path_sparse_level_whose_paths_have_no_identifier_is_skipped_not_empty() {
    // Two optical paths, neither with an OpticalPathIdentifier: no frame can be assigned to a path, as render_wsi
    // refuses it. The level is skipped, never described as a level with no tile (an all-white slide).
    let mut sparse = open("sparse_native.dcm");
    sparse.put(DataElement::new(
        tags::NUMBER_OF_OPTICAL_PATHS,
        VR::UL,
        PrimitiveValue::from(2_u32),
    ));
    sparse.put(DataElement::new(
        tags::OPTICAL_PATH_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![
            InMemDicomObject::new_empty(),
            InMemDicomObject::new_empty(),
        ]),
    ));
    let layout = describe_wsi_layout(&[&sparse]).unwrap();
    assert!(layout.levels.is_empty(), "{:?}", layout.levels);
    assert_eq!(layout.skipped.len(), 1);
    assert!(
        layout.skipped[0].reason.contains("OpticalPathIdentifier"),
        "{}",
        layout.skipped[0].reason
    );
}

#[test]
fn a_nonfinite_objective_lens_power_is_left_out() {
    // DS text Rust parses as NaN or infinity must not reach the layout (JSON would write null).
    for text in ["NaN", "1e999"] {
        let mut slide = open("full_mono_2planes.dcm");
        let mut item = InMemDicomObject::new_empty();
        item.put(DataElement::new(
            tags::OPTICAL_PATH_IDENTIFIER,
            VR::SH,
            PrimitiveValue::from("1"),
        ));
        item.put(DataElement::new(
            tags::OBJECTIVE_LENS_POWER,
            VR::DS,
            PrimitiveValue::from(text),
        ));
        slide.put(DataElement::new(
            tags::OPTICAL_PATH_SEQUENCE,
            VR::SQ,
            dcmnorm_core::value::DataSetSequence::from(vec![item]),
        ));
        let layout = describe_wsi_layout(&[&slide]).unwrap();
        assert_eq!(layout.optical_paths[0].objective_lens_power, None, "{text}");
        let json = super::wsi::wsi_layout_json(&layout);
        assert!(
            json["opticalPaths"][0].get("objectiveLensPower").is_none(),
            "{text}: {json}"
        );
    }
}

#[test]
fn icc_lookup_of_a_tiled_full_header_with_an_empty_matrix_is_none() {
    // TotalPixelMatrixColumns/Rows = 0 gives a zero-tile grid; the lookup must not divide by it.
    for tag in [
        tags::TOTAL_PIXEL_MATRIX_COLUMNS,
        tags::TOTAL_PIXEL_MATRIX_ROWS,
    ] {
        let mut slide = open("full_mono_2planes.dcm");
        slide.put(DataElement::new(tag, VR::UL, PrimitiveValue::from(0_u32)));
        assert_eq!(super::wsi::wsi_frame_icc_profile(&slide, 0), None);
    }
}

#[test]
fn a_level_whose_optical_paths_are_not_in_the_base_order_is_skipped() {
    // One optical path index is used at every level, so a level that lists its paths in another
    // order than the base would draw another path at that zoom: it is skipped instead.
    let with_path = |name: &str, id: &str| {
        let mut object = open(name);
        let mut item = InMemDicomObject::new_empty();
        item.put(DataElement::new(
            tags::OPTICAL_PATH_IDENTIFIER,
            VR::SH,
            PrimitiveValue::from(id),
        ));
        object.put(DataElement::new(
            tags::OPTICAL_PATH_SEQUENCE,
            VR::SQ,
            dcmnorm_core::value::DataSetSequence::from(vec![item]),
        ));
        object
    };
    let base = with_path("pyramid_l0_jpeg.dcm", "A");
    let same = with_path("pyramid_l1_jpeg.dcm", "A");
    let other = with_path("pyramid_l2_native.dcm", "B");
    let layout = describe_wsi_layout(&[&base, &same, &other]).unwrap();
    let kept: Vec<(usize, usize)> = layout
        .levels
        .iter()
        .map(|l| (l.level.index, l.level.input_index))
        .collect();
    assert_eq!(kept, vec![(0, 0), (1, 1)]);
    assert_eq!(layout.skipped.len(), 1);
    assert_eq!(layout.skipped[0].input_index, 2);
    assert!(
        layout.skipped[0].reason.contains("optical path"),
        "{}",
        layout.skipped[0].reason
    );
}

#[test]
fn an_incompatible_first_candidate_of_a_size_does_not_hide_a_compatible_one() {
    // Of two same-size candidates, the one whose optical paths are the base's is the level; the
    // other is skipped (not dropped as a duplicate before the path check).
    let with_path = |name: &str, id: &str, sop: &str| {
        let mut object = open(name);
        let mut item = InMemDicomObject::new_empty();
        item.put(DataElement::new(
            tags::OPTICAL_PATH_IDENTIFIER,
            VR::SH,
            PrimitiveValue::from(id),
        ));
        object.put(DataElement::new(
            tags::OPTICAL_PATH_SEQUENCE,
            VR::SQ,
            dcmnorm_core::value::DataSetSequence::from(vec![item]),
        ));
        object.put(DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(sop),
        ));
        object
    };
    let base = with_path("pyramid_l0_jpeg.dcm", "A", "1.2.3.1");
    let small_b = with_path("pyramid_l1_jpeg.dcm", "B", "1.2.3.2");
    let small_a = with_path("pyramid_l1_jpeg.dcm", "A", "1.2.3.3");
    let layout = describe_wsi_layout(&[&base, &small_b, &small_a]).unwrap();
    let kept: Vec<(usize, usize)> = layout
        .levels
        .iter()
        .map(|l| (l.level.index, l.level.input_index))
        .collect();
    assert_eq!(kept, vec![(0, 0), (1, 2)]);
    let skipped: Vec<usize> = layout.skipped.iter().map(|s| s.input_index).collect();
    assert_eq!(skipped, vec![1]);
}

/// sparse_native.dcm with each frame's ZOffsetInSlideCoordinateSystem from `z` (mm) and, when
/// given, a larger total pixel matrix (every frame stays inside it).
fn sparse_with_z(
    total: Option<(u32, u32)>,
    sop: &str,
    z: impl Fn(usize) -> f64,
) -> DefaultDicomObject {
    let mut sparse = open("sparse_native.dcm");
    let per_frame: Vec<InMemDicomObject> = sparse
        .get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
        .unwrap()
        .value()
        .items()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(frame, item)| {
            let mut item = item.clone();
            let mut position = item
                .get(tags::PLANE_POSITION_SLIDE_SEQUENCE)
                .unwrap()
                .value()
                .items()
                .unwrap()[0]
                .clone();
            position.put(DataElement::new(
                tags::Z_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                VR::DS,
                PrimitiveValue::from(format!("{}", z(frame))),
            ));
            item.put(DataElement::new(
                tags::PLANE_POSITION_SLIDE_SEQUENCE,
                VR::SQ,
                dcmnorm_core::value::DataSetSequence::from(vec![position]),
            ));
            item
        })
        .collect();
    sparse.put(DataElement::new(
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(per_frame),
    ));
    if let Some((columns, rows)) = total {
        sparse.put(DataElement::new(
            tags::TOTAL_PIXEL_MATRIX_COLUMNS,
            VR::UL,
            PrimitiveValue::from(columns),
        ));
        sparse.put(DataElement::new(
            tags::TOTAL_PIXEL_MATRIX_ROWS,
            VR::UL,
            PrimitiveValue::from(rows),
        ));
    }
    sparse.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        PrimitiveValue::from(sop),
    ));
    sparse
}

#[test]
fn a_sparse_level_whose_focal_planes_are_not_the_base_levels_is_skipped() {
    // Plane index i must be the same Z at every level: base Z [0, 0.001] mm and a coarser level
    // with only Z 0.001 would show Z 0.001 as plane 0 at its zoom.
    let base = sparse_with_z(Some((1040, 660)), "1.2.3.1", |frame| {
        if frame % 2 == 0 {
            0.0
        } else {
            0.001
        }
    });
    let off = sparse_with_z(None, "1.2.3.2", |_| 0.001);
    let layout = describe_wsi_layout(&[&base, &off]).unwrap();
    assert_eq!(layout.levels.len(), 1);
    assert_eq!(layout.levels[0].level.focal_planes, 2);
    assert_eq!(layout.skipped.len(), 1);
    assert_eq!(layout.skipped[0].input_index, 1);
    assert!(
        layout.skipped[0].reason.contains("focal plane"),
        "{}",
        layout.skipped[0].reason
    );
    // A coarser level with only the base's first plane keeps plane 0's Z: it stays.
    let first = sparse_with_z(None, "1.2.3.3", |_| 0.0);
    let layout = describe_wsi_layout(&[&base, &first]).unwrap();
    assert_eq!(layout.levels.len(), 2);
    assert!(layout.skipped.is_empty());
}

#[test]
fn an_instance_that_is_not_a_whole_slide_image_is_skipped_with_the_reason() {
    let l0 = open("pyramid_l0_jpeg.dcm");
    let mut ct = open("pyramid_l1_jpeg.dcm");
    ct.put(DataElement::new(
        tags::SOP_CLASS_UID,
        VR::UI,
        PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.2"),
    ));
    let layout = describe_wsi_layout(&[&l0, &ct]).unwrap();
    assert_eq!(layout.levels.len(), 1);
    assert_eq!(layout.skipped.len(), 1);
    assert_eq!(layout.skipped[0].input_index, 1);
    assert!(
        layout.skipped[0]
            .reason
            .contains("is not a VL Whole Slide Microscopy Image"),
        "{}",
        layout.skipped[0].reason
    );
}

#[test]
fn optical_path_description_icc_and_a_missing_identifier_fall_back_to_the_1_based_index() {
    // TILED_FULL needs no identifier to place frames, so a path without one is still a path, named by its 1-based
    // position in the OpticalPathSequence.
    let mut two = open("full_mono_2planes.dcm");
    two.put(DataElement::new(
        tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES,
        VR::UL,
        PrimitiveValue::from(1_u32),
    ));
    two.put(DataElement::new(
        tags::NUMBER_OF_OPTICAL_PATHS,
        VR::UL,
        PrimitiveValue::from(2_u32),
    ));
    let mut first = InMemDicomObject::new_empty();
    first.put(DataElement::new(
        tags::OPTICAL_PATH_IDENTIFIER,
        VR::SH,
        PrimitiveValue::from("A"),
    ));
    first.put(DataElement::new(
        tags::OPTICAL_PATH_DESCRIPTION,
        VR::ST,
        PrimitiveValue::from("Brightfield"),
    ));
    first.put(DataElement::new(
        tags::ICC_PROFILE,
        VR::OB,
        PrimitiveValue::U8(vec![1, 2, 3].into()),
    ));
    let second = InMemDicomObject::new_empty();
    two.put(DataElement::new(
        tags::OPTICAL_PATH_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![first, second]),
    ));
    let paths = describe_wsi_layout(&[&two]).unwrap().optical_paths;
    assert_eq!(paths.len(), 2);
    assert_eq!(paths[0].identifier, "A");
    assert_eq!(paths[0].description.as_deref(), Some("Brightfield"));
    assert!(paths[0].has_icc_profile);
    assert_eq!(paths[1].identifier, "2");
    assert_eq!(paths[1].description, None);
    assert!(!paths[1].has_icc_profile);

    // With no OpticalPathSequence the slide has one path, "1", whose profile is the top-level one.
    let mut none = open("pyramid_l0_jpeg.dcm");
    none.remove_element(tags::OPTICAL_PATH_SEQUENCE);
    none.put(DataElement::new(
        tags::ICC_PROFILE,
        VR::OB,
        PrimitiveValue::U8(vec![1, 2, 3].into()),
    ));
    let paths = describe_wsi_layout(&[&none]).unwrap().optical_paths;
    assert_eq!(paths.len(), 1);
    assert_eq!(paths[0].identifier, "1");
    assert!(paths[0].has_icc_profile);
}

#[test]
fn a_sparse_frame_before_the_matrix_origin_skips_the_level() {
    // Positions are 1-based: column 0 is one pixel left of the matrix.
    let mut sparse = open("sparse_native.dcm");
    let mut per_frame: Vec<InMemDicomObject> = sparse
        .get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
        .unwrap()
        .value()
        .items()
        .unwrap()
        .to_vec();
    let mut position = per_frame[2]
        .get(tags::PLANE_POSITION_SLIDE_SEQUENCE)
        .unwrap()
        .value()
        .items()
        .unwrap()[0]
        .clone();
    position.put(DataElement::new(
        tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
        VR::SL,
        PrimitiveValue::from(0_i32),
    ));
    per_frame[2].put(DataElement::new(
        tags::PLANE_POSITION_SLIDE_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![position]),
    ));
    sparse.put(DataElement::new(
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(per_frame),
    ));
    let layout = describe_wsi_layout(&[&sparse]).unwrap();
    assert!(layout.levels.is_empty(), "{:?}", layout.levels);
    assert_eq!(layout.skipped.len(), 1);
    assert!(
        layout.skipped[0].reason.contains("frame 2")
            && layout.skipped[0]
                .reason
                .contains("outside the total pixel matrix"),
        "{}",
        layout.skipped[0].reason
    );
}

#[test]
fn dimensions_past_32_bits_are_never_truncated() {
    // Columns, Rows and the total pixel matrix are 16/32-bit in the standard; a value stored with a wider VR
    // must not wrap to a small number (a level at the wrong scale, an extra with a bogus size).
    let huge = || {
        DataElement::new(
            tags::COLUMNS,
            VR::UV,
            PrimitiveValue::from((1_u64 << 32) + 7),
        )
    };
    let l0 = open("pyramid_l0_jpeg.dcm");
    let mut label = open("pyramid_l2_native.dcm");
    retype(&mut label, "LABEL", "2.25.102");
    label.put(huge());
    let mut level = open("pyramid_l1_jpeg.dcm");
    level.put(DataElement::new(
        tags::TOTAL_PIXEL_MATRIX_COLUMNS,
        VR::UV,
        PrimitiveValue::from((1_u64 << 32) + 500),
    ));
    let layout = describe_wsi_layout(&[&l0, &label, &level]).unwrap();
    assert_eq!(layout.extras.len(), 1);
    assert_eq!(layout.extras[0].columns, 0, "unknown, not wrapped");
    assert_eq!(layout.levels.len(), 1);
    assert_eq!(layout.skipped.len(), 1);
    assert_eq!(layout.skipped[0].input_index, 2);
    assert!(
        layout.skipped[0].reason.contains("TotalPixelMatrixColumns"),
        "{}",
        layout.skipped[0].reason
    );
}

#[test]
fn describe_wsi_and_the_layout_agree_on_which_instances_are_label_or_overview() {
    // ImageType value 3 is matched the same way by both: trimmed, any case.
    let l0 = open("pyramid_l0_jpeg.dcm");
    let mut label = open("pyramid_l2_native.dcm");
    retype(&mut label, " label ", "2.25.102");
    let mut overview = open("pyramid_l1_jpeg.dcm");
    retype(&mut overview, "Overview", "2.25.103");
    let layout = describe_wsi_layout(&[&l0, &label, &overview]).unwrap();
    assert_eq!(layout.levels.len(), 1);
    assert_eq!(layout.extras.len(), 2);
    let levels = super::wsi::describe_wsi(&[&l0, &label, &overview]).unwrap();
    let columns: Vec<u32> = levels.iter().map(|l| l.total_columns).collect();
    assert_eq!(columns, vec![1000]);
}

#[test]
fn a_non_finite_pixel_spacing_is_left_out_and_a_finite_one_kept() {
    // DS text Rust parses as NaN or infinity must not reach the layout: JSON would write [null, null].
    let with_spacing = |spacing: &str| {
        let mut object = open("pyramid_l0_jpeg.dcm");
        let mut measures = InMemDicomObject::new_empty();
        measures.put(DataElement::new(
            tags::PIXEL_SPACING,
            VR::DS,
            PrimitiveValue::from(spacing),
        ));
        let mut group = InMemDicomObject::new_empty();
        group.put(DataElement::new(
            tags::PIXEL_MEASURES_SEQUENCE,
            VR::SQ,
            dcmnorm_core::value::DataSetSequence::from(vec![measures]),
        ));
        object.put(DataElement::new(
            tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
            VR::SQ,
            dcmnorm_core::value::DataSetSequence::from(vec![group]),
        ));
        describe_wsi_layout(&[&object]).unwrap()
    };
    for bad in ["NaN\\NaN", "inf\\0.0005", "0.0005\\-inf"] {
        let layout = with_spacing(bad);
        assert_eq!(layout.levels[0].level.pixel_spacing_mm, None, "{bad}");
        let json = super::wsi::wsi_layout_json(&layout);
        assert!(
            json["levels"][0]["level"].get("pixelSpacingMm").is_none(),
            "{bad}: {}",
            json["levels"][0]["level"]
        );
    }
    let good = with_spacing("0.00025\\0.0005");
    assert_eq!(
        good.levels[0].level.pixel_spacing_mm,
        Some([0.00025, 0.0005])
    );
}

/// A slide with a file per channel: the channels after the first are pyramids of their own, each
/// with its levels. A repeated channel, and one that isn't as large as the slide, are skipped.
#[test]
fn optical_paths_in_instances_of_their_own_are_channels() {
    let of = |name: &str, id: &str, sop: &str| {
        let mut object = open(name);
        let mut item = InMemDicomObject::new_empty();
        for (tag, vr, value) in [
            (tags::OPTICAL_PATH_IDENTIFIER, VR::SH, id.to_owned()),
            (
                tags::OPTICAL_PATH_DESCRIPTION,
                VR::ST,
                format!("Stain {id}"),
            ),
        ] {
            item.put(DataElement::new(tag, vr, PrimitiveValue::from(value)));
        }
        object.put(DataElement::new(
            tags::OPTICAL_PATH_SEQUENCE,
            VR::SQ,
            dcmnorm_core::value::DataSetSequence::from(vec![item]),
        ));
        object.put(DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(sop),
        ));
        object
    };
    let (l0, l1, l2) = (
        "pyramid_l0_jpeg.dcm",
        "pyramid_l1_jpeg.dcm",
        "pyramid_l2_native.dcm",
    );
    let objects = [
        of(l1, "1", "1.2.3.1"),
        of(l0, "0", "1.2.3.2"),
        of(l0, "1", "1.2.3.3"),
        of(l1, "0", "1.2.3.4"),
        of(l0, "2", "1.2.3.5"),
        of(l2, "2", "1.2.3.6"),
        of(l0, "1", "1.2.3.7"), // the same channel at the same size once more
        of(l1, "3", "1.2.3.8"), // has no image as large as the slide
    ];
    let layout = describe_wsi_layout(&objects.iter().collect::<Vec<_>>()).unwrap();
    let inputs = |levels: &[WsiLevelLayout]| -> Vec<(usize, usize)> {
        levels
            .iter()
            .map(|entry| (entry.level.index, entry.level.input_index))
            .collect()
    };
    let names = |paths: &[WsiOpticalPathInfo]| -> Vec<String> {
        paths.iter().map(|path| path.identifier.clone()).collect()
    };
    assert_eq!(inputs(&layout.levels), [(0, 1), (1, 3)]);
    assert_eq!(names(&layout.optical_paths), ["0"]);
    let channels: Vec<_> = layout
        .channels
        .iter()
        .map(|channel| (names(&channel.optical_paths), inputs(&channel.levels)))
        .collect();
    assert_eq!(
        channels,
        [
            (vec!["1".to_owned()], vec![(0, 2), (1, 0)]),
            (vec!["2".to_owned()], vec![(0, 4), (1, 5)]),
        ]
    );
    let skipped: Vec<_> = layout.skipped.iter().map(|s| s.input_index).collect();
    assert_eq!(skipped, [7]);
    assert!(layout.skipped[0].reason.contains("base level's (0)"));

    let json = super::wsi::wsi_layout_json(&layout);
    assert_eq!(
        json["channels"][1]["opticalPaths"][0]["description"],
        "Stain 2"
    );
    assert_eq!(json["channels"][1]["levels"][1]["tiles"]["kind"], "full");

    // Given in another order than their InstanceNumbers'.
    let numbered: Vec<_> = [("10", "20"), ("2", "3"), ("0", "1")]
        .into_iter()
        .map(|(id, number)| {
            let mut object = of(l0, id, &format!("1.2.4.{number}"));
            object.put(DataElement::new(
                tags::INSTANCE_NUMBER,
                VR::IS,
                PrimitiveValue::from(number),
            ));
            object
        })
        .collect();
    let layout = describe_wsi_layout(&numbered.iter().collect::<Vec<_>>()).unwrap();
    assert_eq!(names(&layout.optical_paths), ["0"]);
    let channels: Vec<_> = layout
        .channels
        .iter()
        .map(|c| names(&c.optical_paths))
        .collect();
    assert_eq!(channels, [["2"], ["10"]]);

    // Without a number, or an empty one: as 0, so before the numbered ones, in input order.
    let mut unnumbered = [of(l0, "7", "1.2.5.1"), of(l0, "8", "1.2.5.2")];
    unnumbered[0].remove_element(tags::INSTANCE_NUMBER);
    unnumbered[1].put(DataElement::new(
        tags::INSTANCE_NUMBER,
        VR::IS,
        PrimitiveValue::from(""),
    ));
    let mixed: Vec<_> = numbered.iter().chain(&unnumbered).collect();
    let layout = describe_wsi_layout(&mixed).unwrap();
    assert_eq!(names(&layout.optical_paths), ["7"]);
    let channels: Vec<_> = layout
        .channels
        .iter()
        .map(|c| names(&c.optical_paths))
        .collect();
    assert_eq!(channels, [["8"], ["0"], ["2"], ["10"]]);
}
