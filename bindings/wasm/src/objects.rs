//! What the writers of new objects have in common: the description and the source images as JSON, the
//! clock, and the finished file.

use dcmnorm::dicom_io::{
    read_dicom_bytes, source_header_from_json, write_dicom_bytes, ObjectBuildEnv, PointObjectError,
};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use js_sys::{Array, Uint8Array};
use serde::Serialize;
use serde_json::Value as Json;
use wasm_bindgen::prelude::*;

use crate::dataset::{Failure, SourceInput};
use crate::frames::{coded, message_of};

/// The date (`YYYYMMDD`) and time (`HHMMSS`) now, in UTC.
pub(crate) fn utc_now() -> (String, String) {
    let now = js_sys::Date::new_0();
    let date = format!(
        "{:04}{:02}{:02}",
        now.get_utc_full_year(),
        now.get_utc_month() + 1,
        now.get_utc_date()
    );
    let time = format!(
        "{:02}{:02}{:02}",
        now.get_utc_hours(),
        now.get_utc_minutes(),
        now.get_utc_seconds()
    );
    (date, time)
}

/// Now, and no UIDs: a page brings its own.
pub(crate) fn build_env() -> ObjectBuildEnv<'static> {
    let (date, time) = utc_now();
    ObjectBuildEnv {
        date,
        time,
        new_uid: None,
    }
}

/// A JSON text, or an object as `JSON.stringify` sees it.
pub(crate) fn json_of(value: &JsValue, what: &str, code: &str) -> Result<Json, JsValue> {
    let refuse = |why: &str| coded(code, &format!("{what}: {why}"));
    let text = match value.as_string() {
        Some(text) => text,
        None => js_sys::JSON::stringify(value)
            .ok()
            .and_then(|text| text.as_string())
            .ok_or_else(|| refuse("it must be an object or its JSON"))?,
    };
    serde_json::from_str(&text).map_err(|error| refuse(&error.to_string()))
}

/// The headers of the source images: an array of data sets in DICOM JSON, or nothing.
pub(crate) fn sources_of(value: &JsValue, code: &str) -> Result<Vec<InMemDicomObject>, JsValue> {
    if value.is_null() || value.is_undefined() {
        return Ok(Vec::new());
    }
    let array: &Array = value
        .dyn_ref()
        .ok_or_else(|| coded(code, "sources must be an array"))?;
    let of = |(at, value)| {
        let what = format!("sources[{at}]");
        let json = json_of(&value, &what, code)?;
        source_header_from_json(&json).map_err(|why| coded(code, &format!("{what}: {why}")))
    };
    array.iter().enumerate().map(of).collect()
}

/// The file.
pub(crate) fn file_of(object: DefaultDicomObject, code: &str) -> Result<Vec<u8>, JsValue> {
    let mut object = object;
    write_dicom_bytes(&mut object).map_err(|error| coded(code, &error.to_string()))
}

/// The `code`s of the errors about one kind of object made of points.
pub(crate) struct PointCodes {
    /// Another kind of object.
    pub class: &'static str,
    /// The source's `read` failed.
    pub io: &'static str,
    pub invalid: &'static str,
}

impl PointCodes {
    pub(crate) fn error(&self, error: &PointObjectError) -> JsValue {
        let code = match error {
            PointObjectError::WrongClass { .. } => self.class,
            _ => self.invalid,
        };
        coded(code, &error.to_string())
    }
}

/// Reads the whole of `source`, a file as `readSegmentation` takes it, and gives it to `read`.
pub(crate) fn read_points<T>(
    source: &JsValue,
    codes: &PointCodes,
    read: impl FnOnce(&DefaultDicomObject) -> Result<T, PointObjectError>,
) -> Result<T, JsValue> {
    let failure = Failure::default();
    let bytes = SourceInput::parse(source, &failure, "source")
        .map_err(|error| coded(codes.invalid, &message_of(&error)))?
        .into_bytes();
    if let Some(error) = failure.take_error(|message| coded(codes.io, message)) {
        return Err(error);
    }
    let bytes = bytes.map_err(|error| coded(codes.io, &error.to_string()))?;
    let object = read_dicom_bytes(&bytes).map_err(|e| coded(codes.invalid, &e.to_string()))?;
    drop(bytes);
    read(&object).map_err(|error| codes.error(&error))
}

pub(crate) fn json_to_js(json: &Json, code: &str) -> Result<JsValue, JsValue> {
    json.serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|error| coded(code, &error.to_string()))
}

/// The pixels of frames that are `length` bytes long: cut out of one array, or asked for one by one.
pub(crate) enum FrameSource {
    Whole(Uint8Array),
    Asked(js_sys::Function),
}

impl FrameSource {
    pub(crate) fn frame(&self, at: usize, length: usize) -> Result<Vec<u8>, String> {
        match self {
            Self::Whole(all) => {
                let start = at * length;
                Ok(all.subarray(start as u32, (start + length) as u32).to_vec())
            }
            Self::Asked(ask) => {
                let given = ask
                    .call1(&JsValue::NULL, &JsValue::from_f64(at as f64))
                    .map_err(|error| message_of(&error))?;
                let bytes: &Uint8Array = given
                    .dyn_ref()
                    .ok_or("data(frame) must return a Uint8Array")?;
                Ok(bytes.to_vec())
            }
        }
    }
}
