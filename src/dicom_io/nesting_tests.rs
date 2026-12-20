//! Sequences inside each other: [`MAX_SEQUENCE_DEPTH`] of them work everywhere, also on a small
//! stack, and more are an ordinary error.

use std::io::Cursor;

use dcmnorm_core::value::{DataSetSequence, MAX_SEQUENCE_DEPTH};
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_encoding::TransferSyntaxIndex;
use dcmnorm_object::InMemDicomObject;

use super::*;

/// Less than any stack in use (1 MiB for WebAssembly, 2 MiB for a thread), or that of a thread where
/// the code isn't optimized, which takes several times as much.
const SMALL_STACK: usize = if cfg!(debug_assertions) { 2048 } else { 512 } * 1024;
const JPEG: &str = uids::JPEG_BASELINE8_BIT;
const UNKNOWN: Tag = Tag(0x0029, 0x1010);

#[derive(Clone, Copy, Debug)]
enum Encoding {
    ExplicitUndefined,
    ExplicitDefined,
    ImplicitUndefined,
    ImplicitDefined,
    /// UN of undefined length around sequences in implicit VR (PS3.5 6.2.2).
    Unknown,
}

const ENCODINGS: [Encoding; 5] = [
    Encoding::ExplicitUndefined,
    Encoding::ExplicitDefined,
    Encoding::ImplicitUndefined,
    Encoding::ImplicitDefined,
    Encoding::Unknown,
];

/// A file with `depth` Content Sequences inside each other, a patient's name in the innermost
/// item, and pixel data after them.
fn nested_file(encoding: Encoding, depth: usize) -> Vec<u8> {
    let explicit = !matches!(
        encoding,
        Encoding::ImplicitUndefined | Encoding::ImplicitDefined
    );
    let defined = matches!(
        encoding,
        Encoding::ExplicitDefined | Encoding::ImplicitDefined
    );
    let syntax = if explicit {
        uids::EXPLICIT_VR_LITTLE_ENDIAN
    } else {
        uids::IMPLICIT_VR_LITTLE_ENDIAN
    };
    let base = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.7"),
        ),
        DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from("2.25.1"),
        ),
    ]);
    let mut file = write_dataset_as_dicom_bytes(base, syntax).unwrap();

    let content = [0x40, 0x00, 0x30, 0xA7];
    let mut innermost = vec![0x10, 0x00, 0x10, 0x00];
    innermost.extend(match encoding {
        Encoding::ExplicitUndefined | Encoding::ExplicitDefined => [b'P', b'N', 4, 0],
        _ => [4, 0, 0, 0],
    });
    innermost.extend(b"DEEP");
    let header = if explicit { 12 } else { 8 };
    for level in 0..depth {
        // sequences still to come, each with its item header
        let inside = (depth - 1 - level) * (header + 8) + innermost.len();
        let length = |length: usize| match defined {
            true => u32::try_from(length).unwrap().to_le_bytes(),
            false => [0xFF; 4],
        };
        file.extend(content);
        match encoding {
            Encoding::ExplicitUndefined | Encoding::ExplicitDefined => file.extend(b"SQ\0\0"),
            Encoding::Unknown if level == 0 => file.extend(b"UN\0\0"),
            _ => {}
        }
        file.extend(length(inside + 8));
        file.extend([0xFE, 0xFF, 0x00, 0xE0]);
        file.extend(length(inside));
    }
    file.extend(innermost);
    if !defined {
        for _ in 0..depth {
            file.extend([0xFE, 0xFF, 0x0D, 0xE0, 0, 0, 0, 0]);
            file.extend([0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0]);
        }
    }
    file.extend([0xE0, 0x7F, 0x10, 0x00]);
    if explicit {
        file.extend(b"OW\0\0");
    }
    file.extend([2, 0, 0, 0, 7, 7]);
    file
}

/// The same as an object that no reader has seen.
fn nested_object(depth: usize) -> InMemDicomObject {
    let name = PrimitiveValue::from("DEEP");
    let innermost = DataElement::new(tags::PATIENT_NAME, VR::PN, name);
    nested_around(depth, InMemDicomObject::from_element_iter([innermost]))
}

fn nested_around(depth: usize, innermost: InMemDicomObject) -> InMemDicomObject {
    (0..depth).fold(innermost, |item, _| {
        InMemDicomObject::from_element_iter([DataElement::new(
            tags::CONTENT_SEQUENCE,
            VR::SQ,
            DataSetSequence::from(vec![item]),
        )])
    })
}

fn depth_of(object: &InMemDicomObject) -> usize {
    let (mut object, mut depth) = (object, 0);
    while let Some(items) = object.get(tags::CONTENT_SEQUENCE).and_then(|e| e.items()) {
        (object, depth) = (&items[0], depth + 1);
    }
    let name = object.get(tags::PATIENT_NAME).expect("the innermost item");
    assert_eq!(name.to_str().unwrap(), "DEEP");
    depth
}

fn nested_json(depth: usize, format: DicomJsonFormat) -> String {
    let (open, innermost, close) = match format {
        DicomJsonFormat::Standard => (
            r#"{"0040A730":{"vr":"SQ","Value":["#,
            r#"{"00100010":{"vr":"PN","Value":[{"Alphabetic":"DEEP"}]}}"#,
            "]}}",
        ),
        DicomJsonFormat::Flat => (r#"{"ContentSequence":["#, r#"{"PatientName":"DEEP"}"#, "]}"),
    };
    format!("{}{innermost}{}", open.repeat(depth), close.repeat(depth))
}

fn read_json(depth: usize, format: DicomJsonFormat) -> Result<usize, String> {
    let options = DicomJsonReadOptions {
        format,
        ..Default::default()
    };
    read_dicom_json_with_options(&nested_json(depth, format), options)
        .map(|object| depth_of(&object))
        .map_err(|error| error.to_string())
}

/// Ends the process if `work` needs more than [`SMALL_STACK`].
fn on_a_small_stack(work: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(SMALL_STACK)
        .spawn(work)
        .unwrap()
        .join()
        .unwrap();
}

fn path_to_the_name(depth: usize) -> String {
    "ContentSequence[0].".repeat(depth) + "PatientName"
}

type Read = fn(&[u8]) -> Result<(), String>;

/// Everything that reads the sequences of a file.
const READERS: [(&str, Read); 11] = [
    ("read", |file| {
        read_dicom_bytes(file).map(drop).map_err(|e| e.to_string())
    }),
    ("filtered", |file| {
        let wanted = parse_filter_requests(&["ContentSequence".to_owned()]).unwrap();
        read_dcmnorm_bytes_for_filter(file, &wanted)
            .map(drop)
            .map_err(|e| e.to_string())
    }),
    ("document", |file| {
        document(file, false).map(drop).map_err(|e| e.to_string())
    }),
    ("document until pixel data", |file| {
        document(file, true).map(drop).map_err(|e| e.to_string())
    }),
    ("document of a stream", |file| {
        let options = DatasetReadOptions {
            until_pixel_data: true,
            ..Default::default()
        };
        read_dataset_document(DicomSource::Reader(&mut &file[..]), options)
            .map(drop)
            .map_err(|e| e.to_string())
    }),
    ("random access", |file| {
        let mut source = Cursor::new(file);
        read_dataset_document(DicomSource::Seekable(&mut source), Default::default())
            .map(drop)
            .map_err(|e| e.to_string())
    }),
    ("header for a frame", |file| {
        read_dicom_reader_for_frame(&mut Cursor::new(file), 0)
            .map(drop)
            .map_err(|e| e.to_string())
    }),
    ("frame index", |file| {
        index_frames(&mut Cursor::new(file), &Default::default())
            .map(drop)
            .map_err(|e| e.to_string())
    }),
    ("json", |file| {
        source_to_dicom_json(DicomSource::Bytes(file), &Default::default())
            .map(drop)
            .map_err(|e| e.to_string())
    }),
    ("directory entry", |file| {
        DicomdirEntry::from_bytes(vec!["A".to_owned()], file)
            .map(drop)
            .map_err(|e| e.to_string())
    }),
    ("transcoding", |file| {
        transcode_dicom_bytes(file, uids::IMPLICIT_VR_LITTLE_ENDIAN)
            .map(drop)
            .map_err(|e| e.to_string())
    }),
];

fn document(file: &[u8], until_pixel_data: bool) -> Result<DatasetDocument, ApiError> {
    let options = DatasetReadOptions {
        until_pixel_data,
        ..Default::default()
    };
    read_dataset_document(DicomSource::Bytes(file), options)
}

/// The content of a structured report: containers inside each other, each with its concept name
/// and a text next to the next container.
fn report(levels: usize) -> InMemDicomObject {
    let text = |tag, vr, value: &str| DataElement::new(tag, vr, PrimitiveValue::from(value));
    let sequence = |tag, items: Vec<InMemDicomObject>| {
        DataElement::new(tag, VR::SQ, DataSetSequence::from(items))
    };
    let concept = |code: &str| {
        let code = InMemDicomObject::from_element_iter([
            text(tags::CODE_VALUE, VR::SH, code),
            text(tags::CODING_SCHEME_DESIGNATOR, VR::SH, "DCM"),
            text(tags::CODE_MEANING, VR::LO, "Finding"),
        ]);
        sequence(tags::CONCEPT_NAME_CODE_SEQUENCE, vec![code])
    };
    (0..levels).fold(InMemDicomObject::new_empty(), |inner, level| {
        let finding = InMemDicomObject::from_element_iter([
            text(tags::RELATIONSHIP_TYPE, VR::CS, "CONTAINS"),
            text(tags::VALUE_TYPE, VR::CS, "TEXT"),
            concept("121071"),
            text(tags::TEXT_VALUE, VR::UT, &format!("finding {level}")),
        ]);
        let mut container = InMemDicomObject::from_element_iter([
            text(tags::VALUE_TYPE, VR::CS, "CONTAINER"),
            concept("121070"),
        ]);
        container.put(sequence(tags::CONTENT_SEQUENCE, vec![finding, inner]));
        container
    })
}

#[test]
fn a_report_tree_goes_through_dicom_and_json_unchanged() {
    for levels in [5, 10] {
        let mut report = report(levels);
        for (tag, value) in [
            (tags::SOP_CLASS_UID, "1.2.840.10008.5.1.4.1.1.88.33"),
            (tags::SOP_INSTANCE_UID, "2.25.1"),
        ] {
            report.put(DataElement::new(tag, VR::UI, PrimitiveValue::from(value)));
        }
        let expected = dataset_to_standard_json(&report).unwrap();
        assert_eq!(expected.matches("CONTAINER").count(), levels);
        for syntax in [
            uids::EXPLICIT_VR_LITTLE_ENDIAN,
            uids::IMPLICIT_VR_LITTLE_ENDIAN,
        ] {
            let file = write_dataset_as_dicom_bytes(report.clone(), syntax).unwrap();
            let mut object = read_dicom_bytes(&file).unwrap();
            assert_eq!(dataset_to_standard_json(&object).unwrap(), expected);
            // writing completes the File Meta Information, and changes nothing from then on
            let file = write_dicom_bytes(&mut object).unwrap();
            let mut object = read_dicom_bytes(&file).unwrap();
            assert_eq!(dataset_to_standard_json(&object).unwrap(), expected);
            assert_eq!(write_dicom_bytes(&mut object).unwrap(), file);
            for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
                let write = DicomJsonWriteOptions {
                    format,
                    ..Default::default()
                };
                let read = DicomJsonReadOptions {
                    format,
                    ..Default::default()
                };
                let json = write_dicom_json_with_options(&object, write).unwrap();
                let back = read_dicom_json_with_options(&json, read).unwrap();
                assert_eq!(dataset_to_standard_json(&back).unwrap(), expected);
            }
        }
    }
}

#[test]
fn as_deep_as_allowed_works_on_a_small_stack() {
    for encoding in ENCODINGS {
        let file = nested_file(encoding, MAX_SEQUENCE_DEPTH);
        on_a_small_stack(move || {
            for (name, read) in READERS {
                // it has no rows, so there is no frame
                let read = read(&file);
                if name != "frame index" {
                    read.unwrap_or_else(|error| panic!("{encoding:?}, {name}: {error}"));
                } else if let Err(error) = read {
                    assert!(!error.contains("nest"), "{encoding:?}, {name}: {error}");
                }
            }
            let object = read_dicom_bytes(&file).unwrap();
            assert_eq!(depth_of(&object), MAX_SEQUENCE_DEPTH, "{encoding:?}");
        });
    }
}

#[test]
fn what_was_read_is_written_edited_and_dropped_on_a_small_stack() {
    let file = nested_file(Encoding::ExplicitUndefined, MAX_SEQUENCE_DEPTH);
    on_a_small_stack(move || {
        let mut object = read_dicom_bytes(&file).unwrap();
        let depth = |file: &[u8]| depth_of(&read_dicom_bytes(file).unwrap());
        assert_eq!(
            depth(&write_dicom_bytes(&mut object).unwrap()),
            MAX_SEQUENCE_DEPTH
        );

        for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
            let write = DicomJsonWriteOptions {
                format,
                ..Default::default()
            };
            let json = write_dicom_json_with_options(&object, write).unwrap();
            let read = DicomJsonReadOptions {
                format,
                ..Default::default()
            };
            let back = read_dicom_json_with_options(&json, read).unwrap();
            assert_eq!(depth_of(&back), MAX_SEQUENCE_DEPTH);
            DicomdirEntry::from_json(vec!["A".to_owned()], &json, format, None).unwrap();
        }
        let json = dataset_to_standard_json(&object).unwrap();
        let back = dataset_from_standard_json(&json).unwrap();
        let matches =
            find_matches(&back, std::slice::from_ref(&back), &Default::default()).unwrap();
        assert_eq!(depth_of(&matches[0]), MAX_SEQUENCE_DEPTH);

        let tree = document(&file, false).unwrap();
        let tree = decode_document(&encode_document(&tree)).unwrap();
        let source = BulkSource::Bytes(&file);
        let mut written = Vec::new();
        write_document(&tree, &source, &Default::default(), &mut written).unwrap();
        assert_eq!(depth(&written), MAX_SEQUENCE_DEPTH);
        let json = document_to_dicom_json(&tree, &source, &Default::default()).unwrap();
        assert!(json.contains("DEEP"));
        let header = document(&file, true).unwrap();
        write_header(&header, &BulkSource::None, &Default::default()).unwrap();

        // sequences of undefined length are never equal
        let defined = nested_file(Encoding::ExplicitDefined, MAX_SEQUENCE_DEPTH);
        let defined = read_dicom_bytes(defined).unwrap();
        assert!(defined.clone() == defined);
        assert!(format!("{object:?}").contains("DEEP"));
        assert!(!format!("{:?}", check_dicom_logic(&object)).is_empty());

        remove_private_tags_inplace(&mut object);
        let path = path_to_the_name(MAX_SEQUENCE_DEPTH);
        assert!(set_attribute_path(&mut object, &path, None, "DEEP".to_owned()).unwrap());
        assert_eq!(depth_of(&object), MAX_SEQUENCE_DEPTH);
        assert!(remove_attribute_path(&mut object, &path).unwrap());
    });
}

#[test]
fn an_image_with_nested_sequences_is_redacted_on_a_small_stack() {
    on_a_small_stack(|| {
        let number = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
        // In the innermost item a value that holds as many again, as bytes: redaction goes
        // through those too.
        let unknown = PrimitiveValue::from(unknown_items(MAX_SEQUENCE_DEPTH / 2));
        let name = PrimitiveValue::from("DEEP");
        let innermost = InMemDicomObject::from_element_iter([
            DataElement::new(tags::PATIENT_NAME, VR::PN, name),
            DataElement::new(UNKNOWN, VR::UN, unknown),
        ]);
        let mut image = nested_around(MAX_SEQUENCE_DEPTH / 2, innermost);
        for element in [
            number(tags::SAMPLES_PER_PIXEL, 1),
            number(tags::ROWS, 4),
            number(tags::COLUMNS, 4),
            number(tags::BITS_ALLOCATED, 8),
            number(tags::BITS_STORED, 8),
            number(tags::HIGH_BIT, 7),
            number(tags::PIXEL_REPRESENTATION, 0),
        ] {
            image.put(element);
        }
        for (tag, vr, value) in [
            (
                tags::PHOTOMETRIC_INTERPRETATION,
                VR::CS,
                PrimitiveValue::from("MONOCHROME2"),
            ),
            (
                tags::SOP_CLASS_UID,
                VR::UI,
                PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.7"),
            ),
            (
                tags::SOP_INSTANCE_UID,
                VR::UI,
                PrimitiveValue::from("2.25.1"),
            ),
            (
                tags::PIXEL_DATA,
                VR::OB,
                PrimitiveValue::from(vec![200u8; 16]),
            ),
        ] {
            image.put(DataElement::new(tag, vr, value));
        }
        let explicit = uids::EXPLICIT_VR_LITTLE_ENDIAN;
        let file = write_dataset_as_dicom_bytes(image, explicit).unwrap();
        let image = read_dicom_bytes(file).unwrap();
        let boxes = [BoundingBox {
            x: 0,
            y: 0,
            width: BoxLength::Pixels(2),
            height: BoxLength::Pixels(2),
        }];
        let redacted =
            redact_dicom_pixels_to_transfer_syntax(&image, explicit, &boxes, [0, 0, 0]).unwrap();
        assert_eq!(depth_of(&redacted), MAX_SEQUENCE_DEPTH / 2);
        let mut item: &InMemDicomObject = &redacted;
        while let Some(items) = item.get(tags::CONTENT_SEQUENCE).and_then(|e| e.items()) {
            item = &items[0];
        }
        assert!(item.get(UNKNOWN).is_some());
    });
}

/// The items of `depth` sequences inside each other, in implicit VR.
fn unknown_items(depth: usize) -> Vec<u8> {
    let mut value = Vec::new();
    for level in 0..depth {
        if level > 0 {
            value.extend([0x40, 0x00, 0x30, 0xA7, 0xFF, 0xFF, 0xFF, 0xFF]);
        }
        value.extend([0xFE, 0xFF, 0x00, 0xE0, 0xFF, 0xFF, 0xFF, 0xFF]);
    }
    for level in 0..depth {
        value.extend([0xFE, 0xFF, 0x0D, 0xE0, 0, 0, 0, 0]);
        if level + 1 < depth {
            value.extend([0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0]);
        }
    }
    value
}

#[test]
fn a_file_that_is_too_deep_is_refused() {
    for encoding in ENCODINGS {
        let file = nested_file(encoding, MAX_SEQUENCE_DEPTH + 1);
        for (name, read) in READERS {
            let error = read(&file).expect_err(name);
            assert!(
                error.contains("nest too deeply"),
                "{encoding:?}, {name}: {error}"
            );
        }
    }
}

#[test]
fn the_file_paths_refuse_it_too() {
    let dir = std::env::temp_dir().join(format!("dcmnorm-nesting-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (input, output) = (dir.join("in.dcm"), dir.join("out.dcm"));
    let deep = nested_file(Encoding::ExplicitUndefined, MAX_SEQUENCE_DEPTH + 1);
    std::fs::write(&input, deep).unwrap();
    let errors = [
        read_dicom_file(&input).map(drop).map_err(|e| e.to_string()),
        read_dicom_file_deferring_bulk_data(&input)
            .map(drop)
            .map_err(|e| e.to_string()),
        read_dicom_file_for_frame(&input, 0)
            .map(drop)
            .map_err(|e| e.to_string()),
        transcode_dicom_file(&input, &output, JPEG).map_err(|e| e.to_string()),
        DicomdirEntry::from_file(vec!["A".to_owned()], &input)
            .map(drop)
            .map_err(|e| e.to_string()),
    ];
    let written = output.exists();
    std::fs::remove_dir_all(&dir).unwrap();
    for error in errors {
        let error = error.unwrap_err();
        assert!(error.contains("nest too deeply"), "{error}");
    }
    assert!(!written);
}

#[test]
fn a_look_for_the_sop_class_goes_past_nested_sequences() {
    // The sequences are before the SOP Class UID here, and without File Meta Information.
    let mut file = Vec::new();
    const DEPTH: usize = MAX_SEQUENCE_DEPTH + 1;
    for _ in 0..DEPTH {
        file.extend([0x08, 0x00, 0x06, 0x00, b'S', b'Q', 0, 0]);
        file.extend([0xFF; 4]);
        file.extend([0xFE, 0xFF, 0x00, 0xE0, 0xFF, 0xFF, 0xFF, 0xFF]);
    }
    for _ in 0..DEPTH {
        file.extend([0xFE, 0xFF, 0x0D, 0xE0, 0, 0, 0, 0]);
        file.extend([0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0]);
    }
    file.extend([0x08, 0x00, 0x16, 0x00, b'U', b'I', 4, 0]);
    file.extend(b"1.2\0");
    assert!(check_dicom_bytes(&file));
}

#[test]
fn bulk_data_is_looked_up_past_nested_sequences() {
    // The object is fine; the bytes its bulk data is looked up in are another file's.
    let mut object = InMemDicomObject::from_element_iter([DataElement::new(
        tags::ICC_PROFILE,
        VR::OB,
        PrimitiveValue::from(vec![5u8; 64]),
    )]);
    object.put(DataElement::new(
        tags::PATIENT_NAME,
        VR::PN,
        PrimitiveValue::from("A"),
    ));
    let file =
        write_dataset_as_dicom_bytes(object.clone(), uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    let object = read_dicom_bytes(file).unwrap();
    for depth in [MAX_SEQUENCE_DEPTH, MAX_SEQUENCE_DEPTH + 1] {
        let other = nested_file(Encoding::ExplicitUndefined, depth);
        let object = object.clone();
        on_a_small_stack(move || {
            // found or not: it comes back
            let _ = write_dicom_json_with_source(&object, &other);
        });
    }
}

#[test]
fn json_has_the_same_limit() {
    for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
        on_a_small_stack(move || {
            assert_eq!(
                read_json(MAX_SEQUENCE_DEPTH, format),
                Ok(MAX_SEQUENCE_DEPTH)
            );
            let error = read_json(MAX_SEQUENCE_DEPTH + 1, format).unwrap_err();
            assert!(error.contains("nest too deeply"), "{error}");
            let json = nested_json(MAX_SEQUENCE_DEPTH + 1, format);
            let entry =
                DicomdirEntry::from_json(vec!["A".to_owned()], &json, format, None).map(drop);
            assert!(entry.unwrap_err().to_string().contains("nest too deeply"));
        });
    }
    let standard = nested_json(MAX_SEQUENCE_DEPTH + 1, DicomJsonFormat::Standard);
    assert!(dataset_from_standard_json(&standard).is_err());
    let answer = format!(r#"{{"status":0,"matches":[{standard}]}}"#);
    assert!(find_outcome_from_json(&answer, "answer").is_err());
    // brackets in text are no levels, and JSON is checked as before
    let text = format!(r#"{{"PatientName":"{}\"["}}"#, "[{".repeat(200));
    read_dicom_json(&text).unwrap();
    for broken in ["{} x", "{", "[[[", "}{", ""] {
        assert!(read_dicom_json(broken).is_err(), "{broken}");
    }
}

#[test]
fn what_is_too_deep_is_not_written_either() {
    let explicit = uids::EXPLICIT_VR_LITTLE_ENDIAN;
    let object = nested_object(MAX_SEQUENCE_DEPTH + 1);
    assert_eq!(object.sequence_too_deep(), Some(tags::CONTENT_SEQUENCE));
    let errors = [
        write_dataset_as_dicom_bytes(object.clone(), explicit)
            .unwrap_err()
            .to_string(),
        write_dataset_as_dicom_json(object.clone(), explicit)
            .unwrap_err()
            .to_string(),
        write_dataset_as_dicom_json_full(object.clone(), explicit)
            .unwrap_err()
            .to_string(),
        dataset_to_standard_json(&object).unwrap_err(),
        object
            .write_dataset_with_ts_and_pixel_data(
                &mut Vec::new(),
                dcmnorm_transcode::TransferSyntaxRegistry
                    .get(explicit)
                    .unwrap(),
                |_| Ok::<_, WriteError>(()),
            )
            .unwrap_err()
            .to_string(),
    ];
    for error in errors {
        assert!(error.contains("nest too deeply"), "{error}");
    }
    let object = nested_object(MAX_SEQUENCE_DEPTH);
    assert_eq!(object.sequence_too_deep(), None);
    write_dataset_as_dicom_bytes(object, explicit).unwrap();
}

#[test]
fn a_document_has_the_same_limit() {
    let nested = |depth: usize| DatasetDocument {
        transfer_syntax_uid: uids::EXPLICIT_VR_LITTLE_ENDIAN.to_owned(),
        dataset: (0..depth).fold(DatasetTree::default(), |item, _| DatasetTree {
            elements: vec![TreeElement {
                tag: 0x0040_A730,
                vr: VR::SQ,
                value: TreeValue::Sequence(vec![item]),
            }],
        }),
        ..Default::default()
    };
    let write = |document: &DatasetDocument| {
        write_document(
            document,
            &BulkSource::None,
            &Default::default(),
            &mut Vec::new(),
        )
        .map_err(|error| error.to_string())
    };
    let fine = nested(MAX_SEQUENCE_DEPTH);
    write(&decode_document(&encode_document(&fine)).unwrap()).unwrap();

    let deep = nested(MAX_SEQUENCE_DEPTH + 1);
    let error = decode_document(&encode_document(&deep)).unwrap_err();
    assert!(error.to_string().contains("nest too deeply"), "{error}");
    let error = write(&deep).unwrap_err();
    assert!(error.contains("nest too deeply"), "{error}");
}

#[test]
fn a_path_has_the_same_limit() {
    let mut object =
        read_dicom_bytes(nested_file(Encoding::ExplicitUndefined, MAX_SEQUENCE_DEPTH)).unwrap();
    let path = path_to_the_name(MAX_SEQUENCE_DEPTH + 1);
    assert!(parse_tag_path(&path).is_err());
    assert!(set_attribute_path(&mut object, &path, None, "A".to_owned()).is_err());
    assert!(remove_attribute_path(&mut object, &path).is_err());
}
