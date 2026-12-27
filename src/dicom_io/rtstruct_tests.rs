//! RT Structure Sets: reading, writing, and masks to contours and back.

use std::io::Cursor;
use std::path::PathBuf;

use dcmnorm_core::VR;
use dcmnorm_dictionary::tags;
use dcmnorm_object::InMemDicomObject;
use serde_json::{json, Value as Json};

use super::segmentation::{
    build_segmentation, build_structure_set, convert_segmentation, read_segmentation,
    read_structure_set, segmentation_from_structure_set, structure_set_from_segmentation,
    SegmentationKind, StructureSet,
};
use super::spatial_registration::{items_of, text_of};
use super::{read_dicom_bytes, source_header_from_json, write_dicom_bytes, ObjectBuildEnv};

fn env() -> ObjectBuildEnv<'static> {
    ObjectBuildEnv {
        date: "20261224".to_owned(),
        time: "083000".to_owned(),
        new_uid: None,
    }
}

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files")
        .join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

const ROWS: usize = 33;
const COLUMNS: usize = 35;

/// Six oblique slices with pixels that aren't square.
fn images() -> Vec<InMemDicomObject> {
    let (c, s) = (0.6f64, 0.8f64);
    let row = [c, s, 0.0];
    let column = [-s * 0.8, c * 0.8, 0.6];
    let normal = [s * 0.6, -c * 0.6, c * c * 0.8 + s * s * 0.8];
    (0..6)
        .map(|i| {
            let at = 2.5 * f64::from(i);
            let place = [-11.3 + at * normal[0], 20.7 + at * normal[1], 105.1 + at * normal[2]];
            source_header_from_json(&json!({
                "SOPClassUID": "1.2.840.10008.5.1.4.1.1.2", "SOPInstanceUID": format!("1.2.3.{}", i + 1),
                "StudyInstanceUID": "1.2.1", "SeriesInstanceUID": "1.2.2", "PatientName": "A^B",
                "PatientID": "P1", "FrameOfReferenceUID": "1.2.9", "Rows": ROWS, "Columns": COLUMNS,
                "ImagePositionPatient": place, "PixelSpacing": [0.83, 0.71], "SliceThickness": 2.5,
                "ImageOrientationPatient": [row[0], row[1], row[2], column[0], column[1], column[2]],
            }))
            .unwrap()
        })
        .collect()
}

fn write(
    spec: &Json,
    sources: &[InMemDicomObject],
    points: &[f64],
    offsets: &[u32],
) -> Result<Vec<u8>, String> {
    let mut object =
        build_structure_set(spec, sources, &env(), points, offsets).map_err(|e| e.to_string())?;
    Ok(write_dicom_bytes(&mut object).unwrap())
}

fn read(bytes: &[u8]) -> StructureSet {
    read_structure_set(&read_dicom_bytes(bytes).unwrap()).unwrap()
}

/// What is the file's own, and what every new object has.
fn without_own(description: &Json) -> Json {
    let mut description = description.clone();
    for key in [
        "transferSyntaxUid",
        "seriesDescription",
        "manufacturer",
        "patientId",
    ] {
        description[key] = Json::Null;
    }
    description
}

#[test]
fn a_file_of_another_program_is_read_and_written_again() {
    let set = read(&fixture("rtstruct.dcm"));
    let description = &set.description;
    assert_eq!(description["warnings"], json!([]));
    let rois = description["rois"].as_array().unwrap();
    assert_eq!(rois.len(), 3);
    assert_eq!(rois[0]["interpretedType"], "EXTERNAL");
    assert_eq!(rois[0]["contours"], 3);
    assert_eq!(rois[1]["interpretedType"], "ISOCENTER");
    assert_eq!(
        description["contours"]["type"],
        json!([
            "CLOSED_PLANAR",
            "CLOSED_PLANAR",
            "CLOSED_PLANAR",
            "POINT",
            "POINT"
        ])
    );
    assert_eq!(set.offsets.len(), 6);
    assert_eq!(set.points.len(), *set.offsets.last().unwrap() as usize * 3);

    // Its regions are read the same from the copy, though it left things out that a new one has.
    let written = write(description, &[], &set.points, &set.offsets).unwrap();
    let again = read(&written);
    // Each of its closed lines ends with its first point again, which a line shouldn't.
    assert_eq!(set.offsets, [0, 5, 11, 17, 18, 19]);
    assert_eq!(again.offsets, [0, 4, 9, 14, 15, 16]);
    for at in 0..5 {
        for (a, b) in again.contour(at).iter().zip(set.contour(at)) {
            assert!((a - b).abs() <= 1e-5);
        }
    }
    let mut wanted = without_own(description);
    let mut found = without_own(&again.description);
    for json in [&mut wanted, &mut found] {
        json["approvalStatus"] = Json::Null;
        for roi in json["rois"].as_array_mut().unwrap() {
            if roi["algorithmType"].is_null() {
                roi["algorithmType"] = json!("MANUAL");
            }
        }
    }
    assert_eq!(found, wanted);
}

/// Two regions: an open line and a point, and closed lines on the slices 1 and 3.
fn small() -> (Json, Vec<f64>, Vec<u32>) {
    let images = images();
    let on = |image: usize, column: f64, row: f64| {
        let numbers = |tag| -> Vec<f64> {
            let text = text_of(&images[image], tag).unwrap();
            text.split('\\').map(|v| v.parse().unwrap()).collect()
        };
        let (place, turn) = (
            numbers(tags::IMAGE_POSITION_PATIENT),
            numbers(tags::IMAGE_ORIENTATION_PATIENT),
        );
        [0, 1, 2].map(|i| place[i] + column * 0.71 * turn[i] + row * 0.83 * turn[i + 3])
    };
    let mut points = Vec::new();
    let mut offsets = vec![0];
    let mut add = |line: &[[f64; 3]]| {
        points.extend(line.iter().flatten());
        offsets.push((points.len() / 3) as u32);
    };
    add(&[
        on(1, 3.0, 4.0),
        on(1, 20.0, 4.0),
        on(1, 20.0, 15.0),
        on(1, 3.0, 4.0),
    ]);
    add(&[on(3, 3.0, 4.0), on(3, 20.0, 4.0), on(3, 20.0, 15.0)]);
    add(&[on(5, 1.0, 1.0)]);
    add(&[on(0, 1.0, 1.0), on(5, 7.0, 9.0)]);
    let spec = json!({
        "sopInstanceUid": "1.2.3.4.5", "seriesInstanceUid": "1.2.3.4.6",
        "contentLabel": "My contours", "contentDescription": "Drawn by hand", "contentCreator": "Reader^One",
        "structureSetName": "First",
        "rois": [
            { "number": 7, "label": "Kidney", "color": "#12ab00", "laterality": "R", "interpretedType": "ORGAN",
              "category": { "codeValue": "123037004", "codingSchemeDesignator": "SCT", "codeMeaning": "Anatomical Structure" },
              "type": { "codeValue": "64033007", "codingSchemeDesignator": "SCT", "codeMeaning": "Kidney" },
              "trackingId": "k1", "trackingUid": "1.2.77", "volume": 12.5, "description": "the right one",
              "algorithmType": "SEMIAUTOMATIC", "algorithmName": "Grow", "algorithmVersion": "2",
              "algorithmFamily": { "codeValue": "123109", "codingSchemeDesignator": "DCM", "codeMeaning": "Manual Processing" } },
            { "number": 2, "label": "Marks" },
            { "number": 3, "label": "Nothing yet", "color": "#000000" },
        ],
        "contours": { "roi": [7, 7, 2, 2], "type": ["CLOSED_PLANAR", null, "POINT", "OPEN_NONPLANAR"] },
    });
    (spec, points, offsets)
}

#[test]
fn a_new_one_says_what_it_was_given() {
    let (spec, points, offsets) = small();
    let bytes = write(&spec, &images(), &points, &offsets).unwrap();
    let set = read(&bytes);
    let description = &set.description;
    assert_eq!(description["warnings"], json!([]));
    assert_eq!(description["studyInstanceUid"], "1.2.1");
    assert_eq!(description["frameOfReferenceUid"], "1.2.9");
    for key in [
        "contentLabel",
        "contentDescription",
        "contentCreator",
        "structureSetName",
    ] {
        assert_eq!(description[key], spec[key], "{key}");
    }
    let rois = description["rois"].as_array().unwrap();
    for (roi, given) in rois.iter().zip(spec["rois"].as_array().unwrap()) {
        for (key, value) in given.as_object().unwrap() {
            assert_eq!(&roi[key], value, "{key}");
        }
    }
    assert_eq!(rois[2]["contours"], 0);
    // The images were found from where the lines are; a line through several is on none.
    let contours = &description["contours"];
    assert_eq!(contours["source"], json!([1, 3, 5, -1]));
    assert_eq!(contours["sourceFrame"], json!([0, 0, 0, -1]));
    assert_eq!(contours["type"][1], "CLOSED_PLANAR");
    assert_eq!(description["references"].as_array().unwrap().len(), 6);
    assert_eq!(description["references"][0]["seriesInstanceUid"], "1.2.2");
    // The first point isn't said twice.
    assert_eq!(set.offsets, [0, 3, 6, 7, 9]);

    let object = read_dicom_bytes(&bytes).unwrap();
    assert_eq!(text_of(&object, tags::MODALITY).unwrap(), "RTSTRUCT");
    assert_eq!(text_of(&object, tags::PATIENT_ID).unwrap(), "P1");
    let colour = &items_of(&object, tags::ROI_CONTOUR_SEQUENCE)[0];
    assert_eq!(
        text_of(colour, tags::ROI_DISPLAY_COLOR).unwrap(),
        "18\\171\\0"
    );

    // What was read is written the same.
    let again = write(description, &images(), &set.points, &set.offsets).unwrap();
    assert_eq!(read(&again).description, *description);
    assert_eq!(read(&again).points, set.points);
}

#[test]
fn a_frame_of_a_multi_frame_image_is_named_by_its_number() {
    let image = source_header_from_json(&json!({
        "00080016": { "vr": "UI", "Value": ["1.2.840.10008.5.1.4.1.1.2.1"] },
        "00080018": { "vr": "UI", "Value": ["1.2.3.1"] },
        "0020000D": { "vr": "UI", "Value": ["1.2.1"] },
        "0020000E": { "vr": "UI", "Value": ["1.2.2"] },
        "00200052": { "vr": "UI", "Value": ["1.2.9"] },
        "00280008": { "vr": "IS", "Value": [2] },
        "00280010": { "vr": "US", "Value": [8] }, "00280011": { "vr": "US", "Value": [8] },
        "52009229": { "vr": "SQ", "Value": [{
            "00209116": { "vr": "SQ", "Value": [{ "00200037": { "vr": "DS", "Value": [1, 0, 0, 0, 1, 0] } }] },
            "00289110": { "vr": "SQ", "Value": [{ "00280030": { "vr": "DS", "Value": [1, 1] } }] } }] },
        "52009230": { "vr": "SQ", "Value": [
            { "00209113": { "vr": "SQ", "Value": [{ "00200032": { "vr": "DS", "Value": [0, 0, 0] } }] } },
            { "00209113": { "vr": "SQ", "Value": [{ "00200032": { "vr": "DS", "Value": [0, 0, 3] } }] } },
        ] },
    }))
    .unwrap();
    let spec = json!({ "sopInstanceUid": "1.5", "seriesInstanceUid": "1.6",
        "rois": [{ "number": 1, "label": "A" }], "contours": { "roi": [1] } });
    let points = [0.5, 0.5, 3.0, 4.5, 0.5, 3.0, 4.5, 4.5, 3.0];
    let bytes = write(&spec, std::slice::from_ref(&image), &points, &[0, 3]).unwrap();
    let set = read(&bytes);
    assert_eq!(set.description["contours"]["source"], json!([0]));
    assert_eq!(set.description["contours"]["sourceFrame"], json!([1]));
    let (mut object, left_out) =
        segmentation_from_structure_set(&set, &[image], &uids("1.7"), &env()).unwrap();
    assert!(left_out.is_empty(), "{left_out:?}");
    let bytes = write_dicom_bytes(&mut object).unwrap();
    let segmentation = read_segmentation(&mut Cursor::new(&bytes)).unwrap();
    assert_eq!(segmentation.frames[0].sources, [(0, 1)]);
}

#[test]
fn a_long_contour_is_written_as_unknown_and_read() {
    let count = 9000;
    let points: Vec<f64> = (0..count)
        .flat_map(|i| {
            let angle = f64::from(i) / f64::from(count) * std::f64::consts::TAU;
            [100.0 * angle.cos(), 100.0 * angle.sin(), -12.5]
        })
        .collect();
    let (mut spec, ..) = small();
    spec["rois"] = json!([{ "number": 1, "label": "Round" }]);
    spec["contours"] = json!({ "roi": [1] });
    let bytes = write(&spec, &images(), &points, &[0, count as u32]).unwrap();
    let object = read_dicom_bytes(&bytes).unwrap();
    let region = &items_of(&object, tags::ROI_CONTOUR_SEQUENCE)[0];
    let contour = &items_of(region, tags::CONTOUR_SEQUENCE)[0];
    assert_eq!(contour.get(tags::CONTOUR_DATA).unwrap().vr(), VR::UN);
    let set = read(&bytes);
    assert_eq!(set.offsets, [0, count as u32]);
    for (a, b) in set.points.iter().zip(&points) {
        assert!((a - b).abs() < 1.1e-5);
    }
}

#[test]
fn coordinates_are_short_and_right() {
    let points = [
        -0.000004,
        0.1,
        -999_999_999.0,
        -7.00001,
        12.5,
        100.0,
        999_999_998.999_99,
        -0.5,
        20.0,
    ];
    let mut spec = small().0;
    spec["rois"] = json!([{ "number": 1, "label": "Line" }]);
    spec["contours"] = json!({ "roi": [1], "type": ["OPEN_NONPLANAR"] });
    let bytes = write(&spec, &images(), &points, &[0, 3]).unwrap();
    let object = read_dicom_bytes(&bytes).unwrap();
    let region = &items_of(&object, tags::ROI_CONTOUR_SEQUENCE)[0];
    let contour = &items_of(region, tags::CONTOUR_SEQUENCE)[0];
    assert_eq!(
        text_of(contour, tags::CONTOUR_DATA).unwrap(),
        "0\\0.1\\-999999999\\-7.00001\\12.5\\100\\999999998.99999\\-0.5\\20"
    );
}

#[test]
fn wrong_descriptions_are_refused() {
    let (spec, points, offsets) = small();
    let change = |path: &str, value: Json| {
        let mut spec = spec.clone();
        *spec.pointer_mut(path).unwrap() = value;
        write(&spec, &images(), &points, &offsets).unwrap_err()
    };
    for (path, value, why) in [
        ("/rois", json!([]), "rois is missing"),
        ("/rois/1/number", json!(7), "twice"),
        ("/rois/1/label", json!(""), "rois[1].label is missing"),
        ("/rois/0/color", json!("green"), "#rrggbb"),
        ("/rois/0/algorithmName", Json::Null, "algorithm"),
        ("/contours/roi", json!([7, 7, 2]), "3 entries for 4"),
        ("/contours/roi/0", json!(9), "no region 9"),
        ("/contours/type/0", json!("CIRCLE"), "none of POINT"),
        ("/contours/type/0", json!("POINT"), "aren't a POINT"),
        (
            "/contours/type/0",
            json!("CLOSEDPLANAR_XOR"),
            "all contours must be",
        ),
        (
            "/contentLabel",
            json!("a label that is too long"),
            "16 characters",
        ),
    ] {
        let found = change(path, value);
        assert!(found.contains(why), "{path}: {found}");
    }
    let of =
        |points: &[f64], offsets: &[u32]| write(&spec, &images(), points, offsets).unwrap_err();
    assert!(of(&points, &[0, 4, 3, 8, 10]).contains("offsets"));
    assert!(of(&points[1..], &offsets).contains("points"));
    let mut bent = points.clone();
    bent[4] += 5.0;
    bent[8] += 3.0;
    let mut four = bent[..9].to_vec();
    four.extend([bent[0] + 3.0, bent[1], bent[2] - 7.0]);
    four.extend(&points[12..]);
    assert!(of(&four, &offsets).contains("one plane"));
    let mut sources = spec.clone();
    sources["contours"]["source"] = json!([0, 6, -1, -1]);
    let found = write(&sources, &images(), &points, &offsets).unwrap_err();
    assert!(found.contains("source 6"), "{found}");
    // Another object is no structure set.
    let error = read_structure_set(&read_dicom_bytes(fixture("ct.dcm")).unwrap()).unwrap_err();
    assert!(error.to_string().contains("not an RT Structure Set"));
}

fn uids(uid: &str) -> Json {
    json!({ "sopInstanceUid": uid, "seriesInstanceUid": format!("{uid}.1") })
}

/// Two segments on all slices but the first: rings with an island, single pixels, corners that touch.
fn masks() -> Vec<Vec<u8>> {
    let mut masks = Vec::new();
    for segment in 0..2 {
        for slice in 1..6usize {
            let mut random = 7 + slice as u32 * 31 + segment;
            let mask = (0..ROWS * COLUMNS).map(|at| {
                let (x, y) = (at % COLUMNS, at / COLUMNS);
                random = random.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                let far = (x as i32 - 17).pow(2) + (y as i32 - 16).pow(2);
                let ring = (60..200).contains(&far) || far < 9;
                let noise = (random >> 16).is_multiple_of(5);
                u8::from(if segment == 0 { ring } else { ring != noise })
            });
            masks.push(mask.collect());
        }
    }
    masks
}

#[test]
fn a_mask_comes_back_from_its_contours() {
    let masks = masks();
    let mut spec = uids("1.2.3.8");
    for (key, value) in [
        ("type", json!("binary")),
        ("layout", json!("planes")),
        ("contentCreator", json!("Reader^One")),
        (
            "segments",
            json!([{ "number": 1, "label": "Ring", "color": "#ff0000", "trackingUid": "1.2.88", "trackingId": "r" },
                   { "number": 2, "label": "Noise", "algorithmType": "AUTOMATIC", "algorithmName": "Dice" }]),
        ),
        (
            "planes",
            (1..6).map(|source| json!({ "source": source })).collect(),
        ),
        (
            "frames",
            json!({ "segment": [1, 1, 1, 1, 1, 2, 2, 2, 2, 2], "plane": [0, 1, 2, 3, 4, 0, 1, 2, 3, 4] }),
        ),
    ] {
        spec[key] = value;
    }
    let mut object =
        build_segmentation(&spec, &images(), &env(), |at| Ok(masks[at].clone())).unwrap();
    let binary = write_dicom_bytes(&mut object).unwrap();
    let header = object.into_inner();

    let fractional = {
        let segmentation = read_segmentation(&mut Cursor::new(&binary)).unwrap();
        let mut object = convert_segmentation(
            &segmentation,
            &mut Cursor::new(&binary),
            SegmentationKind::Fractional,
            &uids("1.2.3.9"),
            &header,
            &env(),
        )
        .unwrap();
        write_dicom_bytes(&mut object).unwrap()
    };
    for bytes in [binary, fractional] {
        let segmentation = read_segmentation(&mut Cursor::new(&bytes)).unwrap();
        let mut object = structure_set_from_segmentation(
            &segmentation,
            &mut Cursor::new(&bytes),
            &uids("1.2.3.10"),
            &header,
            &env(),
        )
        .unwrap();
        let set = read(&write_dicom_bytes(&mut object).unwrap());
        assert_eq!(set.description["warnings"], json!([]));
        assert_eq!(set.description["rois"][0]["color"], "#ff0000");
        assert_eq!(set.description["rois"][0]["trackingUid"], "1.2.88");
        assert_eq!(set.description["rois"][1]["algorithmName"], "Dice");
        assert_eq!(set.description["contentCreator"], "Reader^One");
        // Its first contour is on the segmentation's first plane, which is of the second image.
        let source = set.description["contours"]["source"][0].as_u64().unwrap() as usize;
        assert_eq!(
            set.description["references"][source]["sopInstanceUid"],
            "1.2.3.2"
        );

        let (mut object, left_out) =
            segmentation_from_structure_set(&set, &images(), &uids("1.2.3.11"), &env()).unwrap();
        assert!(left_out.is_empty(), "{left_out:?}");
        let back = write_dicom_bytes(&mut object).unwrap();
        let found = read_segmentation(&mut Cursor::new(&back)).unwrap();
        assert_eq!(found.segments[1].label.as_deref(), Some("Noise"));
        assert_eq!(found.frames.len(), masks.len());
        for (at, mask) in masks.iter().enumerate() {
            let pixels = found.read_frame(&mut Cursor::new(&back), at).unwrap();
            assert!(&pixels == mask, "frame {at}");
        }
    }
}

#[test]
fn a_line_inside_another_cuts_a_hole() {
    // As two lines of either kind.
    for kind in ["CLOSED_PLANAR", "CLOSEDPLANAR_XOR"] {
        let image = source_header_from_json(&json!({
            "SOPClassUID": "1.2.840.10008.5.1.4.1.1.2", "SOPInstanceUID": "1.2.3.1", "StudyInstanceUID": "1.2.1",
            "SeriesInstanceUID": "1.2.2", "FrameOfReferenceUID": "1.2.9", "Rows": 10, "Columns": 9,
            "ImagePositionPatient": [0, 0, 0], "ImageOrientationPatient": [1, 0, 0, 0, 1, 0],
            "PixelSpacing": [1, 1], "SliceThickness": 3,
        }))
        .unwrap();
        let square =
            |from: f64, to: f64, z: f64| [from, from, z, to, from, z, to, to, z, from, to, z];
        let mut points = square(0.5, 7.5, 0.4).to_vec();
        points.extend(square(2.5, 5.5, 0.4));
        // Farther from the image than those, though it is the nearest one: not mixed with them.
        points.extend(square(0.5, 7.5, 1.0));
        points.extend(square(0.5, 7.5, 50.0));
        let mut spec = uids("1.5");
        spec["rois"] = json!([{ "number": 0, "label": "A" }, { "number": 1, "label": "Empty" }]);
        spec["contours"] = json!({ "roi": [0, 0, 0, 0], "type": [kind, kind, kind, kind] });
        let sources = [image];
        let bytes = write(&spec, &sources, &points, &[0, 4, 8, 12, 16]).unwrap();
        let (mut object, left_out) =
            segmentation_from_structure_set(&read(&bytes), &sources, &uids("1.6"), &env()).unwrap();
        assert_eq!(left_out.len(), 2, "{left_out:?}");
        let bytes = write_dicom_bytes(&mut object).unwrap();
        let segmentation = read_segmentation(&mut Cursor::new(&bytes)).unwrap();
        assert_eq!(segmentation.segments.len(), 1);
        let mask = segmentation
            .read_frame(&mut Cursor::new(&bytes), 0)
            .unwrap();
        assert_eq!(mask.iter().map(|&v| usize::from(v)).sum::<usize>(), 49 - 9);
    }
}
