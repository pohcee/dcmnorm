use std::collections::HashMap;

use dcmnorm::dicom_io::{
    apply_filter_to_object, check_dicom_bytes, list_transfer_syntax_support,
    parse_attribute_override, parse_filter_requests, parse_tag_key, read_dcmnorm_bytes_for_filter,
    read_dicom_bytes, read_dicom_json_with_options, remove_attribute, remove_private_tags_inplace,
    render_dicom_frame as dcm_render_dicom_frame, set_attribute, transcode_dicom_bytes,
    write_dicom_bytes, write_dicom_json_with_options, BoundingBox, BoxLength,
    DicomJsonBulkDataMode, DicomJsonFormat, DicomJsonKeyStyle, DicomJsonReadOptions,
    DicomJsonWriteOptions, RenderOutputFormat, RenderPipelineOptions,
};
use js_sys::{Object, Reflect, Uint8Array};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &'static str = r#"
export interface ReadJsonOptions {
  /** 'flat' (default) or 'standard' (DICOM PS3.18 JSON model). */
  format?: 'flat' | 'standard';
  /** 'name' (default) or 'hex'. */
  keyStyle?: 'name' | 'hex';
  /**
   * 'uri' (default, matches the CLI) emits PixelData and other bulk elements as
   * compact "?offset=..&length=.." references; 'inline' base64-embeds them.
   */
  bulkData?: 'uri' | 'inline';
}

export interface WriteJsonOptions {
  /** 'flat' (default) or 'standard'. Must match the format used to read the JSON. */
  format?: 'flat' | 'standard';
  /**
   * Original DICOM bytes used to resolve "?offset=..&length=.." BulkDataURI
   * references emitted by readJson() in its default 'uri' bulkData mode.
   */
  bulkDataSource?: Uint8Array;
}

export interface EditTagsOptions {
  /** Map of DICOM keyword or tag expression (e.g. "(0010,0010)") to new value. */
  set?: Record<string, string>;
  /** DICOM keywords or tag expressions to remove. */
  remove?: string[];
  /** Strip all odd-group private tags when true. */
  removePrivateTags?: boolean;
}

export interface BoundingBoxOption {
  /** Left edge in output pixels (negative values measure from the right edge). */
  x: number;
  /** Top edge in output pixels (negative values measure from the bottom edge). */
  y: number;
  /** Width in pixels (number) or percentage string (e.g. "25%"). */
  width: number | string;
  /** Height in pixels (number) or percentage string (e.g. "10%"). */
  height: number | string;
}

export interface RenderFrameOptions {
  /** 'jpeg' (default), 'png', or 'raw'. */
  format?: 'jpeg' | 'png' | 'raw';
  /** Zero-based frame index for multi-frame instances (default 0). */
  frameIndex?: number;
  outputWidth?: number;
  outputHeight?: number;
  scaleMaxSize?: number;
  windowCenter?: number;
  windowWidth?: number;
  /** JPEG quality 1-100 (default 90). */
  jpegQuality?: number;
  applyModalityLut?: boolean;
  applyVoiLut?: boolean;
  applyIccProfile?: boolean;
  pad?: boolean;
  padColor?: [number, number, number];
  boundingBoxes?: BoundingBoxOption[];
  boundingBoxColor?: [number, number, number];
}

export interface RenderedFrame {
  mimeType: string;
  width: number;
  height: number;
  samplesPerPixel: number;
  bitsAllocated: number;
  data: Uint8Array;
}

export interface TransferSyntaxSupport {
  uid: string;
  name: string;
  encapsulatedPixelData: boolean;
  canReadDataset: boolean;
  canWriteDataset: boolean;
  canDecodePixelData: boolean;
  canEncodePixelData: boolean;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "ReadJsonOptions | undefined")]
    pub type JsReadJsonOptions;

    #[wasm_bindgen(typescript_type = "WriteJsonOptions | undefined")]
    pub type JsWriteJsonOptions;

    #[wasm_bindgen(typescript_type = "EditTagsOptions | undefined")]
    pub type JsEditTagsOptions;

    #[wasm_bindgen(typescript_type = "RenderFrameOptions | undefined")]
    pub type JsRenderFrameOptions;

    #[wasm_bindgen(typescript_type = "RenderedFrame")]
    pub type JsRenderedFrame;

    #[wasm_bindgen(typescript_type = "TransferSyntaxSupport[]")]
    pub type JsTransferSyntaxList;
}

fn to_js_err(err: impl std::fmt::Display) -> JsError {
    JsError::new(&err.to_string())
}

fn parse_optional<T: for<'de> Deserialize<'de> + Default>(
    value: Option<JsValue>,
) -> Result<T, JsError> {
    match value {
        None => Ok(T::default()),
        Some(v) if v.is_undefined() || v.is_null() => Ok(T::default()),
        Some(v) => serde_wasm_bindgen::from_value(v).map_err(to_js_err),
    }
}

fn parse_json_format(value: Option<&str>) -> Result<DicomJsonFormat, JsError> {
    match value {
        None | Some("flat") => Ok(DicomJsonFormat::Flat),
        Some("standard") => Ok(DicomJsonFormat::Standard),
        Some(other) => Err(JsError::new(&format!(
            "invalid format '{other}'; expected 'flat' or 'standard'"
        ))),
    }
}

fn parse_key_style(value: Option<&str>) -> Result<DicomJsonKeyStyle, JsError> {
    match value {
        None | Some("name") => Ok(DicomJsonKeyStyle::Name),
        Some("hex") => Ok(DicomJsonKeyStyle::Hex),
        Some(other) => Err(JsError::new(&format!(
            "invalid keyStyle '{other}'; expected 'name' or 'hex'"
        ))),
    }
}

fn parse_bulk_data_mode(value: Option<&str>) -> Result<DicomJsonBulkDataMode, JsError> {
    match value {
        None | Some("uri") => Ok(DicomJsonBulkDataMode::Uri),
        Some("inline") => Ok(DicomJsonBulkDataMode::InlineBinary),
        Some(other) => Err(JsError::new(&format!(
            "invalid bulkData '{other}'; expected 'uri' or 'inline'"
        ))),
    }
}

fn parse_render_output_format(
    value: Option<&str>,
) -> Result<(RenderOutputFormat, &'static str), JsError> {
    match value {
        None | Some("jpeg") | Some("jpg") => Ok((RenderOutputFormat::Jpeg, "image/jpeg")),
        Some("png") => Ok((RenderOutputFormat::Png, "image/png")),
        Some("raw") => Ok((RenderOutputFormat::Raw, "application/octet-stream")),
        Some(other) => Err(JsError::new(&format!(
            "invalid format '{other}'; expected 'jpeg', 'png', or 'raw'"
        ))),
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadJsonOptionsInput {
    format: Option<String>,
    key_style: Option<String>,
    bulk_data: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditTagsOptionsInput {
    set: Option<HashMap<String, String>>,
    remove: Option<Vec<String>>,
    remove_private_tags: Option<bool>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum BoxLengthInput {
    Pixels(u32),
    String(String),
}

impl BoxLengthInput {
    fn into_box_length(self) -> Result<BoxLength, JsError> {
        match self {
            BoxLengthInput::Pixels(px) => Ok(BoxLength::Pixels(px)),
            BoxLengthInput::String(raw) => {
                let trimmed = raw.trim();
                if let Some(pct) = trimmed.strip_suffix('%') {
                    let parsed = pct
                        .trim()
                        .parse::<f64>()
                        .map_err(|_| JsError::new(&format!("invalid percentage length '{raw}'")))?;
                    Ok(BoxLength::Percent(parsed))
                } else {
                    let parsed = trimmed
                        .parse::<u32>()
                        .map_err(|_| JsError::new(&format!("invalid pixel length '{raw}'")))?;
                    Ok(BoxLength::Pixels(parsed))
                }
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoundingBoxInput {
    x: i32,
    y: i32,
    width: BoxLengthInput,
    height: BoxLengthInput,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenderFrameOptionsInput {
    format: Option<String>,
    frame_index: Option<u32>,
    output_width: Option<u32>,
    output_height: Option<u32>,
    scale_max_size: Option<u32>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    jpeg_quality: Option<u8>,
    apply_modality_lut: Option<bool>,
    apply_voi_lut: Option<bool>,
    apply_icc_profile: Option<bool>,
    pad: Option<bool>,
    pad_color: Option<[u8; 3]>,
    bounding_boxes: Option<Vec<BoundingBoxInput>>,
    bounding_box_color: Option<[u8; 3]>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TransferSyntaxSupportJs {
    uid: String,
    name: String,
    encapsulated_pixel_data: bool,
    can_read_dataset: bool,
    can_write_dataset: bool,
    can_decode_pixel_data: bool,
    can_encode_pixel_data: bool,
}

/// Returns the `dcmnorm-wasm` package version.
#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

/// Reports whether `bytes` looks like valid DICOM (Part 10 preamble or raw
/// dataset with a valid `SOPClassUID`). Mirrors `dcmnorm --check-dicom`.
#[wasm_bindgen(js_name = checkDicom)]
pub fn check_dicom(bytes: &[u8]) -> bool {
    check_dicom_bytes(bytes)
}

/// Reads only the requested tags from DICOM `bytes`, stopping as soon as the
/// highest requested tag has been parsed. Mirrors `dcmnorm --filter ... --format
/// flat --keys hex`. Returns a JSON string keyed by bare hex tag (`"0020000D"`).
#[wasm_bindgen(js_name = readTags)]
pub fn read_tags(bytes: &[u8], tags: Vec<String>) -> Result<String, JsError> {
    let requests = parse_filter_requests(&tags).map_err(to_js_err)?;
    let mut object = read_dcmnorm_bytes_for_filter(bytes, &requests).map_err(to_js_err)?;
    apply_filter_to_object(&mut object, &requests);
    write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Flat,
            key_style: DicomJsonKeyStyle::Hex,
            bulk_data_mode: DicomJsonBulkDataMode::Uri,
            bulk_data_source: Some(bytes),
            ..Default::default()
        },
    )
    .map_err(to_js_err)
}

/// Reads the full DICOM dataset as JSON. Defaults to `format: 'flat'`,
/// `keyStyle: 'name'`, and `bulkData: 'uri'` (matching the CLI and Node binding).
#[wasm_bindgen(js_name = readJson)]
pub fn read_json(bytes: &[u8], options: Option<JsReadJsonOptions>) -> Result<String, JsError> {
    let opts: ReadJsonOptionsInput = parse_optional(options.map(JsValue::from))?;
    let format = parse_json_format(opts.format.as_deref())?;
    let key_style = parse_key_style(opts.key_style.as_deref())?;
    let bulk_data_mode = parse_bulk_data_mode(opts.bulk_data.as_deref())?;

    let object = read_dicom_bytes(bytes).map_err(to_js_err)?;
    write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format,
            key_style,
            bulk_data_mode,
            bulk_data_source: if bulk_data_mode == DicomJsonBulkDataMode::Uri {
                Some(bytes)
            } else {
                None
            },
            ..Default::default()
        },
    )
    .map_err(to_js_err)
}

/// Converts DICOM JSON (flat or standard) back into serialized Part 10 DICOM
/// bytes. Pass `options.bulkDataSource` (the original DICOM `Uint8Array`) when
/// resolving `?offset=..&length=..` `BulkDataURI` references.
#[wasm_bindgen(js_name = writeJson)]
pub fn write_json(json: &str, options: Option<JsWriteJsonOptions>) -> Result<Uint8Array, JsError> {
    let mut format_str: Option<String> = None;
    let mut bulk_data_source: Option<Vec<u8>> = None;

    if let Some(opts) = options {
        let js_val: JsValue = opts.into();
        if !js_val.is_undefined() && !js_val.is_null() {
            if let Ok(fmt) = Reflect::get(&js_val, &JsValue::from_str("format")) {
                if !fmt.is_undefined() && !fmt.is_null() {
                    format_str = fmt.as_string().or_else(|| Some(String::new()));
                    if format_str.as_deref() == Some("") {
                        return Err(JsError::new("options.format must be a string"));
                    }
                }
            }
            if let Ok(src) = Reflect::get(&js_val, &JsValue::from_str("bulkDataSource")) {
                if !src.is_undefined() && !src.is_null() {
                    let arr = src
                        .dyn_into::<Uint8Array>()
                        .map_err(|_| JsError::new("options.bulkDataSource must be a Uint8Array"))?;
                    bulk_data_source = Some(arr.to_vec());
                }
            }
        }
    }

    let format = parse_json_format(format_str.as_deref())?;
    let mut object = read_dicom_json_with_options(
        json,
        DicomJsonReadOptions {
            format,
            bulk_data_source: bulk_data_source.as_deref(),
        },
    )
    .map_err(to_js_err)?;

    let out = write_dicom_bytes(&mut object).map_err(to_js_err)?;
    Ok(Uint8Array::from(out.as_slice()))
}

/// Sets and/or removes DICOM attributes and optionally strips odd-group private
/// tags, returning the updated DICOM bytes.
#[wasm_bindgen(js_name = editTags)]
pub fn edit_tags(bytes: &[u8], options: Option<JsEditTagsOptions>) -> Result<Uint8Array, JsError> {
    let opts: EditTagsOptionsInput = parse_optional(options.map(JsValue::from))?;
    let mut object = read_dicom_bytes(bytes).map_err(to_js_err)?;

    if let Some(sets) = opts.set {
        for (key, value) in sets {
            let assignment = format!("{key}={value}");
            let (tag, vr, parsed) = parse_attribute_override(&assignment).map_err(to_js_err)?;
            set_attribute(&mut object, tag, vr, parsed).map_err(to_js_err)?;
        }
    }

    if let Some(removes) = opts.remove {
        for key in removes {
            let tag = parse_tag_key(&key).map_err(to_js_err)?;
            remove_attribute(&mut object, tag);
        }
    }

    if opts.remove_private_tags.unwrap_or(false) {
        remove_private_tags_inplace(&mut object);
    }

    let out = write_dicom_bytes(&mut object).map_err(to_js_err)?;
    Ok(Uint8Array::from(out.as_slice()))
}

/// Transcodes a DICOM dataset to `transferSyntaxUid`, returning the transcoded
/// DICOM bytes.
#[wasm_bindgen]
pub fn transcode(bytes: &[u8], transfer_syntax_uid: &str) -> Result<Uint8Array, JsError> {
    let out = transcode_dicom_bytes(bytes, transfer_syntax_uid).map_err(to_js_err)?;
    Ok(Uint8Array::from(out.as_slice()))
}

/// Renders a single frame of a DICOM dataset to JPEG, PNG, or raw pixel bytes.
#[wasm_bindgen(js_name = renderFrame)]
pub fn render_frame(
    bytes: &[u8],
    options: Option<JsRenderFrameOptions>,
) -> Result<JsRenderedFrame, JsError> {
    let opts: RenderFrameOptionsInput = parse_optional(options.map(JsValue::from))?;
    let (format, mime_type) = parse_render_output_format(opts.format.as_deref())?;

    let mut pipeline_options = RenderPipelineOptions::default();
    if let Some(frame_index) = opts.frame_index {
        pipeline_options.frame_index = frame_index as usize;
    }
    if let Some(apply) = opts.apply_modality_lut {
        pipeline_options.apply_modality_lut = apply;
    }
    if let Some(apply) = opts.apply_voi_lut {
        pipeline_options.apply_voi_lut = apply;
    }
    if let Some(apply) = opts.apply_icc_profile {
        pipeline_options.apply_icc_profile = apply;
    }
    pipeline_options.window_center = opts.window_center;
    pipeline_options.window_width = opts.window_width;
    if let Some(quality) = opts.jpeg_quality {
        pipeline_options.jpeg_quality = quality;
    }
    pipeline_options.output_width = opts.output_width;
    pipeline_options.output_height = opts.output_height;
    pipeline_options.scale_max_size = opts.scale_max_size;
    if let Some(pad) = opts.pad {
        pipeline_options.pad = pad;
    }
    if let Some(color) = opts.pad_color {
        pipeline_options.pad_color = color;
    }
    if let Some(color) = opts.bounding_box_color {
        pipeline_options.bounding_box_color = color;
    }
    if let Some(boxes) = opts.bounding_boxes {
        let mut parsed_boxes = Vec::with_capacity(boxes.len());
        for b in boxes {
            parsed_boxes.push(BoundingBox {
                x: b.x,
                y: b.y,
                width: b.width.into_box_length()?,
                height: b.height.into_box_length()?,
            });
        }
        pipeline_options.bounding_boxes = parsed_boxes;
    }

    let object = read_dicom_bytes(bytes).map_err(to_js_err)?;
    let rendered = dcm_render_dicom_frame(&object, format, &pipeline_options).map_err(to_js_err)?;

    let result = Object::new();
    Reflect::set(
        &result,
        &JsValue::from_str("mimeType"),
        &JsValue::from_str(mime_type),
    )
    .map_err(|_| JsError::new("failed to set mimeType"))?;
    Reflect::set(
        &result,
        &JsValue::from_str("width"),
        &JsValue::from_f64(f64::from(rendered.width)),
    )
    .map_err(|_| JsError::new("failed to set width"))?;
    Reflect::set(
        &result,
        &JsValue::from_str("height"),
        &JsValue::from_f64(f64::from(rendered.height)),
    )
    .map_err(|_| JsError::new("failed to set height"))?;
    Reflect::set(
        &result,
        &JsValue::from_str("samplesPerPixel"),
        &JsValue::from_f64(f64::from(rendered.samples_per_pixel)),
    )
    .map_err(|_| JsError::new("failed to set samplesPerPixel"))?;
    Reflect::set(
        &result,
        &JsValue::from_str("bitsAllocated"),
        &JsValue::from_f64(f64::from(rendered.bits_allocated)),
    )
    .map_err(|_| JsError::new("failed to set bitsAllocated"))?;
    Reflect::set(
        &result,
        &JsValue::from_str("data"),
        &Uint8Array::from(rendered.bytes.as_slice()),
    )
    .map_err(|_| JsError::new("failed to set data"))?;

    Ok(JsValue::from(result).unchecked_into())
}

/// Lists all DICOM transfer syntaxes registered in this WASM build along with
/// dataset read/write and pixel data decode/encode capabilities.
#[wasm_bindgen(js_name = listTransferSyntaxes)]
pub fn list_transfer_syntaxes() -> Result<JsTransferSyntaxList, JsError> {
    let items: Vec<TransferSyntaxSupportJs> = list_transfer_syntax_support()
        .into_iter()
        .map(|ts| TransferSyntaxSupportJs {
            uid: ts.uid,
            name: ts.name,
            encapsulated_pixel_data: ts.encapsulated_pixel_data,
            can_read_dataset: ts.can_read_dataset,
            can_write_dataset: ts.can_write_dataset,
            can_decode_pixel_data: ts.can_decode_pixel_data,
            can_encode_pixel_data: ts.can_encode_pixel_data,
        })
        .collect();
    let value = serde_wasm_bindgen::to_value(&items).map_err(to_js_err)?;
    Ok(value.unchecked_into())
}
