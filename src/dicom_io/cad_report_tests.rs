//! Mammography CAD SR: a description written and read again, the tree that the template asks for, and what is refused.

use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use serde_json::{json, Value as Json};

use super::cad_report::read_cad_report;
use super::cad_report_write::build_cad_report;
use super::spatial_registration::{items_of, text_of};
use super::{read_dicom_bytes, source_header_from_json, write_dicom_bytes, ObjectBuildEnv};

const MG: &str = "1.2.840.10008.5.1.4.1.1.1.2";

fn code(value: &str, scheme: &str, meaning: &str) -> Json {
    json!({ "codeValue": value, "codingSchemeDesignator": scheme, "codeMeaning": meaning })
}

fn density() -> Json {
    code("129793001", "SCT", "Mammography breast density")
}

fn cluster() -> Json {
    code("129769006", "SCT", "Calcification Cluster")
}

/// A left MLO, and a left CC that is a tomosynthesis of 40 frames.
fn sources() -> Vec<InMemDicomObject> {
    let view = |value, meaning, modifiers: Json| json!([{ "CodeValue": value, "CodingSchemeDesignator": "SCT", "CodeMeaning": meaning, "ViewModifierCodeSequence": modifiers }]);
    let magnified = json!([{ "CodeValue": "399163009", "CodingSchemeDesignator": "SCT", "CodeMeaning": "Magnification" }]);
    let image = |n: u32, view: Json, frames: u32| {
        source_header_from_json(&json!({
            "SOPClassUID": MG, "SOPInstanceUID": format!("1.2.9.{n}.1"), "SeriesInstanceUID": format!("1.2.9.{n}"),
            "StudyInstanceUID": "1.2", "PatientName": "SYNTHETIC^CAD", "PatientID": "SYN-1", "StudyDate": "20261201",
            "StudyTime": "101500", "ContentDate": "20261201", "ContentTime": "101600", "ImageLaterality": "L",
            "PatientOrientation": "A\\FL", "ImagerPixelSpacing": "0.07\\0.08", "Rows": 3328, "Columns": 2560,
            "NumberOfFrames": frames.to_string(), "ViewCodeSequence": view,
        }))
        .unwrap()
    };
    vec![
        image(1, view("399368009", "medio-lateral oblique", magnified), 1),
        image(2, view("399162004", "cranio-caudal", json!([])), 40),
    ]
}

fn spec() -> Json {
    json!({
        "sopInstanceUid": "1.2.3.4", "seriesInstanceUid": "1.2.3",
        "algorithm": { "name": "Finder", "version": "2.1", "manufacturer": "Synthetic", "parameters": ["sensitivity=high", "a\\b"] },
        "impression": { "properties": [
            { "name": code("111005", "DCM", "Assessment Category"), "code": code("111175", "DCM", "0 - Need additional imaging evaluation"),
              "properties": [{ "name": code("272741003", "SCT", "Laterality"), "code": code("80248007", "SCT", "Left breast") }] },
        ] },
        "detections": [
            { "finding": density(), "images": [0, 1] },
            { "finding": cluster(), "images": [0], "maximumOperatingPoint": 3, "recommendedOperatingPoint": 1 },
            { "finding": cluster(), "images": [1], "succeeded": false },
        ],
        "analyses": [{ "analysis": code("133885008", "SCT", "Spatial proximity analysis"), "images": [0, 1],
            "algorithm": { "name": "Joiner", "version": "1" } }],
        "findings": [
            { "finding": cluster(), "intent": "optional", "operatingPoint": 2, "image": 0, "center": [100.5, 200.25],
              "outline": { "type": "POLYLINE", "points": [[90, 190], [110, 190], [110, 210], [90, 190]] },
              "certainty": 87.5, "probabilityOfCancer": 12, "trackingId": "Cluster 1", "trackingUid": "1.2.77",
              "properties": [{ "name": code("111038", "DCM", "Number of calcifications"), "number": 7, "unit": code("1", "UCUM", "no units") }],
              "parts": [{ "finding": code("129770007", "SCT", "Individual Calcification"), "image": 0, "center": [101, 201] }] },
            { "kind": "composite", "finding": code("129788004", "SCT", "Mammographic breast mass"), "relation": "spatial",
              "scope": "several-images", "certainty": 60, "algorithm": { "name": "Joiner", "version": "1" },
              "parts": [
                { "finding": density(), "image": 0, "center": [300, 400], "intent": "not-for-presentation" },
                { "finding": density(), "image": 1, "frame": 11, "center": [310, 420],
                  "shapes": [{ "name": code("103339001", "SCT", "Long axis"), "type": "POLYLINE", "points": [[300, 420], [320, 420]] }] },
              ] },
        ],
    })
}

fn build(spec: &Json) -> Result<DefaultDicomObject, String> {
    let env = ObjectBuildEnv {
        date: "20261229".to_owned(),
        time: "083000".to_owned(),
        new_uid: None,
    };
    let mut object = build_cad_report(spec, &sources(), &env).map_err(|e| e.to_string())?;
    let bytes = write_dicom_bytes(&mut object).unwrap();
    Ok(read_dicom_bytes(&bytes).unwrap())
}

fn refused(change: impl FnOnce(&mut Json)) -> String {
    let mut spec = spec();
    change(&mut spec);
    build(&spec).unwrap_err()
}

/// The tree as lines: how deep, the relationship, the type, the code of the name, and the value.
fn lines(item: &InMemDicomObject, depth: usize, out: &mut Vec<String>) {
    let value = |tag| {
        let code = items_of(item, tag).first()?;
        text_of(code, tags::CODE_VALUE)
    };
    let mut parts = vec![
        text_of(item, tags::RELATIONSHIP_TYPE),
        text_of(item, tags::VALUE_TYPE),
        value(tags::CONCEPT_NAME_CODE_SEQUENCE),
        value(tags::CONCEPT_CODE_SEQUENCE).map(|value| format!("= {value}")),
    ];
    let place = item.get(tags::REFERENCED_CONTENT_ITEM_IDENTIFIER);
    parts.push(place.map(|p| format!("-> {}", p.to_str().unwrap().replace('\\', "."))));
    let parts: Vec<_> = parts.into_iter().flatten().collect();
    out.push(format!("{}{}", "  ".repeat(depth), parts.join(" ")));
    for child in items_of(item, tags::CONTENT_SEQUENCE) {
        lines(child, depth + 1, out);
    }
}

#[test]
fn what_was_written_reads_the_same_and_can_be_written_again() {
    let read = read_cad_report(&build(&spec()).unwrap()).unwrap();
    assert_eq!(read["warnings"], json!([]));
    assert_eq!(read["summary"]["codeValue"], "111244");
    assert_eq!(read["detectionStatus"], "partially-succeeded");
    assert_eq!(read["analysisStatus"], "succeeded");
    assert_eq!(read["patientId"], "SYN-1");
    let first = &read["references"][0];
    assert_eq!(first["seriesInstanceUid"], "1.2.9.1");
    assert_eq!(first["laterality"]["codeValue"], "80248007");
    assert_eq!(first["view"]["codeValue"], "399368009");
    assert_eq!(first["viewModifiers"][0]["codeValue"], "399163009");
    assert_eq!(first["pixelSpacing"], json!([0.07, 0.08]));
    assert_eq!(first["patientOrientation"], json!(["A", "FL"]));
    assert_eq!(read["detections"][1]["maximumOperatingPoint"], 3);
    assert_eq!(read["detections"][2]["succeeded"], false);
    assert_eq!(read["detections"][0]["images"], json!([0, 1]));

    let one = &read["findings"][0];
    let given = &spec()["findings"][0];
    for key in ["finding", "intent", "center", "trackingId", "trackingUid"] {
        assert_eq!(one[key], given[key], "{key}");
    }
    assert_eq!(one["certainty"], 87.5);
    assert_eq!(one["operatingPoint"], 2);
    assert_eq!(one["algorithm"], spec()["algorithm"]);
    assert_eq!(one["outline"]["points"][3], json!([90.0, 190.0]));
    assert_eq!(one["properties"][0]["number"], 7.0);
    assert_eq!(one["parts"][0]["center"], json!([101.0, 201.0]));
    let two = &read["findings"][1];
    assert_eq!(
        (&two["relation"], &two["scope"]),
        (&json!("spatial"), &json!("several-images"))
    );
    assert_eq!(two["parts"][0]["intent"], "not-for-presentation");
    assert_eq!(
        (&two["parts"][1]["image"], &two["parts"][1]["frame"]),
        (&json!(1), &json!(11))
    );
    assert_eq!(
        two["parts"][1]["shapes"][0]["name"]["codeMeaning"],
        "Long axis"
    );

    // The description of a file is one to write, also without its images.
    let env = ObjectBuildEnv {
        date: "20261229".to_owned(),
        time: "083000".to_owned(),
        new_uid: None,
    };
    let mut read = read;
    read["findings"][1]["impressionIntent"] = json!("not-for-presentation");
    read["references"][1]["studyInstanceUid"] = json!("1.7");
    let mut again = build_cad_report(&read, &[], &env).unwrap();
    let bytes = write_dicom_bytes(&mut again).unwrap();
    let again = read_cad_report(&read_dicom_bytes(&bytes).unwrap()).unwrap();
    assert_eq!(again["findings"], read["findings"]);
    assert_eq!(again["references"], read["references"]);
    assert_eq!(again["detections"], read["detections"]);
    assert_eq!(again["impression"], read["impression"]);
    assert_eq!(again["patient"], read["patient"]);
    assert_eq!(again["patient"]["patientName"], "SYNTHETIC^CAD");
    assert_eq!(again["study"], read["study"]);
    assert_eq!(again["study"]["studyDate"], "20261201");
}

#[test]
fn the_tree_is_that_of_the_template() {
    let mut spec = spec();
    spec["findings"].as_array_mut().unwrap().pop();
    spec["findings"][0].as_object_mut().unwrap().remove("parts");
    spec["impression"] = Json::Null;
    spec["analyses"] = json!([]);
    let object = build(&spec).unwrap();
    let mut out = Vec::new();
    lines(&object, 0, &mut out);
    let algorithm = ["111001", "111003", "122405", "111002", "111002"];
    let algorithm = |depth: usize| {
        algorithm.map(|code| format!("{}HAS PROPERTIES TEXT {code}", "  ".repeat(depth)))
    };
    let at = out.iter().position(|line| line.contains("CODE 111017"));
    let mut wanted: Vec<String> = [
        "  CONTAINS CODE 111017 = 111244",
        "    INFERRED FROM CONTAINER 111034",
        "      HAS CONCEPT MOD CODE 111056 = 111151",
        "      CONTAINS CODE 111059 = 129769006",
        "        HAS CONCEPT MOD CODE 111056 = 111151",
        "          HAS PROPERTIES NUM 111071",
        "        HAS OBS CONTEXT TEXT 112039",
        "        HAS OBS CONTEXT UIDREF 112040",
    ]
    .map(str::to_owned)
    .to_vec();
    wanted.extend(algorithm(4));
    wanted.extend(
        [
            "        HAS PROPERTIES NUM 111012",
            "        HAS PROPERTIES NUM 111047",
            "        HAS PROPERTIES SCOORD 111010",
            "          SELECTED FROM -> 1.2.1",
            "        HAS PROPERTIES SCOORD 111041",
            "          SELECTED FROM -> 1.2.1",
            "        HAS PROPERTIES NUM 111038",
            "  CONTAINS CODE 111064 = 111223",
            "    INFERRED FROM CONTAINER 111063",
            "      CONTAINS CODE 111022 = 129793001",
        ]
        .map(str::to_owned),
    );
    wanted.extend(algorithm(4));
    wanted.push("        HAS PROPERTIES -> 1.2.1".to_owned());
    assert_eq!(out[at.unwrap()..][..wanted.len()], wanted);
    assert_eq!(out[0], "CONTAINER 111036");
    assert_eq!(out[1], "  HAS CONCEPT MOD CODE 121049 = en");
    assert_eq!(out[2], "  CONTAINS CONTAINER 111028");
    assert_eq!(out[3], "    CONTAINS IMAGE");
    assert_eq!(out.last().unwrap(), "  CONTAINS CODE 111065 = 111225");

    let template = &items_of(&object, tags::CONTENT_TEMPLATE_SEQUENCE)[0];
    assert_eq!(
        text_of(template, tags::TEMPLATE_IDENTIFIER).unwrap(),
        "4000"
    );
    let studies = items_of(&object, tags::CURRENT_REQUESTED_PROCEDURE_EVIDENCE_SEQUENCE);
    let series = items_of(&studies[0], tags::REFERENCED_SERIES_SEQUENCE);
    assert_eq!((studies.len(), series.len()), (1, 2));
    assert_eq!(items_of(&series[0], tags::REFERENCED_SOP_SEQUENCE).len(), 1);
}

#[test]
fn nothing_found_and_a_failure_are_told() {
    let mut spec = spec();
    spec["findings"] = json!([]);
    spec["analyses"] = json!([]);
    let summary = |detections: Json| {
        let mut spec = spec.clone();
        spec["detections"] = detections;
        let read = read_cad_report(&build(&spec).unwrap()).unwrap();
        let text = |key: &Json| key.as_str().unwrap().to_owned();
        (
            text(&read["summary"]["codeValue"]),
            text(&read["detectionStatus"]),
        )
    };
    let of = |code: &str, status: &str| (code.to_owned(), status.to_owned());
    let good = json!({ "finding": density() });
    let bad = json!({ "finding": cluster(), "succeeded": false });
    assert_eq!(summary(json!([good])), of("111241", "succeeded"));
    assert_eq!(summary(json!([bad])), of("111245", "failed"));
    assert_eq!(
        summary(json!([good, bad])),
        of("111243", "partially-succeeded")
    );
}

#[test]
fn findings_without_a_place_and_with_rules_of_their_own() {
    let mut spec = spec();
    let outline = json!({ "name": code("111007", "DCM", "Breast Outline Including Pectoral Muscle Tissue"),
        "type": "POLYLINE", "points": [[0, 0], [500, 900], [0, 1800]] });
    spec["findings"] = json!([
        { "finding": code("129715009", "SCT", "Breast composition"),
          "properties": [{ "name": code("111046", "DCM", "Percent Fibroglandular Tissue"), "number": 31, "unit": code("%", "UCUM", "%") }] },
        { "finding": code("111100", "DCM", "Breast geometry"), "image": 0, "shapes": [outline] },
        { "finding": code("111101", "DCM", "Image Quality"), "image": 1,
          "properties": [{ "name": code("111052", "DCM", "Quality Finding"), "code": code("111208", "DCM", "Motion blur") }] },
    ]);
    let read = read_cad_report(&build(&spec).unwrap()).unwrap();
    assert_eq!(read["warnings"], json!([]));
    assert_eq!(read["findings"][0].get("image"), None);
    assert_eq!(
        read["findings"][1]["shapes"][0]["points"][1],
        json!([500.0, 900.0])
    );
    assert_eq!(read["findings"][2]["image"], 1);
}

#[test]
fn a_description_that_would_mislead_is_refused() {
    let first = |spec: &mut Json, key: &str, value: Json| spec["findings"][0][key] = value;
    for (error, wanted) in [
        (
            refused(|s| s["patient"] = json!({ "patientId": "SYN-2" })),
            "patient.patientId is SYN-2, but the images are of the patient SYN-1",
        ),
        (
            refused(|s| first(s, "center", json!([3000, 10]))),
            "findings[0].center has the point 3000, 10, which isn't on image 0",
        ),
        (
            refused(|s| first(s, "center", Json::Null)),
            "findings[0].center is missing",
        ),
        (
            refused(|s| first(s, "image", Json::Null)),
            "findings[0].image is missing",
        ),
        (
            refused(|s| first(s, "image", json!(2))),
            "findings[0].image is 2, which is no image",
        ),
        (
            refused(|s| first(s, "frame", json!(1))),
            "findings[0].frame is 1, which image 0 doesn't have",
        ),
        (
            refused(|s| first(s, "certainty", json!(101))),
            "findings[0].certainty must be from 0 to 100",
        ),
        (
            refused(|s| first(s, "operatingPoint", json!(4))),
            "findings[0].operatingPoint must be from 1 to 3",
        ),
        (
            refused(|s| first(s, "intent", json!("maybe"))),
            "findings[0].intent must be one of required, optional, not-for-presentation",
        ),
        (
            refused(|s| {
                first(
                    s,
                    "parts",
                    json!([{ "finding": density(), "image": 0, "center": [1, 1] }]),
                )
            }),
            "findings[0].parts[0].finding must be an individual calcification: it is in a cluster",
        ),
        (
            refused(|s| {
                s["findings"][1]["parts"]
                    .as_array_mut()
                    .unwrap()
                    .truncate(1)
            }),
            "findings[1].parts must be two or more",
        ),
        (
            refused(|s| s["detections"] = json!([{ "finding": density(), "images": [0] }])),
            "findings[0].operatingPoint: no detection of this finding has a maximumOperatingPoint",
        ),
        (
            refused(|s| {
                s["analyses"] = json!([]);
                s["detections"][0]["images"] = json!([0]);
                s["detections"][2]["images"] = json!([0])
            }),
            "image 1 is in no detection and no analysis",
        ),
        (
            refused(|s| {
                s["analyses"] = json!([]);
                s["detections"] = json!([])
            }),
            "detections is missing",
        ),
        (
            refused(|s| {
                s["analyses"] = json!([]);
                s["detections"] = json!([{ "finding": density(), "succeeded": false }])
            }),
            "there are findings, but no detection and no analysis succeeded",
        ),
        (
            refused(|s| {
                s.as_object_mut().unwrap().remove("algorithm");
            }),
            "detections[0].algorithm is missing",
        ),
        (
            refused(|s| s["findings"][0]["properties"][0]["text"] = json!("7")),
            "findings[0].properties[0]. must have one of code, number, text and date",
        ),
    ] {
        assert!(error.contains(wanted), "{error:?} doesn't say {wanted:?}");
    }
}

#[test]
fn a_property_keeps_its_date_and_a_vendors_code_is_not_the_standards() {
    let mut spec = spec();
    let properties = json!([
        { "name": code("111056", "99CAD", "Vendor score"), "number": 4.0, "unit": code("1", "UCUM", "no units") },
        { "name": code("P1", "99CAD", "Date of the prior"), "date": "20251104" },
    ]);
    spec["findings"][0]["properties"] = properties.clone();
    let object = build(&spec).unwrap();
    let mut tree = Vec::new();
    lines(&object, 0, &mut tree);
    assert!(
        tree.iter().any(|line| line.ends_with("DATE P1")),
        "{tree:#?}"
    );
    let read = read_cad_report(&object).unwrap();
    assert_eq!(read["findings"][0]["properties"], properties);
    assert_eq!(read["findings"][0]["intent"], "optional");
    assert_eq!(read["warnings"], json!([]));
    for wrong in ["2025-11-04", "20251304", "20251100"] {
        let error = refused(|spec| {
            spec["findings"][0]["properties"] =
                json!([{ "name": code("P1", "99CAD", "Date of the prior"), "date": wrong }]);
        });
        assert!(error.contains("must be a date, YYYYMMDD"), "{error}");
    }
}

#[test]
fn an_image_that_a_finding_cannot_name_is_refused() {
    let error = refused(|spec| {
        spec["findings"] = json!([{ "finding": code("129715009", "SCT", "Breast composition"), "image": 1,
            "properties": [{ "name": code("111046", "DCM", "Percent Fibroglandular Tissue"), "number": 31, "unit": code("%", "UCUM", "%") }] }]);
    });
    assert!(
        error.contains("image is there without a center or a shape"),
        "{error}"
    );
}

#[test]
fn a_place_that_the_report_cannot_hold_is_refused() {
    let mut spec = spec();
    spec["findings"][0]["center"] = json!([1e100, 1]);
    spec["references"] = json!([
        { "sopClassUid": MG, "sopInstanceUid": "1.2.9.1.1", "seriesInstanceUid": "1.2.9.1" },
        { "sopClassUid": MG, "sopInstanceUid": "1.2.9.2.1", "seriesInstanceUid": "1.2.9.2" },
    ]);
    let error = build_cad_report(&spec, &[], &ObjectBuildEnv::system()).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("center has a number that is too large"),
        "{error}"
    );
}

#[test]
fn another_class_is_refused_and_a_broken_report_is_told() {
    let mut object = build(&spec()).unwrap();
    object.remove_element(tags::CONTENT_SEQUENCE);
    let read = read_cad_report(&object).unwrap();
    assert_eq!(read["findings"], json!([]));
    assert_eq!(
        read["warnings"],
        json!([
            "there is no image library",
            "there is no summary of the findings"
        ])
    );
    super::spatial_registration::put_str(
        &mut object,
        tags::SOP_CLASS_UID,
        dcmnorm_core::VR::UI,
        MG,
    );
    let error = read_cad_report(&object).unwrap_err().to_string();
    assert!(error.starts_with("not a Mammography CAD SR"), "{error}");
}
