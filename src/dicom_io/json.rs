use dcmnorm_core::value::MAX_SEQUENCE_DEPTH;
use dcmnorm_object::{DefaultDicomObject, FileMetaTableBuilder, InMemDicomObject};
use serde::Deserialize;
use serde_json::Value as JsonValue;

use super::flat_json::{read_flat_json_value, write_flat_json_value};
use super::standard_json::{read_standard_json_value, write_standard_json_value};
use super::types::{
    DicomJsonBulkDataMode, DicomJsonError, DicomJsonFormat, DicomJsonReadOptions,
    DicomJsonWriteOptions,
};

/// Parses the JSON of a data set, as deep as [`MAX_SEQUENCE_DEPTH`] sequences make it and no deeper.
/// (`serde_json::from_str` stops at 128 levels, which is some 40 sequences.)
pub fn parse_json(json: &str) -> Result<JsonValue, DicomJsonError> {
    /// A sequence takes three levels: its element, the array of its items and an item. What is
    /// around the outermost one and the value of an innermost element take a few more.
    const MAX_JSON_DEPTH: usize = 3 * MAX_SEQUENCE_DEPTH + 8;

    let (mut depth, mut in_string, mut escaped) = (0usize, false, false);
    for byte in json.bytes() {
        match byte {
            _ if escaped => escaped = false,
            b'\\' if in_string => escaped = true,
            b'"' => in_string = !in_string,
            _ if in_string => {}
            b'[' | b'{' => {
                depth += 1;
                if depth > MAX_JSON_DEPTH {
                    return Err(DicomJsonError::SequenceTooDeep);
                }
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    let mut parser = serde_json::Deserializer::from_str(json);
    parser.disable_recursion_limit();
    let value = JsonValue::deserialize(&mut parser)?;
    parser.end()?;
    Ok(value)
}

pub fn read_dicom_json(json: &str) -> Result<DefaultDicomObject, DicomJsonError> {
    read_dicom_json_with_options(json, DicomJsonReadOptions::default())
}

pub fn read_dicom_json_with_source(
    json: &str,
    bulk_data_source: impl AsRef<[u8]>,
) -> Result<DefaultDicomObject, DicomJsonError> {
    read_dicom_json_with_options(
        json,
        DicomJsonReadOptions {
            bulk_data_source: Some(bulk_data_source.as_ref()),
            ..DicomJsonReadOptions::default()
        },
    )
}

pub fn read_dicom_json_full(json: &str) -> Result<DefaultDicomObject, DicomJsonError> {
    read_dicom_json_with_options(
        json,
        DicomJsonReadOptions {
            format: DicomJsonFormat::Standard,
            ..DicomJsonReadOptions::default()
        },
    )
}

pub fn read_dicom_json_full_with_source(
    json: &str,
    bulk_data_source: impl AsRef<[u8]>,
) -> Result<DefaultDicomObject, DicomJsonError> {
    read_dicom_json_with_options(
        json,
        DicomJsonReadOptions {
            format: DicomJsonFormat::Standard,
            bulk_data_source: Some(bulk_data_source.as_ref()),
        },
    )
}

pub fn read_dicom_json_with_options(
    json: &str,
    options: DicomJsonReadOptions<'_>,
) -> Result<DefaultDicomObject, DicomJsonError> {
    let value = parse_json(json)?;
    match options.format {
        DicomJsonFormat::Flat => read_flat_json_value(&value, options.bulk_data_source),
        DicomJsonFormat::Standard => read_standard_json_value(&value, options.bulk_data_source),
    }
}

pub fn write_dicom_json(object: &DefaultDicomObject) -> Result<String, DicomJsonError> {
    write_dicom_json_with_options(object, DicomJsonWriteOptions::default())
}

pub fn write_dicom_json_with_source(
    object: &DefaultDicomObject,
    bulk_data_source: impl AsRef<[u8]>,
) -> Result<String, DicomJsonError> {
    write_dicom_json_with_options(
        object,
        DicomJsonWriteOptions {
            bulk_data_mode: DicomJsonBulkDataMode::Uri,
            bulk_data_source: Some(bulk_data_source.as_ref()),
            ..DicomJsonWriteOptions::default()
        },
    )
}

pub fn write_dicom_json_full(object: &DefaultDicomObject) -> Result<String, DicomJsonError> {
    write_dicom_json_with_options(
        object,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            ..DicomJsonWriteOptions::default()
        },
    )
}

pub fn write_dicom_json_full_with_source(
    object: &DefaultDicomObject,
    bulk_data_source: impl AsRef<[u8]>,
) -> Result<String, DicomJsonError> {
    write_dicom_json_with_options(
        object,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            bulk_data_mode: DicomJsonBulkDataMode::Uri,
            bulk_data_source: Some(bulk_data_source.as_ref()),
            ..DicomJsonWriteOptions::default()
        },
    )
}

pub fn write_dicom_json_with_options(
    object: &DefaultDicomObject,
    options: DicomJsonWriteOptions<'_>,
) -> Result<String, DicomJsonError> {
    let value = match options.format {
        DicomJsonFormat::Flat => write_flat_json_value(object, options)?,
        DicomJsonFormat::Standard => write_standard_json_value(object, options)?,
    };

    Ok(serde_json::to_string(&value)?)
}

pub fn write_dataset_as_dicom_json(
    dataset: InMemDicomObject,
    transfer_syntax_uid: &str,
) -> Result<String, DicomJsonError> {
    write_dataset_as_dicom_json_with_options(
        dataset,
        transfer_syntax_uid,
        DicomJsonWriteOptions::default(),
    )
}

pub fn write_dataset_as_dicom_json_full(
    dataset: InMemDicomObject,
    transfer_syntax_uid: &str,
) -> Result<String, DicomJsonError> {
    write_dataset_as_dicom_json_with_options(
        dataset,
        transfer_syntax_uid,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            ..DicomJsonWriteOptions::default()
        },
    )
}

pub fn write_dataset_as_dicom_json_with_options(
    dataset: InMemDicomObject,
    transfer_syntax_uid: &str,
    mut options: DicomJsonWriteOptions<'_>,
) -> Result<String, DicomJsonError> {
    let file_object =
        dataset.with_meta(FileMetaTableBuilder::new().transfer_syntax(transfer_syntax_uid))?;

    if options.bulk_data_mode == DicomJsonBulkDataMode::Uri && options.bulk_data_source.is_none() {
        options.bulk_data_mode = DicomJsonBulkDataMode::InlineBinary;
    }

    write_dicom_json_with_options(&file_object, options)
}

/// Convert the DICOM file at `path` to JSON - the library form of plain `dcmnorm file.dcm`, used
/// by the language bindings. Only `format`, `key_style`, `bulk_data_mode`, `bulk_data_uri_base`
/// and `omit_keyword_vm` of `options` are honored; the bulk-data plumbing is filled in here.
///
/// In `Uri` mode, bulk values are skipped while reading and referenced from where the parser
/// found them (see `read_dicom_file_deferring_bulk_data`), so the cost doesn't grow with the
/// size of PixelData. Files that can't be read that way fall back to reading the whole file and
/// scanning it for each bulk value's offset - same output, just slower.
pub fn dicom_file_to_json(
    path: impl AsRef<std::path::Path>,
    options: DicomJsonWriteOptions<'_>,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let path = path.as_ref();
    let options = DicomJsonWriteOptions {
        bulk_data_source: None,
        bulk_scan_failed: None,
        bulk_scan_cursor: None,
        deferred_bulk_data: None,
        ..options
    };
    if options.bulk_data_mode != DicomJsonBulkDataMode::Uri {
        let object = super::io::read_dicom_file(path)?;
        return Ok(write_dicom_json_owned(object, options)?);
    }

    if let Ok(Some((object, deferred))) = super::io::read_dicom_file_deferring_bulk_data(path) {
        return Ok(write_dicom_json_owned(
            object,
            DicomJsonWriteOptions {
                deferred_bulk_data: Some(&deferred),
                ..options
            },
        )?);
    }

    let bytes = std::fs::read(path)?;
    let object = super::io::read_dicom_bytes(&bytes)?;
    // Shared across every bulk-eligible element of this file's write pass - see
    // DicomJsonWriteOptions::bulk_scan_failed / bulk_scan_cursor.
    let bulk_scan_failed = std::cell::Cell::new(false);
    let bulk_scan_cursor = std::cell::Cell::new(0usize);
    Ok(write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            bulk_data_source: Some(&bytes),
            bulk_scan_failed: Some(&bulk_scan_failed),
            bulk_scan_cursor: Some(&bulk_scan_cursor),
            ..options
        },
    )?)
}

/// [`write_dicom_json_with_options`] for an object the caller is done with: the same JSON, with
/// far less memory for data sets of many sequence items (the Per-frame Functional Groups of a
/// TILED_SPARSE whole slide level: tens of thousands). The object is taken apart as it is
/// written: each top-level sequence's items become JSON one at a time, and each is freed once
/// written, so no JSON tree of the whole data set is ever built beside the object.
///
/// With `bulk_scan_cursor` set (a scan of the source for bulk values that relies on elements
/// being converted in order) it is [`write_dicom_json_with_options`].
pub fn write_dicom_json_owned(
    object: DefaultDicomObject,
    options: DicomJsonWriteOptions<'_>,
) -> Result<String, DicomJsonError> {
    if options.bulk_scan_cursor.is_some() {
        return write_dicom_json_with_options(&object, options);
    }
    if object.sequence_too_deep().is_some() {
        return Err(DicomJsonError::SequenceTooDeep);
    }
    let mut out = Vec::new();
    match options.format {
        DicomJsonFormat::Flat => {
            super::flat_json::write_flat_json_streaming(object, options, &mut out)?
        }
        DicomJsonFormat::Standard => {
            super::standard_json::write_standard_json_streaming(object, options, &mut out)?
        }
    }
    // serde_json writes UTF-8, and so does everything around it
    String::from_utf8(out).map_err(|error| {
        DicomJsonError::from(<serde_json::Error as serde::de::Error>::custom(error))
    })
}

/// A sequence's items waiting to be written where its JSON value goes.
pub(super) struct PendingItems {
    pub tag: dcmnorm_core::Tag,
    pub items: Vec<InMemDicomObject>,
}

/// Writes `map` as serde_json would (`{"key":value,...}`, compact, in the map's own order),
/// except that the value of a key in `holes` is written by `fill` instead.
pub(super) fn write_map_with_holes<H>(
    out: &mut Vec<u8>,
    map: &serde_json::Map<String, JsonValue>,
    holes: &mut std::collections::HashMap<String, H>,
    mut fill: impl FnMut(&mut Vec<u8>, H) -> Result<(), DicomJsonError>,
) -> Result<(), DicomJsonError> {
    out.push(b'{');
    for (index, (key, value)) in map.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        serde_json::to_writer(&mut *out, key)?;
        out.push(b':');
        match holes.remove(key) {
            Some(hole) => fill(out, hole)?,
            None => serde_json::to_writer(&mut *out, value)?,
        }
    }
    out.push(b'}');
    Ok(())
}

/// Writes `[item, item, ...]`, each item converted by `item_json` and freed once written.
pub(super) fn write_items(
    out: &mut Vec<u8>,
    pending: PendingItems,
    mut item_json: impl FnMut(
        &InMemDicomObject,
        dcmnorm_core::Tag,
        usize,
    ) -> Result<serde_json::Map<String, JsonValue>, DicomJsonError>,
) -> Result<(), DicomJsonError> {
    out.push(b'[');
    for (index, item) in pending.items.into_iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        let json = JsonValue::Object(item_json(&item, pending.tag, index)?);
        drop(item);
        serde_json::to_writer(&mut *out, &json)?;
    }
    out.push(b']');
    Ok(())
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod owned_writer_tests {
    use super::*;
    use crate::dicom_io::{read_dicom_bytes, DicomJsonKeyStyle};
    use dcmnorm_core::header::Length;
    use dcmnorm_core::value::DataSetSequence;
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::tags;

    /// A sparse whole slide level's header: many Per-frame Functional Groups items, a nested
    /// sequence in each, an empty sequence and an item-less one.
    fn sparse_header(frames: usize) -> Vec<u8> {
        let meta = FileMetaTableBuilder::new()
            .media_storage_sop_class_uid("1.2.840.10008.5.1.4.1.1.77.1.6")
            .media_storage_sop_instance_uid("1.2.3.4")
            .transfer_syntax("1.2.840.10008.1.2.4.50")
            .build()
            .unwrap();
        let mut object = DefaultDicomObject::new_empty_with_meta(meta);
        object.put_str(tags::PATIENT_NAME, VR::PN, "Doe^Jane=Ideo");
        object.put_str(tags::NUMBER_OF_FRAMES, VR::IS, frames.to_string());
        object.put(DataElement::new(
            tags::ACQUISITION_CONTEXT_SEQUENCE,
            VR::SQ,
            DataSetSequence::new(Vec::<InMemDicomObject>::new(), Length::UNDEFINED),
        ));
        let items = (0..frames)
            .map(|n| {
                let mut position = InMemDicomObject::new_empty();
                position.put(DataElement::new(
                    tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
                    VR::SL,
                    PrimitiveValue::I32(vec![n as i32 * 256 + 1].into()),
                ));
                position.put_str(
                    tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                    VR::DS,
                    format!("-{}.25", n),
                );
                let mut item = InMemDicomObject::new_empty();
                item.put(DataElement::new(
                    tags::PLANE_POSITION_SLIDE_SEQUENCE,
                    VR::SQ,
                    DataSetSequence::new(vec![position], Length::UNDEFINED),
                ));
                if n % 3 == 0 {
                    item.put(DataElement::new(
                        tags::ICC_PROFILE,
                        VR::OB,
                        PrimitiveValue::U8(vec![n as u8; 40].into()),
                    ));
                }
                item
            })
            .collect::<Vec<_>>();
        object.put(DataElement::new(
            tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
            VR::SQ,
            DataSetSequence::new(items, Length::UNDEFINED),
        ));
        // a private sequence (wrapped in flat JSON)
        let mut private_item = InMemDicomObject::new_empty();
        private_item.put_str(dcmnorm_core::Tag(0x0029, 0x1001), VR::LO, "x");
        object.put_str(dcmnorm_core::Tag(0x0029, 0x0010), VR::LO, "CREATOR");
        object.put(DataElement::new(
            dcmnorm_core::Tag(0x0029, 0x1010),
            VR::SQ,
            DataSetSequence::new(vec![private_item], Length::UNDEFINED),
        ));
        crate::dicom_io::write_dicom_bytes(&mut object).unwrap()
    }

    #[test]
    fn owned_writer_writes_the_same_json() {
        let mut sources: Vec<(String, Vec<u8>)> = vec![("sparse".into(), sparse_header(500))];
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("test/files");
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let small = std::fs::metadata(&path).is_ok_and(|m| m.len() < 1 << 20);
            if small && path.extension().is_some_and(|e| e == "dcm") {
                sources.push((path.display().to_string(), std::fs::read(&path).unwrap()));
            }
        }
        let mut compared = 0;
        for (name, bytes) in &sources {
            let Ok(object) = read_dicom_bytes(bytes) else {
                continue;
            };
            for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
                for key_style in [DicomJsonKeyStyle::Name, DicomJsonKeyStyle::Hex] {
                    for uri in [false, true] {
                        for omit_keyword_vm in [false, true] {
                            let options = DicomJsonWriteOptions {
                                format,
                                key_style,
                                omit_keyword_vm,
                                bulk_data_mode: if uri {
                                    DicomJsonBulkDataMode::Uri
                                } else {
                                    DicomJsonBulkDataMode::InlineBinary
                                },
                                bulk_data_source: uri.then_some(bytes.as_slice()),
                                ..Default::default()
                            };
                            let tree = write_dicom_json_with_options(&object, options);
                            let owned = write_dicom_json_owned(object.clone(), options);
                            match (tree, owned) {
                                (Ok(a), Ok(b)) => {
                                    assert!(a == b, "{name} {format:?} {key_style:?} uri {uri}")
                                }
                                (Err(_), Err(_)) => {}
                                (a, b) => panic!("{name}: {:?} vs {:?}", a.is_ok(), b.is_ok()),
                            }
                            compared += 1;
                        }
                    }
                }
            }
        }
        assert!(compared > 100, "{compared}");
    }
}
