//! Writing parametric maps: what `test/files/pm` holds is described, written and read again; and objects
//! made from nothing but a description and source images.

use std::io::Cursor;
use std::path::PathBuf;

use dcmnorm_core::VR;
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use serde_json::{json, Value as Json};

use super::parametric_map::{read_parametric_map, ParametricMap, ParametricMapError, StoredPixels};
use super::parametric_map_write::build_parametric_map;
use super::placed_frames::FrameLayout;
use super::spatial_registration::{items_of, put_str, text_of};
use super::{read_dicom_bytes, source_header_from_json, write_dicom_bytes, ObjectBuildEnv};

pub(super) fn env() -> ObjectBuildEnv<'static> {
    ObjectBuildEnv {
        date: "20261227".to_owned(),
        time: "083000".to_owned(),
        new_uid: None,
    }
}

pub(super) fn read(bytes: &[u8]) -> ParametricMap {
    read_parametric_map(&mut Cursor::new(bytes)).unwrap()
}

pub(super) fn write(
    spec: &Json,
    sources: &[InMemDicomObject],
    values: &[Vec<f64>],
) -> Result<Vec<u8>, ParametricMapError> {
    let mut object = build_parametric_map(spec, sources, &env(), |at| Ok(values[at].clone()))?;
    Ok(write_dicom_bytes(&mut object).unwrap())
}

fn refused(spec: &Json, sources: &[InMemDicomObject], values: &[Vec<f64>]) -> String {
    write(spec, sources, values).unwrap_err().to_string()
}

fn object(bytes: &[u8]) -> DefaultDicomObject {
    read_dicom_bytes(bytes).unwrap()
}

fn same(a: &[f64], b: &[f64]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(a, b)| a == b || (a.is_nan() && b.is_nan()))
}

/// The description of `bytes` to be written: a frame for each frame of each map, with its values.
fn again(bytes: &[u8]) -> (Json, Vec<Vec<f64>>) {
    let map = read(bytes);
    let mut spec = map.to_json();
    spec["sopInstanceUid"] = json!("1.2.3.4");
    spec["seriesInstanceUid"] = json!("1.2.3");
    let pairs: Vec<(usize, u32)> = (map.maps.iter().enumerate())
        .flat_map(|(at, m)| m.frames.iter().map(move |&frame| (at, frame)))
        .collect();
    let lists = spec["frames"].as_object().unwrap().clone();
    for (key, list) in lists {
        if let Some(list) = list.as_array() {
            spec["frames"][key] = pairs
                .iter()
                .map(|&(_, f)| list[f as usize].clone())
                .collect();
        }
    }
    for at in 0..map.maps.len() {
        let own = (0..pairs.len()).filter(|&i| pairs[i].0 == at);
        spec["maps"][at]["frames"] = own.collect();
    }
    let values = pairs
        .iter()
        .map(|&(at, frame)| {
            let frame = frame as usize;
            let span = map.frame_range(frame).unwrap();
            let part = span.map_or(&[][..], |(at, n)| &bytes[at as usize..(at + n) as usize]);
            map.decode_frame_f64(at, frame, part).unwrap()
        })
        .collect();
    (spec, values)
}

pub(super) fn headers(count: usize) -> Vec<InMemDicomObject> {
    (0..count)
        .map(|z| {
            source_header_from_json(&json!({
                "SOPClassUID": "1.2.840.10008.5.1.4.1.1.2", "SOPInstanceUID": format!("1.2.9.{z}"),
                "SeriesInstanceUID": "1.2.9", "StudyInstanceUID": "1.2", "FrameOfReferenceUID": "1.2.8",
                "PatientName": "SYNTHETIC^MAP", "PatientID": "SYN-1", "Rows": 2, "Columns": 3,
                "PixelSpacing": "0.5\\0.75", "SliceThickness": "2", "ImageOrientationPatient": "1\\0\\0\\0\\1\\0",
                "ImagePositionPatient": format!("10\\20\\{}", 2 * z),
            }))
            .unwrap()
        })
        .collect()
}

pub(super) fn slices(count: usize) -> Json {
    json!({
        "sopInstanceUid": "1.2.3.4", "seriesInstanceUid": "1.2.3", "layout": "planes",
        "planes": (0..count).map(|z| json!({ "source": z })).collect::<Vec<_>>(),
        "frames": { "plane": (0..count).collect::<Vec<_>>() },
        "maps": [{ "name": "Fat fraction", "unit": { "codeValue": "%", "codingSchemeDesignator": "UCUM", "codeMeaning": "percent" } }],
    })
}

#[test]
fn what_was_read_can_be_written_and_reads_the_same() {
    for name in ["integer", "two", "double", "table"] {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test/files/pm");
        let bytes = std::fs::read(path.join(format!("{name}.dcm"))).unwrap();
        let (spec, values) = again(&bytes);
        let written = write(&spec, &[], &values).unwrap();
        let (old, new) = (read(&bytes), read(&written));
        assert_eq!(new.warnings, Vec::<String>::new(), "{name}");
        assert_eq!(new.layout, old.layout, "{name}");
        assert_eq!(
            new.frame_of_reference_uid,
            old.frame_of_reference_uid
                .clone()
                .or(new.frame_of_reference_uid.clone()),
            "{name}"
        );
        let stored = if name == "double" {
            StoredPixels::Double
        } else {
            StoredPixels::Float
        };
        assert_eq!(new.stored, stored, "{name}");
        assert_eq!(new.maps.len(), old.maps.len(), "{name}");
        for (a, b) in old.maps.iter().zip(&new.maps) {
            assert_eq!((&a.name, &a.label), (&b.name, &b.label), "{name}");
            assert_eq!((&a.quantity, &a.unit), (&b.quantity, &b.unit), "{name}");
            assert_eq!(a.distinction, b.distinction, "{name}");
            let ([a, b], [c, d]) = (a.range.unwrap(), b.range.unwrap());
            assert!(
                (a - c).abs() < 1e-6 * (b - a) && (b - d).abs() < 1e-6 * (b - a),
                "{name}"
            );
        }
        let (told, read_again) = again(&written);
        for (at, (a, b)) in values.iter().zip(&read_again).enumerate() {
            let a: Vec<f64> = if stored == StoredPixels::Float {
                a.iter().map(|&v| f64::from(v as f32)).collect()
            } else {
                a.clone()
            };
            assert!(same(&a, b), "{name}: frame {at}");
        }
        for key in ["planes", "references", "pixelSpacing", "studyInstanceUid"] {
            assert_eq!(told[key], spec[key], "{name}: {key}");
        }
        for key in ["plane", "source", "sourceFrame"] {
            assert_eq!(told["frames"][key], spec["frames"][key], "{name}: {key}");
        }
    }
}

#[test]
fn slices_take_everything_from_their_images() {
    let sources = headers(3);
    let mut values: Vec<Vec<f64>> = (0..3)
        .map(|z| (0..6).map(|i| f64::from(z * 10 + i) + 0.1).collect())
        .collect();
    values[1][2] = f64::NAN;
    values[1][3] = f64::NAN;
    let bytes = write(&slices(3), &sources, &values).unwrap();
    let map = read(&bytes);
    assert_eq!(map.layout, Some(FrameLayout::Planes));
    assert_eq!(map.warnings, Vec::<String>::new());
    assert_eq!(map.references.len(), 3);
    assert_eq!(map.maps.len(), 1);
    let own = &map.maps[0];
    assert_eq!(
        (own.name.as_deref(), own.label.as_deref()),
        (Some("Fat fraction"), Some("Fat fraction"))
    );
    assert_eq!(own.unit.as_ref().unwrap()["codeValue"], "%");
    // Of its values, without a word about them; and a wider one as it is given.
    let mut spec = slices(3);
    spec["maps"][0]["range"] = json!([-20, 100]);
    let wide = read(&write(&spec, &sources, &values).unwrap());
    assert_eq!(wide.maps[0].range, Some([-20.0, 100.0]));
    let [low, high] = own.range.unwrap();
    assert!((low - 0.1).abs() < 1e-5 && (high - 25.1).abs() < 1e-5);
    let decoded = map.read_frame(&mut Cursor::new(&bytes), 0, 1).unwrap();
    assert_eq!(decoded[0], 10.1f32);
    assert!(decoded[2].is_nan() && decoded[3].is_nan());

    let object = object(&bytes);
    let text = |tag| text_of(&object, tag);
    assert_eq!(text(tags::PATIENT_NAME).as_deref(), Some("SYNTHETIC^MAP"));
    assert_eq!(text(tags::FRAME_OF_REFERENCE_UID).as_deref(), Some("1.2.8"));
    assert_eq!(text(tags::CONTENT_LABEL).as_deref(), Some("PARAMETRIC_MAP"));
    // One map: what it is stands once, for all frames.
    let shared = &items_of(&object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE)[0];
    assert_eq!(
        items_of(shared, tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE).len(),
        1
    );
    let frame = &items_of(&object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)[2];
    assert!(items_of(frame, tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE).is_empty());
    let source = &items_of(
        &items_of(frame, tags::DERIVATION_IMAGE_SEQUENCE)[0],
        tags::SOURCE_IMAGE_SEQUENCE,
    )[0];
    assert_eq!(
        text_of(source, tags::REFERENCED_SOP_INSTANCE_UID).as_deref(),
        Some("1.2.9.2")
    );
    assert_eq!(
        text_of(source, tags::SPATIAL_LOCATIONS_PRESERVED).as_deref(),
        Some("YES")
    );
}

#[test]
fn maps_of_one_quantity_are_told_apart() {
    let mut spec = slices(1);
    let t1 =
        json!({ "codeValue": "113063", "codingSchemeDesignator": "DCM", "codeMeaning": "T1 Map" });
    let one = |time: &str, frame: u32| json!({ "label": "T1", "quantity": t1, "frames": [frame], "distinction": [{ "name": "Time", "value": time }] });
    spec["maps"] = json!([one("1", 0), one("2", 1), one("2", 2)]);
    spec["frames"] = json!({ "plane": [0, 0, 0] });
    let values: Vec<Vec<f64>> = (0..3).map(|m| vec![f64::from(m); 6]).collect();
    let bytes = write(&spec, &headers(1), &values).unwrap();
    let map = read(&bytes);
    let said: Vec<_> = map
        .maps
        .iter()
        .map(|m| {
            (
                m.name.as_deref().unwrap(),
                m.label.as_deref().unwrap(),
                m.frames.clone(),
            )
        })
        .collect();
    assert_eq!(
        said,
        [
            ("T1 Map", "T1", vec![0]),
            ("T1 Map", "Time 2", vec![1]),
            ("T1 Map", "Time 2 2", vec![2])
        ]
    );
    assert!(map.maps.iter().all(|m| m.distinction.is_empty()));
    assert_eq!(map.warnings, Vec::<String>::new());
    for (at, m) in map.maps.iter().enumerate() {
        let frame = m.frames[0] as usize;
        assert_eq!(
            map.read_frame(&mut Cursor::new(&bytes), at, frame).unwrap(),
            [at as f32; 6]
        );
        // One value everywhere, and still a window.
        let at = at as f64;
        assert_eq!(m.range, Some([at - 0.5, at + 0.5]));
        // Nothing was said of the unit.
        assert_eq!(m.unit.as_ref().unwrap()["codeMeaning"], "no units");
    }
}

#[test]
fn tiles_of_a_slide_lie_where_they_are_said_to() {
    let slide = source_header_from_json(&json!({
        "SOPClassUID": "1.2.840.10008.5.1.4.1.1.77.1.6", "SOPInstanceUID": "1.2.9.1", "SeriesInstanceUID": "1.2.9",
        "StudyInstanceUID": "1.2", "FrameOfReferenceUID": "1.2.8", "ContainerIdentifier": "GLASS",
    }))
    .unwrap();
    let mut spec = slices(1);
    for (key, value) in [
        ("layout", json!("slide")),
        ("rows", json!(2)),
        ("columns", json!(3)),
        ("planes", json!([{ "zOffset": 0 }])),
        ("pixelSpacing", json!([0.01, 0.02])),
        (
            "totalPixelMatrix",
            json!({ "columns": 5, "rows": 4, "origin": [12.0, 40.0], "orientation": [0.0, -1.0, 0.0, -1.0, 0.0, 0.0] }),
        ),
        (
            "frames",
            json!({ "plane": [0, 0], "column": [0, 3], "row": [2, 0] }),
        ),
    ] {
        spec[key] = value;
    }
    let bytes = write(&spec, &[slide], &[vec![1.0; 6], vec![2.0; 6]]).unwrap();
    let map = read(&bytes);
    assert_eq!(map.layout, Some(FrameLayout::Slide));
    assert_eq!(map.warnings, Vec::<String>::new());
    let told = map.to_json();
    assert_eq!(told["frames"]["column"], json!([0, 3]));
    assert_eq!(told["frames"]["row"], json!([2, 0]));
    assert_eq!(told["totalPixelMatrix"], spec["totalPixelMatrix"].clone());
    assert_eq!(
        text_of(&object(&bytes), tags::CONTAINER_IDENTIFIER).as_deref(),
        Some("GLASS")
    );
}

#[test]
fn what_cannot_be_written_is_refused_with_its_reason() {
    let sources = headers(2);
    let values = vec![vec![1.0; 6]; 2];
    let with = |change: &dyn Fn(&mut Json)| {
        let mut spec = slices(2);
        change(&mut spec);
        refused(&spec, &sources, &values)
    };
    for (change, reason) in [
        (
            &(|s: &mut Json| s["maps"] = json!([])) as &dyn Fn(&mut Json),
            "maps is missing or empty",
        ),
        (
            &|s| s["maps"] = json!([{ "frames": [0] }]),
            "frame 1 is of no map",
        ),
        (
            &|s| s["maps"] = json!([{ "frames": [0, 1] }, { "frames": [1] }]),
            "which is there twice",
        ),
        (
            &|s| s["maps"] = json!([{ "frames": [0, 1] }, { "frames": [] }]),
            "maps[1].frames is empty",
        ),
        (
            &|s| s["maps"] = json!([{ "frames": [0, 2] }]),
            "has 2, which is no frame",
        ),
        (
            &|s| s["maps"] = json!([{}, {}]),
            "maps[0].frames is missing",
        ),
        (
            &|s| s["maps"][0]["range"] = json!([3, 3]),
            "maps[0].range must be a lower and a higher number",
        ),
        (
            &|s| s["maps"][0]["label"] = json!("longer than sixteen"),
            "maps[0].label must be one line of at most 16",
        ),
        (&|s| s["stored"] = json!("half"), "must be float or double"),
        (
            &|s| s["contentQualification"] = json!("GOOD"),
            "must be PRODUCT, RESEARCH or SERVICE",
        ),
        (
            &|s| s["rows"] = json!(3),
            "it has 6 values, a frame takes 9",
        ),
    ] {
        let said = with(change);
        assert!(said.contains(reason), "{said:?} should say {reason:?}");
    }
    let said = refused(&slices(2), &sources, &[vec![1e300; 6], vec![1.0; 6]]);
    assert!(said.contains("doesn't fit in 32 bits"), "{said}");
    let mut spec = slices(2);
    spec["stored"] = json!("double");
    let bytes = write(&spec, &sources, &[vec![1e300; 6], vec![1.0; 6]]).unwrap();
    assert_eq!(again(&bytes).1[0][0], 1e300);
}

#[test]
fn many_maps_of_one_name_get_a_label_each() {
    let mut spec = slices(1);
    let count = 3000;
    spec["maps"] = (0..count)
        .map(|at| json!({ "name": "Map", "frames": [at] }))
        .collect();
    spec["frames"]["plane"] = json!(vec![0; count]);
    let begun = std::time::Instant::now();
    let bytes = write(&spec, &headers(1), &vec![vec![1.0; 6]; count]).unwrap();
    assert!(begun.elapsed().as_secs() < 60);
    let labels: std::collections::HashSet<_> =
        read(&bytes).maps.into_iter().map(|m| m.label).collect();
    assert_eq!(labels.len(), count);
    assert!(labels.contains(&Some("Map 3000".to_owned())));
}

#[test]
fn a_window_can_be_said_of_any_values() {
    for (low, high) in [
        (1e300, 1e300),
        (-1e300, -1e300),
        (f64::MIN, f64::MAX),
        (-1e308, 7.976931348623155e307),
        (f64::MAX, f64::MAX),
        (1e300, 1e300 * (1.0 + f64::EPSILON)),
        (0.0, 1e-30),
        (5.0, 5.0),
    ] {
        let mut spec = slices(1);
        spec["stored"] = json!("double");
        let values = vec![low, high, high, high, high, high];
        let bytes = write(&spec, &headers(1), std::slice::from_ref(&values)).unwrap();
        let [from, to] = read(&bytes).maps[0].range.unwrap_or_default();
        assert!(from < to, "{low:e} to {high:e}: {from:e} to {to:e}");
        assert_eq!(again(&bytes).1[0], values);
    }
}

#[test]
fn a_header_that_says_too_much_is_no_harm() {
    let mut sources = headers(2);
    for source in &mut sources {
        put_str(source, tags::NUMBER_OF_FRAMES, VR::IS, "1000000000");
    }
    // Its steps are of no use, but its first frame is there.
    assert!(write(&slices(2), &sources, &vec![vec![1.0; 6]; 2]).is_ok());

    let slide = |columns: u32, at: u32| {
        let mut spec = slices(1);
        spec["layout"] = json!("slide");
        spec["references"] = json!([]);
        spec["planes"] = json!([{}]);
        spec["frameOfReferenceUid"] = json!("1.2.8");
        spec["totalPixelMatrix"] = json!({ "columns": columns, "rows": 4, "origin": [12.0, 40.0], "orientation": [0.0, -1.0, 0.0, -1.0, 0.0, 0.0] });
        spec["frames"] = json!({ "plane": [0], "column": [at], "row": [0] });
        write(&spec, &headers(1), &[vec![1.0; 6]])
    };
    // No image is named, so none is taken for the slide.
    assert_eq!(read(&slide(9, 3).unwrap()).references.len(), 0);
    let error = slide(2147483649, 2147483647).unwrap_err().to_string();
    assert!(error.contains("outside the slide"), "{error}");
    assert!(slide(2147483649, 2147483646).is_ok());
}

#[test]
fn a_value_that_32_bits_cannot_hold_is_not_read_as_infinity() {
    let mut spec = slices(1);
    spec["stored"] = json!("double");
    let values = vec![1.0, -1e300, 3.0, f64::NAN, 5.0, 6.0];
    let bytes = write(&spec, &headers(1), std::slice::from_ref(&values)).unwrap();
    let map = read(&bytes);
    let file = || Cursor::new(&bytes);
    for error in [
        map.read_frame(&mut file(), 0, 0).unwrap_err(),
        map.read_frames(&mut file(), 0, &[0]).unwrap_err(),
        map.read_volume(&mut file(), 0).unwrap_err(),
    ] {
        assert!(error.to_string().contains("-1e300 doesn't fit"), "{error}");
    }
    let (offset, length) = map.frame_range(0).unwrap().unwrap();
    let part = &bytes[offset as usize..][..length as usize];
    assert!(same(&map.decode_frame_f64(0, 0, part).unwrap(), &values));
    assert_eq!(map.decode_frame(0, 0, part).unwrap()[1], f32::NEG_INFINITY);
}

/// NaN stands for no value; infinity is one that the map can't say.
#[test]
fn infinity_is_refused() {
    for stored in ["float", "double"] {
        let mut spec = slices(1);
        spec["stored"] = json!(stored);
        for value in [f64::INFINITY, f64::NEG_INFINITY] {
            let mut values = vec![1.0; 6];
            values[4] = value;
            let error = refused(&spec, &headers(1), &[values]);
            assert!(error.contains("decodeFrameF64"), "{error}");
            assert!(error.contains("NaN"), "{error}");
        }
    }
}

#[test]
fn attributes_cannot_name_other_images() {
    for tag in ["00081115", "00081200"] {
        let mut spec = slices(1);
        spec["attributes"] = json!({ tag: { "vr": "SQ", "Value": [{}] } });
        let error = refused(&spec, &headers(1), &[vec![1.0; 6]]);
        assert!(error.contains("it is made here"), "{error}");
    }
}
