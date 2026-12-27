//! Writing segmentations: what `test/files/seg` holds is described, written and read again; and
//! objects made from nothing but a description and source images.

use std::io::Cursor;
use std::path::PathBuf;

use dcmnorm_core::VR;
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use serde_json::{json, Value as Json};

use super::segmentation::{
    build_segmentation, build_segmentation_from_mask, convert_segmentation, read_mask_volume,
    read_segmentation, MaskSamples, MaskVolume, Segmentation, SegmentationError, SegmentationKind,
};
use super::spatial_registration::{items_of, put_sequence, put_str, text_of};
use super::{
    read_dicom_bytes, read_structure_set, segmentation_from_structure_set, source_header_from_json,
    structure_set_from_segmentation, write_dicom_bytes, ObjectBuildEnv,
};

const ROWS: usize = 33;
const COLUMNS: usize = 35;
const FIXTURES: [&str; 9] = [
    "binary",
    "binary_deflated",
    "overlap",
    "fractional",
    "labelmap",
    "labelmap_rle",
    "labelmap16",
    "xray",
    "cine",
];

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files/seg")
        .join(format!("{name}.dcm"));
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn env() -> ObjectBuildEnv<'static> {
    ObjectBuildEnv {
        date: "20261224".to_owned(),
        time: "083000".to_owned(),
        new_uid: None,
    }
}

fn read(bytes: &[u8]) -> Segmentation {
    read_segmentation(&mut Cursor::new(bytes)).unwrap()
}

/// All frames of the file `bytes`.
fn frames(bytes: &[u8]) -> Vec<Vec<u8>> {
    let segmentation = read(bytes);
    (0..segmentation.frames.len())
        .map(|at| {
            segmentation
                .read_frame(&mut Cursor::new(bytes), at)
                .unwrap()
        })
        .collect()
}

fn write(
    spec: &Json,
    sources: &[InMemDicomObject],
    pixels: &[Vec<u8>],
) -> Result<Vec<u8>, SegmentationError> {
    let mut object = build_segmentation(spec, sources, &env(), |at| Ok(pixels[at].clone()))?;
    Ok(write_dicom_bytes(&mut object).unwrap())
}

fn problem_of(spec: &Json, sources: &[InMemDicomObject], pixels: &[Vec<u8>]) -> String {
    match write(spec, sources, pixels) {
        Ok(_) => panic!("it was written: {spec}"),
        Err(error) => error.to_string(),
    }
}

/// What is read can be written again: the same description, the same pixels.
#[test]
fn what_was_read_is_written_the_same() {
    for name in FIXTURES {
        let bytes = fixture(name);
        let mut wanted = read(&bytes).to_json();
        let pixels = frames(&bytes);
        let written = write(&wanted, &[], &pixels).unwrap();
        let mut found = read(&written).to_json();
        // The file's own, and what every new object has.
        for json in [&mut wanted, &mut found] {
            json["transferSyntaxUid"] = Json::Null;
            json["seriesDescription"] = Json::Null;
            json["patientId"] = Json::Null;
        }
        assert_eq!(found, wanted, "{name}");
        assert_eq!(frames(&written), pixels, "{name}");
        // The same bytes every time.
        assert_eq!(
            write(&read(&bytes).to_json(), &[], &pixels).unwrap(),
            written
        );
    }
}

/// Five slices of 33 x 35, as in the fixtures, as the page's DICOM JSON or its flat form.
fn ct(flat: bool) -> Vec<InMemDicomObject> {
    (0..5)
        .map(|i| {
            let z = 100.0 + 2.5 * f64::from(i);
            let sop = format!("1.2.3.{}", i + 1);
            let json = if flat {
                json!({ "SOPClassUID": "1.2.840.10008.5.1.4.1.1.2", "SOPInstanceUID": sop,
                    "StudyInstanceUID": "1.2.1", "SeriesInstanceUID": "1.2.2", "PatientName": "A^B",
                    "PatientID": "P1", "FrameOfReferenceUID": "1.2.9", "Rows": 33, "Columns": 35,
                    "ImagePositionPatient": [-10.5, 20.25, z], "ImageOrientationPatient": [1, 0, 0, 0, 1, 0],
                    "PixelSpacing": [0.8, 0.7], "SliceThickness": 2.5, "madeUpMember": { "a": 1 },
                    "PixelData": { "BulkDataURI": "?offset=1500&length=8192" } })
            } else {
                json!({
                    "00080016": { "vr": "UI", "Value": ["1.2.840.10008.5.1.4.1.1.2"] },
                    "00080018": { "vr": "UI", "Value": [sop] },
                    "0020000D": { "vr": "UI", "Value": ["1.2.1"] },
                    "0020000E": { "vr": "UI", "Value": ["1.2.2"] },
                    "00100010": { "vr": "PN", "Value": [{ "Alphabetic": "A^B" }] },
                    "00100020": { "vr": "LO", "Value": ["P1"] },
                    "00200052": { "vr": "UI", "Value": ["1.2.9"] },
                    "00200032": { "vr": "DS", "Value": [-10.5, 20.25, z] },
                    "00200037": { "vr": "DS", "Value": [1, 0, 0, 0, 1, 0] },
                    "00280030": { "vr": "DS", "Value": [0.8, 0.7] },
                    "00180050": { "vr": "DS", "Value": [2.5] },
                    "00280010": { "vr": "US", "Value": [33] },
                    "00280011": { "vr": "US", "Value": [35] },
                    "7FE00010": { "vr": "OW", "BulkDataURI": "?offset=1500&length=8192" },
                })
            };
            source_header_from_json(&json).unwrap()
        })
        .collect()
}

fn square(from: usize) -> Vec<u8> {
    (0..ROWS * COLUMNS)
        .map(|at| u8::from(at / COLUMNS >= from && at % COLUMNS >= from))
        .collect()
}

/// Two segments on two slices of [`ct`].
fn small() -> Json {
    json!({
        "type": "binary", "layout": "planes",
        "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2",
        "segments": [
            { "number": 1, "label": "Lesion" },
            { "number": 2, "label": "Kidney", "laterality": "L", "color": "#0a64c8",
              "type": { "codeValue": "64033007", "codingSchemeDesignator": "SCT", "codeMeaning": "Kidney" },
              "algorithmType": "AUTOMATIC", "algorithmName": "model", "algorithmVersion": "3",
              "trackingUid": "1.9.3" },
        ],
        "planes": [{ "source": 3 }, { "source": 1 }],
        "frames": { "segment": [1, 2], "plane": [0, 1] },
    })
}

#[test]
fn geometry_and_patient_come_from_the_images() {
    let pixels = [square(4), square(9)];
    let written = write(&small(), &ct(false), &pixels).unwrap();
    assert_eq!(write(&small(), &ct(true), &pixels).unwrap(), written);
    let json = read(&written).to_json();
    assert_eq!(json["patientId"], "P1");
    assert_eq!(json["studyInstanceUid"], "1.2.1");
    assert_eq!(json["frameOfReferenceUid"], "1.2.9");
    assert_eq!(json["contentDate"], "20261224");
    assert_eq!(json["contentLabel"], "SEGMENTATION");
    assert_eq!(json["pixelSpacing"], json!([0.8, 0.7]));
    assert_eq!(json["sliceThickness"], json!(2.5));
    assert_eq!(json["spacingBetweenSlices"], json!(2.5));
    // The reader sorts the planes along their normal.
    assert_eq!(json["planes"][0]["position"], json!([-10.5, 20.25, 102.5]));
    assert_eq!(json["frames"]["plane"], json!([1, 0]));
    assert_eq!(json["frames"]["source"], json!([3, 1]));
    assert_eq!(json["references"].as_array().unwrap().len(), 5);
    assert_eq!(json["references"][3]["seriesInstanceUid"], "1.2.2");
    assert_eq!(json["segmentsOverlap"], "NO");
    let [first, second] = [&json["segments"][0], &json["segments"][1]];
    assert_eq!(first["type"]["codeMeaning"], "Tissue");
    assert_eq!(first["algorithmType"], "MANUAL");
    assert_eq!(second["laterality"], "L");
    assert_eq!(second["color"], "#0a64c8");
    assert_eq!(second["trackingId"], "Kidney");
    assert_eq!(second["algorithmFamily"]["codeValue"], "123110");
    assert_eq!(json["warnings"], json!([]));
    assert_eq!(frames(&written), pixels);

    // A plane that lies elsewhere than the image that it names isn't that image's pixels.
    let preserved = |spec: &Json| -> Vec<Option<String>> {
        let object = read_dicom_bytes(write(spec, &ct(false), &pixels).unwrap()).unwrap();
        items_of(&object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
            .iter()
            .map(|frame| {
                let derivation = &items_of(frame, tags::DERIVATION_IMAGE_SEQUENCE)[0];
                let source = &items_of(derivation, tags::SOURCE_IMAGE_SEQUENCE)[0];
                text_of(source, tags::SPATIAL_LOCATIONS_PRESERVED)
            })
            .collect()
    };
    let yes = || Some("YES".to_owned());
    let mut spec = small();
    assert_eq!(preserved(&spec), [yes(), yes()]);
    spec["planes"][1]["position"] = json!([-10.5, 20.35, 102.5]);
    assert_eq!(preserved(&spec), [yes(), None]);
    spec["pixelSpacing"] = json!([0.4, 0.35]);
    assert_eq!(preserved(&spec), [None, None]);
}

/// An image that has a frame of reference but no planes (PS3.3 A.51.5.1), and the frames of a cine.
#[test]
fn pixel_for_pixel_names_no_frame_of_reference() {
    let image = |frames: u32| {
        source_header_from_json(&json!({
            "SOPClassUID": "1.2.840.10008.5.1.4.1.1.1.1", "SOPInstanceUID": "1.2.3",
            "StudyInstanceUID": "1.2.1", "SeriesInstanceUID": "1.2.2", "FrameOfReferenceUID": "1.2.9",
            "Rows": 33, "Columns": 35, "NumberOfFrames": frames, "PixelSpacing": [0.1, 0.1],
        }))
        .unwrap()
    };
    let mut spec = small();
    spec["layout"] = json!("image");
    spec["planes"] = json!([{ "source": 0, "sourceFrame": 0 }]);
    spec["frames"] = json!({ "segment": [1, 2], "plane": [0, 0] });
    let pixels = [square(4), square(9)];
    let written = write(&spec, &[image(1)], &pixels).unwrap();
    let json = read(&written).to_json();
    assert_eq!(json["layout"], "image");
    assert_eq!(json["frameOfReferenceUid"], Json::Null);
    assert_eq!(json["segmentsOverlap"], "YES");
    assert_eq!(json["warnings"], json!([]));
    let object = read_dicom_bytes(&written).unwrap();
    assert!(object.get(tags::FRAME_OF_REFERENCE_UID).is_none());
    let number = |object: &DefaultDicomObject| {
        let groups = items_of(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
        let derivation = &items_of(&groups[0], tags::DERIVATION_IMAGE_SEQUENCE)[0];
        let source = &items_of(derivation, tags::SOURCE_IMAGE_SEQUENCE)[0];
        text_of(source, tags::REFERENCED_FRAME_NUMBER)
    };
    assert_eq!(number(&object), None);

    // The first frame of a cine is named, too.
    spec["planes"] = json!([{ "source": 0, "sourceFrame": 0 }, { "source": 0, "sourceFrame": 6 }]);
    spec["frames"]["plane"] = json!([0, 1]);
    let written = write(&spec, &[image(7)], &pixels).unwrap();
    assert_eq!(
        number(&read_dicom_bytes(&written).unwrap()),
        Some("1".into())
    );
    let json = read(&written).to_json();
    assert_eq!(json["frames"]["sourceFrame"], json!([0, 6]));
    spec["planes"][1]["sourceFrame"] = json!(7);
    let problem = problem_of(&spec, &[image(7)], &pixels);
    assert!(problem.contains("planes[1].sourceFrame"), "{problem}");
    spec["planes"][1]["sourceFrame"] = json!(6);
    spec["rows"] = json!(34);
    let problem = problem_of(&spec, &[image(7)], &pixels);
    assert!(problem.contains("another size"), "{problem}");
}

#[test]
fn a_header_may_have_sequences_without_items() {
    let header = source_header_from_json(&json!({
        "SOPInstanceUID": "1.2.3", "IssuerOfTheContainerIdentifierSequence": [], "OtherPatientIDs": [],
        "SpecimenDescriptionSequence": [{
            "SpecimenIdentifier": "A-1", "IssuerOfTheSpecimenIdentifierSequence": [], "SpecimenPreparationSequence": null,
        }],
    }))
    .unwrap();
    let is_empty =
        |item: &InMemDicomObject, tag| item.get(tag).unwrap().items().unwrap().is_empty();
    assert!(is_empty(
        &header,
        tags::ISSUER_OF_THE_CONTAINER_IDENTIFIER_SEQUENCE
    ));
    let specimen = &items_of(&header, tags::SPECIMEN_DESCRIPTION_SEQUENCE)[0];
    assert!(is_empty(
        specimen,
        tags::ISSUER_OF_THE_SPECIMEN_IDENTIFIER_SEQUENCE
    ));
    assert!(is_empty(specimen, tags::SPECIMEN_PREPARATION_SEQUENCE));
}

#[test]
fn tiles_of_a_slide_are_sparse() {
    let slide = source_header_from_json(&json!({
        "SOPClassUID": "1.2.840.10008.5.1.4.1.1.77.1.6", "SOPInstanceUID": "1.2.3",
        "StudyInstanceUID": "1.2.1", "SeriesInstanceUID": "1.2.2", "FrameOfReferenceUID": "1.2.9",
        "Rows": 256, "Columns": 256, "NumberOfFrames": 4, "ContainerIdentifier": "GLASS-1",
        "TotalPixelMatrixColumns": 500, "TotalPixelMatrixRows": 400,
        "ImageOrientationSlide": [0, -1, 0, -1, 0, 0],
        "TotalPixelMatrixOriginSequence": [{ "XOffsetInSlideCoordinateSystem": 20, "YOffsetInSlideCoordinateSystem": 40 }],
        "SharedFunctionalGroupsSequence": [{ "PixelMeasuresSequence": [{ "PixelSpacing": [0.001, 0.002], "SliceThickness": 0.004 }] }],
    }))
    .unwrap();
    for kind in ["binary", "labelmap"] {
        let mut spec = small();
        spec["type"] = json!(kind);
        spec["layout"] = json!("slide");
        spec["rows"] = json!(33);
        spec["columns"] = json!(35);
        spec["planes"] = json!([{}]);
        spec["frames"] =
            json!({ "segment": [1, 2], "plane": [0, 0], "column": [35, 490], "row": [66, 0] });
        let written = write(&spec, std::slice::from_ref(&slide), &[square(4), square(9)]).unwrap();
        let json = read(&written).to_json();
        assert_eq!(json["problem"], Json::Null, "{kind}");
        assert_eq!(json["layout"], "slide");
        assert_eq!(json["frames"]["column"], json!([35, 490]));
        assert_eq!(json["frames"]["row"], json!([66, 0]));
        assert_eq!(json["pixelSpacing"], json!([0.001, 0.002]));
        assert_eq!(
            json["totalPixelMatrix"],
            json!({ "columns": 500, "rows": 400, "origin": [20.0, 40.0], "orientation": [0.0, -1.0, 0.0, -1.0, 0.0, 0.0] })
        );
        let object = read_dicom_bytes(&written).unwrap();
        assert_eq!(
            text_of(&object, tags::CONTAINER_IDENTIFIER).as_deref(),
            Some("GLASS-1")
        );
        let frame = &items_of(&object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)[0];
        let place = &items_of(frame, tags::PLANE_POSITION_SLIDE_SEQUENCE)[0];
        // The level as a whole, not its first tile.
        let derivation = &items_of(frame, tags::DERIVATION_IMAGE_SEQUENCE)[0];
        let source = &items_of(derivation, tags::SOURCE_IMAGE_SEQUENCE)[0];
        assert!(source.get(tags::REFERENCED_FRAME_NUMBER).is_none());
        assert_eq!(json["frames"]["source"], json!([0, 0]));
        // 66 rows down go along -X, 35 columns across along -Y.
        let x = text_of(place, tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM).unwrap();
        let y = text_of(place, tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM).unwrap();
        assert_eq!((x.as_str(), y.as_str()), ("19.934", "39.93"));
        spec["frames"]["column"] = json!([35, 500]);
        let problem = problem_of(&spec, std::slice::from_ref(&slide), &[]);
        assert!(problem.contains("frames.column[1]"), "{problem}");
    }
}

#[test]
fn attributes_are_added_and_checked() {
    let mut spec = small();
    let pixels = [square(4), square(9)];
    spec["attributes"] = json!({
        "00020010": { "vr": "UI", "Value": ["1.2.840.10008.1.2.1"] },
        "00080016": { "vr": "UI", "Value": ["1.2.840.10008.5.1.4.1.1.66.4"] },
        "00080201": { "vr": "SH", "Value": ["-0600"] },
        "00100010": { "vr": "PN", "Value": [{ "Alphabetic": "A^B", "Ideographic": "山" }] },
        "00990020": { "vr": "LO", "Value": ["SOME CREATOR"] },
        "00992011": { "vr": "UT", "Value": ["{\"v\":1}"] },
    });
    let written = write(&spec, &ct(false), &pixels).unwrap();
    let object = read_dicom_bytes(&written).unwrap();
    assert_eq!(
        text_of(&object, tags::PATIENT_NAME).as_deref(),
        Some("A^B=山")
    );
    assert_eq!(
        text_of(&object, dcmnorm_core::Tag(0x0099, 0x2011)).as_deref(),
        Some("{\"v\":1}")
    );
    for (tag, vr, value) in [
        ("00080018", "UI", json!("1.2.99")),
        ("00280010", "US", json!(7)),
        ("52009230", "SQ", json!({})),
        ("00081115", "SQ", json!({})),
        ("00081200", "SQ", json!({})),
    ] {
        spec["attributes"] = json!({ tag: { "vr": vr, "Value": [value] } });
        let problem = problem_of(&spec, &ct(false), &pixels);
        assert!(problem.contains("attributes"), "{problem}");
    }
}

/// Every wrong description says what is wrong and where.
#[test]
fn wrong_descriptions_are_refused() {
    let pixels = [square(4), square(9)];
    let cases: Vec<(&str, Json, &str)> = vec![
        ("/type", json!("surface"), "type"),
        ("/type", Json::Null, "type is missing"),
        ("/layout", json!("volume"), "layout"),
        ("/sopInstanceUid", Json::Null, "sopInstanceUid is missing"),
        ("/sopInstanceUid", json!("1.02"), "valid UID"),
        ("/segments", json!([]), "at least one segment"),
        ("/segments/0/number", json!(3), "numbered 1, 2, 3"),
        ("/segments/1/number", json!(1), "there twice"),
        ("/segments/0/label", Json::Null, "segments[0].label"),
        ("/segments/0/label", json!("a\\b"), "segments[0].label"),
        ("/segments/1/color", json!("blue"), "segments[1].color"),
        ("/segments/1/laterality", json!("X"), "laterality"),
        ("/segments/1/algorithmName", Json::Null, "algorithmName"),
        (
            "/segments/1/type/codeMeaning",
            Json::Null,
            "segments[1].type.codeMeaning",
        ),
        ("/planes", json!([]), "planes"),
        ("/planes/0/source", json!(5), "planes[0].source"),
        (
            "/planes/0",
            json!({ "position": [0, 0, 0] }),
            "planes[0].orientation",
        ),
        (
            "/planes/0",
            json!({ "position": [0, 0, 0], "orientation": [1, 0, 0, 1, 0, 0] }),
            "right angles",
        ),
        ("/frames", Json::Null, "frames is missing"),
        ("/frames/plane", json!([]), "at least one frame"),
        ("/frames/plane", json!([0, 2]), "frames.plane[1]"),
        ("/frames/segment", json!([1]), "frames.segment has 1"),
        ("/frames/segment", json!([1, 3]), "frames.segment[1]"),
    ];
    for (at, value, wanted) in cases {
        let mut spec = small();
        match spec.pointer_mut(at) {
            Some(place) => *place = value,
            None => panic!("{at}"),
        }
        let problem = problem_of(&spec, &ct(false), &pixels);
        assert!(problem.contains(wanted), "{at}: {problem}");
    }
    // The pixels.
    let problem = problem_of(&small(), &ct(false), &[square(4), vec![0; 10]]);
    assert!(problem.starts_with("frame 1: it has 10 bytes"), "{problem}");
    let mut spec = small();
    spec["type"] = json!("labelmap");
    let problem = problem_of(&spec, &ct(false), &[square(4), vec![3; ROWS * COLUMNS]]);
    assert!(problem.contains("value 3"), "{problem}");
    spec["type"] = json!("fractional");
    spec["maxFractionalValue"] = json!(100);
    let problem = problem_of(&spec, &ct(false), &[square(4), vec![101; ROWS * COLUMNS]]);
    assert!(problem.contains("over maxFractionalValue"), "{problem}");
    // Without images, the description has to say it all.
    let problem = problem_of(&small(), &[], &pixels);
    assert!(problem.contains("rows is missing"), "{problem}");
}

fn convert(bytes: &[u8], kind: SegmentationKind) -> Result<Vec<u8>, SegmentationError> {
    let changes = json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2" });
    let header = read_dicom_bytes(bytes).unwrap();
    let mut object = convert_segmentation(
        &read(bytes),
        &mut Cursor::new(bytes),
        kind,
        &changes,
        &header,
        &env(),
    )?;
    Ok(write_dicom_bytes(&mut object).unwrap())
}

#[test]
fn a_segmentation_becomes_one_of_another_kind() {
    use SegmentationKind::{Binary, Fractional, LabelMap};
    let volume = |bytes: &[u8]| {
        let samples = read(bytes)
            .read_volume(&mut Cursor::new(bytes), &[])
            .unwrap()
            .samples;
        format!("{samples:?}")
    };
    for name in ["binary", "labelmap", "labelmap_rle"] {
        let from = fixture(name);
        let labels = convert(&from, LabelMap).unwrap();
        let binary = convert(&labels, Binary).unwrap();
        assert_eq!(volume(&labels), volume(&from), "{name}");
        assert_eq!(volume(&binary), volume(&from), "{name}");
        let json = read(&binary).to_json();
        assert_eq!(json["patientId"], "SYN-SEG");
        assert_eq!(json["segments"].as_array().unwrap().len(), 2, "{name}");
        assert_eq!(json["segments"][0]["trackingId"], "track-1", "{name}");
    }
    // 300 becomes 2.
    let binary = convert(&fixture("labelmap16"), Binary).unwrap();
    assert_eq!(volume(&binary), volume(&fixture("binary")));
    // Pixel for pixel, and overlapping ones.
    for name in ["xray", "cine"] {
        let labels = convert(&fixture(name), LabelMap).unwrap();
        let back = convert(&labels, Binary).unwrap();
        assert_eq!(frames(&back), frames(&fixture(name)), "{name}");
        assert_eq!(
            read(&back).to_json()["frames"],
            read(&fixture(name)).to_json()["frames"]
        );
    }
    let error = convert(&fixture("overlap"), LabelMap).unwrap_err();
    assert!(error.to_string().contains("share a pixel"), "{error}");
    // A share of 100 of 200 and more is inside.
    let fractional = fixture("fractional");
    let binary = convert(&fractional, Binary).unwrap();
    for (from, to) in frames(&fractional).iter().zip(frames(&binary)) {
        assert!(from.iter().zip(to).all(|(&f, t)| (f >= 100) == (t == 1)));
    }
    let shares = convert(&fixture("overlap"), Fractional).unwrap();
    assert_eq!(read(&shares).max_fractional_value, Some(1));
    assert_eq!(frames(&shares), frames(&fixture("overlap")));
}

#[test]
fn colours_come_back() {
    use super::segmentation::{cielab_to_srgb, srgb_to_cielab};
    let steps = || (0..=255u8).step_by(5);
    for r in steps() {
        for g in steps() {
            for b in steps() {
                assert_eq!(cielab_to_srgb(srgb_to_cielab([r, g, b])), [r, g, b]);
            }
        }
    }
}

/// What the voxel at the image's column, row and slice holds: 7 and 300, each a box.
fn box_at(column: usize, row: usize, slice: usize) -> u16 {
    match (column, row, slice) {
        (3..=12, 5..=9, 1..=2) => 7,
        (20..=34, 9..=32, 2..=4) => 300,
        _ => 0,
    }
}

/// A NIfTI-1 mask of the images of [`ct`], whose axes are those of the images in the order `axes`,
/// each one backwards where `flip` says so.
fn nifti_mask(axes: [usize; 3], flip: [bool; 3], value: impl Fn(u16) -> f32) -> Vec<u8> {
    let sizes = [COLUMNS, ROWS, 5];
    // The images' steps and first pixel, in the patient.
    let steps = [[0.7, 0.0, 0.0], [0.0, 0.8, 0.0], [0.0, 0.0, 2.5]];
    let mut origin = [-10.5, 20.25, 100.0];
    let mut bytes = vec![0; 352];
    bytes[0..4].copy_from_slice(&348i32.to_le_bytes());
    bytes[40..42].copy_from_slice(&3i16.to_le_bytes());
    let mut matrix = [[0.0f64; 4]; 3];
    for (at, &axis) in axes.iter().enumerate() {
        bytes[42 + 2 * at..44 + 2 * at].copy_from_slice(&(sizes[axis] as i16).to_le_bytes());
        for i in 0..3 {
            let step: f64 = steps[axis][i];
            matrix[i][at] = if flip[axis] { -step } else { step };
            if flip[axis] {
                origin[i] += step * (sizes[axis] - 1) as f64;
            }
        }
    }
    for i in 0..3 {
        matrix[i][3] = origin[i];
        for k in 0..4 {
            let ras = if i < 2 { -matrix[i][k] } else { matrix[i][k] };
            let at = 280 + 16 * i + 4 * k;
            bytes[at..at + 4].copy_from_slice(&(ras as f32).to_le_bytes());
        }
    }
    bytes[70..72].copy_from_slice(&16i16.to_le_bytes());
    bytes[108..112].copy_from_slice(&352f32.to_le_bytes());
    bytes[254..256].copy_from_slice(&1i16.to_le_bytes());
    bytes[344..348].copy_from_slice(b"n+1\0");
    let [a, b, c] = axes.map(|axis| sizes[axis]);
    for k in 0..c {
        for j in 0..b {
            for i in 0..a {
                let mut at = [0; 3];
                for (axis, index) in axes.iter().zip([i, j, k]) {
                    at[*axis] = if flip[*axis] {
                        sizes[*axis] - 1 - index
                    } else {
                        index
                    };
                }
                bytes.extend(value(box_at(at[0], at[1], at[2])).to_le_bytes());
            }
        }
    }
    bytes
}

fn mask_of(bytes: &[u8]) -> Result<MaskVolume, SegmentationError> {
    static COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = format!("dcmnorm-mask-{}-{count}", std::process::id());
    let path = std::env::temp_dir().join(name);
    std::fs::write(&path, bytes).unwrap();
    let mask = read_mask_volume(&path);
    std::fs::remove_file(&path).unwrap();
    mask
}

fn from_mask(
    mask: &MaskVolume,
    sources: &[InMemDicomObject],
    kind: SegmentationKind,
    changes: Json,
) -> Result<Vec<u8>, String> {
    let mut spec = json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2" });
    for (key, value) in changes.as_object().unwrap() {
        spec[key] = value.clone();
    }
    let object = build_segmentation_from_mask(mask, sources, kind, &spec, &env());
    Ok(write_dicom_bytes(&mut object.map_err(|e| e.to_string())?).unwrap())
}

#[test]
fn a_mask_of_another_program_lies_on_its_images() {
    use SegmentationKind::{Binary, Fractional, LabelMap};
    let mut wanted: Option<Vec<u8>> = None;
    for axes in [[0, 1, 2], [1, 0, 2], [2, 0, 1], [2, 1, 0]] {
        for flips in 0..8 {
            let flip = [flips & 1 != 0, flips & 2 != 0, flips & 4 != 0];
            let mask = mask_of(&nifti_mask(axes, flip, f32::from)).unwrap();
            // The files in any order.
            let mut sources = ct(false);
            sources.rotate_left(flips % 5);
            let written = from_mask(&mask, &sources, LabelMap, json!({})).unwrap();
            let json = read(&written).to_json();
            assert_eq!(json["bytesPerPixel"], 2);
            // The background, 7 and 300.
            assert_eq!(json["segments"][2]["number"], 300);
            assert_eq!(json["segments"][2]["label"], "Segment 300");
            // Slices 1 to 4; the first is empty.
            assert_eq!(json["planes"].as_array().unwrap().len(), 4);
            for (at, frame) in frames(&written).iter().enumerate() {
                for (pixel, value) in frame.chunks_exact(2).enumerate() {
                    let value = u16::from_le_bytes([value[0], value[1]]);
                    let wanted = box_at(pixel % COLUMNS, pixel / COLUMNS, at + 1);
                    assert_eq!(value, wanted, "{axes:?} {flip:?} {at} {pixel}");
                }
            }
            if flips % 5 == 0 {
                assert_eq!(wanted.get_or_insert_with(|| written.clone()), &written);
            }
        }
    }

    let mask = mask_of(&nifti_mask([0, 1, 2], [false; 3], f32::from)).unwrap();
    let segments = json!({ "segments": [
        { "number": 0, "label": "Background" }, { "number": 300, "label": "Liver" }, { "number": 7, "label": "Lesion" }] });
    let written = from_mask(&mask, &ct(true), Binary, segments.clone()).unwrap();
    let json = read(&written).to_json();
    assert_eq!(json["segments"][0]["label"], "Liver");
    // 300 on three slices, 7 on two.
    assert_eq!(json["frames"]["segment"], json!([1, 1, 1, 2, 2]));
    assert_eq!(json["frames"]["source"], json!([2, 3, 4, 1, 2]));
    let one = json!({ "segments": [{ "number": 7, "label": "Lesion" }] });
    let problem = from_mask(&mask, &ct(true), Binary, one).unwrap_err();
    assert!(problem.contains("the value 300"), "{problem}");

    let shares = nifti_mask([0, 1, 2], [true; 3], |value| f32::from(value.min(1)) * 0.5);
    let shares = mask_of(&shares).unwrap();
    let written = from_mask(&shares, &ct(true), Fractional, json!({})).unwrap();
    assert!(frames(&written)
        .iter()
        .flatten()
        .all(|&v| v == 0 || v == 128));
    let problem = from_mask(&shares, &ct(true), Binary, json!({})).unwrap_err();
    assert!(problem.contains("fractional"), "{problem}");
}

/// The image that each frame names, and where it lies.
fn images_of(bytes: &[u8]) -> Vec<(String, f64)> {
    let told = read(bytes).to_json();
    let index = |json: &Json| json.as_u64().unwrap() as usize;
    let count = told["frames"]["plane"].as_array().unwrap().len();
    let frame = |at: usize| {
        let source = index(&told["frames"]["source"][at]);
        let plane = index(&told["frames"]["plane"][at]);
        let uid = told["references"][source]["sopInstanceUid"].as_str();
        let z = told["planes"][plane]["position"][2].as_f64();
        (uid.unwrap().to_owned(), z.unwrap())
    };
    (0..count).map(frame).collect()
}

#[test]
fn frames_stay_with_their_images_in_any_order_of_the_references() {
    use SegmentationKind::{Binary, Fractional, LabelMap};
    let mask = mask_of(&nifti_mask([0, 1, 2], [false; 3], f32::from)).unwrap();
    let list = |order: &[usize]| {
        let named = |i: &usize| json!({ "sopInstanceUid": format!("1.2.3.{i}"), "sopClassUid": "1.2.840.10008.5.1.4.1.1.2" });
        json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2",
            "references": order.iter().map(named).collect::<Vec<_>>() })
    };
    let own = json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2" });
    let turned = list(&[5, 4, 3, 2, 1]);
    let plain = from_mask(&mask, &ct(true), Binary, json!({})).unwrap();
    let wanted = images_of(&plain);
    assert_eq!(wanted[0], ("1.2.3.2".to_owned(), 102.5));
    let written = from_mask(&mask, &ct(true), Binary, turned.clone()).unwrap();
    assert_eq!(images_of(&written), wanted);
    assert_eq!(frames(&written), frames(&plain));
    let error = from_mask(&mask, &ct(true), Binary, list(&[1, 2, 3])).unwrap_err();
    assert!(error.contains("lacks the image 1.2.3.4"), "{error}");

    let header = read_dicom_bytes(&plain).unwrap();
    for kind in [Fractional, LabelMap] {
        let convert = |changes: &Json| {
            let mut file = Cursor::new(&plain);
            let from = read(&plain);
            let made = convert_segmentation(&from, &mut file, kind, changes, &header, &env());
            write_dicom_bytes(&mut made.unwrap()).unwrap()
        };
        let (as_is, other) = (convert(&own), convert(&turned));
        assert_eq!(images_of(&other), images_of(&as_is), "{kind:?}");
        assert_eq!(frames(&other), frames(&as_is));
    }

    let from = read(&plain);
    let set = |changes: &Json| {
        let mut file = Cursor::new(&plain);
        structure_set_from_segmentation(&from, &mut file, changes, &header, &env()).unwrap()
    };
    let images = |changes: &Json| {
        let told = read_structure_set(&set(changes)).unwrap().description;
        let sources = told["contours"]["source"].as_array().unwrap().iter();
        let named =
            |at: &Json| told["references"][at.as_u64().unwrap() as usize]["sopInstanceUid"].clone();
        sources.map(named).collect::<Vec<_>>()
    };
    assert_eq!(images(&turned), images(&own));
    let regions = read_structure_set(&set(&own)).unwrap();
    let back = |changes: &Json| {
        let made = segmentation_from_structure_set(&regions, &ct(true), changes, &env());
        images_of(&write_dicom_bytes(&mut made.unwrap().0).unwrap())
    };
    assert_eq!(back(&turned), back(&own));
    let mut many = ct(true);
    put_str(&mut many[0], tags::NUMBER_OF_FRAMES, VR::IS, "2147483647");
    let made = segmentation_from_structure_set(&regions, &many, &own, &env());
    assert!(made.unwrap_err().to_string().contains("at most"));
    let error = from_mask(&mask, &many, Binary, json!({})).unwrap_err();
    assert!(error.contains("at most"), "{error}");
    let mut short = mask.clone();
    short.dims[2] = 6;
    let error = from_mask(&short, &ct(true), Binary, json!({})).unwrap_err();
    assert!(error.contains("voxels"), "{error}");
}

#[test]
fn places_among_the_references_of_a_change_are_taken_as_they_are() {
    use SegmentationKind::{Binary, Fractional, LabelMap};
    let mask = mask_of(&nifti_mask([0, 1, 2], [false; 3], f32::from)).unwrap();
    let plain = from_mask(&mask, &ct(true), Binary, json!({})).unwrap();
    let (from, header) = (read(&plain), read_dicom_bytes(&plain).unwrap());
    let told = from.to_json();
    // As files may have them, with spaces.
    let named = |i: usize| json!({ "sopInstanceUid": format!(" 1.2.3.{i} "), "sopClassUid": "1.2.840.10008.5.1.4.1.1.2" });
    let references: Vec<Json> = (1..=5).rev().map(named).collect();
    let place = |source: &Json| {
        let uid = &told["references"][source.as_u64().unwrap() as usize]["sopInstanceUid"];
        let same = |r: &Json| r["sopInstanceUid"].as_str().map(str::trim) == uid.as_str();
        references.iter().position(same).unwrap()
    };
    let mut frames = told["frames"].clone();
    let sources = told["frames"]["source"].as_array().unwrap();
    frames["source"] = sources.iter().map(place).collect();
    // The planes are images 2 to 5, which are 3 to 0 here.
    let mut planes = told["planes"].as_array().unwrap().to_vec();
    for (at, plane) in planes.iter_mut().enumerate() {
        plane["source"] = json!(3 - at);
    }
    for (kind, explicit) in [
        (Fractional, json!({ "frames": frames })),
        (Fractional, json!({ "planes": planes })),
        (Fractional, json!({ "frames": frames, "planes": planes })),
        (LabelMap, json!({ "planes": planes })),
    ] {
        let convert = |more: &Json| {
            let mut changes = json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2" });
            for (key, value) in more.as_object().unwrap() {
                changes[key] = value.clone();
            }
            let mut file = Cursor::new(&plain);
            let made = convert_segmentation(&from, &mut file, kind, &changes, &header, &env());
            images_of(&write_dicom_bytes(&mut made.unwrap()).unwrap())
        };
        let mut explicit = explicit;
        explicit["references"] = json!(references);
        assert_eq!(convert(&explicit), convert(&json!({})), "{kind:?}");
    }
    let padded = json!({ "references": references });
    let written = from_mask(&mask, &ct(true), Binary, padded).unwrap();
    assert_eq!(images_of(&written), images_of(&plain));
}

#[test]
fn a_description_cannot_move_the_pixels() {
    use SegmentationKind::{Binary, LabelMap};
    let mask = mask_of(&nifti_mask([0, 1, 2], [false; 3], f32::from)).unwrap();
    let plain = from_mask(&mask, &ct(true), Binary, json!({})).unwrap();
    let (from, header) = (read(&plain), read_dicom_bytes(&plain).unwrap());
    let own = json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2" });
    let regions =
        structure_set_from_segmentation(&from, &mut Cursor::new(&plain), &own, &header, &env());
    let regions = read_structure_set(&regions.unwrap()).unwrap();
    // One of each way to make an object of pixels that lie on something.
    let make = |more: Json| -> [Result<Vec<u8>, String>; 5] {
        let mut changes = own.clone();
        for (key, value) in more.as_object().unwrap() {
            changes[key] = value.clone();
        }
        let file = || Cursor::new(&plain);
        let words = |e: SegmentationError| e.to_string();
        let env = env();
        let made = [
            build_segmentation_from_mask(&mask, &ct(true), Binary, &changes, &env),
            segmentation_from_structure_set(&regions, &ct(true), &changes, &env).map(|m| m.0),
            convert_segmentation(&from, &mut file(), LabelMap, &changes, &header, &env),
            structure_set_from_segmentation(&from, &mut file(), &changes, &header, &env),
            super::surface_segmentation_from_segmentation(
                &from,
                &mut file(),
                &changes,
                &header,
                &env,
            )
            .map(|m| m.0),
        ];
        made.map(|made| Ok(write_dicom_bytes(&mut made.map_err(words)?).unwrap()))
    };
    for (key, value) in [
        ("pixelSpacing", json!([0.4, 0.35])),
        ("frameOfReferenceUid", json!("1.2.99")),
        ("spacingBetweenSlices", json!(5)),
        ("rows", json!(32)),
        ("columns", json!(36)),
        ("layout", json!("image")),
    ] {
        for (way, made) in make(json!({ key: value })).into_iter().enumerate() {
            let error = made.unwrap_err();
            assert!(error.contains(key), "{way}: {error}");
        }
    }
    let same = make(
        json!({ "pixelSpacing": [0.8, 0.7001], "frameOfReferenceUid": " 1.2.9 ",
        "spacingBetweenSlices": 2.5, "rows": 33, "columns": 35, "layout": "planes",
        "type": "fractional" }),
    );
    let same: Vec<_> = same.into_iter().map(Result::unwrap).collect();
    for (at, kind) in [(0, Binary), (1, Binary), (2, LabelMap)] {
        let written = read(&same[at]);
        assert_eq!(
            (written.kind, written.pixel_spacing),
            (kind, Some([0.8, 0.7]))
        );
    }
    // Where a mask or a region lies follows from the images.
    let [of_mask, of_regions, ..] = make(json!({ "planes": [], "frames": { "plane": [7] } }));
    assert_eq!(images_of(&of_mask.unwrap()), images_of(&plain));
    assert_eq!(images_of(&of_regions.unwrap()), images_of(&plain));

    let of_another = json!({ "references": (1..=5).map(|i| json!({
        "sopInstanceUid": format!("1.2.3.{i}"), "seriesInstanceUid": "1.2.77" })).collect::<Vec<_>>() });
    let error = from_mask(&mask, &ct(true), Binary, of_another).unwrap_err();
    assert!(error.contains("references[0].seriesInstanceUid"), "{error}");
}

#[test]
fn changes_of_a_conversion_keep_what_the_pixels_mean() {
    use SegmentationKind::{Binary, Fractional, LabelMap};
    let mask = mask_of(&nifti_mask([0, 1, 2], [false; 3], f32::from)).unwrap();
    let labels = from_mask(&mask, &ct(true), LabelMap, json!({})).unwrap();
    let convert = |bytes: &[u8], kind, more: Json| {
        let mut changes = json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2" });
        for (key, value) in more.as_object().unwrap() {
            changes[key] = value.clone();
        }
        let header = read_dicom_bytes(bytes).unwrap();
        let file = &mut Cursor::new(bytes);
        let made = convert_segmentation(&read(bytes), file, kind, &changes, &header, &env());
        Ok::<_, String>(write_dicom_bytes(&mut made.map_err(|e| e.to_string())?).unwrap())
    };
    let named = |numbers: &[u16]| {
        let name = |n: &u16| json!({ "number": n, "label": format!("Organ {n}") });
        json!({ "segments": numbers.iter().map(name).collect::<Vec<_>>() })
    };
    // Segments go by their numbers, in whatever order they are described.
    let one = convert(&labels, Binary, named(&[7, 300])).unwrap();
    let other = convert(&labels, Binary, named(&[300, 0, 7])).unwrap();
    assert_eq!(
        read(&other).to_json()["segments"],
        read(&one).to_json()["segments"]
    );
    assert_eq!(read(&other).segments[0].label.as_deref(), Some("Organ 7"));
    assert_eq!(frames(&other), frames(&one));
    let error = convert(&labels, Binary, named(&[7, 300, 8])).unwrap_err();
    assert!(error.contains("describes 8"), "{error}");
    assert!(convert(&labels, Binary, named(&[7])).is_err());

    // 1 is all of a pixel, and stays it.
    let error = convert(&one, Fractional, json!({ "maxFractionalValue": 255 })).unwrap_err();
    assert!(error.contains("maxFractionalValue is 255"), "{error}");
    let shares = convert(&one, Fractional, json!({ "maxFractionalValue": 1 })).unwrap();
    assert!(convert(&shares, Fractional, json!({ "maxFractionalValue": 2 })).is_err());
    convert(&shares, Binary, json!({ "maxFractionalValue": 255 })).unwrap();
}

#[test]
fn a_mask_that_does_not_fit_is_refused() {
    use SegmentationKind::Binary;
    let bytes = nifti_mask([0, 1, 2], [false; 3], f32::from);
    let mask = mask_of(&bytes).unwrap();
    let problem = |mask: &MaskVolume, sources: &[InMemDicomObject]| {
        from_mask(mask, sources, Binary, json!({})).unwrap_err()
    };
    let with = |at: usize, value: f32| {
        let mut bytes = bytes.clone();
        bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
        mask_of(&bytes).unwrap()
    };
    for (moved, wanted) in [
        (with(280, -0.75), "aren't the images' pixels"),
        (with(292, 10.2), "aren't the images' pixels"),
        (with(292, 10.5 - 0.7), "only a part"),
        (with(292, 10.5 + 70.0), "where there is no image"),
    ] {
        let found = problem(&moved, &ct(true));
        assert!(found.contains(wanted), "{found}");
    }
    let found = problem(&mask, &ct(true)[..3]);
    assert!(found.contains("where there is no image"), "{found}");
    let twice: Vec<_> = ct(true).into_iter().chain(ct(true)).collect();
    assert!(problem(&mask, &twice).contains("one slice of the mask"));
    let nowhere = MaskVolume {
        to_patient: None,
        ..mask.clone()
    };
    assert!(problem(&nowhere, &ct(true)).contains("where it lies"));
    let empty = MaskVolume {
        samples: MaskSamples::Labels(vec![0; ROWS * COLUMNS * 5]),
        ..mask.clone()
    };
    assert!(problem(&empty, &ct(true)).contains("empty"));

    // The files.
    let refused = |bytes: &[u8]| mask_of(bytes).unwrap_err().to_string();
    assert!(refused(b"\x89PNG....").contains("neither"));
    assert!(refused(&bytes[..bytes.len() - 1]).contains("ends before"));
    let mut four = bytes.clone();
    four[40..42].copy_from_slice(&4i16.to_le_bytes());
    four[48..50].copy_from_slice(&2i16.to_le_bytes());
    assert!(refused(&four).contains("more than three"));
    let mut large = bytes.clone();
    for at in [42, 44, 46] {
        large[at..at + 2].copy_from_slice(&i16::MAX.to_le_bytes());
    }
    assert!(refused(&large).contains("too large"));
    let mut negative = bytes.clone();
    negative[352..356].copy_from_slice(&(-1f32).to_le_bytes());
    assert!(refused(&negative).contains("the value -1"));
}

/// An NRRD file, and one gzipped as a whole and in its data, of a cine: columns, rows, frames.
#[test]
fn an_nrrd_mask_without_a_place_is_pixel_for_pixel() {
    use std::io::Write;
    let gzip = |bytes: &[u8]| {
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        out.write_all(bytes).unwrap();
        out.finish().unwrap()
    };
    let cine = source_header_from_json(&json!({
        "SOPClassUID": "1.2.840.10008.5.1.4.1.1.3.1", "SOPInstanceUID": "1.2.3",
        "StudyInstanceUID": "1.2.1", "SeriesInstanceUID": "1.2.2",
        "Rows": 33, "Columns": 35, "NumberOfFrames": 3,
    }))
    .unwrap();
    let file = |data: &[u8], encoding: &str| {
        let mut bytes = format!(
            "NRRD0004\n# made here\ntype: unsigned short\ndimension: 3\nsizes: 35 33 3\nendian: big\nkey:=type: float\nencoding: {encoding}\n\n"
        )
        .into_bytes();
        bytes.extend_from_slice(data);
        bytes
    };
    let mut data = Vec::new();
    for at in 0..ROWS * COLUMNS * 3 {
        let value = u16::from(at >= ROWS * COLUMNS && at % COLUMNS > 30) * 2;
        data.extend(value.to_be_bytes());
    }
    for bytes in [
        file(&data, "raw"),
        file(&gzip(&data), "gzip"),
        gzip(&file(&data, "raw")),
    ] {
        let mask = mask_of(&bytes).unwrap();
        assert_eq!(mask.dims, [35, 33, 3]);
        let sources = std::slice::from_ref(&cine);
        let written = from_mask(&mask, sources, SegmentationKind::Binary, json!({})).unwrap();
        let json = read(&written).to_json();
        assert_eq!(json["layout"], "image");
        assert_eq!(json["frames"]["sourceFrame"], json!([1, 2]));
        assert_eq!(json["segments"][0]["label"], "Segment 2");
        for frame in frames(&written) {
            let right = |at: usize| u8::from(at % COLUMNS > 30);
            assert!(frame.iter().enumerate().all(|(at, &v)| v == right(at)));
        }
        let problem = from_mask(&mask, &ct(true), SegmentationKind::Binary, json!({})).unwrap_err();
        assert!(problem.contains("where it lies"), "{problem}");
    }
    let detached =
        b"NRRD0004\ntype: uchar\ndimension: 3\nsizes: 2 2 2\nencoding: raw\ndata file: a.raw\n\n";
    assert!(mask_of(detached)
        .unwrap_err()
        .to_string()
        .contains("another file"));
}

/// [`ct`] a second time: the next moment of the same series, in the same places.
fn moments() -> Vec<InMemDicomObject> {
    let mut later = ct(true);
    for (at, image) in later.iter_mut().enumerate() {
        put_str(
            image,
            tags::SOP_INSTANCE_UID,
            VR::UI,
            &format!("1.2.4.{}", at + 1),
        );
    }
    ct(true).into_iter().chain(later).collect()
}

fn converted(bytes: &[u8], kind: SegmentationKind) -> Result<Vec<u8>, String> {
    let changes = json!({ "sopInstanceUid": "1.9.5", "seriesInstanceUid": "1.9.6" });
    let header = read_dicom_bytes(bytes).unwrap();
    let mut source = Cursor::new(bytes);
    let made = convert_segmentation(&read(bytes), &mut source, kind, &changes, &header, &env());
    Ok(write_dicom_bytes(&mut made.map_err(|e| e.to_string())?).unwrap())
}

/// A segment on slice 1 in both moments, and one on slice 3 in the second alone.
#[test]
fn each_moment_of_a_4d_scan_keeps_its_own_segments() {
    let mut spec = small();
    spec["planes"] = json!([{ "source": 1 }, { "source": 6 }, { "source": 8 }]);
    spec["frames"] = json!({ "segment": [1, 1, 2, 2], "plane": [0, 1, 1, 2] });
    let pixels = [square(4), square(9), square(20), square(12)];
    let written = write(&spec, &moments(), &pixels).unwrap();
    let json = read(&written).to_json();
    assert_eq!(json["warnings"], json!([]));
    assert_eq!(json["planes"].as_array().unwrap().len(), 3);
    assert_eq!(json["planes"][0], json["planes"][1]);
    assert_eq!(json["frames"]["plane"], json!([0, 1, 1, 2]));
    assert_eq!(json["frames"]["source"], json!([1, 6, 6, 8]));

    // The numbers of a moment, not of both.
    let problem = converted(&written, SegmentationKind::LabelMap).unwrap_err();
    assert!(problem.contains("share a pixel"), "{problem}");
    let pixels = [square(4), square(9), vec![0; ROWS * COLUMNS], square(12)];
    let written = write(&spec, &moments(), &pixels).unwrap();
    let labels = converted(&written, SegmentationKind::LabelMap).unwrap();
    let json = read(&labels).to_json();
    assert_eq!(json["frames"]["source"], json!([1, 6, 8]));
    assert_eq!(json["frames"]["plane"], json!([0, 1, 2]));
    let doubled = |mask: Vec<u8>| mask.into_iter().map(|v| v * 2).collect::<Vec<_>>();
    assert_eq!(frames(&labels), [square(4), square(9), doubled(square(12))]);
    let back = converted(&labels, SegmentationKind::Binary).unwrap();
    assert_eq!(frames(&back), [square(4), square(9), square(12)]);
    assert_eq!(read(&back).to_json()["frames"]["source"], json!([1, 6, 8]));

    let volume = read(&written).read_volume(&mut Cursor::new(&written), &[1]);
    let problem = volume.unwrap_err().to_string();
    assert!(problem.contains("moments"), "{problem}");
}

/// Nothing tells the frames of one place apart: that is said, and a label map isn't made of them.
#[test]
fn frames_that_name_no_image_are_not_mixed() {
    let mut spec = small();
    let place = json!({ "position": [0, 0, 5], "orientation": [1, 0, 0, 0, 1, 0] });
    spec["planes"] = json!([place]);
    spec["references"] = json!([]);
    spec["frames"] = json!({ "segment": [1, 1], "plane": [0, 0] });
    let written = write(&spec, &ct(true), &[square(4), square(9)]).unwrap();
    let json = read(&written).to_json();
    assert_eq!(json["frames"]["plane"], json!([0, 0]));
    let warning = json["warnings"][0].as_str().unwrap();
    assert!(warning.contains("another frame of the same"), "{warning}");
    let problem = converted(&written, SegmentationKind::LabelMap).unwrap_err();
    assert!(problem.contains("which image each is of"), "{problem}");
}

/// Alone on its plane it is still of no known moment, also when it shares no pixel with the others.
#[test]
fn a_frame_of_no_known_moment_gets_into_no_label_map() {
    let mut spec = small();
    let place = json!({ "position": [-10.5, 20.25, 102.5], "orientation": [1, 0, 0, 0, 1, 0] });
    spec["planes"] = json!([{ "source": 1 }, { "source": 6 }, place]);
    spec["frames"] = json!({ "segment": [1, 1, 2], "plane": [0, 1, 2] });
    for third in [square(4), square(12)] {
        let written = write(&spec, &moments(), &[square(4), square(9), third]).unwrap();
        let json = read(&written).to_json();
        assert_eq!(json["frames"]["plane"], json!([0, 1, 2]));
        assert_eq!(json["frames"]["source"], json!([1, 6, -1]));
        let warning = json["warnings"][0].as_str().unwrap();
        assert!(warning.contains("which image they are of"), "{warning}");
        let made = converted(&written, SegmentationKind::LabelMap).map(|_| "a label map");
        let problem = made.unwrap_err();
        assert!(problem.contains("which image they are of"), "{problem}");
        // Yes or no for each pixel keeps them apart, as the file does.
        assert!(converted(&written, SegmentationKind::Binary).is_ok());
    }
}

/// Of two frames of one segment in one place the one that names no image isn't of the other's.
#[test]
fn a_frame_without_an_image_is_not_the_others() {
    let mut spec = small();
    let place = json!({ "position": [-10.5, 20.25, 102.5], "orientation": [1, 0, 0, 0, 1, 0] });
    spec["planes"] = json!([{ "source": 1 }, place]);
    spec["frames"] = json!({ "segment": [1, 1], "plane": [0, 1] });
    let written = write(&spec, &ct(true), &[square(4), square(9)]).unwrap();
    let json = read(&written).to_json();
    assert_eq!(json["frames"]["plane"], json!([0, 1]));
    let made = converted(&written, SegmentationKind::LabelMap).map(|_| "a label map");
    assert!(made.unwrap_err().contains("which image they are of"));
    // Two segments of one place are of one image as long as nothing speaks against it.
    spec["frames"] = json!({ "segment": [1, 2], "plane": [0, 1] });
    let written = write(&spec, &ct(true), &[square(4), square(9)]).unwrap();
    assert_eq!(read(&written).to_json()["frames"]["plane"], json!([0, 0]));
}

/// Two segments of one place that were drawn on images of two series are on both.
#[test]
fn images_of_two_series_share_a_plane() {
    let mut sources = moments();
    for image in &mut sources[5..] {
        put_str(image, tags::SERIES_INSTANCE_UID, VR::UI, "1.2.8");
    }
    let mut spec = small();
    spec["planes"] = json!([{ "source": 1 }, { "source": 6 }]);
    let written = write(&spec, &sources, &[square(4), square(9)]).unwrap();
    let json = read(&written).to_json();
    assert_eq!(json["planes"].as_array().unwrap().len(), 1);
    assert_eq!(json["frames"]["source"], json!([1, 6]));
}

/// Without Spacing Between Slices the slices are as far apart as they are thick, where that fits.
#[test]
fn slices_that_are_missing_are_empty() {
    let volume = |thickness: f64, heights: &[f64]| {
        let mut spec = small();
        let plane = |z: &f64| json!({ "position": [0, 0, z], "orientation": [1, 0, 0, 0, 1, 0] });
        spec["planes"] = heights.iter().map(plane).collect();
        spec["frames"] = json!({ "segment": vec![1; heights.len()], "plane": (0..heights.len()).collect::<Vec<_>>() });
        for (key, value) in [
            ("studyInstanceUid", json!("1.2.1")),
            ("frameOfReferenceUid", json!("1.2.9")),
            ("rows", json!(ROWS)),
            ("columns", json!(COLUMNS)),
            ("pixelSpacing", json!([1, 1])),
            ("sliceThickness", json!(thickness)),
        ] {
            spec[key] = value;
        }
        let written = write(&spec, &[], &vec![square(4); heights.len()]).unwrap();
        let read = read(&written).read_volume(&mut Cursor::new(&written), &[]);
        let volume = read.unwrap();
        (volume.dims.2, volume.geometry.step_mm)
    };
    assert_eq!(volume(1.0, &[10.0, 20.0]), (11, 1.0));
    assert_eq!(volume(2.5, &[10.0, 12.5, 25.0]), (7, 2.5));
    // Slices with room between them.
    assert_eq!(volume(3.0, &[10.0, 15.0, 20.0]), (3, 5.0));
    assert_eq!(volume(5.0, &[10.0, 12.5, 15.0]), (3, 2.5));
}

#[test]
fn images_that_do_not_belong_together_are_refused() {
    let problem = |tag, vr, value: &str| {
        let mut sources = ct(true);
        put_str(&mut sources[1], tag, vr, value);
        problem_of(&small(), &sources, &[square(4), square(9)])
    };
    let found = problem(tags::PATIENT_ID, VR::LO, "P2");
    assert!(found.contains("image 2 is of another patient"), "{found}");
    let found = problem(tags::STUDY_INSTANCE_UID, VR::UI, "1.2.77");
    assert!(found.contains("image 2 is of another study"), "{found}");
    let found = problem(tags::FRAME_OF_REFERENCE_UID, VR::UI, "1.2.77");
    assert!(
        found.contains("planes[1].source: the image is in another Frame"),
        "{found}"
    );
    let found = problem(tags::PIXEL_SPACING, VR::DS, "0.4\\0.35");
    assert!(found.contains("another Pixel Spacing"), "{found}");
    let found = problem(tags::ROWS, VR::US, "7");
    assert!(found.contains("another size"), "{found}");
    // Also when the caller states one of both.
    let mut spec = small();
    spec["pixelSpacing"] = json!([0.8, 0.7]);
    let mut sources = ct(true);
    put_str(&mut sources[1], tags::PIXEL_SPACING, VR::DS, "0.4\\0.35");
    let found = problem_of(&spec, &sources, &[square(4), square(9)]);
    assert!(found.contains("another Pixel Spacing"), "{found}");
}

/// Planes of a later frame go by that frame, not by the first one of the file.
#[test]
fn planes_of_a_later_frame_have_its_spacing() {
    let mut image = ct(true).remove(1);
    let measures = |spacing: &str| {
        let mut item = InMemDicomObject::new_empty();
        put_str(&mut item, tags::PIXEL_SPACING, VR::DS, spacing);
        let mut frame = InMemDicomObject::new_empty();
        put_sequence(&mut frame, tags::PIXEL_MEASURES_SEQUENCE, vec![item]);
        frame
    };
    image.remove_element(tags::PIXEL_SPACING);
    put_str(&mut image, tags::NUMBER_OF_FRAMES, VR::IS, "3");
    let groups = ["1\\1", "2\\2", "3\\3"].map(measures).to_vec();
    put_sequence(
        &mut image,
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        groups,
    );
    let on = |frames: &[u32]| {
        let mut spec = small();
        spec["planes"] = frames
            .iter()
            .map(|f| json!({ "source": 0, "sourceFrame": f }))
            .collect();
        spec["frames"] = json!({ "segment": vec![1; frames.len()], "plane": (0..frames.len()).collect::<Vec<_>>() });
        spec["pixelSpacing"] = json!([2, 2]);
        write(
            &spec,
            std::slice::from_ref(&image),
            &vec![square(4); frames.len()],
        )
    };
    let written = on(&[1]).unwrap();
    assert_eq!(read(&written).pixel_spacing, Some([2.0, 2.0]));
    let found = on(&[1, 2]).unwrap_err().to_string();
    assert!(found.contains("another Pixel Spacing"), "{found}");
}

#[test]
fn attributes_keep_the_patient() {
    let pixels = [square(4), square(9)];
    let with = |attributes: Json, patient: Json| {
        let mut spec = small();
        spec["attributes"] = attributes;
        spec["patient"] = patient;
        write(&spec, &ct(true), &pixels).map_err(|e| e.to_string())
    };
    let id = |id: &str| json!({ "00100020": { "vr": "LO", "Value": [id] } });
    let name =
        |name: &str| json!({ "00100010": { "vr": "PN", "Value": [{ "Alphabetic": name }] } });
    for wrong in [id("P2"), name("C^D")] {
        let problem = with(wrong, json!({})).unwrap_err();
        assert!(problem.contains("than the source images"), "{problem}");
    }
    for right in [id("P1"), name("A^B"), name("A^B^^^")] {
        with(right, json!({})).unwrap();
    }
    let corrected = with(id("P2"), json!({ "patientId": "P2" })).unwrap();
    assert_eq!(read(&corrected).to_json()["patientId"], "P2");
}

/// Values of a label map that no segment describes become segments of their own.
#[test]
fn undescribed_values_are_kept_in_a_conversion() {
    let mut spec = small();
    spec["type"] = json!("labelmap");
    spec["planes"] = json!([{ "source": 1 }]);
    spec["frames"] = json!({ "plane": [0] });
    let mut labels: Vec<u8> = square(4);
    labels[0] = 2;
    let written = write(&spec, &ct(true), &[labels.clone()]).unwrap();
    // The pixels are at the end; 9 is no segment.
    let mut bytes = written.clone();
    let from = bytes.len() - (ROWS * COLUMNS).next_multiple_of(2);
    assert_eq!(bytes[from], 2);
    bytes[from] = 9;
    let binary = converted(&bytes, SegmentationKind::Binary).unwrap();
    let json = read(&binary).to_json();
    assert_eq!(json["segments"][2]["label"], "Value 9");
    assert_eq!(json["frames"]["segment"], json!([1, 3]));
    assert_eq!(
        frames(&binary)[1]
            .iter()
            .map(|&v| u32::from(v))
            .sum::<u32>(),
        1
    );
}

/// That pixels are those of the image is said when the original says it.
#[test]
fn a_conversion_claims_no_more_than_the_original() {
    let preserved = |bytes: &[u8]| {
        let object = read_dicom_bytes(bytes).unwrap();
        let frame = &items_of(&object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)[0];
        let derivation = &items_of(frame, tags::DERIVATION_IMAGE_SEQUENCE)[0];
        let source = &items_of(derivation, tags::SOURCE_IMAGE_SEQUENCE)[0];
        text_of(source, tags::SPATIAL_LOCATIONS_PRESERVED)
    };
    let pixels = [square(4), square(9)];
    let mut spec = small();
    let written = write(&spec, &ct(true), &pixels).unwrap();
    let kind = SegmentationKind::Fractional;
    assert_eq!(
        preserved(&converted(&written, kind).unwrap()).as_deref(),
        Some("YES")
    );
    spec["spatialLocationsPreserved"] = json!(false);
    let written = write(&spec, &ct(true), &pixels).unwrap();
    assert_eq!(preserved(&converted(&written, kind).unwrap()), None);
    // Its images are named for the whole, by none of its frames.
    let mut object = read_dicom_bytes(&written).unwrap();
    let mut groups = items_of(&object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE).to_vec();
    for frame in &mut groups {
        frame.remove_element(tags::DERIVATION_IMAGE_SEQUENCE);
    }
    put_sequence(
        &mut object,
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        groups,
    );
    let bare = write_dicom_bytes(&mut object).unwrap();
    let header = read_dicom_bytes(&bare).unwrap();
    let mut source = Cursor::new(&bare);
    let changes = json!({ "sopInstanceUid": "1.9.5", "seriesInstanceUid": "1.9.6",
        "frames": { "segment": [1, 2], "plane": [0, 1], "source": [0, 0] } });
    let made = convert_segmentation(&read(&bare), &mut source, kind, &changes, &header, &env());
    assert_eq!(
        preserved(&write_dicom_bytes(&mut made.unwrap()).unwrap()),
        None
    );
}

/// Images that don't all say where they lie, or in which order they are.
#[test]
fn a_mask_is_not_put_on_images_by_their_file_order() {
    use SegmentationKind::Binary;
    let mask = mask_of(&nifti_mask([0, 1, 2], [false; 3], f32::from)).unwrap();
    let nowhere = MaskVolume {
        to_patient: None,
        ..mask.clone()
    };
    let without = |tag, which: &[usize]| {
        let mut sources = ct(true);
        sources.reverse();
        for (at, image) in sources.iter_mut().enumerate() {
            put_str(image, tags::INSTANCE_NUMBER, VR::IS, &(5 - at).to_string());
            if which.contains(&at) {
                image.remove_element(tag);
            }
        }
        sources
    };
    let problem = |mask: &MaskVolume, sources: &[InMemDicomObject]| {
        from_mask(mask, sources, Binary, json!({})).unwrap_err()
    };
    for (tag, which, wanted) in [
        (
            tags::FRAME_OF_REFERENCE_UID,
            0,
            "image 1 (1.2.3.5) has a position",
        ),
        (
            tags::IMAGE_POSITION_PATIENT,
            2,
            "image 3 (1.2.3.3), frame 0",
        ),
        (tags::PIXEL_SPACING, 1, "image 2 (1.2.3.4), frame 0"),
    ] {
        let sources = without(tag, &[which]);
        for mask in [&mask, &nowhere] {
            let found = problem(mask, &sources);
            assert!(found.contains(wanted), "{found}");
        }
    }
    let mut sources = without(tags::IMAGE_POSITION_PATIENT, &[0, 1, 2, 3, 4]);
    let found = problem(&mask, &sources);
    assert!(found.contains("one image at a time"), "{found}");
    // By their Instance Number, whatever the order of the files.
    let written = from_mask(&nowhere, &sources, Binary, json!({})).unwrap();
    let json = read(&written).to_json();
    let named = |at: usize| {
        let source = json["frames"]["source"][at].as_u64().unwrap() as usize;
        json["references"][source]["sopInstanceUid"].clone()
    };
    assert_eq!([named(0), named(1)], ["1.2.3.2", "1.2.3.3"]);
    put_str(&mut sources[1], tags::INSTANCE_NUMBER, VR::IS, "5");
    assert!(problem(&nowhere, &sources).contains("the same Instance Number"));
    sources[1].remove_element(tags::INSTANCE_NUMBER);
    assert!(problem(&nowhere, &sources).contains("image 2 (1.2.3.4) has neither"));
}

#[test]
fn an_nrrd_file_can_have_something_before_its_data() {
    use std::io::Write;
    let file = |fields: &str, data: &[u8]| {
        let head = format!("NRRD0004\ntype: uchar\ndimension: 3\nsizes: 2 2 1\n{fields}\n\n");
        [head.as_bytes(), data].concat()
    };
    let gzip = |bytes: &[u8]| {
        let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        out.write_all(bytes).unwrap();
        out.finish().unwrap()
    };
    let packed = gzip(&[9, 9, 9, 1, 2, 3, 4]);
    for bytes in [
        file("encoding: raw\nbyte skip: 3", &[9, 9, 9, 1, 2, 3, 4]),
        file("encoding: raw\nline skip: 2", b"one\ntwo\n\x01\x02\x03\x04"),
        file(
            "encoding: raw\nlineskip: 1\nbyteskip: 1",
            b"one\n\x09\x01\x02\x03\x04",
        ),
        file("encoding: gzip\nbyte skip: 3", &packed),
        file(
            "encoding: gzip\nline skip: 1\nbyte skip: 3",
            &[b"one\n", &packed[..]].concat(),
        ),
    ] {
        let samples = mask_of(&bytes).unwrap().samples;
        assert_eq!(samples, MaskSamples::Labels(vec![1, 2, 3, 4]));
    }
    let problem = |fields: &str| mask_of(&file(fields, &[1; 7])).unwrap_err().to_string();
    assert!(problem("encoding: raw\nbyte skip: -1").contains("byte skip"));
    assert!(problem("encoding: raw\nbyte skip: 90").contains("ends before"));
}

/// A region of a 4D scan is on the image that it names.
#[test]
fn a_contour_is_on_the_image_that_it_names() {
    let set = |source: Json| {
        let spec = json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2",
            "rois": [{ "number": 1, "label": "Tumour" }], "contours": { "roi": [1], "source": source } });
        // Slice 1, from the image's corner on.
        let points = [-10.5, 20.25, 102.5, 0.0, 20.25, 102.5, 0.0, 30.0, 102.5];
        let made = super::build_structure_set(&spec, &moments(), &env(), &points, &[0, 3]);
        read_structure_set(&made.unwrap()).unwrap()
    };
    let changes = json!({ "sopInstanceUid": "1.9.3", "seriesInstanceUid": "1.9.4" });
    let named = |source: Json, sources: &[InMemDicomObject]| {
        let made = segmentation_from_structure_set(&set(source), sources, &changes, &env())?;
        let bytes = write_dicom_bytes(&mut { made.0 }).unwrap();
        Ok::<_, SegmentationError>(images_of(&bytes)[0].0.clone())
    };
    assert_eq!(named(json!([6]), &moments()).unwrap(), "1.2.4.2");
    assert_eq!(named(json!([1]), &moments()).unwrap(), "1.2.3.2");
    let problem = named(json!([-1]), &moments()).unwrap_err().to_string();
    assert!(problem.contains("those of one moment"), "{problem}");
    assert_eq!(named(json!([-1]), &ct(true)).unwrap(), "1.2.3.2");
}

#[test]
fn the_step_between_slices_is_that_of_the_images_positions() {
    let mut sources = ct(true);
    for source in &mut sources {
        put_str(source, tags::SPACING_BETWEEN_SLICES, VR::DS, "1");
    }
    let mask = mask_of(&nifti_mask([0, 1, 2], [false; 3], f32::from)).unwrap();
    let written = from_mask(&mask, &sources, SegmentationKind::Binary, json!({})).unwrap();
    assert_eq!(read(&written).to_json()["spacingBetweenSlices"], 2.5);
    let written = write(&small(), &sources, &[square(4), square(9)]).unwrap();
    assert_eq!(read(&written).to_json()["spacingBetweenSlices"], 2.5);
}
