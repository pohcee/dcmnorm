//! Slide annotations (Microscopy Bulk Simple Annotations): reading, writing, and what a shape must be.

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::InMemDicomObject;
use serde_json::{json, Value as Json};

use super::segmentation::{build_annotations, read_annotations, SlideAnnotations};
use super::spatial_registration::{items_of, text_of};
use super::{read_dicom_bytes, source_header_from_json, write_dicom_bytes, ObjectBuildEnv};

fn level() -> Vec<InMemDicomObject> {
    vec![source_header_from_json(&json!({
        "SOPClassUID": "1.2.840.10008.5.1.4.1.1.77.1.6", "SOPInstanceUID": "1.2.3.1",
        "StudyInstanceUID": "1.2.1", "SeriesInstanceUID": "1.2.2", "PatientID": "P1",
        "FrameOfReferenceUID": "1.2.9", "NumberOfFrames": "12", "ContainerIdentifier": "S-1",
        "TotalPixelMatrixColumns": 1000, "TotalPixelMatrixRows": 700,
    }))
    .unwrap()]
}

fn write(spec: &Json, points: &[f64], offsets: &[u32]) -> Result<Vec<u8>, String> {
    write_on(&level(), spec, points, offsets)
}

fn write_on(
    sources: &[InMemDicomObject],
    spec: &Json,
    points: &[f64],
    offsets: &[u32],
) -> Result<Vec<u8>, String> {
    let env = ObjectBuildEnv {
        date: "20261224".to_owned(),
        time: "083000".to_owned(),
        new_uid: None,
    };
    let mut object =
        build_annotations(spec, sources, &env, points, offsets).map_err(|e| e.to_string())?;
    Ok(write_dicom_bytes(&mut object).unwrap())
}

fn read(bytes: &[u8]) -> SlideAnnotations {
    read_annotations(&read_dicom_bytes(bytes).unwrap()).unwrap()
}

fn spec(groups: Json) -> Json {
    json!({ "sopInstanceUid": "1.2.3.4.5", "seriesInstanceUid": "1.2.3.4.6", "groups": groups })
}

/// Offsets of shapes that have so many points each.
fn offsets(counts: &[u32]) -> Vec<u32> {
    let mut offsets = vec![0];
    for count in counts {
        offsets.push(offsets[offsets.len() - 1] + count);
    }
    offsets
}

/// A group of each type, one of them in double precision.
fn all_types() -> (Json, Vec<f64>, Vec<u32>) {
    let code = |value: &str, meaning: &str| json!({ "codeValue": value, "codingSchemeDesignator": "SCT", "codeMeaning": meaning });
    let spec = spec(json!([
        { "label": "Nuclei", "graphicType": "POLYGON", "shapes": 2, "color": "#20c040", "uid": "1.2.50",
          "category": code("91723000", "Anatomical Structure"), "type": code("84640000", "Nucleus"),
          "algorithmType": "AUTOMATIC", "algorithmName": "Stars", "algorithmVersion": "3", "description": "all of them",
          "measurements": [
            { "type": code("42798000", "Area"), "unit": { "codeValue": "um2", "codingSchemeDesignator": "UCUM", "codeMeaning": "square micrometer" },
              "values": [12.5, null] },
            { "type": code("42798000", "Area"), "unit": { "codeValue": "um2", "codingSchemeDesignator": "UCUM", "codeMeaning": "square micrometer" },
              "values": [3.0], "shapes": [1] }] },
        { "label": "Marks", "graphicType": "POINT", "shapes": 3, "opticalPaths": ["1", "2"] },
        { "label": "Edge", "graphicType": "POLYLINE", "shapes": 2 },
        { "label": "Glands", "graphicType": "ELLIPSE", "shapes": 1, "coordinates": "double", "laterality": "L" },
        { "label": "Fields", "graphicType": "RECTANGLE", "shapes": 1 },
    ]));
    let points = vec![
        10.0, 10.0, 20.5, 10.25, 15.0, 22.0, // clockwise on the screen
        30.0, 30.0, 40.0, 30.0, 40.0, 40.0, 35.0, 33.0, //
        1.0, 2.0, 999.5, 699.75, 0.0, 0.0, //
        5.0, 5.0, 6.0, 7.0, 5.0, 5.0, 9.0, 9.0, 8.0, 1.0, // the second one with a corner
        100.1, 50.0, 140.1, 50.0, 120.1, 40.0, 120.1, 60.0, //
        200.0, 200.0, 260.0, 200.0, 260.0, 230.0, 200.0, 230.0,
    ];
    (spec, points, offsets(&[3, 4, 1, 1, 1, 2, 3, 4, 4]))
}

#[test]
fn a_group_of_each_type_comes_back() {
    let (spec, points, offsets) = all_types();
    let bytes = write(&spec, &points, &offsets).unwrap();
    let found = read(&bytes);
    let description = &found.description;
    assert_eq!(description["warnings"], json!([]));
    assert_eq!(found.points, points);
    assert_eq!(found.offsets, offsets);
    assert_eq!(description["pixelOrigin"], "VOLUME");
    assert_eq!(description["dimensions"], 2);
    assert_eq!(description["references"][0]["seriesInstanceUid"], "1.2.2");
    let groups = description["groups"].as_array().unwrap();
    for (group, given) in groups.iter().zip(spec["groups"].as_array().unwrap()) {
        for (key, value) in given.as_object().unwrap() {
            if key != "measurements" {
                assert_eq!(&group[key], value, "{key}");
            }
        }
    }
    assert_eq!(groups[0]["measurements"][0]["values"], json!([12.5, null]));
    assert_eq!(groups[0]["measurements"][0]["shapes"], Json::Null);
    assert_eq!(groups[0]["measurements"][1]["shapes"], json!([1]));
    let first: Vec<_> = groups
        .iter()
        .map(|group| group["firstShape"].as_u64().unwrap())
        .collect();
    assert_eq!(first, [0, 2, 5, 7, 8]);
    // 100.1 is no 32-bit number, but only the group that was asked for has 64 bits.
    let precision: Vec<_> = groups
        .iter()
        .map(|group| group["coordinates"].as_str().unwrap())
        .collect();
    assert_eq!(precision, ["float", "float", "float", "double", "float"]);

    let object = read_dicom_bytes(&bytes).unwrap();
    assert_eq!(text_of(&object, tags::MODALITY).unwrap(), "ANN");
    assert!(object.get(tags::FRAME_OF_REFERENCE_UID).is_none());
    assert_eq!(text_of(&object, tags::CONTAINER_IDENTIFIER).unwrap(), "S-1");
    let group = &items_of(&object, tags::ANNOTATION_GROUP_SEQUENCE)[0];
    // The number of the first number of each shape, from 1.
    assert_eq!(
        text_of(group, tags::LONG_PRIMITIVE_POINT_INDEX_LIST).unwrap(),
        "1\\7"
    );

    let again = write(description, &found.points, &found.offsets).unwrap();
    assert_eq!(read(&again).description, *description);
    assert_eq!(read(&again).points, points);
}

fn one(kind: &str, points: &[f64]) -> Result<Vec<f64>, String> {
    let spec = spec(json!([{ "label": "A", "graphicType": kind, "shapes": 1 }]));
    let bytes = write(&spec, points, &[0, points.len() as u32 / 2])?;
    Ok(read(&bytes).points)
}

/// What highdicom wrote, against what it reads itself.
#[test]
fn files_of_another_program_are_read() {
    let folder = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test/files/ann");
    let file = |name: &str| std::fs::read(folder.join(name)).unwrap();
    let expected: Json = serde_json::from_slice(&file("expected.json")).unwrap();
    for name in ["flat.dcm", "space.dcm"] {
        let found = read(&file(name));
        assert_eq!(json!(found.points), expected[name]["points"], "{name}");
        assert_eq!(json!(found.offsets), expected[name]["offsets"], "{name}");
        assert_eq!(found.description["warnings"], json!([]));
        // What was read can be written, and says the same.
        let again =
            read(&write_on(&[], &found.description, &found.points, &found.offsets).unwrap());
        assert_eq!(again.description["groups"], found.description["groups"]);
        assert_eq!(again.points, found.points);
    }
    let groups = &read(&file("flat.dcm")).description["groups"];
    assert_eq!(groups[0]["algorithmName"], "Stars");
    assert_eq!(groups[0]["color"], "#ff0000");
    assert_eq!(groups[0]["description"], "found by a program");
    // It leaves out the shape without a measure.
    let area = &groups[0]["measurements"][0];
    assert_eq!(area["values"], json!([12.5, 40.0]));
    assert_eq!(area["shapes"], json!([0, 2]));
    assert_eq!(groups[2]["coordinates"], "double");
    let groups = &read(&file("space.dcm")).description["groups"];
    assert_eq!(groups[0]["zPlanes"], json!([0.25]));
    assert_eq!(groups[1]["zPlanes"], Json::Null);
}

#[test]
fn shapes_are_put_as_the_standard_wants_them() {
    let polygon = |points: &[f64]| one("POLYGON", points).unwrap();
    // The other way round, and closed twice.
    assert_eq!(
        polygon(&[0.0, 0.0, 0.0, 5.0, 0.0, 5.0, 5.0, 5.0, 0.0, 0.0]),
        [0.0, 0.0, 5.0, 5.0, 0.0, 5.0]
    );
    // Top left first, then clockwise.
    let square = [1.0, 1.0, 4.0, 1.0, 4.0, 3.0, 1.0, 3.0];
    for turned in 0..4 {
        for reversed in [false, true] {
            let mut corners: Vec<[f64; 2]> = square.chunks(2).map(|p| [p[0], p[1]]).collect();
            corners.rotate_left(turned);
            if reversed {
                corners.reverse();
            }
            assert_eq!(one("RECTANGLE", &corners.concat()).unwrap(), square);
        }
    }
    // The long axis first.
    assert_eq!(
        one("ELLIPSE", &[5.0, 4.0, 5.0, 6.0, 0.0, 5.0, 10.0, 5.0]).unwrap(),
        [0.0, 5.0, 10.0, 5.0, 5.0, 4.0, 5.0, 6.0]
    );
    // Two parts that meet in a point, by a corner and by a side's middle.
    polygon(&[
        0.0, 0.0, 2.0, 0.0, 2.0, 2.0, 4.0, 2.0, 4.0, 4.0, 2.0, 4.0, 2.0, 2.0, 0.0, 2.0,
    ]);
    polygon(&[0.0, 0.0, 6.0, 0.0, 6.0, 6.0, 3.0, 0.0, 0.0, 6.0]);
}

#[test]
fn shapes_that_the_standard_forbids_are_refused() {
    for (kind, points, why) in [
        // A bow tie; the same with its crossing in a corner of both halves.
        (
            "POLYGON",
            vec![0.0, 0.0, 4.0, 4.0, 4.0, 0.0, 0.0, 4.0],
            "cross",
        ),
        (
            "POLYGON",
            vec![0.0, 0.0, 2.0, 2.0, 4.0, 4.0, 4.0, 0.0, 2.0, 2.0, 0.0, 4.0],
            "cross",
        ),
        // Through a side at a corner of the other line.
        (
            "POLYGON",
            vec![0.0, 0.0, 8.0, 0.0, 8.0, 4.0, 4.0, -2.0, 6.0, 0.0, 2.0, 6.0],
            "cross",
        ),
        // A hole with its channel.
        (
            "POLYGON",
            vec![
                0.0, 0.0, 9.0, 0.0, 9.0, 9.0, 0.0, 9.0, 0.0, 5.0, 3.0, 5.0, 3.0, 6.0, 6.0, 6.0,
                6.0, 3.0, 3.0, 3.0, 3.0, 5.0, 0.0, 5.0,
            ],
            "channel",
        ),
        // There and back.
        ("POLYGON", vec![0.0, 0.0, 5.0, 0.0, 2.0, 0.0], "channel"),
        (
            "POLYGON",
            vec![0.0, 0.0, 5.0, 5.0, 0.0, 0.0],
            "aren't a POLYGON",
        ),
        ("POLYLINE", vec![0.0, 0.0], "aren't a POLYLINE"),
        ("POINT", vec![0.0, 0.0, 1.0, 1.0], "aren't a POINT"),
        (
            "ELLIPSE",
            vec![0.0, 0.0, 9.0, 0.0, 4.0, 1.0, 9.0, 3.0],
            "long axis",
        ),
        (
            "RECTANGLE",
            vec![0.0, 0.0, 9.0, 0.0, 12.0, 5.0, 3.0, 5.0],
            "corners",
        ),
        ("CIRCLE", vec![0.0, 0.0], "one of POINT"),
    ] {
        let error = one(kind, &points).unwrap_err();
        assert!(error.contains(why), "{points:?}: {error}");
    }
}

/// Every pair of lines looked at, with whole numbers.
fn slow_proper_crossing(points: &[[i64; 2]]) -> bool {
    let count = points.len();
    let side = |a: [i64; 2], b: [i64; 2], p: [i64; 2]| {
        ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])).signum()
    };
    (0..count).any(|i| {
        let (a, b) = (points[i], points[(i + 1) % count]);
        (i + 1..count).any(|k| {
            let (c, d) = (points[k], points[(k + 1) % count]);
            side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0
        })
    })
}

#[test]
fn crossings_are_found_wherever_they_are() {
    let mut random = 12_345u32;
    let mut next = |below: u32| {
        random = random.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        (random >> 16) % below
    };
    let (mut crossing, mut clean) = (0, 0);
    for round in 0..3000 {
        // A star around a point has no crossing; one point moved may make some.
        let count = 3 + next(30) as usize;
        let mut points: Vec<[i64; 2]> = (0..count)
            .map(|i| {
                let angle = i as f64 / count as f64 * std::f64::consts::TAU;
                let far = 4000.0 + f64::from(next(5000));
                [
                    (10_000.0 + far * angle.cos()) as i64,
                    (10_000.0 + far * angle.sin()) as i64,
                ]
            })
            .collect();
        if round % 2 == 1 {
            points[next(count as u32) as usize] =
                [i64::from(next(20_000)), i64::from(next(20_000))];
        }
        let flat: Vec<f64> = points.iter().flatten().map(|&v| v as f64).collect();
        let refused = one("POLYGON", &flat).is_err();
        assert_eq!(refused, slow_proper_crossing(&points), "{points:?}");
        crossing += usize::from(refused);
        clean += usize::from(!refused);
    }
    assert!(crossing > 300 && clean > 1500, "{crossing} {clean}");
}

#[test]
fn millimetres_say_a_common_height_once() {
    let mut spec = spec(json!([
        { "label": "Flat", "graphicType": "POLYGON", "shapes": 1, "allZPlanes": true },
        { "label": "Tilted", "graphicType": "POLYGON", "shapes": 1 },
        { "label": "Points", "graphicType": "POINT", "shapes": 2, "zPlanes": [0.5, 0.75] },
    ]));
    spec["dimensions"] = json!(3);
    let points = [
        0.0, 0.0, 0.25, 0.0, 5.0, 0.25, 5.0, 5.0, 0.25, // clockwise from above
        0.0, 0.0, 0.0, 0.0, 5.0, 1.0, 5.0, 5.0, 2.0, 0.0, 0.0, 0.0, //
        1.0, 2.0, 0.5, 3.0, 4.0, 0.5,
    ];
    let bytes = write(&spec, &points, &[0, 3, 7, 8, 9]).unwrap();
    let found = read(&bytes);
    assert_eq!(found.description["warnings"], json!([]));
    // The tilted one doesn't end with its first point again.
    assert_eq!(found.offsets, [0, 3, 6, 7, 8]);
    assert_eq!(found.points[..18], points[..18]);
    assert_eq!(found.points[18..], points[21..]);
    assert_eq!(found.description["frameOfReferenceUid"], "1.2.9");
    let groups = &found.description["groups"];
    assert_eq!(groups[0]["zPlanes"], json!([0.25]));
    assert_eq!(groups[0]["allZPlanes"], true);
    assert_eq!(groups[1]["zPlanes"], Json::Null);
    assert_eq!(groups[2]["zPlanes"], json!([0.5, 0.75]));
    let object = read_dicom_bytes(&bytes).unwrap();
    let flat = &items_of(&object, tags::ANNOTATION_GROUP_SEQUENCE)[0];
    let stored = text_of(flat, tags::POINT_COORDINATES_DATA).unwrap();
    assert_eq!(stored.split('\\').count(), 6);
    assert_eq!(
        read(&write(&found.description, &found.points, &found.offsets).unwrap()).points,
        found.points
    );
}

#[test]
fn wrong_descriptions_are_refused() {
    let (spec, points, offsets) = all_types();
    for (path, value, why) in [
        ("/groups", json!([]), "groups is missing"),
        ("/groups/0/label", Json::Null, "groups[0].label is missing"),
        ("/groups/0/shapes", json!(3), "aren't a POLYGON"),
        ("/groups/4/shapes", json!(2), "more shapes than the 9"),
        ("/groups/4/shapes", json!(0), "without a shape"),
        ("/groups/0/algorithmName", Json::Null, "algorithm"),
        ("/groups/0/measurements/0/values", json!([1]), "2 numbers"),
        (
            "/groups/0/measurements/1/shapes",
            json!([2]),
            "shapes of the group",
        ),
        ("/groups/1/opticalPaths", json!([]), "optical paths"),
        ("/groups/3/coordinates", json!("half"), "float or double"),
    ] {
        let mut spec = spec.clone();
        *spec.pointer_mut(path).unwrap() = value;
        let error = write(&spec, &points, &offsets).unwrap_err();
        assert!(error.contains(why), "{path}: {error}");
    }
    let mut short = spec.clone();
    short["groups"].as_array_mut().unwrap().pop();
    let error = write(&short, &points, &offsets).unwrap_err();
    assert!(error.contains("8 of the 9 shapes"), "{error}");
    let error = write(&spec, &points, &offsets[1..]).unwrap_err();
    assert!(error.contains("offsets"), "{error}");
    let mut two = spec.clone();
    two["references"] =
        json!([{ "sopInstanceUid": "1.2.3.1" }, { "sopInstanceUid": "1.7", "sopClassUid": "1.8" }]);
    let error = write(&two, &points, &offsets).unwrap_err();
    assert!(error.contains("one image"), "{error}");
}

#[test]
fn a_damaged_group_leaves_the_others() {
    let (spec, points, offsets) = all_types();
    let mut object = read_dicom_bytes(write(&spec, &points, &offsets).unwrap()).unwrap();
    let mut element = object
        .element(tags::ANNOTATION_GROUP_SEQUENCE)
        .unwrap()
        .clone();
    let groups = element.items_mut().unwrap();
    // An index that counts points, one that falls, and no points at all.
    for (group, index) in [(0, vec![1u32, 4]), (2, vec![5, 1])] {
        groups[group].put(DataElement::new(
            tags::LONG_PRIMITIVE_POINT_INDEX_LIST,
            VR::OL,
            PrimitiveValue::U32(index.into()),
        ));
    }
    groups[1].remove_element(tags::POINT_COORDINATES_DATA);
    object.put(element);
    let found = read_annotations(&object).unwrap();
    let groups = found.description["groups"].as_array().unwrap();
    let shapes: Vec<_> = groups
        .iter()
        .map(|group| group["shapes"].as_u64().unwrap())
        .collect();
    assert_eq!(shapes, [2, 0, 0, 1, 1]);
    assert_eq!(found.offsets, [0, 3, 7, 11, 15]);
    let warnings = found.description["warnings"].to_string();
    for why in [
        "counts points",
        "group 2: it has no points",
        "group 3: where its shapes begin",
    ] {
        assert!(warnings.contains(why), "{warnings}");
    }
}

/// The smallest number there is, less one, is no number any more.
#[test]
fn an_impossible_frame_number_is_the_first_frame() {
    let (spec, points, offsets) = all_types();
    let mut object = read_dicom_bytes(write(&spec, &points, &offsets).unwrap()).unwrap();
    let mut element = object
        .element(tags::REFERENCED_IMAGE_SEQUENCE)
        .unwrap()
        .clone();
    element.items_mut().unwrap()[0].put(DataElement::new(
        tags::REFERENCED_FRAME_NUMBER,
        VR::IS,
        PrimitiveValue::from(i64::MIN.to_string()),
    ));
    object.put(element);
    assert_eq!(read_annotations(&object).unwrap().description["frame"], 0);
}
