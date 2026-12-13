//! Spatial Registration (PS3.3 A.39): `writeSpatialRegistration`, the builder of the Node
//! binding's `writeSpatialRegistration` with the clock and the UIDs supplied by the caller.

use dcmnorm::dicom_io::{
    build_spatial_registration_in, read_dicom_bytes, write_dicom_json_with_options,
    DicomJsonFormat, DicomJsonKeyStyle, DicomJsonWriteOptions, RegistrationBuildEnv,
};
use js_sys::{Object, Reflect};
use serde_json::Value as Json;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &'static str = r#"
/** A Spatial Registration instance built by `writeSpatialRegistration`. */
export interface WrittenSpatialRegistration {
  /** The instance as standard DICOM JSON (PS3.18 F.2, hex keys), for `writeJson(dataset, {format: 'standard'})`. */
  dataset: string;
  sopInstanceUid: string;
  seriesInstanceUid: string;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "WrittenSpatialRegistration")]
    pub type JsWrittenSpatialRegistration;
}

/// A built Spatial Registration: its standard DICOM JSON and its two new UIDs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrittenRegistration {
    /// Standard DICOM JSON (PS3.18 F.2), hex keys. No private elements are added.
    pub dataset: String,
    pub sop_instance_uid: String,
    pub series_instance_uid: String,
}

/// Builds a Spatial Registration from `spec_json` (the Node binding's `writeSpatialRegistration`
/// spec, which must carry `sopInstanceUid` and `seriesInstanceUid`: there is no UID generator
/// here) with the UTC `date` (`YYYYMMDD`) and `time` (`HHMMSS`). `copy_from` is the DICOM bytes of
/// one instance of the fixed study, for the patient and study attributes.
pub fn write_spatial_registration_impl(
    spec_json: &str,
    copy_from: Option<&[u8]>,
    date: &str,
    time: &str,
) -> Result<WrittenRegistration, String> {
    let spec: Json =
        serde_json::from_str(spec_json).map_err(|error| format!("spec: invalid JSON: {error}"))?;
    let source = copy_from
        .map(read_dicom_bytes)
        .transpose()
        .map_err(|error| format!("copyFrom: not a readable DICOM instance: {error}"))?;
    let env = RegistrationBuildEnv {
        date: date.to_owned(),
        time: time.to_owned(),
        new_uid: None,
    };
    let object = build_spatial_registration_in(&spec, source.as_ref(), &env)
        .map_err(|error| error.to_string())?;
    let dataset = write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            key_style: DicomJsonKeyStyle::Hex,
            ..Default::default()
        },
    )
    .map_err(|error| error.to_string())?;
    let text = |tag| {
        object
            .element(tag)
            .ok()
            .and_then(|element| element.to_str().ok())
            .map(|value| value.trim_end_matches(['\0', ' ']).to_owned())
            .unwrap_or_default()
    };
    Ok(WrittenRegistration {
        dataset,
        sop_instance_uid: text(dcmnorm_dictionary::tags::SOP_INSTANCE_UID),
        series_instance_uid: text(dcmnorm_dictionary::tags::SERIES_INSTANCE_UID),
    })
}

/// Builds a Spatial Registration instance (SOP Class 1.2.840.10008.5.1.4.1.1.66.1) from the
/// spec JSON. The spec must carry `sopInstanceUid` and `seriesInstanceUid`. `copyFrom` is the
/// DICOM bytes of one instance of the fixed study (patient and study attributes). `date`
/// (`YYYYMMDD`) and `time` (`HHMMSS`) date the instance (InstanceCreation, Series and Content
/// date and time) in the caller's convention; either left out is now, in UTC. Returns the
/// instance as standard DICOM JSON plus its UIDs; a spec that would not make a conformant object,
/// or a malformed date or time, throws.
#[wasm_bindgen(js_name = writeSpatialRegistration)]
pub fn write_spatial_registration(
    spec_json: &str,
    copy_from: Option<Vec<u8>>,
    date: Option<String>,
    time: Option<String>,
) -> Result<JsWrittenSpatialRegistration, JsError> {
    let now = js_sys::Date::new_0();
    let date = date.unwrap_or_else(|| {
        format!(
            "{:04}{:02}{:02}",
            now.get_utc_full_year(),
            now.get_utc_month() + 1,
            now.get_utc_date()
        )
    });
    let time = time.unwrap_or_else(|| {
        format!(
            "{:02}{:02}{:02}",
            now.get_utc_hours(),
            now.get_utc_minutes(),
            now.get_utc_seconds()
        )
    });
    let written = write_spatial_registration_impl(spec_json, copy_from.as_deref(), &date, &time)
        .map_err(|message| JsError::new(&message))?;
    let out = Object::new();
    for (key, value) in [
        ("dataset", &written.dataset),
        ("sopInstanceUid", &written.sop_instance_uid),
        ("seriesInstanceUid", &written.series_instance_uid),
    ] {
        Reflect::set(&out, &JsValue::from_str(key), &JsValue::from_str(value))
            .map_err(|_| JsError::new("failed to build the result object"))?;
    }
    Ok(out.unchecked_into())
}

#[cfg(test)]
mod tests {
    use dcmnorm::dicom_io::{
        read_dicom_json_with_options, read_spatial_registration, DicomJsonFormat,
        DicomJsonReadOptions, SPATIAL_REGISTRATION_SOP_CLASS_UID,
    };
    use serde_json::{json, Value as Json};

    use super::write_spatial_registration_impl;

    const CT: &str = "1.2.840.10008.5.1.4.1.1.2";
    const FIXED_FOR: &str = "2.25.111111111111111111111111111111111111";
    const MOVING_FOR: &str = "2.25.222222222222222222222222222222222222";

    fn matrix() -> Vec<f64> {
        let (c, s) = (0.1f64.cos(), 0.1f64.sin());
        vec![
            c, -s, 0.0, 12.5, s, c, 0.0, -3.25, 0.0, 0.0, 1.0, 7.0, 0.0, 0.0, 0.0, 1.0,
        ]
    }

    fn spec() -> Json {
        json!({
            "sopInstanceUid": "2.25.7001",
            "seriesInstanceUid": "2.25.7002",
            "matrix": matrix(),
            "registrationType": "manual",
            "fixed": {
                "frameOfReferenceUid": FIXED_FOR, "studyInstanceUid": "2.25.3001",
                "seriesInstanceUid": "2.25.5001",
                "instances": [ { "sopClassUid": CT, "sopInstanceUid": "2.25.5001001" } ]
            },
            "moving": {
                "frameOfReferenceUid": MOVING_FOR, "studyInstanceUid": "2.25.3001",
                "seriesInstanceUid": "2.25.6001",
                "instances": [ { "sopClassUid": CT, "sopInstanceUid": "2.25.6001001" } ]
            },
            "patient": { "patientName": "SYNTHETIC^PATIENT", "patientId": "SYN-REG-W" }
        })
    }

    #[test]
    fn impl_round_trips() {
        let written =
            write_spatial_registration_impl(&spec().to_string(), None, "20261212", "101500")
                .unwrap();
        assert_eq!(written.sop_instance_uid, "2.25.7001");
        assert_eq!(written.series_instance_uid, "2.25.7002");
        let parsed: Json = serde_json::from_str(&written.dataset).unwrap();
        assert_eq!(
            parsed["00080016"]["Value"][0],
            SPATIAL_REGISTRATION_SOP_CLASS_UID
        );
        assert_eq!(parsed["00080018"]["Value"][0], "2.25.7001");
        assert_eq!(parsed["00080023"]["Value"][0], "20261212");
        assert_eq!(parsed["00080033"]["Value"][0], "101500");
        // No private marker: the viewer adds its own before encoding.
        assert!(parsed
            .as_object()
            .unwrap()
            .keys()
            .all(|k| u16::from_str_radix(&k[..4], 16).unwrap() % 2 == 0));
        let object = read_dicom_json_with_options(
            &written.dataset,
            DicomJsonReadOptions {
                format: DicomJsonFormat::Standard,
                ..Default::default()
            },
        )
        .unwrap();
        let registration = read_spatial_registration(&object).unwrap();
        let items = registration["registrations"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["isIdentity"], true);
        assert_eq!(items[1]["frameOfReferenceUid"], MOVING_FOR);
        let read: Vec<f64> = items[1]["matrix"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap())
            .collect();
        assert_eq!(read.len(), 16);
        for (a, b) in read.iter().zip(matrix()) {
            assert!((a - b).abs() < 1e-9, "{read:?}");
        }
    }

    #[test]
    fn impl_rejects_same_frame() {
        let mut s = spec();
        s["moving"]["frameOfReferenceUid"] = json!(FIXED_FOR);
        let error = write_spatial_registration_impl(&s.to_string(), None, "20261212", "101500")
            .unwrap_err();
        assert!(error.contains("already registered"), "{error}");
    }

    #[test]
    fn impl_requires_uids_without_a_generator() {
        let mut s = spec();
        s.as_object_mut().unwrap().remove("sopInstanceUid");
        let error = write_spatial_registration_impl(&s.to_string(), None, "20261212", "101500")
            .unwrap_err();
        assert!(
            error.contains("sopInstanceUid is required here (no UID generator)"),
            "{error}"
        );
    }

    #[test]
    fn impl_rejects_bad_json_and_bad_copy_from() {
        let error =
            write_spatial_registration_impl("{not json", None, "20261212", "101500").unwrap_err();
        assert!(error.contains("spec"), "{error}");
        let error = write_spatial_registration_impl(
            &spec().to_string(),
            Some(b"not dicom"),
            "20261212",
            "101500",
        )
        .unwrap_err();
        assert!(error.contains("copyFrom"), "{error}");
        // A few bytes read as an empty dataset: refused for having no study, not used as a blank source.
        let error = write_spatial_registration_impl(
            &spec().to_string(),
            Some(b"abc"),
            "20261212",
            "101500",
        )
        .unwrap_err();
        assert!(error.contains("StudyInstanceUID"), "{error}");
    }
}
