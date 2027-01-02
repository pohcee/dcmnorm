//! JNI side of the frame APIs (`Dcmnorm.indexFrames`, `FrameDecoder`, `frameDecoderSupport`,
//! `singleFrameObject`; `Dcmnorm.decodeFrame` is Java over these) and of
//! `Dcmnorm.writeSpatialRegistration` / `readSpatialRegistration`. The same index and decoder as
//! the Node, Python and wasm bindings, with the same error codes, raised as `FrameException`
//! with `getCode()`:
//!
//! | code | thrown by | meaning |
//! |---|---|---|
//! | `DV_FRAMES_IMPOSSIBLE` | `indexFrames` | NumberOfFrames the Pixel Data can't hold |
//! | `DV_FRAMES_IO` | `indexFrames`, `decodeFrame` | reading the file failed |
//! | `DV_FRAMES_INVALID` | `indexFrames` | not a readable Part 10 source |
//! | `DV_FRAME_ARGUMENT` | all | a bad argument (facts, options, frame number) |
//! | `unsupported:<reason>` | `FrameDecoder`, `decodeFrame` | not handled here: render the frame |
//! | `bad_span` | `decode`, `decodeFrame`, `singleFrameObject` | not one frame's bytes |
//! | `output_size` | `decodeInto` | `out` is not `getFrameBytes()` long |
//! | `codec` | `FrameDecoder`, `decode`, `decodeFrame` | the codec failed |
//!
//! The index crosses as JSON (its metadata; NaN values as null) plus the header bytes, the
//! facts as JSON, like the rest of this binding. A `FrameDecoder` is a boxed native decoder held
//! as a `jlong` handle, freed by `FrameDecoder.close()`.

use std::fs::File;
use std::io::{BufReader, Cursor};
use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;

use jni::objects::{JByteArray, JClass, JIntArray, JObject, JString, JThrowable, JValue};
use jni::sys::{jbyteArray, jfloatArray, jint, jlong, jobject, jstring};
use jni::JNIEnv;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};

use dcmnorm::dicom_io::{
    build_spatial_registration, frame_decoder_support, index_frames, read_dicom_file,
    read_parametric_map, read_segmentation, read_spatial_registration, single_frame_part10,
    write_dicom_bytes, write_dicom_file, write_dicom_json_with_options, DicomJsonFormat,
    DicomJsonKeyStyle, DicomJsonWriteOptions, FrameDecodeError, FrameDecoder, FrameIndex,
    FrameIndexMethod, FrameSampleFormat, IndexFramesOptions, PixelFacts, ReadError,
};

use crate::{get_string, guarded, throw};

const FRAME_EXCEPTION: &str = "com/pohcee/dcmnorm/FrameException";

/// A coded failure, thrown as `FrameException`.
struct Coded {
    code: String,
    message: String,
}

impl Coded {
    fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Coded {
            code: code.into(),
            message: message.into(),
        }
    }

    fn argument(message: impl Into<String>) -> Self {
        Coded::new("DV_FRAME_ARGUMENT", message)
    }
}

/// Throws `FrameException(message, code)` and returns `T`'s default (never observed).
fn throw_coded<T: Default>(env: &mut JNIEnv, error: Coded) -> T {
    let raised = (|| -> jni::errors::Result<()> {
        let message: JObject = env.new_string(&error.message)?.into();
        let code: JObject = env.new_string(&error.code)?.into();
        let exception = env.new_object(
            FRAME_EXCEPTION,
            "(Ljava/lang/String;Ljava/lang/String;)V",
            &[JValue::Object(&message), JValue::Object(&code)],
        )?;
        env.throw(JThrowable::from(exception))
    })();
    if raised.is_err() {
        let _ = env.exception_clear();
        return throw(env, format!("{}: {}", error.code, error.message));
    }
    T::default()
}

fn decode_error(error: &FrameDecodeError) -> Coded {
    let code = match error {
        FrameDecodeError::Unsupported(reason) => format!("unsupported:{reason}"),
        FrameDecodeError::BadSpan(_) => "bad_span".to_owned(),
        FrameDecodeError::OutputSize { .. } => "output_size".to_owned(),
        FrameDecodeError::Codec(_) => "codec".to_owned(),
    };
    Coded::new(code, error.to_string())
}

fn index_error(error: &ReadError) -> Coded {
    let code = match error {
        ReadError::ImpossibleNumberOfFrames { .. } => "DV_FRAMES_IMPOSSIBLE",
        ReadError::Io { source, .. }
            if !matches!(
                source.kind(),
                std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::InvalidData
            ) =>
        {
            "DV_FRAMES_IO"
        }
        _ => "DV_FRAMES_INVALID",
    };
    Coded::new(code, error.to_string())
}

/// Runs `f`, turning a panic into a failure with `code`: `codec` while decoding (a malformed
/// codestream is the likely cause), `DV_FRAMES_INVALID` while indexing.
fn caught<T>(code: &str, f: impl FnOnce() -> Result<T, Coded>) -> Result<T, Coded> {
    match panic::catch_unwind(AssertUnwindSafe(f)) {
        Ok(result) => result,
        Err(payload) => {
            let message = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "dcmnorm panicked while processing this call".to_string());
            Err(Coded::new(
                code,
                format!("dcmnorm internal error: {message}"),
            ))
        }
    }
}

/// The longest `byte[]` the JVM reliably creates: `Integer.MAX_VALUE - 8` (HotSpot refuses the
/// last few lengths with an OutOfMemoryError). `Dcmnorm.readSpan` uses the same limit.
const MAX_JAVA_ARRAY: usize = i32::MAX as usize - 8;

/// A decoder for `facts`, refusing a frame over `MAX_JAVA_ARRAY` bytes (`codec`, "frame too
/// large") before its buffer is allocated.
fn new_decoder(facts: &PixelFacts) -> Result<FrameDecoder, Coded> {
    FrameDecoder::with_max_frame_bytes(facts, MAX_JAVA_ARRAY).map_err(|e| decode_error(&e))
}

/// `len` zero bytes, or `codec` "frame too large" when they can't be allocated (instead of
/// aborting the JVM).
fn zeroed(len: usize) -> Result<Vec<u8>, Coded> {
    let mut out = Vec::new();
    out.try_reserve_exact(len).map_err(|_| {
        Coded::new(
            "codec",
            format!("frame too large: {len} bytes could not be allocated"),
        )
    })?;
    out.resize(len, 0);
    Ok(out)
}

/// `PixelFacts` as JSON (camelCase), as `PixelFacts.toJson()` writes it.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FactsJson {
    transfer_syntax_uid: String,
    rows: u16,
    columns: u16,
    samples_per_pixel: u16,
    bits_allocated: u16,
    bits_stored: u16,
    high_bit: u16,
    pixel_representation: u16,
    photometric_interpretation: String,
    planar_configuration: u16,
    number_of_frames: u32,
    encapsulated: bool,
    has_icc_profile: bool,
    has_modality_lut_sequence: bool,
    #[serde(default)]
    byte_swapped: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    overlay_in_pixels: bool,
}

impl From<&PixelFacts> for FactsJson {
    fn from(f: &PixelFacts) -> Self {
        FactsJson {
            transfer_syntax_uid: f.transfer_syntax_uid.clone(),
            rows: f.rows,
            columns: f.columns,
            samples_per_pixel: f.samples_per_pixel,
            bits_allocated: f.bits_allocated,
            bits_stored: f.bits_stored,
            high_bit: f.high_bit,
            pixel_representation: f.pixel_representation,
            photometric_interpretation: f.photometric_interpretation.clone(),
            planar_configuration: f.planar_configuration,
            number_of_frames: f.number_of_frames,
            encapsulated: f.encapsulated,
            has_icc_profile: f.has_icc_profile,
            has_modality_lut_sequence: f.has_modality_lut_sequence,
            byte_swapped: f.byte_swapped,
            overlay_in_pixels: f.overlay_in_pixels,
        }
    }
}

impl From<FactsJson> for PixelFacts {
    fn from(f: FactsJson) -> Self {
        PixelFacts {
            transfer_syntax_uid: f.transfer_syntax_uid,
            rows: f.rows,
            columns: f.columns,
            samples_per_pixel: f.samples_per_pixel,
            bits_allocated: f.bits_allocated,
            bits_stored: f.bits_stored,
            high_bit: f.high_bit,
            pixel_representation: f.pixel_representation,
            photometric_interpretation: f.photometric_interpretation,
            planar_configuration: f.planar_configuration,
            number_of_frames: f.number_of_frames,
            encapsulated: f.encapsulated,
            has_icc_profile: f.has_icc_profile,
            has_modality_lut_sequence: f.has_modality_lut_sequence,
            byte_swapped: f.byte_swapped,
            overlay_in_pixels: f.overlay_in_pixels,
        }
    }
}

fn parse_facts(json: &str) -> Result<PixelFacts, Coded> {
    serde_json::from_str::<FactsJson>(json)
        .map(PixelFacts::from)
        .map_err(|error| Coded::argument(format!("pixel facts: {error}")))
}

/// The index's metadata as JSON (`FrameIndex(String, byte[])` reads it); NaN as null.
fn index_json(index: &FrameIndex) -> String {
    let numbers = |values: &[f64]| -> Vec<Json> {
        values
            .iter()
            .map(|v| serde_json::Number::from_f64(*v).map_or(Json::Null, Json::Number))
            .collect()
    };
    json!({
        "version": 1,
        "pixel": index.pixel.as_ref().map(FactsJson::from),
        "pixelDataOffset": index.pixel_data_offset.map_or(-1, |o| o as i64),
        "valueOffset": index.value_offset,
        "valueLength": index.value_length,
        "complete": index.complete,
        "method": index.method.map(|m| match m {
            FrameIndexMethod::Native => "native",
            FrameIndexMethod::Eot => "eot",
            FrameIndexMethod::Bot => "bot",
            FrameIndexMethod::Scan => "scan",
        }),
        "spans": index.spans.as_ref().map(|spans| {
            spans.iter().flat_map(|&(offset, length)| [offset, length]).collect::<Vec<_>>()
        }),
        "fragments": index.fragments,
        "unsupported": index.unsupported,
        "values": index.values.as_ref().map(|v| json!({
            "slope": numbers(&v.slope), "intercept": numbers(&v.intercept),
            "windowCenter": numbers(&v.window_center), "windowWidth": numbers(&v.window_width),
            "invert": v.invert,
        })),
    })
    .to_string()
}

fn optional_bytes(env: &mut JNIEnv, array: &JByteArray) -> Result<Option<Vec<u8>>, Coded> {
    if array.is_null() {
        return Ok(None);
    }
    env.convert_byte_array(array)
        .map(Some)
        .map_err(|error| Coded::argument(format!("invalid byte[] argument: {error}")))
}

fn bytes(env: &mut JNIEnv, array: &JByteArray, what: &str) -> Result<Vec<u8>, Coded> {
    optional_bytes(env, array)?.ok_or_else(|| Coded::argument(format!("{what} is null")))
}

fn string(env: &mut JNIEnv, value: &JString) -> Result<String, Coded> {
    get_string(env, value).map_err(Coded::argument)
}

fn optional_string(env: &mut JNIEnv, value: &JString) -> Result<Option<String>, Coded> {
    if value.is_null() {
        return Ok(None);
    }
    string(env, value).map(Some)
}

fn byte_array(env: &mut JNIEnv, data: &[u8]) -> Result<jbyteArray, Coded> {
    // jni's byte_array_from_slice casts the length to i32, and the JVM refuses the last few
    // lengths below i32::MAX: refuse rather than truncate or report an IO failure.
    if data.len() > MAX_JAVA_ARRAY {
        return Err(Coded::new(
            "codec",
            format!(
                "frame too large: {} bytes; a Java byte[] holds at most {MAX_JAVA_ARRAY}",
                data.len()
            ),
        ));
    }
    env.byte_array_from_slice(data)
        .map(|array| array.into_raw())
        .map_err(|error| Coded::new("DV_FRAMES_IO", error.to_string()))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct IndexOptionsIn {
    window: Option<u64>,
    use_offset_tables: Option<bool>,
}

/// Indexes the file at `path`, else `bytes`. `optionsJson`: `{"window", "useOffsetTables"}`.
/// Returns `FrameIndex`.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeIndexFrames<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    path: JString<'local>,
    data: JByteArray<'local>,
    options_json: JString<'local>,
) -> jobject {
    let prepared = (|| -> Result<_, Coded> {
        let path = optional_string(&mut env, &path)?;
        let data = optional_bytes(&mut env, &data)?;
        let options_text = optional_string(&mut env, &options_json)?.unwrap_or_default();
        let options: IndexOptionsIn = if options_text.is_empty() {
            IndexOptionsIn::default()
        } else {
            serde_json::from_str(&options_text)
                .map_err(|error| Coded::argument(format!("invalid options: {error}")))?
        };
        let mut parsed = IndexFramesOptions::default();
        if let Some(window) = options.window {
            if !(1..=16 * 1024 * 1024).contains(&window) {
                return Err(Coded::argument(
                    "window must be a whole number of bytes, 1 to 16 MiB",
                ));
            }
            parsed.window = window as usize;
        }
        if let Some(flag) = options.use_offset_tables {
            parsed.use_offset_tables = flag;
        }
        Ok((path, data, parsed))
    })();
    let result = prepared.and_then(|(path, data, options)| {
        caught("DV_FRAMES_INVALID", || match (path, data) {
            (Some(path), _) => {
                let path = PathBuf::from(path);
                let mut file = std::fs::File::open(&path)
                    .map_err(|e| Coded::new("DV_FRAMES_IO", format!("{}: {e}", path.display())))?;
                index_frames(&mut file, &options).map_err(|e| index_error(&e))
            }
            (None, Some(data)) => {
                index_frames(&mut Cursor::new(data), &options).map_err(|e| index_error(&e))
            }
            (None, None) => Err(Coded::argument("no DICOM source given")),
        })
    });
    let index = match result {
        Ok(index) => index,
        Err(error) => return throw_coded(&mut env, error),
    };
    let built = (|| -> jni::errors::Result<jobject> {
        let meta: JObject = env.new_string(index_json(&index))?.into();
        let header: JObject = env.byte_array_from_slice(&index.header)?.into();
        let object = env.new_object(
            "com/pohcee/dcmnorm/FrameIndex",
            "(Ljava/lang/String;[B)V",
            &[JValue::Object(&meta), JValue::Object(&header)],
        )?;
        Ok(object.into_raw())
    })();
    built.unwrap_or_else(|error| throw(&mut env, error.to_string()))
}

/// `null` when `FrameDecoder` handles frames with these facts, else the reason.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeFrameDecoderSupport<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    facts_json: JString<'local>,
) -> jstring {
    let facts = match string(&mut env, &facts_json).and_then(|json| parse_facts(&json)) {
        Ok(facts) => facts,
        Err(error) => return throw_coded(&mut env, error),
    };
    match frame_decoder_support(&facts) {
        Ok(()) => std::ptr::null_mut(),
        Err(reason) => env
            .new_string(reason)
            .map(|s| s.into_raw())
            .unwrap_or_else(|error| throw(&mut env, error.to_string())),
    }
}

/// A new boxed `FrameDecoder` for these facts, as a handle.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeFrameDecoderNew<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    facts_json: JString<'local>,
) -> jlong {
    let result = string(&mut env, &facts_json)
        .and_then(|json| parse_facts(&json))
        .and_then(|facts| caught("codec", || new_decoder(&facts)));
    match result {
        Ok(decoder) => Box::into_raw(Box::new(decoder)) as jlong,
        Err(error) => throw_coded(&mut env, error),
    }
}

#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeFrameDecoderFree<'local>(
    _env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
) {
    if handle != 0 {
        // SAFETY: a handle from nativeFrameDecoderNew, freed once (FrameDecoder.close()).
        unsafe { drop(Box::from_raw(handle as *mut FrameDecoder)) };
    }
}

/// The decoder behind a live handle. `FrameDecoder` (Java) checks it is open and serializes
/// calls on it.
unsafe fn decoder<'a>(handle: jlong) -> &'a mut FrameDecoder {
    &mut *(handle as *mut FrameDecoder)
}

/// `"uint16"`, `"int16"` or `"rgba8"`.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeFrameDecoderSampleFormat<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
) -> jstring {
    let name = match unsafe { decoder(handle) }.sample_format() {
        FrameSampleFormat::Uint16 => "uint16",
        FrameSampleFormat::Int16 => "int16",
        FrameSampleFormat::Rgba8 => "rgba8",
    };
    env.new_string(name)
        .map(|s| s.into_raw())
        .unwrap_or_else(|error| throw(&mut env, error.to_string()))
}

/// `FrameDecoder.getWarning()`: null if nothing was wrong with the last frame.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeFrameDecoderWarning<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
) -> jstring {
    match unsafe { decoder(handle) }.warning() {
        None => std::ptr::null_mut(),
        Some(warning) => env
            .new_string(warning)
            .map(|s| s.into_raw())
            .unwrap_or_else(|error| throw(&mut env, error.to_string())),
    }
}

#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeFrameDecoderFrameBytes<'local>(
    _env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
) -> jint {
    // At most MAX_JAVA_ARRAY: nativeFrameDecoderNew refuses larger frames.
    jint::try_from(unsafe { decoder(handle) }.frame_bytes()).unwrap_or(jint::MAX)
}

/// Decodes `span` into a new `byte[]` of `frameBytes`.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeFrameDecoderDecode<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
    span: JByteArray<'local>,
) -> jbyteArray {
    let result = bytes(&mut env, &span, "span").and_then(|span| {
        let decoder = unsafe { decoder(handle) };
        caught("codec", || {
            let mut out = zeroed(decoder.frame_bytes())?;
            decoder
                .decode_into(&span, &mut out)
                .map_err(|e| decode_error(&e))?;
            Ok(out)
        })
    });
    match result.and_then(|out| byte_array(&mut env, &out)) {
        Ok(array) => array,
        Err(error) => throw_coded(&mut env, error),
    }
}

/// Decodes `span` into `out` (which must be `frameBytes` long).
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeFrameDecoderDecodeInto<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    handle: jlong,
    span: JByteArray<'local>,
    out: JByteArray<'local>,
) {
    let result = (|| -> Result<(), Coded> {
        let span = bytes(&mut env, &span, "span")?;
        if out.is_null() {
            return Err(Coded::argument("out is null"));
        }
        let length = env
            .get_array_length(&out)
            .map_err(|error| Coded::argument(error.to_string()))? as usize;
        let decoder = unsafe { decoder(handle) };
        if length != decoder.frame_bytes() {
            return Err(decode_error(&FrameDecodeError::OutputSize {
                expected: decoder.frame_bytes(),
                actual: length,
            }));
        }
        let mut decoded = zeroed(length)?;
        caught("codec", || {
            decoder
                .decode_into(&span, &mut decoded)
                .map_err(|e| decode_error(&e))
        })?;
        // SAFETY: u8 and i8 have the same layout.
        let signed =
            unsafe { std::slice::from_raw_parts(decoded.as_ptr() as *const i8, decoded.len()) };
        env.set_byte_array_region(&out, 0, signed)
            .map_err(|error| Coded::argument(error.to_string()))
    })();
    if let Err(error) = result {
        throw_coded::<()>(&mut env, error);
    }
}

/// One frame as its own 1-frame Part 10 object.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeSingleFrameObject<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    header: JByteArray<'local>,
    frame_index: jint,
    span: JByteArray<'local>,
    facts_json: JString<'local>,
) -> jbyteArray {
    let result = (|| -> Result<Vec<u8>, Coded> {
        let header = bytes(&mut env, &header, "header")?;
        let span = bytes(&mut env, &span, "span")?;
        let facts = parse_facts(&string(&mut env, &facts_json)?)?;
        let frame = usize::try_from(frame_index)
            .map_err(|_| Coded::argument(format!("frameIndex {frame_index} is negative")))?;
        caught("codec", || {
            single_frame_part10(&header, frame, &span, &facts).map_err(|e| decode_error(&e))
        })
    })();
    match result.and_then(|out| byte_array(&mut env, &out)) {
        Ok(array) => array,
        Err(error) => throw_coded(&mut env, error),
    }
}

// -------------------------------------------------------------------------------------------
// Spatial Registration
// -------------------------------------------------------------------------------------------

/// Reads a Spatial Registration object; returns its JSON form.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadSpatialRegistration<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
) -> jstring {
    let file_path = match get_string(&mut env, &file_path) {
        Ok(value) => value,
        Err(message) => return throw(&mut env, message),
    };
    let result = guarded(|| {
        let object = read_dicom_file(PathBuf::from(&file_path)).map_err(|e| e.to_string())?;
        let json = read_spatial_registration(&object).map_err(|e| e.to_string())?;
        serde_json::to_string(&json).map_err(|e| e.to_string())
    });
    match result.and_then(|text| env.new_string(text).map_err(|e| e.to_string())) {
        Ok(text) => text.into_raw(),
        Err(message) => throw(&mut env, message),
    }
}

/// Describes a segmentation; returns its JSON form.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadSegmentation<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
) -> jstring {
    let file_path = match get_string(&mut env, &file_path) {
        Ok(value) => value,
        Err(message) => return throw(&mut env, message),
    };
    let result = guarded(|| {
        let mut file = BufReader::new(File::open(&file_path).map_err(|e| e.to_string())?);
        let segmentation = read_segmentation(&mut file).map_err(|e| e.to_string())?;
        serde_json::to_string(&segmentation.to_json()).map_err(|e| e.to_string())
    });
    match result.and_then(|text| env.new_string(text).map_err(|e| e.to_string())) {
        Ok(text) => text.into_raw(),
        Err(message) => throw(&mut env, message),
    }
}

/// The pixels of the segmentation's `frames`, one after the other.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadSegmentationFrames<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
    frames: JIntArray<'local>,
) -> jbyteArray {
    let result = (|| {
        let file_path = get_string(&mut env, &file_path)?;
        let numbers = frame_numbers(&mut env, &frames)?;
        let pixels = guarded(|| {
            let mut file = BufReader::new(File::open(&file_path).map_err(|e| e.to_string())?);
            let segmentation = read_segmentation(&mut file).map_err(|e| e.to_string())?;
            segmentation
                .read_frames(&mut file, &numbers)
                .map_err(|e| e.to_string())
        })?;
        if i32::try_from(pixels.len()).is_err() {
            return Err("the frames are too large for one array: ask for fewer".to_owned());
        }
        env.byte_array_from_slice(&pixels)
            .map_err(|e| e.to_string())
    })();
    match result {
        Ok(array) => array.into_raw(),
        Err(message) => throw(&mut env, message),
    }
}

/// Describes a parametric map; returns its JSON form.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadParametricMap<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
) -> jstring {
    let result = get_string(&mut env, &file_path).and_then(|file_path| {
        guarded(|| {
            let mut file = BufReader::new(File::open(&file_path).map_err(|e| e.to_string())?);
            let map = read_parametric_map(&mut file).map_err(|e| e.to_string())?;
            serde_json::to_string(&map.to_json()).map_err(|e| e.to_string())
        })
    });
    match result.and_then(|text| env.new_string(text).map_err(|e| e.to_string())) {
        Ok(text) => text.into_raw(),
        Err(message) => throw(&mut env, message),
    }
}

/// The frame numbers that Java gave.
fn frame_numbers(env: &mut JNIEnv, frames: &JIntArray) -> Result<Vec<usize>, String> {
    let count = env.get_array_length(frames).map_err(|e| e.to_string())?;
    let mut numbers = vec![0; count as usize];
    env.get_int_array_region(frames, 0, &mut numbers)
        .map_err(|e| e.to_string())?;
    numbers
        .into_iter()
        .map(|n| usize::try_from(n).map_err(|_| format!("there is no frame {n}")))
        .collect()
}

/// The values of `frames` in map `map`, one after the other.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadParametricMapFrames<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
    map: jint,
    frames: JIntArray<'local>,
) -> jfloatArray {
    let result: Result<_, String> = (|| {
        let file_path = get_string(&mut env, &file_path)?;
        let numbers = frame_numbers(&mut env, &frames)?;
        let map = usize::try_from(map).map_err(|_| format!("there is no map {map}"))?;
        let values = guarded(|| {
            let mut file = BufReader::new(File::open(&file_path).map_err(|e| e.to_string())?);
            let object = read_parametric_map(&mut file).map_err(|e| e.to_string())?;
            object
                .read_frames(&mut file, map, &numbers)
                .map_err(|e| e.to_string())
        })?;
        let length = i32::try_from(values.len())
            .map_err(|_| "the frames are too large for one array: ask for fewer".to_owned())?;
        let array = env.new_float_array(length).map_err(|e| e.to_string())?;
        env.set_float_array_region(&array, 0, &values)
            .map_err(|e| e.to_string())?;
        Ok(array)
    })();
    match result {
        Ok(array) => array.into_raw(),
        Err(message) => throw(&mut env, message),
    }
}

/// Builds a Spatial Registration from `specJson`; writes it to `outputPath` when given. Returns
/// `WrittenSpatialRegistration(metaJson, data)`, `data` the Part 10 bytes without `outputPath`.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeWriteSpatialRegistration<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    spec_json: JString<'local>,
    output_path: JString<'local>,
) -> jobject {
    let spec_json = match get_string(&mut env, &spec_json) {
        Ok(value) => value,
        Err(message) => return throw(&mut env, message),
    };
    let output_path = if output_path.is_null() {
        None
    } else {
        match get_string(&mut env, &output_path) {
            Ok(value) => Some(PathBuf::from(value)),
            Err(message) => return throw(&mut env, message),
        }
    };
    let result = guarded(|| {
        let spec: Json =
            serde_json::from_str(&spec_json).map_err(|e| format!("spec is not valid JSON: {e}"))?;
        let copy_from = match spec.get("copyPatientStudyFrom").and_then(Json::as_str) {
            Some(path) => Some(read_dicom_file(PathBuf::from(path)).map_err(|e| e.to_string())?),
            None => None,
        };
        let mut object =
            build_spatial_registration(&spec, copy_from.as_ref()).map_err(|e| e.to_string())?;
        let reg = read_spatial_registration(&object).map_err(|e| e.to_string())?;
        let dataset = write_dicom_json_with_options(
            &object,
            DicomJsonWriteOptions {
                format: DicomJsonFormat::Standard,
                key_style: DicomJsonKeyStyle::Hex,
                ..Default::default()
            },
        )
        .map_err(|e| e.to_string())?;
        let data = match &output_path {
            Some(path) => {
                write_dicom_file(&mut object, path).map_err(|e| e.to_string())?;
                None
            }
            None => Some(write_dicom_bytes(&mut object).map_err(|e| e.to_string())?),
        };
        let meta = json!({
            "json": serde_json::to_string(&reg).map_err(|e| e.to_string())?,
            "dataset": dataset,
            "sopInstanceUid": reg.get("sopInstanceUid").cloned().unwrap_or(Json::Null),
            "seriesInstanceUid": reg.get("seriesInstanceUid").cloned().unwrap_or(Json::Null),
        });
        Ok((meta.to_string(), data))
    });
    let (meta, data) = match result {
        Ok(value) => value,
        Err(message) => return throw(&mut env, message),
    };
    let built = (|| -> jni::errors::Result<jobject> {
        let meta: JObject = env.new_string(meta)?.into();
        let data: JObject = match &data {
            Some(bytes) => env.byte_array_from_slice(bytes)?.into(),
            None => JObject::null(),
        };
        let object = env.new_object(
            "com/pohcee/dcmnorm/WrittenSpatialRegistration",
            "(Ljava/lang/String;[B)V",
            &[JValue::Object(&meta), JValue::Object(&data)],
        )?;
        Ok(object.into_raw())
    })();
    built.unwrap_or_else(|error| throw(&mut env, error.to_string()))
}
