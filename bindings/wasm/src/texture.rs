//! GPU texture export (`exportFrameTexture`, `exportFrameTextureRgb`, `exportFrameStackTexture`,
//! `exportFrameStackTextureRgb`, `exportVolumeTexture`) over `dcmnorm::dicom_io::texture_export`,
//! with the Node binding's options and result shape, so a page that decodes in wasm gets exactly
//! the texture a server using the Node binding sends.
//!
//! A source is a `DatasetSource` (see `dataset.rs`): a `Uint8Array`, an `ArrayBuffer` or a
//! random-access `{ size, read(offset, length) }`. A single-frame export of a native
//! (uncompressed, not deflated) multi-frame source reads its header and that one frame's bytes,
//! nothing else; anything else (encapsulated, deflated, out-of-range frame, malformed) is read in
//! full, as the Node binding does for a file. Frame stacks and volumes read each source in full.

use dcmnorm::dicom_io::{
    build_volume_from_bytes, pack_dicom_frame_stack_texture, pack_dicom_frame_texture,
    pack_dicom_rgb_frame_stack_texture, pack_dicom_rgb_frame_texture, pack_volume_texture,
    read_dicom_bytes, read_dicom_reader_for_frame, ApiError, ContentKind, PackedTexture,
    SampleFormat, TextureCompression,
};
use dcmnorm_object::DefaultDicomObject;
use js_sys::{Array, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;

use crate::dataset::{argument_error, finish, get, get_string, Failure, SourceInput};

#[wasm_bindgen(typescript_custom_section)]
const TEXTURE_TS_TYPES: &'static str = r#"
/**
 * A GPU-upload-ready texture, the Node binding's `TextureExportResult`: raw (never windowed)
 * row-major samples plus what the client needs to display them. `payload` (also `data`, the same
 * Uint8Array) is little-endian int16/uint16 samples for a grayscale texture, interleaved 8-bit
 * RGB for 'rgb8', gzip-compressed when `compression` is 'gzip'.
 */
export interface TextureExportResult {
  contentKind: 'volume' | 'image2d' | 'framestack';
  sampleFormat: 'int16' | 'uint16' | 'rgb8';
  compression: 'none' | 'gzip';
  /** false: the samples are a bounded-error quantization (see rescaleSlope/rescaleIntercept). */
  lossless: boolean;
  width: number;
  height: number;
  /** 1 for 'image2d'; the layer count for 'framestack'. */
  depth: number;
  /** `sample * rescaleSlope + rescaleIntercept` is the physical value (e.g. HU). */
  rescaleSlope: number;
  rescaleIntercept: number;
  rowSpacingMm: number;
  colSpacingMm: number;
  /** 0 for 'image2d'. */
  sliceSpacingMm: number;
  /** [x, y, z], LPS mm, center of voxel (0, 0, 0). */
  origin: number[];
  rowDir: number[];
  colDir: number[];
  normalDir: number[];
  /** Absent when there is none. */
  defaultWindowCenter?: number;
  defaultWindowWidth?: number;
  /** Whether the default window is the range of the values (neither the object nor the caller gave one). Such a window
   *  narrower than 1 is LINEAR_EXACT: black at center - width / 2, white at center + width / 2. */
  defaultWindowFromRange: boolean;
  /** Display `1 - windowed` (MONOCHROME1, or Presentation LUT Shape INVERSE). */
  invert: boolean;
  /** 'framestack' only (empty otherwise): each layer's own default window and invert. */
  layerWindowCenters: number[];
  layerWindowWidths: number[];
  layerWindowFromRange: boolean[];
  layerInvert: boolean[];
  /** What was wrong with a source frame that was decoded nevertheless, as `FrameDecoder.warning` (the worst, if there
   *  are several: 'image_data_missing', 'completeness_unknown', 'color_order_uncertain', 'bit_depth_uncertain', 'end_marker_missing'). Absent if nothing. */
  warning?: string;
  /** 'framestack' only: `warning` of each layer. Empty if none has one. */
  layerWarnings: (string | null)[];
  nativeWidth: number;
  nativeHeight: number;
  nativeDepth: number;
  downsampled: boolean;
  /** Uncompressed byte length of the payload. */
  payloadBytesRaw: number;
  /** `payload.length`. */
  payloadBytesStored: number;
  payload: Uint8Array;
  /** The same Uint8Array as `payload` (the Node binding's name). */
  data: Uint8Array;
}

export interface ExportFrameTextureOptions {
  /** Zero-based frame of a multi-frame instance (default 0). */
  frameIndex?: number;
  /** Cap the longer of width/height at this many samples (downsampled if larger). */
  targetMaxDim?: number;
  /** Carried to defaultWindowCenter/Width (both needed); the samples are never windowed. */
  windowCenter?: number;
  windowWidth?: number;
  /** 'gzip' (default) or 'none'. */
  compression?: 'gzip' | 'none';
}

export interface ExportFrameTextureRgbOptions {
  frameIndex?: number;
  targetMaxDim?: number;
  compression?: 'gzip' | 'none';
}

export interface FrameStackSource {
  source: DatasetSource;
  /** Frames of this source, in layer order (default [0]). */
  frameIndices?: number[];
}

export interface ExportFrameStackTextureOptions {
  windowCenter?: number;
  windowWidth?: number;
  compression?: 'gzip' | 'none';
}

export interface ExportFrameStackTextureRgbOptions {
  compression?: 'gzip' | 'none';
}

export interface ExportVolumeTextureOptions {
  /** Cap the longest of width/height/depth at this many samples (trilinear downsampling). */
  targetMaxDim?: number;
  windowCenter?: number;
  windowWidth?: number;
  compression?: 'gzip' | 'none';
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "TextureExportResult")]
    pub type JsTextureExportResult;

    #[wasm_bindgen(typescript_type = "ExportFrameTextureOptions | undefined")]
    pub type JsExportFrameTextureOptions;

    #[wasm_bindgen(typescript_type = "ExportFrameTextureRgbOptions | undefined")]
    pub type JsExportFrameTextureRgbOptions;

    #[wasm_bindgen(typescript_type = "FrameStackSource[]")]
    pub type JsFrameStackSources;

    #[wasm_bindgen(typescript_type = "ExportFrameStackTextureOptions | undefined")]
    pub type JsExportFrameStackTextureOptions;

    #[wasm_bindgen(typescript_type = "ExportFrameStackTextureRgbOptions | undefined")]
    pub type JsExportFrameStackTextureRgbOptions;

    #[wasm_bindgen(typescript_type = "ExportVolumeTextureOptions | undefined")]
    pub type JsExportVolumeTextureOptions;

    #[wasm_bindgen(typescript_type = "DatasetSource[]")]
    pub type JsDatasetSourceList;
}

// -------------------------------------------------------------------------------------------
// Options
// -------------------------------------------------------------------------------------------

fn options_value(options: Option<JsValue>) -> JsValue {
    options.unwrap_or(JsValue::UNDEFINED)
}

fn get_f64(options: &JsValue, key: &str) -> Result<Option<f64>, JsValue> {
    match get(options, key)? {
        None => Ok(None),
        Some(value) => value
            .as_f64()
            .filter(|v| v.is_finite())
            .map(Some)
            .ok_or_else(|| argument_error(format!("options.{key} must be a finite number"))),
    }
}

fn to_index(value: &JsValue, what: &str) -> Result<u32, JsValue> {
    value
        .as_f64()
        .filter(|v| v.fract() == 0.0 && *v >= 0.0 && *v <= f64::from(u32::MAX))
        .map(|v| v as u32)
        .ok_or_else(|| argument_error(format!("{what} must be a whole number from 0")))
}

pub(crate) fn get_u32(options: &JsValue, key: &str) -> Result<Option<u32>, JsValue> {
    match get(options, key)? {
        None => Ok(None),
        Some(value) => to_index(&value, &format!("options.{key}")).map(Some),
    }
}

fn get_compression(options: &JsValue) -> Result<TextureCompression, JsValue> {
    match get_string(options, "compression")?.as_deref() {
        None | Some("gzip") => Ok(TextureCompression::Gzip),
        Some("none") => Ok(TextureCompression::None),
        Some(other) => Err(js_error(format!(
            "invalid compression '{other}'; expected 'gzip' or 'none'"
        ))),
    }
}

/// `(windowCenter, windowWidth)` when both are given, as the Node binding takes them.
pub(crate) fn get_default_window(options: &JsValue) -> Result<Option<(f64, f64)>, JsValue> {
    Ok(
        match (
            get_f64(options, "windowCenter")?,
            get_f64(options, "windowWidth")?,
        ) {
            (Some(center), Some(width)) => Some((center, width)),
            _ => None,
        },
    )
}

// -------------------------------------------------------------------------------------------
// Errors and results
// -------------------------------------------------------------------------------------------

/// A plain `Error` with the library's message: the same message the Node binding rejects with.
fn js_error(message: impl std::fmt::Display) -> JsValue {
    JsError::new(&message.to_string()).into()
}

/// A JS callback failure (a random-access `read` that threw) wins over what it caused.
fn check_failure(failure: &Failure) -> Result<(), JsValue> {
    finish(Ok(()), failure)
}

fn io_error(error: std::io::Error, failure: &Failure) -> JsValue {
    finish::<()>(Err(ApiError::io(error.to_string())), failure).unwrap_err()
}

fn set(object: &Object, key: &str, value: &JsValue) {
    let _ = Reflect::set(object, &key.into(), value);
}

fn numbers(values: &[f64]) -> JsValue {
    values
        .iter()
        .map(|v| JsValue::from_f64(*v))
        .collect::<Array>()
        .into()
}

/// The Node binding's `TextureExportResult`, field for field, plus `payload` (the same
/// `Uint8Array` as `data`).
pub(crate) fn texture_result(packed: PackedTexture) -> JsTextureExportResult {
    let meta = &packed.meta;
    let object = Object::new();
    let content_kind = match meta.content_kind {
        ContentKind::Volume => "volume",
        ContentKind::Image2D => "image2d",
        ContentKind::FrameStack => "framestack",
    };
    let sample_format = match meta.sample_format {
        SampleFormat::Int16 => "int16",
        SampleFormat::Uint16 => "uint16",
        SampleFormat::Rgb8 => "rgb8",
    };
    let compression = match meta.compression {
        TextureCompression::None => "none",
        TextureCompression::Gzip => "gzip",
    };
    set(&object, "contentKind", &content_kind.into());
    set(&object, "sampleFormat", &sample_format.into());
    set(&object, "compression", &compression.into());
    set(&object, "lossless", &meta.lossless.into());
    set(&object, "width", &meta.width.into());
    set(&object, "height", &meta.height.into());
    set(&object, "depth", &meta.depth.into());
    set(&object, "rescaleSlope", &meta.rescale_slope.into());
    set(&object, "rescaleIntercept", &meta.rescale_intercept.into());
    set(&object, "rowSpacingMm", &meta.row_spacing_mm.into());
    set(&object, "colSpacingMm", &meta.col_spacing_mm.into());
    set(&object, "sliceSpacingMm", &meta.slice_spacing_mm.into());
    set(&object, "origin", &numbers(&meta.origin));
    set(&object, "rowDir", &numbers(&meta.row_dir));
    set(&object, "colDir", &numbers(&meta.col_dir));
    set(&object, "normalDir", &numbers(&meta.normal_dir));
    if let Some(center) = meta.default_window_center {
        set(&object, "defaultWindowCenter", &center.into());
    }
    if let Some(width) = meta.default_window_width {
        set(&object, "defaultWindowWidth", &width.into());
    }
    set(
        &object,
        "defaultWindowFromRange",
        &meta.default_window_from_range.into(),
    );
    set(&object, "invert", &meta.invert.into());
    let centers: Vec<f64> = meta.layer_default_windows.iter().map(|w| w.0).collect();
    let widths: Vec<f64> = meta.layer_default_windows.iter().map(|w| w.1).collect();
    set(&object, "layerWindowCenters", &numbers(&centers));
    set(&object, "layerWindowWidths", &numbers(&widths));
    let booleans =
        |values: &[bool]| -> Array { values.iter().map(|v| JsValue::from_bool(*v)).collect() };
    set(
        &object,
        "layerWindowFromRange",
        &booleans(&meta.layer_window_from_range).into(),
    );
    set(&object, "layerInvert", &booleans(&meta.layer_invert).into());
    if let Some(warning) = meta.warning {
        set(&object, "warning", &warning.into());
    }
    let layer_warnings: Array = meta
        .layer_warnings
        .iter()
        .map(|warning| warning.map_or(JsValue::NULL, JsValue::from_str))
        .collect();
    set(&object, "layerWarnings", &layer_warnings.into());
    set(&object, "nativeWidth", &meta.native_dims.0.into());
    set(&object, "nativeHeight", &meta.native_dims.1.into());
    set(&object, "nativeDepth", &meta.native_dims.2.into());
    set(&object, "downsampled", &meta.downsampled.into());
    set(
        &object,
        "payloadBytesRaw",
        &(meta.payload_bytes_raw as f64).into(),
    );
    set(
        &object,
        "payloadBytesStored",
        &(meta.payload_bytes_stored as f64).into(),
    );
    let payload: JsValue = Uint8Array::from(packed.payload.as_slice()).into();
    set(&object, "payload", &payload);
    set(&object, "data", &payload);
    object.unchecked_into()
}

// -------------------------------------------------------------------------------------------
// Reading sources
// -------------------------------------------------------------------------------------------

/// The object for exporting `frame_index` and nothing else: for a native multi-frame source only
/// its header and that frame are read (`read_dicom_reader_for_frame`), else the whole source,
/// like the Node binding's `read_dicom_file_for_single_frame`.
fn read_for_frame(
    mut input: SourceInput,
    frame_index: usize,
    failure: &Failure,
) -> Result<DefaultDicomObject, JsValue> {
    if let Ok(Some(object)) = read_dicom_reader_for_frame(&mut *input.reader(), frame_index) {
        check_failure(failure)?;
        return Ok(object);
    }
    check_failure(failure)?;
    read_whole(input, failure)
}

fn read_whole(input: SourceInput, failure: &Failure) -> Result<DefaultDicomObject, JsValue> {
    let bytes = input.into_bytes().map_err(|e| io_error(e, failure))?;
    check_failure(failure)?;
    read_dicom_bytes(&bytes).map_err(js_error)
}

/// `[{ source, frameIndices? }, ...]`, each source read in full, as `(object, frame)` layers.
fn read_stack_sources(
    sources: JsValue,
) -> Result<(Vec<DefaultDicomObject>, Vec<Vec<usize>>), JsValue> {
    let sources = sources.dyn_into::<Array>().map_err(|_| {
        argument_error("sources must be an array of { source, frameIndices? } entries")
    })?;
    let mut objects = Vec::new();
    let mut indices = Vec::new();
    for (position, entry) in sources.iter().enumerate() {
        let what = format!("sources[{position}]");
        let source = get(&entry, "source")?.ok_or_else(|| {
            argument_error(format!("{what}.source is required (a DatasetSource)"))
        })?;
        let frames = match get(&entry, "frameIndices")? {
            None => vec![0],
            Some(value) => {
                let array = value.dyn_into::<Array>().map_err(|_| {
                    argument_error(format!("{what}.frameIndices must be an array of numbers"))
                })?;
                array
                    .iter()
                    .map(|index| {
                        to_index(&index, &format!("{what}.frameIndices[]")).map(|i| i as usize)
                    })
                    .collect::<Result<Vec<_>, _>>()?
            }
        };
        let failure = Failure::default();
        let input = SourceInput::parse(&source, &failure, &format!("{what}.source"))?;
        objects.push(read_whole(input, &failure)?);
        indices.push(frames);
    }
    Ok((objects, indices))
}

fn layers<'a>(
    objects: &'a [DefaultDicomObject],
    indices: &[Vec<usize>],
) -> Vec<(&'a DefaultDicomObject, usize)> {
    objects
        .iter()
        .zip(indices)
        .flat_map(|(object, frames)| frames.iter().map(move |frame| (object, *frame)))
        .collect()
}

// -------------------------------------------------------------------------------------------
// The API
// -------------------------------------------------------------------------------------------

/// Packs one frame's raw (unwindowed) modality values as a depth-1 grayscale texture ('image2d'),
/// as the Node binding's `exportFrameTexture`. `source` is a `Uint8Array` or a random-access
/// `{ size, read(offset, length) }`; for a native multi-frame source only the header and the
/// requested frame are read.
#[wasm_bindgen(js_name = exportFrameTexture)]
pub fn export_frame_texture(
    source: crate::dataset::JsDatasetSource,
    options: Option<JsExportFrameTextureOptions>,
) -> Result<JsTextureExportResult, JsValue> {
    let options = options_value(options.map(JsValue::from));
    let compression = get_compression(&options)?;
    let default_window = get_default_window(&options)?;
    let frame_index = get_u32(&options, "frameIndex")?.unwrap_or(0) as usize;
    let target_max_dim = get_u32(&options, "targetMaxDim")?;
    let failure = Failure::default();
    let input = SourceInput::parse(&source.into(), &failure, "source")?;
    let object = read_for_frame(input, frame_index, &failure)?;
    let packed = pack_dicom_frame_texture(
        &object,
        frame_index,
        target_max_dim,
        default_window,
        compression,
    )
    .map_err(js_error)?;
    Ok(texture_result(packed))
}

/// Packs one color frame (RGB/YBR, or PALETTE COLOR) as a depth-1 'rgb8' texture, as the Node
/// binding's `exportFrameTextureRgb`. Same sources as `exportFrameTexture`.
#[wasm_bindgen(js_name = exportFrameTextureRgb)]
pub fn export_frame_texture_rgb(
    source: crate::dataset::JsDatasetSource,
    options: Option<JsExportFrameTextureRgbOptions>,
) -> Result<JsTextureExportResult, JsValue> {
    let options = options_value(options.map(JsValue::from));
    let compression = get_compression(&options)?;
    let frame_index = get_u32(&options, "frameIndex")?.unwrap_or(0) as usize;
    let target_max_dim = get_u32(&options, "targetMaxDim")?;
    let failure = Failure::default();
    let input = SourceInput::parse(&source.into(), &failure, "source")?;
    let object = read_for_frame(input, frame_index, &failure)?;
    let packed = pack_dicom_rgb_frame_texture(&object, frame_index, target_max_dim, compression)
        .map_err(js_error)?;
    Ok(texture_result(packed))
}

/// Packs frames of one or more sources as one grayscale texture array ('framestack'), layers in
/// the order given (each source's `frameIndices`, default `[0]`), as the Node binding's
/// `exportFrameStackTexture`. Each source is read in full.
#[wasm_bindgen(js_name = exportFrameStackTexture)]
pub fn export_frame_stack_texture(
    sources: JsFrameStackSources,
    options: Option<JsExportFrameStackTextureOptions>,
) -> Result<JsTextureExportResult, JsValue> {
    let options = options_value(options.map(JsValue::from));
    let compression = get_compression(&options)?;
    let default_window = get_default_window(&options)?;
    let (objects, indices) = read_stack_sources(sources.into())?;
    let packed =
        pack_dicom_frame_stack_texture(&layers(&objects, &indices), default_window, compression)
            .map_err(js_error)?;
    Ok(texture_result(packed))
}

/// Color counterpart of `exportFrameStackTexture`: an 'rgb8' texture array, as the Node binding's
/// `exportFrameStackTextureRgb`.
#[wasm_bindgen(js_name = exportFrameStackTextureRgb)]
pub fn export_frame_stack_texture_rgb(
    sources: JsFrameStackSources,
    options: Option<JsExportFrameStackTextureRgbOptions>,
) -> Result<JsTextureExportResult, JsValue> {
    let options = options_value(options.map(JsValue::from));
    let compression = get_compression(&options)?;
    let (objects, indices) = read_stack_sources(sources.into())?;
    let packed = pack_dicom_rgb_frame_stack_texture(&layers(&objects, &indices), compression)
        .map_err(js_error)?;
    Ok(texture_result(packed))
}

/// Builds a volume from `files` (a slice series, or one or more Enhanced multi-frame objects), as
/// `buildVolumeFromFiles` does, and packs its native voxel lattice as a 'volume' texture, as the
/// Node binding's `DicomVolume.exportTexture`.
#[wasm_bindgen(js_name = exportVolumeTexture)]
pub fn export_volume_texture(
    files: JsDatasetSourceList,
    options: Option<JsExportVolumeTextureOptions>,
) -> Result<JsTextureExportResult, JsValue> {
    let options = options_value(options.map(JsValue::from));
    let compression = get_compression(&options)?;
    let default_window = get_default_window(&options)?;
    let target_max_dim = get_u32(&options, "targetMaxDim")?;
    let files = JsValue::from(files)
        .dyn_into::<Array>()
        .map_err(|_| argument_error("files must be an array of Uint8Array (or DatasetSource)"))?;
    let mut buffers = Vec::new();
    for (position, file) in files.iter().enumerate() {
        let failure = Failure::default();
        let input = SourceInput::parse(&file, &failure, &format!("files[{position}]"))?;
        buffers.push(input.into_bytes().map_err(|e| io_error(e, &failure))?);
        check_failure(&failure)?;
    }
    let slices: Vec<&[u8]> = buffers.iter().map(Vec::as_slice).collect();
    let volume = build_volume_from_bytes(&slices).map_err(js_error)?;
    drop(buffers);
    let packed = pack_volume_texture(&volume, target_max_dim, default_window, compression)
        .map_err(js_error)?;
    Ok(texture_result(packed))
}
