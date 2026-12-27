//! `test/files/pm` against what pydicom reads of it (`make.py` there), and files changed in here.

use std::io::Cursor;
use std::path::PathBuf;

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::DefaultDicomObject;
use serde_json::Value as Json;

use super::io::{read_dicom_bytes, transcode_dicom_bytes, write_dicom_bytes};
use super::parametric_map::{read_parametric_map, ParametricMap, ParametricMapError, StoredPixels};
use super::placed_frames::{FrameLayout, FramePlane};
use super::spatial_registration::{put_sequence, Item};

const NAMES: [&str; 4] = ["integer", "two", "double", "table"];

/// The frame of the lowest slice, whose pixels are 0, 1, 2... in its first row: highdicom writes them from
/// the top.
const LOWEST: usize = 4;

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files/pm")
        .join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn read(bytes: &[u8]) -> ParametricMap {
    read_parametric_map(&mut Cursor::new(bytes)).unwrap()
}

fn changed(name: &str, change: impl FnOnce(&mut DefaultDicomObject)) -> Vec<u8> {
    let mut object = read_dicom_bytes(fixture(&format!("{name}.dcm"))).unwrap();
    change(&mut object);
    write_dicom_bytes(&mut object).unwrap()
}

/// Changes the items of a sequence, if it is there.
fn items(holder: &mut Item, tag: dcmnorm_core::Tag, change: impl FnOnce(&mut Vec<Item>)) {
    let Some(element) = holder.get_mut(tag) else {
        return;
    };
    let list = element.items_mut().unwrap();
    let mut items = std::mem::take(list).into_iter().collect();
    change(&mut items);
    list.extend(items);
}

/// The functional groups of all frames, to change them.
fn each_group(object: &mut DefaultDicomObject, mut change: impl FnMut(usize, &mut Item)) {
    let shared = tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE;
    let own = tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE;
    for sequence in [shared, own] {
        items(object, sequence, |list| {
            for (at, item) in list.iter_mut().enumerate() {
                change(at, item);
            }
        });
    }
}

fn each_mapping(object: &mut DefaultDicomObject, mut change: impl FnMut(usize, &mut Item)) {
    each_group(object, |at, group| {
        items(group, tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE, |list| {
            for item in list {
                change(at, item);
            }
        });
    });
}

fn put<T: Into<PrimitiveValue>>(item: &mut Item, tag: dcmnorm_core::Tag, vr: VR, value: T) {
    item.put(DataElement::new(tag, vr, value.into()));
}

/// Which mapping of its frame, as `expected.json` counts them, a map's values are.
fn values_as_expected(name: &str, bytes: &[u8], map: &ParametricMap) {
    let expected: Json = serde_json::from_slice(&fixture("expected.json")).unwrap();
    let mut checked = 0;
    for (at, info) in map.maps.iter().enumerate() {
        for &frame in &info.frames {
            let of_frame = expected[name]["frames"][frame as usize].as_array().unwrap();
            let which = if of_frame.len() == 1 { 0 } else { at };
            let wanted: Vec<f64> = of_frame[which]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_f64().unwrap_or(f64::NAN))
                .collect();
            let range = map.frame_range(frame as usize).unwrap();
            let frame_bytes = range.map_or(&[][..], |(start, length)| {
                &bytes[start as usize..(start + length) as usize]
            });
            let found = map
                .decode_frame_f64(at, frame as usize, frame_bytes)
                .unwrap();
            assert_eq!(found.len(), wanted.len());
            for (pixel, (found, wanted)) in found.iter().zip(&wanted).enumerate() {
                assert!(
                    found == wanted || (found.is_nan() && wanted.is_nan()),
                    "{name}, map {at}, frame {frame}, pixel {pixel}: {found}, not {wanted}"
                );
            }
            let narrow = map
                .read_frame(&mut Cursor::new(bytes), at, frame as usize)
                .unwrap();
            assert!(narrow
                .iter()
                .zip(&wanted)
                .all(|(a, &b)| *a == b as f32 || (a.is_nan() && b.is_nan())));
            checked += 1;
        }
    }
    let mappings: usize = expected[name]["frames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|frame| frame.as_array().unwrap().len())
        .sum();
    assert_eq!(checked, mappings, "{name}");
}

#[test]
fn every_fixture_has_the_values_that_pydicom_reads() {
    for name in NAMES {
        let bytes = fixture(&format!("{name}.dcm"));
        let map = read(&bytes);
        assert_eq!(map.problem, None, "{name}");
        assert_eq!(map.warnings, Vec::<String>::new(), "{name}");
        values_as_expected(name, &bytes, &map);
    }
}

#[test]
fn other_transfer_syntaxes_give_the_same_values() {
    let implicit = uids::IMPLICIT_VR_LITTLE_ENDIAN;
    let deflated = uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN;
    let big = "1.2.840.10008.1.2.2";
    for name in NAMES {
        for syntax in [implicit, deflated, big] {
            let bytes = transcode_dicom_bytes(fixture(&format!("{name}.dcm")), syntax).unwrap();
            let map = read(&bytes);
            assert_eq!(map.transfer_syntax_uid(), syntax);
            values_as_expected(name, &bytes, &map);
        }
    }
    for syntax in [
        uids::RLE_LOSSLESS,
        uids::JPEGLS_LOSSLESS,
        uids::JPEG2000_LOSSLESS,
    ] {
        let bytes = transcode_dicom_bytes(fixture("integer.dcm"), syntax).unwrap();
        values_as_expected("integer", &bytes, &read(&bytes));
    }
}

#[test]
fn what_it_is_a_map_of_and_where_it_lies() {
    let map = read(&fixture("integer.dcm"));
    assert_eq!(map.stored, StoredPixels::Integer);
    assert_eq!(map.layout, Some(FrameLayout::Planes));
    assert_eq!(map.maps.len(), 1);
    let info = &map.maps[0];
    assert_eq!(info.name.as_deref(), Some("Apparent Diffusion Coefficient"));
    assert_eq!(info.label.as_deref(), Some("ADC"));
    assert_eq!(info.unit.as_ref().unwrap()["codeValue"], "um2/s");
    assert_eq!(info.frames, [0, 1, 2, 3, 4]);
    // The window 1000 / 2000 of stored values: 0 to 2000, times 0.5 to 1, less 1.5.
    assert_eq!(info.range, Some([-1.5, 1998.5]));
    let heights: Vec<f64> = map
        .planes
        .iter()
        .map(|plane| match plane {
            FramePlane::Patient { position, .. } => position[2],
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(heights, [100.0, 102.5, 105.0, 107.5, 110.0]);

    let two = read(&fixture("two.dcm"));
    assert_eq!(two.stored, StoredPixels::Float);
    let names: Vec<_> = two
        .maps
        .iter()
        .map(|m| m.name.as_deref().unwrap())
        .collect();
    assert_eq!(names, ["Ktrans", "T1 Map"]);
    assert_eq!(two.maps[0].frames.len(), 5);
    assert_eq!(two.maps[1].frames.len(), 5);
    assert_eq!(two.planes.len(), 5);

    let double = read(&fixture("double.dcm"));
    assert_eq!(double.stored, StoredPixels::Double);
    assert_eq!(double.layout, Some(FrameLayout::Image));
    let units: Vec<_> = double
        .maps
        .iter()
        .map(|m| m.unit.as_ref().unwrap()["codeValue"].as_str().unwrap())
        .collect();
    assert_eq!(units, ["ms", "s"]);
    assert_eq!(double.maps[0].range, Some([0.0, 100.0]));
    assert_eq!(double.maps[1].range, Some([0.0, 0.1]));

    // The window 0 to 50 reaches over both ends of the table.
    let table = read(&fixture("table.dcm"));
    assert_eq!(table.maps[0].range, Some([0.0, 39.0 * 39.0 / 8.0]));
    assert_eq!(table.maps[0].name.as_deref(), Some("Score"));
}

#[test]
fn padding_is_no_value() {
    let of = |bytes: &[u8]| {
        read(bytes)
            .read_frame(&mut Cursor::new(bytes), 0, LOWEST)
            .unwrap()
    };
    let usual = of(&fixture("integer.dcm"));
    let padded = of(&changed("integer", |object| {
        put(object, tags::PIXEL_PADDING_VALUE, VR::US, 10u16);
        put(object, tags::PIXEL_PADDING_RANGE_LIMIT, VR::US, 7u16);
    }));
    for (at, (padded, usual)) in padded.iter().zip(&usual).enumerate() {
        // The first row's stored values are its columns.
        if (7..=10).contains(&at) {
            assert!(padded.is_nan(), "{at}");
        } else {
            assert_eq!(padded, usual, "{at}");
        }
    }
    let float = of(&changed("two", |object| {
        put(object, tags::FLOAT_PIXEL_PADDING_VALUE, VR::FL, 0.005f32);
    }));
    assert!(float[5].is_nan() && !float[4].is_nan() && !float[6].is_nan());
}

#[test]
fn ends_of_a_range_are_taken_as_the_pixels_have_them() {
    // 0.007 in 64 bits isn't the 0.007 of 32 bits, which the pixel has.
    let bytes = changed("two", |object| {
        each_mapping(object, |_, item| {
            put(
                item,
                tags::DOUBLE_FLOAT_REAL_WORLD_VALUE_FIRST_VALUE_MAPPED,
                VR::FD,
                0.003f64,
            );
            put(
                item,
                tags::DOUBLE_FLOAT_REAL_WORLD_VALUE_LAST_VALUE_MAPPED,
                VR::FD,
                0.007f64,
            );
        });
    });
    let values = read(&bytes)
        .read_frame(&mut Cursor::new(&bytes), 0, LOWEST)
        .unwrap();
    let there: Vec<usize> = (0..12).filter(|&at| !values[at].is_nan()).collect();
    assert_eq!(there, [3, 4, 5, 6, 7]);
}

#[test]
fn signed_pixels_and_an_end_that_an_unsigned_element_holds() {
    let bytes = changed("integer", |object| {
        put(object, tags::PIXEL_REPRESENTATION, VR::US, 1u16);
        let values: Vec<u16> = (0..5 * 33 * 35).map(|v| (v - 100) as i16 as u16).collect();
        put(
            object,
            tags::PIXEL_DATA,
            VR::OW,
            PrimitiveValue::U16(values.into()),
        );
        each_mapping(object, |_, item| {
            // -50
            let first = tags::REAL_WORLD_VALUE_FIRST_VALUE_MAPPED;
            put(item, first, VR::US, 65486u16);
        });
    });
    let values = read(&bytes)
        .read_frame(&mut Cursor::new(&bytes), 0, 0)
        .unwrap();
    assert!(values[49].is_nan());
    assert_eq!(values[50], -50.0 * 0.5 - 1.5);
    assert_eq!(values[100], -1.5);
}

#[test]
fn one_line_for_low_and_one_for_high_values_is_one_map() {
    let bytes = changed("integer", |object| {
        each_group(object, |_, group| {
            items(group, tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE, |list| {
                let items = list;
                let mut high = items[0].clone();
                let last = tags::REAL_WORLD_VALUE_LAST_VALUE_MAPPED;
                put(&mut items[0], last, VR::US, 9u16);
                let first = tags::REAL_WORLD_VALUE_FIRST_VALUE_MAPPED;
                put(&mut high, first, VR::US, 10u16);
                put(&mut high, tags::REAL_WORLD_VALUE_SLOPE, VR::FD, 3.0f64);
                put(&mut high, tags::REAL_WORLD_VALUE_INTERCEPT, VR::FD, 0.0f64);
                items.push(high);
            });
            let mut window = Item::new_empty();
            put(&mut window, tags::WINDOW_CENTER, VR::DS, "50");
            put(&mut window, tags::WINDOW_WIDTH, VR::DS, "100");
            put_sequence(group, tags::FRAME_VOILUT_SEQUENCE, vec![window]);
        });
    });
    let map = read(&bytes);
    assert_eq!(map.maps.len(), 1);
    // The window, 0 to 100, goes over both.
    assert_eq!(map.maps[0].range.map(|[_, high]| high), Some(300.0));
    assert_eq!(map.maps[0].frames, [0, 1, 2, 3, 4]);
    let values = map.read_frame(&mut Cursor::new(&bytes), 0, LOWEST).unwrap();
    assert_eq!(values[9], 9.0 - 1.5);
    assert_eq!(values[10], 30.0);
}

/// `integer.dcm` with all frames in the first one's place.
fn in_one_place(dimension: bool) -> Vec<u8> {
    changed("integer", |object| {
        let mut first = None;
        each_group(object, |at, group| {
            if group.get(tags::PLANE_POSITION_SEQUENCE).is_none() {
                return;
            }
            let place = group.get(tags::PLANE_POSITION_SEQUENCE).unwrap().clone();
            group.put(first.get_or_insert(place).clone());
            if dimension {
                items(group, tags::FRAME_CONTENT_SEQUENCE, |list| {
                    let item = &mut list[0];
                    // Backwards, so that the order of the frames can't be what is taken.
                    let index = PrimitiveValue::U32(vec![1, 5 - at as u32].into());
                    item.put(DataElement::new(
                        tags::DIMENSION_INDEX_VALUES,
                        VR::UL,
                        index,
                    ));
                    let time = 1.5 * (5 - at) as f64;
                    put(item, tags::NOMINAL_CARDIAC_TRIGGER_DELAY_TIME, VR::FD, time);
                });
            }
        });
        if dimension {
            items(object, tags::DIMENSION_INDEX_SEQUENCE, |list| {
                let items = list;
                let mut time = items[0].clone();
                let tag = |tag| PrimitiveValue::Tags(vec![tag].into());
                let pointer = tag(tags::NOMINAL_CARDIAC_TRIGGER_DELAY_TIME);
                put(&mut time, tags::DIMENSION_INDEX_POINTER, VR::AT, pointer);
                let group = tag(tags::FRAME_CONTENT_SEQUENCE);
                put(&mut time, tags::FUNCTIONAL_GROUP_POINTER, VR::AT, group);
                put(&mut time, tags::DIMENSION_DESCRIPTION_LABEL, VR::LO, "Time");
                items.push(time);
            });
        }
    })
}

#[test]
fn moments_in_one_place_are_several_maps() {
    let map = read(&in_one_place(true));
    assert_eq!(map.planes.len(), 1);
    assert_eq!(map.warnings, Vec::<String>::new());
    let found: Vec<_> = map
        .maps
        .iter()
        .map(|m| (m.distinction.clone(), m.frames.clone()))
        .collect();
    let wanted: Vec<_> = [("1.5", 4), ("3", 3), ("4.5", 2), ("6", 1), ("7.5", 0)]
        .map(|(time, frame)| (vec![["Time".to_owned(), time.to_owned()]], vec![frame]))
        .to_vec();
    assert_eq!(found, wanted);

    // Another moment's frame has the same mapping, but it isn't of this map.
    let bytes = in_one_place(true);
    assert!(map.read_frame(&mut Cursor::new(&bytes), 0, 4).is_ok());
    let error = map.read_frame(&mut Cursor::new(&bytes), 0, 0).unwrap_err();
    assert!(error.to_string().contains("isn't of map 0"), "{error}");

    let unsaid = read(&in_one_place(false));
    assert_eq!(unsaid.maps.len(), 5);
    assert_eq!(unsaid.maps[1].frames, [1]);
    assert!(unsaid.warnings[0].contains("what tells them apart"));
}

/// `integer.dcm` with its first frame alone, as a slide's: of a matrix that has more pixels.
fn on_a_slide(columns: u32, rows: u32, organization: Option<&str>) -> Vec<u8> {
    changed("integer", |object| {
        put(object, tags::NUMBER_OF_FRAMES, VR::IS, "1");
        put(object, tags::TOTAL_PIXEL_MATRIX_COLUMNS, VR::UL, columns);
        put(object, tags::TOTAL_PIXEL_MATRIX_ROWS, VR::UL, rows);
        if let Some(organization) = organization {
            put(
                object,
                tags::DIMENSION_ORGANIZATION_TYPE,
                VR::CS,
                organization,
            );
        }
        items(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE, |list| {
            list.truncate(1);
        });
        let bytes = object.get(tags::PIXEL_DATA).unwrap().to_bytes().unwrap();
        let first = PrimitiveValue::from(&bytes[..33 * 35 * 2]);
        put(object, tags::PIXEL_DATA, VR::OW, first);
    })
}

#[test]
fn a_picture_of_the_whole_slide_isnt_its_first_tile() {
    // 35 x 33 pixels for the whole: 100 times as many in the slide's own.
    for organization in [Some("TILED_FULL"), Some("TILED_SPARSE"), None] {
        let map = read(&on_a_slide(3500, 3320, organization));
        assert_eq!(map.layout, Some(FrameLayout::Slide));
        assert_eq!(map.total_pixel_matrix, Some([35, 33]));
        assert!(map.warnings[0].contains("over the whole slide"));
    }
    // One tile that is all there is.
    let map = read(&on_a_slide(35, 33, Some("TILED_FULL")));
    assert_eq!(map.total_pixel_matrix, Some([35, 33]));
    assert_eq!(map.warnings, Vec::<String>::new());
    // With an origin, its spacing says how far it reaches: the proportions needn't be the slide's.
    let placed = |place: Option<[i32; 2]>| {
        let bytes = on_a_slide(3700, 3320, Some("TILED_SPARSE"));
        let mut object = read_dicom_bytes(bytes).unwrap();
        let mut origin = Item::new_empty();
        put(
            &mut origin,
            tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
            VR::DS,
            "12",
        );
        put(
            &mut origin,
            tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
            VR::DS,
            "40",
        );
        put_sequence(
            &mut object,
            tags::TOTAL_PIXEL_MATRIX_ORIGIN_SEQUENCE,
            vec![origin],
        );
        put(
            &mut object,
            tags::IMAGE_ORIENTATION_SLIDE,
            VR::DS,
            "0\\-1\\0\\-1\\0\\0",
        );
        items(
            &mut object,
            tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
            |list| {
                let Some([column, row]) = place else { return };
                let mut item = Item::new_empty();
                put(
                    &mut item,
                    tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
                    VR::SL,
                    column,
                );
                put(
                    &mut item,
                    tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
                    VR::SL,
                    row,
                );
                put_sequence(
                    &mut list[0],
                    tags::PLANE_POSITION_SLIDE_SEQUENCE,
                    vec![item],
                );
            },
        );
        read(&write_dicom_bytes(&mut object).unwrap())
    };
    for place in [None, Some([1, 1])] {
        let map = placed(place);
        assert_eq!(map.total_pixel_matrix, Some([35, 33]));
        assert!(map.warnings[0].contains("its pixel spacing say"));
    }
    // One tile that lies elsewhere is a tile, though it is the only one.
    let map = placed(Some([1001, 501]));
    assert_eq!(map.total_pixel_matrix, Some([3700, 3320]));
    assert_eq!((map.frames[0].column, map.frames[0].row), (1000, 500));
    assert_eq!(map.warnings, Vec::<String>::new());
    // Of other proportions and without a place on the glass it is a tile, and the others are missing.
    let map = read(&on_a_slide(3500, 1000, Some("TILED_FULL")));
    assert!(map.problem.as_ref().unwrap().contains("every tile"));
}

#[test]
fn faults_are_told_and_dont_stop_the_reading() {
    let without = read(&changed("integer", |object| {
        each_group(object, |_, group| {
            group.remove_element(tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE);
        });
    }));
    assert_eq!(without.maps.len(), 1);
    assert_eq!(without.maps[0].unit, None);
    assert_eq!(without.maps[0].range, Some([0.0, 2000.0]));
    assert!(without.warnings[0].contains("without a real world value mapping"));

    let beside = read(&changed("integer", |object| {
        each_group(object, |_, group| {
            if group
                .get(tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE)
                .is_some()
            {
                items(group, tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE, |list| {
                    let item = &mut list[0];
                    put(item, tags::RESCALE_SLOPE, VR::DS, "2");
                });
            }
        });
    }));
    assert!(beside.warnings[0].contains("isn't applied"));

    let backwards = read(&changed("integer", |object| {
        each_mapping(object, |_, item| {
            let first = tags::REAL_WORLD_VALUE_FIRST_VALUE_MAPPED;
            put(item, first, VR::US, 6001u16);
        });
    }));
    assert!(backwards.warnings[0].contains("above its last"));
    assert_eq!(backwards.warnings.len(), 2);
}

#[test]
fn what_isnt_a_map_is_refused_and_a_short_file_says_so() {
    let refused = |bytes: &[u8]| read_parametric_map(&mut Cursor::new(bytes)).unwrap_err();
    let ct = changed("integer", |object| {
        put(object, tags::SOP_CLASS_UID, VR::UI, uids::CT_IMAGE_STORAGE);
    });
    assert!(matches!(
        refused(&ct),
        ParametricMapError::NotAParametricMap(uid) if uid == uids::CT_IMAGE_STORAGE
    ));
    let empty = changed("integer", |object| {
        object.remove_element(tags::PIXEL_DATA);
    });
    assert!(refused(&empty).to_string().contains("it has no pixels"));

    for name in ["integer", "two", "double"] {
        let whole = fixture(&format!("{name}.dcm"));
        for cut in [1usize, 700, 2000] {
            let bytes = &whole[..whole.len() - cut];
            match read_parametric_map(&mut Cursor::new(bytes)) {
                Ok(map) => {
                    let last = map.frames.len() - 1;
                    assert!(map.read_frame(&mut Cursor::new(bytes), 0, last).is_err());
                    assert!(map.warnings.iter().any(|w| w.contains("ends before")));
                }
                Err(error) => assert!(!error.to_string().is_empty()),
            }
        }
    }
    let map = read(&fixture("integer.dcm"));
    let bytes = fixture("integer.dcm");
    let of = |which, frame| map.read_frame(&mut Cursor::new(&bytes), which, frame);
    assert!(matches!(
        of(1, 0),
        Err(ParametricMapError::NoSuchMap { map: 1, maps: 1 })
    ));
    assert!(matches!(
        of(0, 5),
        Err(ParametricMapError::NoSuchFrame { .. })
    ));
}
