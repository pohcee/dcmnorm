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
        return Ok(write_dicom_json_with_options(&object, options)?);
    }

    if let Ok(Some((object, deferred))) = super::io::read_dicom_file_deferring_bulk_data(path) {
        return Ok(write_dicom_json_with_options(
            &object,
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
