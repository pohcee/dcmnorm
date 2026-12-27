//! Surface segmentations: reading, writing, what closes, and the surfaces of a mask.

use std::io::Cursor;

use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use serde_json::{json, Value as Json};

use super::segmentation::{
    build_segmentation, build_surface_segmentation, read_segmentation, read_surface_segmentation,
    surface_segmentation_from_segmentation, SurfaceSegmentation,
};
use super::spatial_registration::{items_of, put_sequence, text_of};
use super::{read_dicom_bytes, source_header_from_json, write_dicom_bytes, ObjectBuildEnv};

fn env() -> ObjectBuildEnv<'static> {
    ObjectBuildEnv {
        date: "20261224".to_owned(),
        time: "083000".to_owned(),
        new_uid: None,
    }
}

/// `slices` slices of a CT that lies oblique, 1.5 mm apart, whose pixels are 0.8 by 0.9 mm.
fn ct(slices: usize) -> Vec<InMemDicomObject> {
    (0..slices)
        .map(|i| {
            let far = 1.5 * i as f64;
            source_header_from_json(&json!({
                "SOPClassUID": "1.2.840.10008.5.1.4.1.1.2", "SOPInstanceUID": format!("1.2.3.{}", i + 1),
                "StudyInstanceUID": "1.2.1", "SeriesInstanceUID": "1.2.2", "PatientID": "P1",
                "FrameOfReferenceUID": "1.2.9", "Rows": 49, "Columns": 51, "PixelSpacing": [0.9, 0.8],
                "ImagePositionPatient": [-10.0, 20.0 - 0.6 * far, 100.0 + 0.8 * far],
                "ImageOrientationPatient": [1, 0, 0, 0, 0.8, 0.6], "SliceThickness": 1.5,
            }))
            .unwrap()
        })
        .collect()
}

fn write(spec: &Json, points: &[f32], triangles: &[u32]) -> Result<Vec<u8>, String> {
    let mut object = build_surface_segmentation(spec, &ct(2), &env(), points, triangles)
        .map_err(|error| error.to_string())?;
    Ok(write_dicom_bytes(&mut object).unwrap())
}

fn read(bytes: &[u8]) -> SurfaceSegmentation {
    read_surface_segmentation(&read_dicom_bytes(bytes).unwrap()).unwrap()
}

/// A tetrahedron of 1 cm³ with its fronts outwards.
fn body() -> (Vec<f32>, Vec<u32>) {
    let side = 6000f32.cbrt();
    (
        vec![0., 0., 0., side, 0., 0., 0., side, 0., 0., 0., side],
        vec![0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3],
    )
}

fn spec() -> Json {
    json!({
        "sopInstanceUid": "1.2.3.4.5", "seriesInstanceUid": "1.2.3.4.6",
        "segments": [{ "number": 4, "label": "Liver", "color": "#20c040" }],
        "surfaces": [{ "segment": 4, "points": 4, "triangles": 4 }],
    })
}

#[test]
fn surfaces_come_back() {
    let (own, faces) = body();
    let mut spec = spec();
    spec["segments"] = json!([
        { "number": 4, "label": "Liver", "color": "#20c040", "algorithmType": "MANUAL", "laterality": "R" },
        { "number": 9, "label": "Marks" },
    ]);
    spec["surfaces"] = json!([
        { "segment": 4, "points": 4, "triangles": 4, "opacity": 0.5, "presentation": "WIREFRAME",
          "comments": "left part", "processing": "smoothed", "algorithmName": "Cubes", "algorithmVersion": "2", "sources": [1] },
        { "segment": 9, "points": 4, "triangles": 0 },
        { "segment": 4, "points": 4, "triangles": 3, "color": "#ff8000" },
    ]);
    let points = [own.clone(), own.clone(), own].concat();
    // The first one is inside out; the last is open.
    let mut triangles: Vec<u32> = faces.chunks(3).flat_map(|t| [t[0], t[2], t[1]]).collect();
    triangles.extend(faces[..9].iter().map(|at| at + 8));
    let bytes = write(&spec, &points, &triangles).unwrap();
    let found = read(&bytes);
    let description = &found.description;
    assert_eq!(description["warnings"], json!([]));
    assert_eq!(found.points, points);
    assert_eq!(found.triangles[..12], faces);
    assert_eq!(found.triangles[12..], triangles[12..]);
    assert_eq!(description["frameOfReferenceUid"], "1.2.9");
    assert_eq!(description["segments"][0]["surfaces"], json!([1, 3]));
    assert_eq!(description["segments"][0]["laterality"], "R");
    assert_eq!(description["segments"][1]["surfaces"], json!([2]));
    let surfaces = &description["surfaces"];
    for (key, value) in spec["surfaces"][0].as_object().unwrap() {
        if key != "sources" {
            assert_eq!(&surfaces[0][key], value, "{key}");
        }
    }
    let source_of = |at: usize| {
        let sources = surfaces[at]["sources"].as_array().unwrap();
        let of =
            |at: &Json| &description["references"][at.as_u64().unwrap() as usize]["sopInstanceUid"];
        sources.iter().map(of).collect::<Vec<_>>()
    };
    assert_eq!(source_of(0), ["1.2.3.2"]);
    assert_eq!(source_of(1), ["1.2.3.1", "1.2.3.2"]);
    assert_eq!(description["references"][0]["seriesInstanceUid"], "1.2.2");
    assert!((surfaces[0]["volume"].as_f64().unwrap() - 1.0).abs() < 1e-6);
    let of = |key: &str| [0, 1, 2].map(|at| surfaces[at][key].clone());
    assert_eq!(of("finiteVolume"), ["YES", "NO", "NO"]);
    assert_eq!(of("manifold"), ["YES", "NO", "NO"]);
    assert_eq!(of("presentation"), ["WIREFRAME", "POINTS", "SURFACE"]);
    assert_eq!(of("firstPoint"), [0, 4, 8]);
    assert_eq!(of("firstTriangle"), [0, 4, 4]);
    assert_eq!(surfaces[2]["color"], "#ff8000");
    assert_eq!(surfaces[2]["volume"], Json::Null);

    let object = read_dicom_bytes(&bytes).unwrap();
    assert_eq!(text_of(&object, tags::MODALITY).unwrap(), "SEG");
    let again = read(&write(description, &found.points, &found.triangles).unwrap());
    assert_eq!(again.description, *description);
    assert_eq!(
        (again.points, again.triangles),
        (found.points, found.triangles)
    );
}

fn changed(change: impl FnOnce(&mut InMemDicomObject)) -> SurfaceSegmentation {
    let (points, triangles) = body();
    let mut object = read_dicom_bytes(write(&spec(), &points, &triangles).unwrap()).unwrap();
    let mut surfaces = object.element(tags::SURFACE_SEQUENCE).unwrap().clone();
    change(&mut surfaces.items_mut().unwrap()[0]);
    object.put(surfaces);
    read_surface_segmentation(&object).unwrap()
}

fn list(tag: Tag, numbers: &[u32]) -> DataElement<InMemDicomObject> {
    let long = tag.element() >= 0x40;
    if long {
        return DataElement::new(tag, VR::OL, PrimitiveValue::U32(numbers.into()));
    }
    let numbers: Vec<u16> = numbers.iter().map(|&v| v as u16).collect();
    DataElement::new(tag, VR::OW, PrimitiveValue::U16(numbers.into()))
}

#[test]
fn every_way_to_say_a_triangle_is_read() {
    let of = |tag, number| {
        let mut item = InMemDicomObject::new_empty();
        item.put(list(tag, number));
        item
    };
    let long = tags::LONG_PRIMITIVE_POINT_INDEX_LIST;
    // The lists of 16-bit numbers are retired.
    let old = Tag(0x0066, 0x0029);
    let old_triangles = Tag(0x0066, 0x0023);
    let mesh = |elements: Vec<(Tag, Vec<InMemDicomObject>)>, extra: Option<(Tag, Vec<u32>)>| {
        changed(move |surface| {
            let mut mesh = InMemDicomObject::new_empty();
            for (tag, items) in elements {
                put_sequence(&mut mesh, tag, items);
            }
            if let Some((tag, numbers)) = extra {
                mesh.put(list(tag, &numbers));
            }
            put_sequence(surface, tags::SURFACE_MESH_PRIMITIVES_SEQUENCE, vec![mesh]);
        })
    };
    // The body as a strip that goes around it.
    let strip = [1, 3, 2, 4, 1, 3];
    for found in [
        mesh(
            vec![(tags::TRIANGLE_STRIP_SEQUENCE, vec![of(long, &strip)])],
            None,
        ),
        mesh(
            vec![(tags::TRIANGLE_STRIP_SEQUENCE, vec![of(old, &strip)])],
            None,
        ),
        // A fan around the first corner and a facet that closes it.
        mesh(
            vec![
                (
                    tags::TRIANGLE_FAN_SEQUENCE,
                    vec![of(long, &[1, 3, 2, 4, 3])],
                ),
                (tags::FACET_SEQUENCE, vec![of(old, &[2, 3, 4])]),
            ],
            None,
        ),
        mesh(
            vec![],
            Some((old_triangles, vec![1, 3, 2, 1, 2, 4, 1, 4, 3, 2, 3, 4])),
        ),
        mesh(
            vec![],
            Some((
                tags::LONG_TRIANGLE_POINT_INDEX_LIST,
                vec![1, 3, 2, 1, 2, 4, 1, 4, 3, 2, 3, 4],
            )),
        ),
    ] {
        assert_eq!(found.description["warnings"], json!([]));
        assert_eq!(found.triangles.len(), 12, "{:?}", found.triangles);
        let volume = &found.description["surfaces"][0]["volume"];
        assert!(
            (volume.as_f64().unwrap() - 1.0).abs() < 1e-6,
            "{:?}",
            found.triangles
        );
    }
    let found = mesh(
        vec![],
        Some((tags::LONG_TRIANGLE_POINT_INDEX_LIST, vec![1, 2, 5])),
    );
    assert!(found.triangles.is_empty() && found.points.is_empty());
    assert!(found.description["warnings"][0]
        .as_str()
        .unwrap()
        .contains("aren't there"));
    let found = changed(|surface| {
        surface.remove_element(tags::SURFACE_POINTS_SEQUENCE);
    });
    assert!(found.description["warnings"][0]
        .as_str()
        .unwrap()
        .contains("no points"));
}

#[test]
fn a_pinched_body_is_closed_but_no_manifold() {
    let (own, faces) = body();
    // Another one that shares the corner 0.
    let points = [own.clone(), own[3..].iter().map(|v| -v).collect()].concat();
    let other = faces.iter().map(|&at| if at == 0 { 0 } else { at + 3 });
    // A point through the origin is no mirror image: the other way round.
    let other: Vec<u32> = other
        .collect::<Vec<_>>()
        .chunks(3)
        .flat_map(|t| [t[0], t[2], t[1]])
        .collect();
    let mut spec = spec();
    spec["surfaces"][0]["points"] = json!(7);
    spec["surfaces"][0]["triangles"] = json!(8);
    let found = read(&write(&spec, &points, &[faces, other].concat()).unwrap());
    let surface = &found.description["surfaces"][0];
    assert_eq!(
        (&surface["finiteVolume"], &surface["manifold"]),
        (&json!("YES"), &json!("NO"))
    );
    assert!((surface["volume"].as_f64().unwrap() - 2.0).abs() < 1e-6);
}

#[test]
fn wrong_descriptions_are_refused() {
    let (points, triangles) = body();
    for (path, value, why) in [
        ("/segments", json!([]), "segments is missing"),
        ("/surfaces", json!([]), "surfaces is missing"),
        ("/surfaces/0/segment", json!(5), "isn't among the segments"),
        ("/surfaces/0/points", json!(5), "more than the 4 points"),
        ("/surfaces/0/points", json!(3), "a triangle has point 3"),
        ("/surfaces/0/triangles", json!(3), "3 of the 4 triangles"),
        ("/surfaces/0/triangles", Json::Null, "triangles is missing"),
        ("/segments/0/label", Json::Null, "label is missing"),
    ] {
        let mut spec = spec();
        *spec.pointer_mut(path).unwrap() = value;
        let error = write(&spec, &points, &triangles).unwrap_err();
        assert!(error.contains(why), "{path}: {error}");
    }
    let mut more = spec();
    more["segments"] = json!([{ "number": 4, "label": "A" }, { "number": 5, "label": "B" }]);
    let error = write(&more, &points, &triangles).unwrap_err();
    assert!(error.contains("segment 5 has no surface"), "{error}");
    for (key, value) in [("opacity", json!(1.5)), ("presentation", json!("GLASS"))] {
        let mut spec = spec();
        spec["surfaces"][0][key] = value;
        let error = write(&spec, &points, &triangles).unwrap_err();
        assert!(error.contains(key), "{error}");
    }
    assert!(write(&spec(), &points[1..], &triangles).is_err());
    assert!(write(&spec(), &points, &triangles[1..]).is_err());
}

/// Two balls that overlap by nothing, and a segment without a pixel.
#[test]
fn the_surface_of_a_ball_is_closed_with_its_volume() {
    let slices = 27;
    let ball = |middle: [f64; 3], radius: f64| {
        move |z: usize| -> Vec<u8> {
            (0..49 * 51)
                .map(|at| {
                    let place = [
                        (at % 51) as f64 * 0.8,
                        (at / 51) as f64 * 0.9,
                        z as f64 * 1.5,
                    ];
                    let far: f64 = (0..3).map(|i| (place[i] - middle[i]).powi(2)).sum();
                    u8::from(far <= radius * radius)
                })
                .collect()
        }
    };
    let large = ball([16.0, 20.0, 18.0], 12.0);
    let small = ball([35.0, 30.0, 25.0], 4.0);
    let plane = |i: usize| {
        let far = 1.5 * i as f64;
        json!({ "position": [-10.0, 20.0 - 0.6 * far, 100.0 + 0.8 * far], "orientation": [1, 0, 0, 0, 0.8, 0.6] })
    };
    let spec = json!({
        "planes": (0..slices).map(plane).collect::<Vec<_>>(),
        "type": "binary", "sopInstanceUid": "1.2.3.4.5", "seriesInstanceUid": "1.2.3.4.6",
        "rows": 49, "columns": 51, "layout": "planes", "pixelSpacing": [0.9, 0.8],
        "segments": [{ "number": 1, "label": "Large", "color": "#ff8000" }, { "number": 2, "label": "Small" }, { "number": 3, "label": "None" }],
        "frames": {
            "segment": (0..2 * slices).map(|at| at / slices + 1).collect::<Vec<_>>(),
            "plane": (0..2 * slices).map(|at| at % slices).collect::<Vec<_>>(),
            "source": (0..2 * slices).map(|at| at % slices).collect::<Vec<_>>(),
        },
    });
    let mut file = build_segmentation(&spec, &ct(slices), &env(), |at| {
        Ok(if at < slices {
            large(at)
        } else {
            small(at - slices)
        })
    })
    .unwrap();
    let bytes = write_dicom_bytes(&mut file).unwrap();
    let mut source = Cursor::new(&bytes);
    let segmentation = read_segmentation(&mut source).unwrap();
    let changes = json!({ "sopInstanceUid": "1.7", "seriesInstanceUid": "1.8" });
    let (mut object, left_out): (DefaultDicomObject, _) =
        surface_segmentation_from_segmentation(&segmentation, &mut source, &changes, &file, &env())
            .unwrap();
    assert_eq!(left_out, ["segment 3 is empty: it has no surface"]);
    let found = read(&write_dicom_bytes(&mut object).unwrap());
    let description = &found.description;
    assert_eq!(description["warnings"], json!([]));
    assert_eq!(description["segments"].as_array().unwrap().len(), 2);
    assert_eq!(description["segments"][0]["color"], "#ff8000");
    assert_eq!(description["references"].as_array().unwrap().len(), slices);
    for (at, middle, radius) in [
        (0, [16.0, 20.0, 18.0], 12.0f64),
        (1, [35.0, 30.0, 25.0], 4.0),
    ] {
        let surface = &description["surfaces"][at];
        assert_eq!(surface["finiteVolume"], "YES");
        assert_eq!(surface["manifold"], "YES");
        let volume = 4.0 / 3.0 * std::f64::consts::PI * radius.powi(3) / 1000.0;
        let own = surface["volume"].as_f64().unwrap();
        assert!((own / volume - 1.0).abs() < 0.04, "{own} of {volume}");
        // Where it should be in the patient, and as far from the middle as the radius.
        let middle = [
            -10.0 + middle[0],
            20.0 + 0.8 * middle[1] - 0.6 * middle[2],
            100.0 + 0.6 * middle[1] + 0.8 * middle[2],
        ];
        let first = surface["firstPoint"].as_u64().unwrap() as usize;
        let count = surface["points"].as_u64().unwrap() as usize;
        for point in found.points[first * 3..(first + count) * 3].chunks(3) {
            let far: f64 = (0..3)
                .map(|i| (f64::from(point[i]) - middle[i]).powi(2))
                .sum();
            assert!(
                (far.sqrt() - radius).abs() < 0.9,
                "{} of {radius}",
                far.sqrt()
            );
        }
    }
    assert_eq!(items_of(&object, tags::SURFACE_SEQUENCE).len(), 2);
}
