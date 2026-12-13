//! describe_wsi_layout against the synthetic slides in test/files/wsi_synth and in-memory edits of them
//! (LABEL / OVERVIEW / THUMBNAIL ImageType, two optical paths, a huge TILED_FULL header).
use std::path::PathBuf;

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};

use super::io::read_dicom_file;
use super::wsi::{describe_wsi_layout, WsiExtraKind, WsiTileLayout};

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
