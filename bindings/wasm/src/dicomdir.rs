//! DICOMDIR: `buildDicomdir` and `assignFileIds`, the Node binding's API over in-memory inputs.

use dcmnorm::dicom_io::{
    assign_file_ids as dcm_assign_file_ids, build_dicomdir as dcm_build_dicomdir, DicomJsonFormat,
    DicomdirEntry, DicomdirOptions, DicomdirReport, FileIdInstance, FileIdLayout, PatientFolders,
};
use js_sys::{Array, Object, Reflect, Uint8Array};
use serde::Deserialize;
use wasm_bindgen::prelude::*;

use crate::{parse_json_format, parse_optional, to_js_err};

#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &'static str = r#"
/**
 * One file of a File-set for `buildDicomdir`: its File ID plus its header, as the file's bytes
 * (`data`) or its DICOM JSON (`json`, what `readJson` returns; BulkDataURI elements ignored).
 */
export interface DicomdirEntry {
  /** File ID components, e.g. ["DICOM", "ST000001", "SE000001", "IM000001"] (PS3.10 8.2). */
  fileId: string[];
  /** The referenced file (a complete Part 10 file). One of `data` and `json` is required. */
  data?: Uint8Array | ArrayBuffer;
  /** The referenced file's DICOM JSON, as a string or an object. */
  json?: string | object;
  /** 'flat' (default) or 'standard', for `json`. */
  format?: 'flat' | 'standard';
  /** The referenced file's transfer syntax; default: the file's (or the JSON's, else Explicit VR LE). */
  transferSyntaxUid?: string;
}

export interface BuildDicomdirOptions {
  /** File-set ID (0004,1130): up to 16 characters from A-Z, 0-9 and _. Default empty. */
  fileSetId?: string;
  /** SOP Instance UID of the DICOMDIR. Default: a new 2.25 UID from crypto.getRandomValues. */
  sopInstanceUid?: string;
  /** YYYYMMDD for a Type 1 date no instance supplies. Default: today (local time). */
  creationDate?: string;
}

export interface DicomdirSynthesized {
  recordType: string;
  entity: string;
  attribute: string;
  value: string;
  source?: string;
}

export interface BuiltDicomdir {
  /** The DICOMDIR file. */
  data: Uint8Array;
  records: number;
  recordTypes: { recordType: string; count: number }[];
  synthesized: DicomdirSynthesized[];
  warnings: string[];
}

/** One instance for `assignFileIds`: its UIDs, or its header (`data` / `json`) to read them from. */
export interface FileIdInstance {
  /** Instances with the same key share a patient folder. Default: the writer's rule (Patient ID, ...). */
  patientKey?: string;
  studyInstanceUid?: string;
  seriesInstanceUid?: string;
  sopInstanceUid?: string;
  data?: Uint8Array | ArrayBuffer;
  json?: string | object;
  format?: 'flat' | 'standard';
}

export interface AssignFileIdsOptions {
  /** Leading File ID components. Default ["DICOM"]; [] for none. */
  root?: string[];
  /** 'auto' (default), 'always' or 'never'. */
  patientFolders?: 'auto' | 'always' | 'never';
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "DicomdirEntry[]")]
    pub type JsDicomdirEntryList;

    #[wasm_bindgen(typescript_type = "BuildDicomdirOptions | undefined")]
    pub type JsBuildDicomdirOptions;

    #[wasm_bindgen(typescript_type = "BuiltDicomdir")]
    pub type JsBuiltDicomdir;

    #[wasm_bindgen(typescript_type = "FileIdInstance[]")]
    pub type JsFileIdInstanceList;

    #[wasm_bindgen(typescript_type = "AssignFileIdsOptions | undefined")]
    pub type JsAssignFileIdsOptions;

    #[wasm_bindgen(typescript_type = "string[][]")]
    pub type JsFileIdList;
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BuildOptionsInput {
    file_set_id: Option<String>,
    sop_instance_uid: Option<String>,
    creation_date: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AssignOptionsInput {
    root: Option<Vec<String>>,
    patient_folders: Option<String>,
}

fn get(object: &JsValue, key: &str) -> Result<Option<JsValue>, JsError> {
    let value = Reflect::get(object, &JsValue::from_str(key))
        .map_err(|_| JsError::new(&format!("can't read `{key}`")))?;
    Ok((!value.is_undefined() && !value.is_null()).then_some(value))
}

fn get_string(object: &JsValue, key: &str, what: &str) -> Result<Option<String>, JsError> {
    match get(object, key)? {
        None => Ok(None),
        Some(v) => v
            .as_string()
            .map(Some)
            .ok_or_else(|| JsError::new(&format!("{what}: `{key}` must be a string"))),
    }
}

fn get_bytes(object: &JsValue, key: &str, what: &str) -> Result<Option<Vec<u8>>, JsError> {
    match get(object, key)? {
        None => Ok(None),
        Some(v) if v.is_instance_of::<Uint8Array>() => Ok(Some(Uint8Array::from(v).to_vec())),
        Some(v) if v.is_instance_of::<js_sys::ArrayBuffer>() => {
            Ok(Some(Uint8Array::new(&v).to_vec()))
        }
        Some(_) => Err(JsError::new(&format!(
            "{what}: `{key}` must be a Uint8Array or an ArrayBuffer"
        ))),
    }
}

/// `json` as a string: a string as is, an object through JSON.stringify.
fn get_json(object: &JsValue, what: &str) -> Result<Option<String>, JsError> {
    match get(object, "json")? {
        None => Ok(None),
        Some(v) => match v.as_string() {
            Some(text) => Ok(Some(text)),
            None if v.is_object() => js_sys::JSON::stringify(&v)
                .map(|s| Some(String::from(s)))
                .map_err(|_| JsError::new(&format!("{what}: `json` can't be serialized"))),
            None => Err(JsError::new(&format!(
                "{what}: `json` must be a string or an object"
            ))),
        },
    }
}

fn entry_from_header(
    item: &JsValue,
    file_id: Vec<String>,
    what: &str,
) -> Result<DicomdirEntry, JsError> {
    let transfer_syntax = get_string(item, "transferSyntaxUid", what)?;
    let format: DicomJsonFormat = parse_json_format(get_string(item, "format", what)?.as_deref())?;
    let mut entry = match (get_bytes(item, "data", what)?, get_json(item, what)?) {
        (Some(bytes), None) => DicomdirEntry::from_bytes(file_id, &bytes).map_err(to_js_err)?,
        (None, Some(json)) => {
            DicomdirEntry::from_json(file_id, &json, format, transfer_syntax.as_deref())
                .map_err(to_js_err)?
        }
        _ => {
            return Err(JsError::new(&format!(
                "{what}: give exactly one of `data` and `json`"
            )))
        }
    };
    if let Some(ts) = transfer_syntax.filter(|ts| !ts.trim().is_empty()) {
        entry.transfer_syntax_uid = ts.trim().to_owned();
    }
    Ok(entry)
}

fn entries_from_js(entries: &JsValue) -> Result<Vec<DicomdirEntry>, JsError> {
    if !Array::is_array(entries) {
        return Err(JsError::new("entries must be an array"));
    }
    let mut out = Vec::new();
    for (index, item) in Array::from(entries).iter().enumerate() {
        let what = format!("entry {}", index + 1);
        let file_id = get(&item, "fileId")?
            .filter(Array::is_array)
            .ok_or_else(|| {
                JsError::new(&format!("{what}: `fileId` must be an array of strings"))
            })?;
        let file_id = Array::from(&file_id)
            .iter()
            .map(|c| {
                c.as_string().ok_or_else(|| {
                    JsError::new(&format!("{what}: `fileId` components must be strings"))
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        out.push(entry_from_header(&item, file_id, &what)?);
    }
    Ok(out)
}

/// A 2.25 UID (PS3.5 B.2) from 128 random bits of `crypto.getRandomValues`, shaped as a UUID v4.
pub(crate) fn random_uid() -> Result<String, JsError> {
    let crypto = Reflect::get(&js_sys::global(), &JsValue::from_str("crypto"))
        .ok()
        .filter(|c| c.is_object())
        .ok_or_else(|| {
            JsError::new("no crypto.getRandomValues here: pass options.sopInstanceUid")
        })?;
    let get_random_values: js_sys::Function =
        Reflect::get(&crypto, &JsValue::from_str("getRandomValues"))
            .ok()
            .and_then(|f| f.dyn_into().ok())
            .ok_or_else(|| {
                JsError::new("no crypto.getRandomValues here: pass options.sopInstanceUid")
            })?;
    let buffer = Uint8Array::new_with_length(16);
    get_random_values
        .call1(&crypto, &buffer)
        .map_err(|_| JsError::new("crypto.getRandomValues failed"))?;
    let mut bytes = [0u8; 16];
    buffer.copy_to(&mut bytes);
    bytes[6] = (bytes[6] & 0x0F) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3F) | 0x80; // RFC 4122 variant
    Ok(format!("2.25.{}", u128::from_be_bytes(bytes)))
}

fn local_today() -> String {
    let now = js_sys::Date::new_0();
    format!(
        "{:04}{:02}{:02}",
        now.get_full_year(),
        now.get_month() + 1,
        now.get_date()
    )
}

fn report_to_js(data: &[u8], report: DicomdirReport) -> Result<JsValue, JsError> {
    let set = |object: &Object, key: &str, value: &JsValue| {
        Reflect::set(object, &JsValue::from_str(key), value)
            .map(|_| ())
            .map_err(|_| JsError::new("failed to build the result object"))
    };
    let out = Object::new();
    set(&out, "data", &Uint8Array::from(data).into())?;
    set(&out, "records", &JsValue::from(report.record_count as u32))?;
    let record_types = Array::new();
    for (record_type, count) in &report.record_types {
        let item = Object::new();
        set(&item, "recordType", &JsValue::from_str(record_type))?;
        set(&item, "count", &JsValue::from(*count as u32))?;
        record_types.push(&item);
    }
    set(&out, "recordTypes", &record_types)?;
    let synthesized = Array::new();
    for s in &report.synthesized {
        let item = Object::new();
        set(&item, "recordType", &JsValue::from_str(&s.record_type))?;
        set(&item, "entity", &JsValue::from_str(&s.entity))?;
        set(&item, "attribute", &JsValue::from_str(&s.attribute))?;
        set(&item, "value", &JsValue::from_str(&s.value))?;
        if let Some(source) = &s.source {
            set(&item, "source", &JsValue::from_str(source))?;
        }
        synthesized.push(&item);
    }
    set(&out, "synthesized", &synthesized)?;
    let warnings = Array::new();
    for w in &report.warnings {
        warnings.push(&JsValue::from_str(w));
    }
    set(&out, "warnings", &warnings)?;
    Ok(out.into())
}

/// Builds a DICOMDIR (Media Storage Directory, Explicit VR Little Endian) for a File-set, in
/// memory: PATIENT > STUDY > SERIES > one record per entry, its type from the SOP Class (IMAGE,
/// SR DOCUMENT, KEY OBJECT DOC, PRESENTATION, ENCAP DOC, ...; PS3.3 F.5). Type 1 keys the
/// instances lack are synthesized and reported. Byte for byte the Node binding's
/// `buildDicomdir` given the same entries, `sopInstanceUid` and `creationDate`.
#[wasm_bindgen(js_name = buildDicomdir)]
pub fn build_dicomdir(
    entries: JsDicomdirEntryList,
    options: Option<JsBuildDicomdirOptions>,
) -> Result<JsBuiltDicomdir, JsError> {
    let opts: BuildOptionsInput = parse_optional(options.map(JsValue::from))?;
    let entries = entries_from_js(&entries.into())?;
    let sop_instance_uid = match opts.sop_instance_uid.filter(|s| !s.trim().is_empty()) {
        Some(uid) => uid,
        None => random_uid()?,
    };
    let options = DicomdirOptions {
        file_set_id: opts.file_set_id.unwrap_or_default(),
        sop_instance_uid: Some(sop_instance_uid),
        creation_date: Some(opts.creation_date.unwrap_or_else(local_today)),
    };
    let (data, report) = dcm_build_dicomdir(&entries, &options).map_err(to_js_err)?;
    Ok(report_to_js(&data, report)?.unchecked_into())
}

/// Assigns File IDs for a File-set: `<root>/[PAnnnnnn/]STnnnnnn/SEnnnnnn/IMnnnnnn`, numbered in
/// the order each patient/study/series/instance first appears. One File ID per instance, in
/// input order. The Node binding's `assignFileIds`, with `data` in place of `path`.
#[wasm_bindgen(js_name = assignFileIds)]
pub fn assign_file_ids(
    instances: JsFileIdInstanceList,
    options: Option<JsAssignFileIdsOptions>,
) -> Result<JsFileIdList, JsError> {
    let opts: AssignOptionsInput = parse_optional(options.map(JsValue::from))?;
    let patient_folders = match opts.patient_folders.as_deref() {
        None | Some("auto") => PatientFolders::Auto,
        Some("always") => PatientFolders::Always,
        Some("never") => PatientFolders::Never,
        Some(other) => {
            return Err(JsError::new(&format!(
                "patientFolders must be 'auto', 'always' or 'never', not {other:?}"
            )))
        }
    };
    let layout = FileIdLayout {
        root: opts.root.unwrap_or_else(|| vec!["DICOM".to_owned()]),
        patient_folders,
    };
    let instances: JsValue = instances.into();
    if !Array::is_array(&instances) {
        return Err(JsError::new("instances must be an array"));
    }
    let mut core = Vec::new();
    for (index, item) in Array::from(&instances).iter().enumerate() {
        let what = format!("instance {}", index + 1);
        let has_header = get(&item, "data")?.is_some() || get(&item, "json")?.is_some();
        let mut instance = if has_header {
            FileIdInstance::from_entry(&entry_from_header(&item, vec!["X".into()], &what)?)
        } else {
            FileIdInstance::default()
        };
        if let Some(v) = get_string(&item, "patientKey", &what)? {
            instance.patient_key = v;
        }
        if let Some(v) = get_string(&item, "studyInstanceUid", &what)? {
            instance.study_instance_uid = v;
        }
        if let Some(v) = get_string(&item, "seriesInstanceUid", &what)? {
            instance.series_instance_uid = v;
        }
        if let Some(v) = get_string(&item, "sopInstanceUid", &what)? {
            instance.sop_instance_uid = v;
        }
        core.push(instance);
    }
    let ids = dcm_assign_file_ids(&core, &layout).map_err(to_js_err)?;
    let out = Array::new();
    for id in ids {
        out.push(&id.iter().map(|c| JsValue::from_str(c)).collect::<Array>());
    }
    Ok(out.unchecked_into())
}
