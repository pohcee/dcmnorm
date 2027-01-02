use std::collections::HashMap;

mod annotations;
mod dataset;
mod dicomdir;
mod frames;
mod movie;
mod objects;
mod parametric_map;
mod registration;
mod segmentation;
mod shapes;
mod slide;
mod structure_set;
mod surface;
mod texture;
mod video;

pub use registration::{write_spatial_registration_impl, WrittenRegistration};

use dcmnorm::dicom_io::{
    apply_filter_to_object, build_volume_from_bytes, build_volume_from_objects,
    can_build_volume_from_object, canonical_view_basis, check_dicom_bytes, display_frame_rate,
    frame_time_vector, list_transfer_syntax_support, parse_filter_requests,
    read_dcmnorm_bytes_for_filter, read_dicom_bytes, read_dicom_json_with_options,
    reformat_plane as dcm_reformat_plane, reformat_plane_pixels, remove_attribute_path,
    remove_private_tags_inplace, render_dicom_frame as dcm_render_dicom_frame,
    render_dicom_frame_pixels, set_attributes_from_map, transcode_dicom_bytes,
    video_conversion_note as dcm_video_conversion_note,
    video_frame_count_note as dcm_video_frame_count_note, write_dicom_bytes,
    write_dicom_json_with_options, BoundingBox, BoxLength, DicomJsonBulkDataMode, DicomJsonFormat,
    DicomJsonKeyStyle, DicomJsonReadOptions, DicomJsonWriteOptions, Interpolation, PlaneParams,
    RenderOutputFormat, RenderPipelineOptions, SlabProjection, Volume,
};
use dcmnorm::dicom_io::{
    describe_wsi, describe_wsi_layout, edit_wsi_bytes, find_matches_json, plane_params_for_region,
    render_volume as dcm_render_volume, render_volume_pixels, render_wsi,
    resolve_volume_render_params, wsi_edit_report_json, wsi_layout_json, FindMatchOptions, Region,
    VolumeRenderOptions, WsiEditOptions, WsiLevelInfo, WsiRenderOptions, WsiRenderOutput,
    DEFAULT_WSI_MAX_OUTPUT_PIXELS,
};
use dcmnorm_core::Tag;
use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;
use js_sys::{Array, Object, Reflect, Uint8Array};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const VL_WHOLE_SLIDE_MICROSCOPY_SOP_CLASS_UID: &str = "1.2.840.10008.5.1.4.1.1.77.1.6";

// describeWsiLayout's result: the same shape as the Node binding's WsiSlideLayout
// (bindings/node/dcmnorm.d.ts) and `dcmnorm --wsi-layout`.
#[wasm_bindgen(typescript_custom_section)]
const TS_WSI_LAYOUT: &'static str = r#"
/** One pyramid level of a slide. Optional keys are left out when the file has no value. */
export interface WsiLayoutLevel {
  index: number;
  /** Position of this instance in `headers`. */
  inputIndex: number;
  totalColumns: number;
  totalRows: number;
  tileColumns: number;
  tileRows: number;
  numberOfFrames: number;
  dimensionOrganization: "TILED_FULL" | "TILED_SPARSE";
  focalPlanes: number;
  opticalPaths: number;
  samplesPerPixel: number;
  photometricInterpretation: string;
  transferSyntaxUid: string;
  imageType: string[];
  sopInstanceUid?: string;
  seriesInstanceUid?: string;
  /** Row and column spacing in mm. */
  pixelSpacingMm?: [number, number];
  /** Base totalColumns / this level's. */
  downsample: number;
}

/**
 * TILED_FULL: every grid cell has a tile; the frame of cell (column, row) is
 * `((opticalPath * focalPlanes + focalPlane) * tilesDown + row) * tilesAcross + column`.
 */
export interface WsiFullTiles {
  kind: "full";
  tilesAcross: number;
  tilesDown: number;
  frameOrder: string;
}

/** One TILED_SPARSE frame: its top-left in the level's pixels (0-based, not always on the grid). */
export interface WsiSparseFrame {
  frame: number;
  columnPx: number;
  rowPx: number;
  focalPlane: number;
  opticalPath: number;
}

/** TILED_SPARSE: every frame, in frame order. A position no frame covers has no tile. */
export interface WsiSparseTiles {
  kind: "sparse";
  frames: WsiSparseFrame[];
}

export interface WsiLevelLayout {
  level: WsiLayoutLevel;
  tiles: WsiFullTiles | WsiSparseTiles;
}

/** A LABEL or OVERVIEW image of the slide (a vendor slide file's layout also has THUMBNAIL). */
export interface WsiExtraImage {
  kind: "LABEL" | "OVERVIEW" | "THUMBNAIL";
  inputIndex: number;
  sopInstanceUid: string;
  columns: number;
  rows: number;
}

/** A level candidate left out of the layout, and why. */
export interface WsiSkippedInstance {
  inputIndex: number;
  sopInstanceUid: string;
  reason: string;
}

export interface WsiOpticalPath {
  identifier: string;
  description?: string;
  objectiveLensPower?: number;
  hasIccProfile: boolean;
}

export interface WsiSlideLayout {
  /** Base (largest) first. */
  levels: WsiLevelLayout[];
  extras: WsiExtraImage[];
  skipped: WsiSkippedInstance[];
  opticalPaths: WsiOpticalPath[];
  /** The optical paths that `levels` don't have, because they are in instances of their own (one file per channel). */
  channels?: WsiChannel[];
}

/** Optical paths in instances of their own: a pyramid over the same total pixel matrix as the slide's. */
export interface WsiChannel {
  /** Base (largest) first. A level that the slide has can be missing. */
  levels: WsiLevelLayout[];
  /** What the `opticalPath` of these levels counts, from 0. */
  opticalPaths: WsiOpticalPath[];
}
"#;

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

export interface FindMatchesOptions {
  /** PN keys match case-insensitively (default true). */
  caseInsensitivePersonNames?: boolean;
  /** Other text keys (LO, SH, LT, ST, UT, UC) match case-insensitively too (default false). */
  caseInsensitiveText?: boolean;
  /**
   * Match a StudyDate and a StudyTime range (and the like) as one range of date-times, for where that was negotiated
   * (PS3.4 C.2.2.2.5.4). Default false: separately. A worklist's ScheduledProcedureStepStartDate and Time are combined
   * either way.
   */
  combinedDateTime?: boolean;
  /** A key of two quotation marks matches what has no value, for where that was negotiated (default false). */
  emptyValue?: boolean;
  /** Each value of a list must match, for where that was negotiated (default false: any of them). */
  multipleValue?: boolean;
  /** A candidate without a value for a key matches it, as PS3.4 C.2.2.1.2 has it for Required keys (default false). */
  matchMissingValues?: boolean;
}

export interface EditTagsOptions {
  /**
   * Map of DICOM keyword, tag expression (e.g. "(0010,0010)") or path into sequences
   * ("Seq.Keyword", "Seq[0].Keyword") to new value.
   */
  set?: Record<string, string>;
  /** DICOM keywords, tag expressions or paths to remove. */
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

/**
 * A rectangle in source pixels. Applied after rendering and before output scaling, bounding boxes
 * and padding. A region partly outside the image is clamped to it; an empty or fully outside one
 * throws.
 */
/** An overlay plane of an image: a bit for each of its pixels, over the picture. */
export interface OverlayPlane {
  /** 0x6000, 0x6002 ... 0x601E. */
  group: number;
  rows: number;
  columns: number;
  /** "G": graphics, "R": a region of interest. */
  type: string | null;
  /** Overlay Label, else Overlay Description. */
  label: string | null;
  /** Row and column of the image, from 1, of its first pixel; it can begin outside of the image. */
  origin: [row: number, column: number];
  /** It is kept in unused bits of Pixel Data, as older files do: a header alone has no pixels of it. */
  isEmbedded: boolean;
  /** For each frame asked for: its pixels row by row without padding, the first in the lowest bit; null: none. */
  frames: (Uint8Array | null)[];
}

export interface RegionOption {
  /** Left edge (0-based column; may be negative). */
  x: number;
  /** Top edge (0-based row; may be negative). */
  y: number;
  width: number;
  height: number;
}

export interface RenderFrameOptions {
  /** 'jpeg' (default), 'png', or 'raw'. */
  format?: 'jpeg' | 'png' | 'raw';
  /** Zero-based frame index for multi-frame instances (default 0). */
  frameIndex?: number;
  /** Render only this rectangle of the frame (source pixels), before outputWidth/scaleMaxSize. */
  region?: RegionOption;
  /**
   * Output width in pixels. With `outputHeight`, scale to exactly that size; alone, the height
   * follows the aspect ratio of `region` (after clamping to the frame) when one is set, else of the
   * frame.
   */
  outputWidth?: number;
  /**
   * Output height in pixels. With `outputWidth`, scale to exactly that size; alone, the width
   * follows the aspect ratio of `region` (after clamping to the frame) when one is set, else of the
   * frame.
   */
  outputHeight?: number;
  scaleMaxSize?: number;
  windowCenter?: number;
  windowWidth?: number;
  /** JPEG quality 1-100 (default 90). */
  jpegQuality?: number;
  applyModalityLut?: boolean;
  applyVoiLut?: boolean;
  applyIccProfile?: boolean;
  /** Draw an overlay plane (groups 6000 to 601E) into the picture, but not into `raw` pixels. Default true. */
  showOverlays?: boolean;
  /** Which one, by its place among those the object has. Default: the first. */
  overlayIndex?: number;
  /** Its colour, by default green; in a gray picture the gray of the same brightness. */
  overlayColor?: [number, number, number];
  pad?: boolean;
  padColor?: [number, number, number];
  /**
   * In output pixels, but for a tile of a whole slide image in pixels of the total pixel matrix,
   * before any region or scaling.
   */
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
  /** What is wrong with the frame, which was decoded nevertheless, as `FrameDecoder.warning`. Absent if nothing is. */
  warning?: string;
}

/** A frame whose stored bytes have something wrong with them. */
export interface FrameWarning {
  /** From 0. */
  frameIndex: number;
  /** "image_data_missing", "completeness_unknown", "color_order_uncertain", "bit_depth_uncertain" or "end_marker_missing", as `FrameDecoder.warning`. */
  warning: string;
}

export interface RenderedRgba {
  width: number;
  height: number;
  samplesPerPixel: number;
  /** Tightly packed 8-bit RGBA pixels (length = width * height * 4), ready for Canvas ImageData. */
  data: Uint8Array;
}

export interface WsiTilePosition {
  frameIndex: number;
  colPx: number;
  rowPx: number;
}

export interface WsiLayout {
  totalWidth: number;
  totalHeight: number;
  tileWidth: number;
  tileHeight: number;
  tileCols: number;
  tileRows: number;
  organizationType: string;
  tiles: WsiTilePosition[];
}

export interface InstanceMetadata {
  modality?: string;
  sopClassUid?: string;
  transferSyntaxUid?: string;
  rows: number;
  columns: number;
  numberOfFrames: number;
  frameRateFps?: number;
  frameRateSource?: string;
  frameTimesMs?: number[];
  isWsi: boolean;
  wsiLayout?: WsiLayout;
  canBuildVolume: boolean;
  recommendedRenderer: 'none' | 'single' | 'cine' | 'wsi' | 'mpr';
}

export interface VolumeInfo {
  rows: number;
  cols: number;
  numSlices: number;
  rowSpacingMm: number;
  colSpacingMm: number;
  sliceSpacingMm: number;
  minSpacingMm: number;
  center: [number, number, number];
  modality?: string;
  gantryTiltDeg: number;
  desheared: boolean;
}

export interface MprPlaneInfo {
  view: 'axial' | 'sagittal' | 'coronal';
  width: number;
  height: number;
  spacingMm: number;
  extentWidthMm: number;
  extentHeightMm: number;
  minDepthMm: number;
  maxDepthMm: number;
  stepMm: number;
  sliceCount: number;
  rowDir: [number, number, number];
  colDir: [number, number, number];
  normal: [number, number, number];
  origin: [number, number, number];
}

export interface MprReformatOptions {
  /** 'jpeg' (default), 'png', or 'raw' (only for reformatPlane). */
  format?: 'jpeg' | 'png' | 'raw';
  jpegQuality?: number;
  /** Offset along the plane normal in mm relative to origin (default 0). */
  depthMm?: number;
  /** Override 3D center point in patient LPS mm (defaults to volume center). */
  origin?: [number, number, number];
  /** Cap the largest output dimension while preserving isotropic aspect ratio (default 512). */
  maxDim?: number;
  spacingMm?: number;
  outputWidth?: number;
  outputHeight?: number;
  windowCenter?: number;
  windowWidth?: number;
  interpolation?: 'trilinear' | 'nearest';
  slabThicknessMm?: number;
  slabProjection?: 'mip' | 'minip' | 'average';
  /**
   * Reformat only this sub-rectangle of the plane's outputWidth x outputHeight grid (same
   * spacing and orientation; only the region's pixels are sampled).
   */
  region?: RegionOption;
}

/** One pyramid level of a VL Whole Slide Microscopy image (describeWsi / renderWsi). */
export interface WsiLevel {
  /** 0 = base (largest) level. */
  index: number;
  /** Position of this instance in the files array. */
  inputIndex: number;
  totalColumns: number;
  totalRows: number;
  tileColumns: number;
  tileRows: number;
  numberOfFrames: number;
  dimensionOrganization: 'TILED_FULL' | 'TILED_SPARSE';
  focalPlanes: number;
  opticalPaths: number;
  samplesPerPixel: number;
  photometricInterpretation: string;
  transferSyntaxUid: string;
  imageType: string[];
  sopInstanceUid?: string;
  seriesInstanceUid?: string;
  /** [row spacing, column spacing] in mm. */
  pixelSpacingMm?: [number, number];
  /** Base columns / this level's columns. */
  downsample: number;
}

export interface RenderWsiOptions {
  /** 'jpeg' (default), 'png', or 'raw' (8-bit stitched pixels). */
  format?: 'jpeg' | 'png' | 'raw';
  jpegQuality?: number;
  /** Region in BASE level total pixel matrix pixels (default: the whole slide). */
  region?: RegionOption;
  /**
   * Output width in pixels. With `outputHeight`, scale to exactly that size; alone, the height
   * follows the aspect ratio of `region` (after clamping to the slide) when one is set, else of the
   * whole slide.
   */
  outputWidth?: number;
  /**
   * Output height in pixels. With `outputWidth`, scale to exactly that size; alone, the width
   * follows the aspect ratio of `region` (after clamping to the slide) when one is set, else of the
   * whole slide.
   */
  outputHeight?: number;
  scaleMaxSize?: number;
  pad?: boolean;
  padColor?: [number, number, number];
  /** Fill for positions no tile covers (TILED_SPARSE). Default [255, 255, 255]. */
  backgroundColor?: [number, number, number];
  /** Force a pyramid level (WsiLevel.index) instead of choosing one from the output size. */
  level?: number;
  /** Zero-based focal plane (default 0). */
  focalPlane?: number;
  /** Zero-based optical path, in OpticalPathSequence order (default 0). */
  opticalPath?: number;
  /** Refuse outputs over this many pixels (default 100,000,000). */
  maxOutputPixels?: number;
  /** Filled boxes over the picture, in its output pixels. */
  boundingBoxes?: BoundingBoxOption[];
  boundingBoxColor?: [number, number, number];
  /** Monochrome slides only; default is the full BitsStored range. */
  windowCenter?: number;
  windowWidth?: number;
  applyIccProfile?: boolean;
}

export interface RenderedWsi extends RenderedFrame {
  /** The pyramid level the pixels came from. */
  level: WsiLevel;
  /** Rendered region in base level pixels, after clamping. */
  region: RegionOption;
  /** The same region in the chosen level's pixels. */
  levelRegion: RegionOption;
  /** Number of tiles (frames) decoded. */
  tilesDecoded: number;
}

export interface VolumeRenderOptions {
  /** 'jpeg' (default), 'png', or 'raw' (only for renderVolume). */
  format?: 'jpeg' | 'png' | 'raw';
  jpegQuality?: number;
  /** 'composite' (default, color DVR through a transfer function), 'mip', 'minip', or 'average'. */
  mode?: 'composite' | 'mip' | 'minip' | 'average';
  /** Where the viewer stands (default 'anterior': patient's right on the image left, head up). */
  view?: 'anterior' | 'posterior' | 'left' | 'right' | 'superior' | 'inferior' | 'coronal' | 'sagittal' | 'axial';
  /** Extra [yaw, pitch, roll] degrees about the patient Z/X/Y axes, applied to `view`. */
  rotationDeg?: [number, number, number];
  /** Turntable angle: orbits the camera about the screen-vertical axis (degrees). */
  orbitDeg?: number;
  /** Camera target in patient LPS mm (defaults to the crop box's center, else the volume center). */
  center?: [number, number, number];
  /** Cap the larger default output dimension (default 512). */
  maxDim?: number;
  spacingMm?: number;
  /** Magnification: divides the pixel spacing, keeps the output size (default 1). */
  zoom?: number;
  outputWidth?: number;
  outputHeight?: number;
  /** Sample distance along each ray in mm (default half the smallest voxel spacing). */
  stepMm?: number;
  /** Composite only: 'ct-bone', 'ct-soft-tissue', 'ct-lung', 'ct-angio', or 'mr-default'. */
  preset?: string;
  /** Composite only: custom transfer function 'VALUE:R,G,B,A;...' (VALUE may be a percentage like '40%'). */
  transferFunction?: string;
  /** Composite only: gradient (headlight) shading (default true). */
  shading?: boolean;
  /** Perspective camera vertical field of view in degrees (default orthographic). */
  perspectiveFovDeg?: number;
  /** Voxel-index clip box: [colMin, colMax, rowMin, rowMax, sliceMin, sliceMax] (inclusive). */
  cropVoxels?: [number, number, number, number, number, number];
  /** Patient LPS mm clip box: [xMin, xMax, yMin, yMax, zMin, zMax]. */
  cropMm?: [number, number, number, number, number, number];
  /** mip/minip/average only. */
  windowCenter?: number;
  windowWidth?: number;
  /** Composite only: background [r, g, b] for encoded output (default black). */
  background?: [number, number, number];
  interpolation?: 'trilinear' | 'nearest';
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

    #[wasm_bindgen(typescript_type = "FindMatchesOptions | undefined")]
    pub type JsFindMatchesOptions;

    #[wasm_bindgen(typescript_type = "RenderFrameOptions | undefined")]
    pub type JsRenderFrameOptions;

    #[wasm_bindgen(typescript_type = "RenderedFrame")]
    pub type JsRenderedFrame;

    #[wasm_bindgen(typescript_type = "RenderedRgba")]
    pub type JsRenderedRgba;

    #[wasm_bindgen(typescript_type = "InstanceMetadata")]
    pub type JsInstanceMetadata;

    #[wasm_bindgen(typescript_type = "VolumeInfo")]
    pub type JsVolumeInfo;

    #[wasm_bindgen(typescript_type = "MprPlaneInfo")]
    pub type JsMprPlaneInfo;

    #[wasm_bindgen(typescript_type = "MprReformatOptions | undefined")]
    pub type JsMprReformatOptions;

    #[wasm_bindgen(typescript_type = "VolumeRenderOptions | undefined")]
    pub type JsVolumeRenderOptions;

    #[wasm_bindgen(typescript_type = "TransferSyntaxSupport[]")]
    pub type JsTransferSyntaxList;

    #[wasm_bindgen(typescript_type = "OverlayPlane[]")]
    pub type JsOverlayPlaneList;

    #[wasm_bindgen(typescript_type = "FrameWarning[]")]
    pub type JsFrameWarningList;

    #[wasm_bindgen(typescript_type = "RenderWsiOptions | undefined")]
    pub type JsRenderWsiOptions;

    #[wasm_bindgen(typescript_type = "RenderedWsi")]
    pub type JsRenderedWsi;

    #[wasm_bindgen(typescript_type = "WsiLevel[]")]
    pub type JsWsiLevelList;

    #[wasm_bindgen(typescript_type = "WsiSlideLayout")]
    pub type JsWsiSlideLayout;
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
struct FindMatchesOptionsInput {
    case_insensitive_person_names: Option<bool>,
    case_insensitive_text: Option<bool>,
    combined_date_time: Option<bool>,
    empty_value: Option<bool>,
    multiple_value: Option<bool>,
    match_missing_values: Option<bool>,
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

fn bounding_boxes(boxes: Vec<BoundingBoxInput>) -> Result<Vec<BoundingBox>, JsError> {
    let parsed = boxes.into_iter().map(|b| {
        Ok(BoundingBox {
            x: b.x,
            y: b.y,
            width: b.width.into_box_length()?,
            height: b.height.into_box_length()?,
        })
    });
    parsed.collect()
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RegionInput {
    x: i64,
    y: i64,
    width: u32,
    height: u32,
}

impl From<RegionInput> for Region {
    fn from(value: RegionInput) -> Self {
        Region::new(value.x, value.y, value.width, value.height)
    }
}

impl From<Region> for RegionInput {
    fn from(value: Region) -> Self {
        RegionInput {
            x: value.x,
            y: value.y,
            width: value.width,
            height: value.height,
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenderFrameOptionsInput {
    format: Option<String>,
    frame_index: Option<u32>,
    region: Option<RegionInput>,
    output_width: Option<u32>,
    output_height: Option<u32>,
    scale_max_size: Option<u32>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    jpeg_quality: Option<u8>,
    apply_modality_lut: Option<bool>,
    apply_voi_lut: Option<bool>,
    apply_icc_profile: Option<bool>,
    show_overlays: Option<bool>,
    overlay_index: Option<u32>,
    overlay_color: Option<[u8; 3]>,
    pad: Option<bool>,
    pad_color: Option<[u8; 3]>,
    bounding_boxes: Option<Vec<BoundingBoxInput>>,
    bounding_box_color: Option<[u8; 3]>,
}

impl RenderFrameOptionsInput {
    fn into_pipeline_options(self) -> Result<(Option<String>, RenderPipelineOptions), JsError> {
        let format = self.format;
        let mut pipeline_options = RenderPipelineOptions::default();
        if let Some(frame_index) = self.frame_index {
            pipeline_options.frame_index = frame_index as usize;
        }
        pipeline_options.region = self.region.map(Region::from);
        if let Some(apply) = self.apply_modality_lut {
            pipeline_options.apply_modality_lut = apply;
        }
        if let Some(apply) = self.apply_voi_lut {
            pipeline_options.apply_voi_lut = apply;
        }
        if let Some(apply) = self.apply_icc_profile {
            pipeline_options.apply_icc_profile = apply;
        }
        if let Some(show) = self.show_overlays {
            pipeline_options.show_overlays = show;
        }
        pipeline_options.overlay_index = self.overlay_index.map(|index| index as usize);
        if let Some(color) = self.overlay_color {
            pipeline_options.overlay_color = color;
        }
        pipeline_options.window_center = self.window_center;
        pipeline_options.window_width = self.window_width;
        if let Some(quality) = self.jpeg_quality {
            pipeline_options.jpeg_quality = quality;
        }
        pipeline_options.output_width = self.output_width;
        pipeline_options.output_height = self.output_height;
        pipeline_options.scale_max_size = self.scale_max_size;
        if let Some(pad) = self.pad {
            pipeline_options.pad = pad;
        }
        if let Some(color) = self.pad_color {
            pipeline_options.pad_color = color;
        }
        if let Some(color) = self.bounding_box_color {
            pipeline_options.bounding_box_color = color;
        }
        if let Some(boxes) = self.bounding_boxes {
            pipeline_options.bounding_boxes = bounding_boxes(boxes)?;
        }
        Ok((format, pipeline_options))
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MprReformatOptionsInput {
    format: Option<String>,
    jpeg_quality: Option<u8>,
    depth_mm: Option<f64>,
    origin: Option<[f64; 3]>,
    max_dim: Option<u32>,
    spacing_mm: Option<f64>,
    output_width: Option<u32>,
    output_height: Option<u32>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    interpolation: Option<String>,
    slab_thickness_mm: Option<f64>,
    slab_projection: Option<String>,
    region: Option<RegionInput>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenderWsiOptionsInput {
    format: Option<String>,
    jpeg_quality: Option<u8>,
    region: Option<RegionInput>,
    output_width: Option<u32>,
    output_height: Option<u32>,
    scale_max_size: Option<u32>,
    pad: Option<bool>,
    pad_color: Option<[u8; 3]>,
    background_color: Option<[u8; 3]>,
    level: Option<u32>,
    focal_plane: Option<u32>,
    optical_path: Option<u32>,
    max_output_pixels: Option<f64>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    apply_icc_profile: Option<bool>,
    bounding_boxes: Option<Vec<BoundingBoxInput>>,
    bounding_box_color: Option<[u8; 3]>,
}

impl RenderWsiOptionsInput {
    fn into_wsi_options(self) -> Result<(Option<String>, WsiRenderOptions), JsError> {
        let mut render = RenderPipelineOptions {
            region: self.region.map(Region::from),
            output_width: self.output_width,
            output_height: self.output_height,
            scale_max_size: self.scale_max_size,
            window_center: self.window_center,
            window_width: self.window_width,
            show_overlays: false,
            bounding_boxes: bounding_boxes(self.bounding_boxes.unwrap_or_default())?,
            bounding_box_color: self.bounding_box_color.unwrap_or_default(),
            ..Default::default()
        };
        if let Some(quality) = self.jpeg_quality {
            render.jpeg_quality = quality;
        }
        if let Some(pad) = self.pad {
            render.pad = pad;
        }
        if let Some(color) = self.pad_color {
            render.pad_color = color;
        }
        if let Some(apply) = self.apply_icc_profile {
            render.apply_icc_profile = apply;
        }
        let options = WsiRenderOptions {
            render,
            background_color: self.background_color.unwrap_or([255, 255, 255]),
            level: self.level.map(|value| value as usize),
            focal_plane_index: self.focal_plane.unwrap_or(0) as usize,
            optical_path_index: self.optical_path.unwrap_or(0) as usize,
            max_output_pixels: self
                .max_output_pixels
                .filter(|value| value.is_finite() && *value > 0.0)
                .map(|value| value as u64)
                .unwrap_or(DEFAULT_WSI_MAX_OUTPUT_PIXELS),
        };
        Ok((self.format, options))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WsiLevelJs {
    index: usize,
    input_index: usize,
    total_columns: u32,
    total_rows: u32,
    tile_columns: u32,
    tile_rows: u32,
    number_of_frames: usize,
    dimension_organization: &'static str,
    focal_planes: usize,
    optical_paths: usize,
    samples_per_pixel: u16,
    photometric_interpretation: String,
    transfer_syntax_uid: String,
    image_type: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sop_instance_uid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    series_instance_uid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pixel_spacing_mm: Option<[f64; 2]>,
    downsample: f64,
}

impl From<WsiLevelInfo> for WsiLevelJs {
    fn from(level: WsiLevelInfo) -> Self {
        WsiLevelJs {
            index: level.index,
            input_index: level.input_index,
            total_columns: level.total_columns,
            total_rows: level.total_rows,
            tile_columns: level.tile_columns,
            tile_rows: level.tile_rows,
            number_of_frames: level.number_of_frames,
            dimension_organization: level.dimension_organization.as_str(),
            focal_planes: level.focal_planes,
            optical_paths: level.optical_paths,
            samples_per_pixel: level.samples_per_pixel,
            photometric_interpretation: level.photometric_interpretation,
            transfer_syntax_uid: level.transfer_syntax_uid,
            image_type: level.image_type,
            sop_instance_uid: level.sop_instance_uid,
            series_instance_uid: level.series_instance_uid,
            pixel_spacing_mm: level.pixel_spacing_mm,
            downsample: level.downsample,
        }
    }
}

fn parse_wsi_files(files: &Array) -> Result<Vec<DefaultDicomObject>, JsError> {
    // Grown as entries validate: a sparse JS array (`new Array(2 ** 32 - 1)`) reports a huge
    // length with no elements, so reserving from it could exhaust wasm memory.
    let mut objects = Vec::new();
    for item in files.iter() {
        let arr = item
            .dyn_into::<Uint8Array>()
            .map_err(|_| JsError::new("expected an array of Uint8Array"))?;
        objects.push(read_dicom_bytes(arr.to_vec()).map_err(to_js_err)?);
    }
    Ok(objects)
}

fn render_wsi_js(
    objects: &[&DefaultDicomObject],
    options: Option<JsRenderWsiOptions>,
) -> Result<JsRenderedWsi, JsError> {
    let opts: RenderWsiOptionsInput = parse_optional(options.map(JsValue::from))?;
    let (format_str, wsi_options) = opts.into_wsi_options()?;
    let (format, mime_type) = parse_render_output_format(format_str.as_deref())?;
    let WsiRenderOutput {
        frame,
        level,
        region,
        level_region,
        tiles_decoded,
    } = render_wsi(objects, format, &wsi_options).map_err(to_js_err)?;
    let result: JsValue = build_rendered_frame_js(frame, mime_type)?.into();
    let set = |key: &str, value: JsValue| {
        Reflect::set(&result, &JsValue::from_str(key), &value)
            .map_err(|_| JsError::new(&format!("failed to set {key}")))
    };
    set(
        "level",
        serde_wasm_bindgen::to_value(&WsiLevelJs::from(level)).map_err(to_js_err)?,
    )?;
    set(
        "region",
        serde_wasm_bindgen::to_value(&RegionInput::from(region)).map_err(to_js_err)?,
    )?;
    set(
        "levelRegion",
        serde_wasm_bindgen::to_value(&RegionInput::from(level_region)).map_err(to_js_err)?,
    )?;
    set("tilesDecoded", JsValue::from_f64(tiles_decoded as f64))?;
    Ok(result.unchecked_into())
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VolumeRenderOptionsInput {
    format: Option<String>,
    jpeg_quality: Option<u8>,
    mode: Option<String>,
    view: Option<String>,
    rotation_deg: Option<[f64; 3]>,
    orbit_deg: Option<f64>,
    center: Option<[f64; 3]>,
    max_dim: Option<u32>,
    spacing_mm: Option<f64>,
    zoom: Option<f64>,
    output_width: Option<u32>,
    output_height: Option<u32>,
    step_mm: Option<f64>,
    preset: Option<String>,
    transfer_function: Option<String>,
    shading: Option<bool>,
    perspective_fov_deg: Option<f64>,
    crop_voxels: Option<[f64; 6]>,
    crop_mm: Option<[f64; 6]>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    background: Option<[u8; 3]>,
    interpolation: Option<String>,
}

impl VolumeRenderOptionsInput {
    /// The library's shared options (one validation path for the CLI and every binding).
    /// `maxDim` defaults to 512, as for `reformatPlane`.
    fn to_library(&self) -> VolumeRenderOptions {
        VolumeRenderOptions {
            mode: self.mode.clone(),
            view: self.view.clone(),
            rotation_deg: self.rotation_deg,
            orbit_deg: self.orbit_deg,
            center: self.center,
            spacing_mm: self.spacing_mm,
            zoom: self.zoom,
            output_width: self.output_width,
            output_height: self.output_height,
            max_dim: Some(self.max_dim.unwrap_or(512)),
            step_mm: self.step_mm,
            preset: self.preset.clone(),
            transfer_function: self.transfer_function.clone(),
            shading: self.shading,
            perspective_fov_deg: self.perspective_fov_deg,
            crop_voxels: self.crop_voxels,
            crop_mm: self.crop_mm,
            window_center: self.window_center,
            window_width: self.window_width,
            background: self.background,
            interpolation: self.interpolation.clone(),
        }
    }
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WsiTilePositionJs {
    frame_index: u32,
    col_px: u32,
    row_px: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WsiLayoutJs {
    total_width: u32,
    total_height: u32,
    tile_width: u32,
    tile_height: u32,
    tile_cols: u32,
    tile_rows: u32,
    organization_type: String,
    tiles: Vec<WsiTilePositionJs>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InstanceMetadataJs {
    #[serde(skip_serializing_if = "Option::is_none")]
    modality: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sop_class_uid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transfer_syntax_uid: Option<String>,
    rows: u32,
    columns: u32,
    number_of_frames: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    frame_rate_fps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    frame_rate_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    frame_times_ms: Option<Vec<f64>>,
    is_wsi: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    wsi_layout: Option<WsiLayoutJs>,
    can_build_volume: bool,
    recommended_renderer: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VolumeInfoJs {
    rows: u32,
    cols: u32,
    num_slices: u32,
    row_spacing_mm: f64,
    col_spacing_mm: f64,
    slice_spacing_mm: f64,
    min_spacing_mm: f64,
    center: [f64; 3],
    #[serde(skip_serializing_if = "Option::is_none")]
    modality: Option<String>,
    gantry_tilt_deg: f64,
    desheared: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MprPlaneInfoJs {
    view: String,
    width: u32,
    height: u32,
    spacing_mm: f64,
    extent_width_mm: f64,
    extent_height_mm: f64,
    min_depth_mm: f64,
    max_depth_mm: f64,
    step_mm: f64,
    slice_count: u32,
    row_dir: [f64; 3],
    col_dir: [f64; 3],
    normal: [f64; 3],
    origin: [f64; 3],
}

fn build_rendered_frame_js(
    rendered: dcmnorm::dicom_io::RenderFrameOutput,
    mime_type: &str,
) -> Result<JsRenderedFrame, JsError> {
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
    if let Some(warning) = rendered.warning {
        Reflect::set(&result, &"warning".into(), &warning.into())
            .map_err(|_| JsError::new("failed to set warning"))?;
    }

    Ok(JsValue::from(result).unchecked_into())
}

fn build_rendered_rgba_js(
    width: u32,
    height: u32,
    samples_per_pixel: u16,
    rgba: &[u8],
) -> Result<JsRenderedRgba, JsError> {
    let result = Object::new();
    Reflect::set(
        &result,
        &JsValue::from_str("width"),
        &JsValue::from_f64(f64::from(width)),
    )
    .map_err(|_| JsError::new("failed to set width"))?;
    Reflect::set(
        &result,
        &JsValue::from_str("height"),
        &JsValue::from_f64(f64::from(height)),
    )
    .map_err(|_| JsError::new("failed to set height"))?;
    Reflect::set(
        &result,
        &JsValue::from_str("samplesPerPixel"),
        &JsValue::from_f64(f64::from(samples_per_pixel)),
    )
    .map_err(|_| JsError::new("failed to set samplesPerPixel"))?;
    Reflect::set(&result, &JsValue::from_str("data"), &Uint8Array::from(rgba))
        .map_err(|_| JsError::new("failed to set data"))?;

    Ok(JsValue::from(result).unchecked_into())
}

fn expand_to_rgba(pixels: &[u8], samples_per_pixel: u16) -> Result<Vec<u8>, JsError> {
    match samples_per_pixel {
        1 => {
            let mut rgba = Vec::with_capacity(pixels.len() * 4);
            for &g in pixels {
                rgba.extend_from_slice(&[g, g, g, 255]);
            }
            Ok(rgba)
        }
        3 => {
            let mut rgba = Vec::with_capacity((pixels.len() / 3) * 4);
            for &[r, g, b] in pixels.as_chunks::<3>().0 {
                rgba.extend_from_slice(&[r, g, b, 255]);
            }
            Ok(rgba)
        }
        4 => Ok(pixels.to_vec()),
        other => Err(JsError::new(&format!(
            "unsupported rendered samples_per_pixel: {other}"
        ))),
    }
}

fn read_str_tag(object: &DefaultDicomObject, tag: Tag) -> Option<String> {
    let raw = object.get(tag)?.to_str().ok()?;
    let trimmed = raw.trim_matches(|c: char| c == '\0' || c.is_whitespace());
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn read_u32_tag(object: &DefaultDicomObject, tag: Tag) -> Option<u32> {
    let el = object.get(tag)?;
    el.uint32()
        .ok()
        .or_else(|| el.uint16().ok().map(u32::from))
        .or_else(|| el.to_str().ok().and_then(|s| s.trim().parse::<u32>().ok()))
}

fn detect_frame_rate(
    object: &DefaultDicomObject,
) -> (Option<f64>, Option<String>, Option<Vec<f64>>) {
    match display_frame_rate(object) {
        Some((rate, source)) => {
            let times = Some(frame_time_vector(object)).filter(|times| !times.is_empty());
            (Some(rate), Some(source.to_owned()), times)
        }
        None => (None, None, None),
    }
}

/// Superseded by `describeWsiLayout`, which also handles focal planes, optical paths and the
/// LABEL/OVERVIEW images. Kept for compatibility (`metadata().wsiLayout`).
fn detect_wsi_layout(
    object: &DefaultDicomObject,
    tile_width: u32,
    tile_height: u32,
    num_frames: u32,
) -> Option<WsiLayoutJs> {
    if tile_width == 0 || tile_height == 0 || num_frames == 0 {
        return None;
    }
    let sop = read_str_tag(object, tags::SOP_CLASS_UID);
    let total_w = read_u32_tag(object, tags::TOTAL_PIXEL_MATRIX_COLUMNS);
    let total_h = read_u32_tag(object, tags::TOTAL_PIXEL_MATRIX_ROWS);
    let is_wsi_sop = sop.as_deref() == Some(VL_WHOLE_SLIDE_MICROSCOPY_SOP_CLASS_UID);

    if !is_wsi_sop && (total_w.is_none() || total_h.is_none()) {
        return None;
    }

    let org_type = read_str_tag(object, tags::DIMENSION_ORGANIZATION_TYPE)
        .unwrap_or_else(|| "TILED_FULL".to_owned());

    // Try explicit per-frame PlanePositionSlideSequence coordinates first (TILED_SPARSE or
    // explicit PerFrameFunctionalGroupsSequence).
    let mut explicit_tiles: Vec<WsiTilePositionJs> = Vec::new();
    if let Some(items) = object
        .get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
        .and_then(|e| e.value().items())
    {
        for (idx, item) in items.iter().enumerate() {
            let Some(slide) = item
                .get(tags::PLANE_POSITION_SLIDE_SEQUENCE)
                .and_then(|e| e.value().items())
                .and_then(|s| s.first())
            else {
                continue;
            };
            let col_1 = slide
                .get(tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX)
                .and_then(|e| {
                    e.int32()
                        .ok()
                        .or_else(|| e.to_str().ok().and_then(|s| s.trim().parse().ok()))
                });
            let row_1 = slide
                .get(tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX)
                .and_then(|e| {
                    e.int32()
                        .ok()
                        .or_else(|| e.to_str().ok().and_then(|s| s.trim().parse().ok()))
                });
            if let (Some(c1), Some(r1)) = (col_1, row_1) {
                explicit_tiles.push(WsiTilePositionJs {
                    frame_index: idx as u32,
                    col_px: c1.saturating_sub(1).max(0) as u32,
                    row_px: r1.saturating_sub(1).max(0) as u32,
                });
            }
        }
    }

    if !explicit_tiles.is_empty() {
        let inferred_w = explicit_tiles
            .iter()
            .map(|t| t.col_px + tile_width)
            .max()
            .unwrap_or(tile_width);
        let inferred_h = explicit_tiles
            .iter()
            .map(|t| t.row_px + tile_height)
            .max()
            .unwrap_or(tile_height);
        let final_w = total_w.unwrap_or(inferred_w).max(tile_width);
        let final_h = total_h.unwrap_or(inferred_h).max(tile_height);
        let tile_cols = final_w.div_ceil(tile_width).max(1);
        let tile_rows = final_h.div_ceil(tile_height).max(1);
        return Some(WsiLayoutJs {
            total_width: final_w,
            total_height: final_h,
            tile_width,
            tile_height,
            tile_cols,
            tile_rows,
            organization_type: org_type,
            tiles: explicit_tiles,
        });
    }

    // TILED_FULL implicit row-major tile ordering (DICOM PS3.3 C.7.6.17.3).
    let final_w = total_w.unwrap_or(tile_width * num_frames);
    let final_h = total_h.unwrap_or(tile_height);
    let tile_cols = final_w.div_ceil(tile_width).max(1);
    let tile_rows = final_h.div_ceil(tile_height).max(1);
    let tiles = (0..num_frames)
        .map(|i| WsiTilePositionJs {
            frame_index: i,
            col_px: (i % tile_cols) * tile_width,
            row_px: (i / tile_cols) * tile_height,
        })
        .collect();

    Some(WsiLayoutJs {
        total_width: final_w,
        total_height: final_h,
        tile_width,
        tile_height,
        tile_cols,
        tile_rows,
        organization_type: org_type,
        tiles,
    })
}

fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn dot3(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn normalize3(a: [f64; 3]) -> [f64; 3] {
    let len = dot3(a, a).sqrt().max(1e-9);
    [a[0] / len, a[1] / len, a[2] / len]
}

fn compute_plane_info(
    volume: &Volume,
    view: &str,
    max_dim: Option<u32>,
) -> Result<MprPlaneInfoJs, JsError> {
    let (row_dir, col_dir) = canonical_view_basis(view, volume).map_err(to_js_err)?;
    let normal = normalize3(cross3(row_dir, col_dir));
    let origin = volume.center();

    let last_col = volume.cols.saturating_sub(1) as f64 * volume.col_spacing_mm;
    let last_row = volume.rows.saturating_sub(1) as f64 * volume.row_spacing_mm;
    let z_first = volume.slice_zs.first().copied().unwrap_or(0.0);
    let z_last = volume.slice_zs.last().copied().unwrap_or(0.0);

    let mut min_u = f64::INFINITY;
    let mut max_u = f64::NEG_INFINITY;
    let mut min_v = f64::INFINITY;
    let mut max_v = f64::NEG_INFINITY;
    let mut min_d = f64::INFINITY;
    let mut max_d = f64::NEG_INFINITY;

    for &c in &[0.0, last_col] {
        for &r in &[0.0, last_row] {
            for &z in &[z_first, z_last] {
                let along = z - z_first;
                let world = [
                    volume.origin[0]
                        + volume.row_vector[0] * c
                        + volume.col_vector[0] * r
                        + volume.slice_normal[0] * along,
                    volume.origin[1]
                        + volume.row_vector[1] * c
                        + volume.col_vector[1] * r
                        + volume.slice_normal[1] * along,
                    volume.origin[2]
                        + volume.row_vector[2] * c
                        + volume.col_vector[2] * r
                        + volume.slice_normal[2] * along,
                ];
                let rel = [
                    world[0] - origin[0],
                    world[1] - origin[1],
                    world[2] - origin[2],
                ];
                let u = dot3(rel, row_dir);
                let v = dot3(rel, col_dir);
                let d = dot3(rel, normal);
                min_u = min_u.min(u);
                max_u = max_u.max(u);
                min_v = min_v.min(v);
                max_v = max_v.max(v);
                min_d = min_d.min(d);
                max_d = max_d.max(d);
            }
        }
    }

    let base_spacing = volume.min_spacing_mm().max(1e-4);
    let extent_w = (max_u - min_u + base_spacing).max(base_spacing);
    let extent_h = (max_v - min_v + base_spacing).max(base_spacing);

    let mut spacing_mm = base_spacing;
    let mut width = (extent_w / spacing_mm).ceil().max(1.0) as u32;
    let mut height = (extent_h / spacing_mm).ceil().max(1.0) as u32;

    if let Some(cap) = max_dim.filter(|&c| c > 0) {
        let max_side = width.max(height);
        if max_side > cap {
            let scale = f64::from(max_side) / f64::from(cap);
            spacing_mm *= scale;
            width = (extent_w / spacing_mm).round().clamp(1.0, f64::from(cap)) as u32;
            height = (extent_h / spacing_mm).round().clamp(1.0, f64::from(cap)) as u32;
        }
    }

    let step_mm = base_spacing;
    let depth_span = (max_d - min_d).abs();
    let slice_count = ((depth_span / step_mm).round() as u32)
        .saturating_add(1)
        .max(1);

    Ok(MprPlaneInfoJs {
        view: view.to_owned(),
        width,
        height,
        spacing_mm,
        extent_width_mm: extent_w,
        extent_height_mm: extent_h,
        min_depth_mm: min_d,
        max_depth_mm: max_d,
        step_mm,
        slice_count,
        row_dir,
        col_dir,
        normal,
        origin,
    })
}

fn build_plane_params(
    volume: &Volume,
    view: &str,
    opts: &MprReformatOptionsInput,
) -> Result<PlaneParams, JsError> {
    let info = compute_plane_info(volume, view, Some(opts.max_dim.unwrap_or(512)))?;
    let base_origin = opts.origin.unwrap_or(info.origin);
    let depth_mm = opts.depth_mm.unwrap_or(0.0);
    let origin = [
        base_origin[0] + info.normal[0] * depth_mm,
        base_origin[1] + info.normal[1] * depth_mm,
        base_origin[2] + info.normal[2] * depth_mm,
    ];
    let interpolation = match opts.interpolation.as_deref() {
        None | Some("trilinear") => Interpolation::Trilinear,
        Some("nearest") => Interpolation::Nearest,
        Some(other) => {
            return Err(JsError::new(&format!(
                "invalid interpolation '{other}'; expected 'trilinear' or 'nearest'"
            )))
        }
    };
    let slab_projection = match opts.slab_projection.as_deref() {
        None | Some("mip") => SlabProjection::MaximumIntensity,
        Some("minip") => SlabProjection::MinimumIntensity,
        Some("average") => SlabProjection::Average,
        Some(other) => {
            return Err(JsError::new(&format!(
                "invalid slabProjection '{other}'; expected 'mip', 'minip', or 'average'"
            )))
        }
    };

    let params = PlaneParams {
        origin,
        row_dir: info.row_dir,
        col_dir: info.col_dir,
        output_width: opts.output_width.unwrap_or(info.width),
        output_height: opts.output_height.unwrap_or(info.height),
        spacing_mm: opts.spacing_mm.unwrap_or(info.spacing_mm),
        window_center: opts.window_center,
        window_width: opts.window_width,
        interpolation,
        slab_thickness_mm: opts.slab_thickness_mm.unwrap_or(0.0),
        slab_projection,
    };
    match opts.region {
        Some(region) => plane_params_for_region(&params, &region.into()).map_err(to_js_err),
        None => Ok(params),
    }
}

/// Parsed in-memory DICOM instance handle for fast repeated multi-frame rendering (Cine playback,
/// WSI full-slide stitching) and 3D MPR volume construction without re-parsing bytes on every call.
#[wasm_bindgen]
pub struct DicomInstance {
    object: DefaultDicomObject,
}

#[wasm_bindgen]
impl DicomInstance {
    /// Parses a DICOM byte buffer once into an in-memory instance handle.
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: &[u8]) -> Result<DicomInstance, JsError> {
        let object = read_dicom_bytes(bytes).map_err(to_js_err)?;
        Ok(Self { object })
    }

    /// Returns structured multi-frame, cine timing, WSI tile layout, and volumetric MPR capability
    /// metadata for this instance without decoding pixel data.
    #[wasm_bindgen(js_name = metadata)]
    pub fn metadata(&self) -> Result<JsInstanceMetadata, JsError> {
        let rows = read_u32_tag(&self.object, tags::ROWS).unwrap_or(0);
        let columns = read_u32_tag(&self.object, tags::COLUMNS).unwrap_or(0);
        let has_pixels = rows > 0 && columns > 0;
        let number_of_frames = if has_pixels {
            read_u32_tag(&self.object, tags::NUMBER_OF_FRAMES)
                .unwrap_or(1)
                .max(1)
        } else {
            0
        };
        let modality = read_str_tag(&self.object, tags::MODALITY);
        let sop_class_uid = read_str_tag(&self.object, tags::SOP_CLASS_UID);
        let transfer_syntax_uid = Some(self.object.meta().transfer_syntax().to_owned());

        let (frame_rate_fps, frame_rate_source, frame_times_ms) = detect_frame_rate(&self.object);
        let wsi_layout = detect_wsi_layout(&self.object, columns, rows, number_of_frames);
        let is_wsi = wsi_layout.is_some();
        let can_build_volume = has_pixels && !is_wsi && can_build_volume_from_object(&self.object);

        let recommended_renderer = if !has_pixels {
            "none"
        } else if is_wsi && number_of_frames > 1 {
            "wsi"
        } else if can_build_volume {
            "mpr"
        } else if number_of_frames > 1 && frame_rate_fps.is_some() {
            "cine"
        } else {
            "single"
        };

        let meta = InstanceMetadataJs {
            modality,
            sop_class_uid,
            transfer_syntax_uid,
            rows,
            columns,
            number_of_frames,
            frame_rate_fps,
            frame_rate_source,
            frame_times_ms,
            is_wsi,
            wsi_layout,
            can_build_volume,
            recommended_renderer,
        };
        let value = serde_wasm_bindgen::to_value(&meta).map_err(to_js_err)?;
        Ok(value.unchecked_into())
    }

    /// Renders a single frame directly to tightly packed 8-bit RGBA pixels (`width * height * 4`),
    /// avoiding PNG/JPEG encoding overhead for fast canvas playback and WSI tile compositing.
    #[wasm_bindgen(js_name = renderFrameRgba)]
    pub fn render_frame_rgba(
        &self,
        options: Option<JsRenderFrameOptions>,
    ) -> Result<JsRenderedRgba, JsError> {
        let opts: RenderFrameOptionsInput = parse_optional(options.map(JsValue::from))?;
        let (_, pipeline_options) = opts.into_pipeline_options()?;
        let rendered =
            render_dicom_frame_pixels(&self.object, &pipeline_options).map_err(to_js_err)?;
        let rgba = expand_to_rgba(&rendered.bytes, rendered.samples_per_pixel)?;
        build_rendered_rgba_js(
            u32::from(rendered.width),
            u32::from(rendered.height),
            rendered.samples_per_pixel,
            &rgba,
        )
    }

    /// Renders a single frame to JPEG, PNG, or raw pixel bytes using the already-parsed instance.
    #[wasm_bindgen(js_name = renderFrame)]
    pub fn render_frame(
        &self,
        options: Option<JsRenderFrameOptions>,
    ) -> Result<JsRenderedFrame, JsError> {
        let opts: RenderFrameOptionsInput = parse_optional(options.map(JsValue::from))?;
        let (format_str, pipeline_options) = opts.into_pipeline_options()?;
        let (format, mime_type) = parse_render_output_format(format_str.as_deref())?;
        let rendered =
            dcm_render_dicom_frame(&self.object, format, &pipeline_options).map_err(to_js_err)?;
        build_rendered_frame_js(rendered, mime_type)
    }

    /// What to know before relying on the frames of a video: that NumberOfFrames is not the number
    /// of frames the video stream holds (the number that counts when the video is converted or
    /// rendered), that per-frame attributes describe another number, that only one view of a stereo
    /// video is read or each frame holds both, or that the video is incomplete. `undefined` if
    /// there is nothing to say, the instance is no video, or its video stream can't be read.
    #[wasm_bindgen(js_name = videoFrameCountNote)]
    pub fn video_frame_count_note(&self) -> Option<String> {
        dcm_video_frame_count_note(&self.object)
    }

    /// What converting the instance to `transferSyntaxUid` changes for good, see the function
    /// `videoConversionNote`.
    #[wasm_bindgen(js_name = videoConversionNote)]
    pub fn video_conversion_note(&self, transfer_syntax_uid: &str) -> Option<String> {
        dcm_video_conversion_note(&self.object, transfer_syntax_uid)
    }

    /// Stitches this VL Whole Slide Microscopy instance (one pyramid level) into one image: the
    /// requested region of the total pixel matrix (default: the whole slide), optionally
    /// downsampled. Only the tiles that intersect the region are decoded. See `renderWsi`.
    #[wasm_bindgen(js_name = renderWsi)]
    pub fn render_wsi(
        &self,
        options: Option<JsRenderWsiOptions>,
    ) -> Result<JsRenderedWsi, JsError> {
        render_wsi_js(&[&self.object], options)
    }

    /// Builds a 3D volumetric MPR handle from this multi-frame DICOM instance.
    #[wasm_bindgen(js_name = buildVolume)]
    pub fn build_volume(&self) -> Result<MprVolume, JsError> {
        let volume = build_volume_from_objects(&[&self.object]).map_err(to_js_err)?;
        Ok(MprVolume { volume })
    }
}

/// Assembled 3D voxel volume in WASM memory for interactive Axial, Sagittal, and Coronal MPR.
#[wasm_bindgen]
pub struct MprVolume {
    volume: Volume,
}

#[wasm_bindgen]
impl MprVolume {
    /// Returns physical geometry and dimensions of this 3D volume.
    #[wasm_bindgen(js_name = info)]
    pub fn info(&self) -> Result<JsVolumeInfo, JsError> {
        let info = VolumeInfoJs {
            rows: self.volume.rows,
            cols: self.volume.cols,
            num_slices: self.volume.num_slices,
            row_spacing_mm: self.volume.row_spacing_mm,
            col_spacing_mm: self.volume.col_spacing_mm,
            slice_spacing_mm: self.volume.nominal_slice_spacing_mm(),
            min_spacing_mm: self.volume.min_spacing_mm(),
            center: self.volume.center(),
            modality: self.volume.modality.clone(),
            gantry_tilt_deg: self.volume.gantry_tilt_deg,
            desheared: self.volume.desheared,
        };
        let value = serde_wasm_bindgen::to_value(&info).map_err(to_js_err)?;
        Ok(value.unchecked_into())
    }

    /// Returns isotropic plane dimensions, basis vectors, and depth range (in mm) for `'axial'`,
    /// `'sagittal'`, or `'coronal'`.
    #[wasm_bindgen(js_name = planeInfo)]
    pub fn plane_info(&self, view: &str, max_dim: Option<u32>) -> Result<JsMprPlaneInfo, JsError> {
        let info = compute_plane_info(&self.volume, view, max_dim)?;
        let value = serde_wasm_bindgen::to_value(&info).map_err(to_js_err)?;
        Ok(value.unchecked_into())
    }

    /// Reformats an `'axial'`, `'sagittal'`, or `'coronal'` plane directly to 8-bit RGBA pixels
    /// for interactive canvas rendering.
    #[wasm_bindgen(js_name = reformatPlaneRgba)]
    pub fn reformat_plane_rgba(
        &self,
        view: &str,
        options: Option<JsMprReformatOptions>,
    ) -> Result<JsRenderedRgba, JsError> {
        let opts: MprReformatOptionsInput = parse_optional(options.map(JsValue::from))?;
        let params = build_plane_params(&self.volume, view, &opts)?;
        let pixels = reformat_plane_pixels(&self.volume, &params).map_err(to_js_err)?;
        let rgba = expand_to_rgba(&pixels, 1)?;
        build_rendered_rgba_js(params.output_width, params.output_height, 1, &rgba)
    }

    /// Reformats an `'axial'`, `'sagittal'`, or `'coronal'` plane to PNG, JPEG, or raw bytes.
    #[wasm_bindgen(js_name = reformatPlane)]
    pub fn reformat_plane(
        &self,
        view: &str,
        options: Option<JsMprReformatOptions>,
    ) -> Result<JsRenderedFrame, JsError> {
        let opts: MprReformatOptionsInput = parse_optional(options.map(JsValue::from))?;
        let (format, mime_type) = parse_render_output_format(opts.format.as_deref())?;
        let quality = opts.jpeg_quality.unwrap_or(90);
        let params = build_plane_params(&self.volume, view, &opts)?;
        let rendered =
            dcm_reformat_plane(&self.volume, &params, format, quality).map_err(to_js_err)?;
        build_rendered_frame_js(rendered, mime_type)
    }

    /// Volume-renders this volume (3D ray casting: `'composite'` color DVR through a transfer
    /// function, or `'mip'`/`'minip'`/`'average'` projections) directly to 8-bit RGBA pixels for
    /// interactive canvas rendering. Composite pixels carry the accumulated opacity in alpha
    /// (transparent where rays miss), so the page background shows through.
    #[wasm_bindgen(js_name = renderVolumeRgba)]
    pub fn render_volume_rgba(
        &self,
        options: Option<JsVolumeRenderOptions>,
    ) -> Result<JsRenderedRgba, JsError> {
        let opts: VolumeRenderOptionsInput = parse_optional(options.map(JsValue::from))?;
        let params =
            resolve_volume_render_params(&self.volume, &opts.to_library()).map_err(to_js_err)?;
        let rendered = render_volume_pixels(&self.volume, &params).map_err(to_js_err)?;
        build_rendered_rgba_js(
            rendered.width,
            rendered.height,
            rendered.samples_per_pixel,
            &rendered.to_rgba(),
        )
    }

    /// Volume-renders this volume to PNG, JPEG, or raw bytes (grayscale for the projections, RGB
    /// composited over `background` for `'composite'`).
    #[wasm_bindgen(js_name = renderVolume)]
    pub fn render_volume(
        &self,
        options: Option<JsVolumeRenderOptions>,
    ) -> Result<JsRenderedFrame, JsError> {
        let opts: VolumeRenderOptionsInput = parse_optional(options.map(JsValue::from))?;
        let (format, mime_type) = parse_render_output_format(opts.format.as_deref())?;
        let quality = opts.jpeg_quality.unwrap_or(90);
        let params =
            resolve_volume_render_params(&self.volume, &opts.to_library()).map_err(to_js_err)?;
        let rendered =
            dcm_render_volume(&self.volume, &params, format, quality).map_err(to_js_err)?;
        build_rendered_frame_js(rendered, mime_type)
    }
}

/// Builds a 3D [`MprVolume`] from an array of one or more DICOM `Uint8Array` buffers (either a
/// single volumetric multi-frame file or a multi-file CT/MR/PT slice series).
#[wasm_bindgen(js_name = buildVolumeFromFiles)]
pub fn build_volume_from_files(files: Array) -> Result<MprVolume, JsError> {
    // Grown as entries validate, not reserved from the (possibly sparse) array's length.
    let mut buffers: Vec<Vec<u8>> = Vec::new();
    for item in files.iter() {
        let arr = item
            .dyn_into::<Uint8Array>()
            .map_err(|_| JsError::new("buildVolumeFromFiles expects an array of Uint8Array"))?;
        buffers.push(arr.to_vec());
    }
    let slices: Vec<&[u8]> = buffers.iter().map(Vec::as_slice).collect();
    let volume = build_volume_from_bytes(&slices).map_err(to_js_err)?;
    Ok(MprVolume { volume })
}

/// Describes the pyramid formed by one or more VL Whole Slide Microscopy instances (one
/// `Uint8Array` per level of the same series), base level first.
#[wasm_bindgen(js_name = describeWsi)]
pub fn describe_wsi_files(files: Array) -> Result<JsWsiLevelList, JsError> {
    let objects = parse_wsi_files(&files)?;
    let refs: Vec<&DefaultDicomObject> = objects.iter().collect();
    let levels: Vec<WsiLevelJs> = describe_wsi(&refs)
        .map_err(to_js_err)?
        .into_iter()
        .map(WsiLevelJs::from)
        .collect();
    let value = serde_wasm_bindgen::to_value(&levels).map_err(to_js_err)?;
    Ok(value.unchecked_into())
}

/// Describes a slide for a viewer: its levels with their tile layouts (compact for TILED_FULL,
/// one entry per frame for TILED_SPARSE), its LABEL/OVERVIEW images, the instances left out
/// and its optical paths. Each entry of `headers` is a `Uint8Array` holding a whole file or just
/// its bytes before Pixel Data (`FrameIndex.header`). The result is plain objects and arrays
/// (maps are not `Map`s), so `JSON.stringify` of it is the shared `test/wsi_layout` shape.
/// `series_instance_uid` is the series the headers are all of, where a correction isn't in the
/// files yet; without it each header's own counts, and they have to agree.
#[wasm_bindgen(js_name = describeWsiLayout)]
pub fn describe_wsi_layout_js(
    headers: Array,
    #[wasm_bindgen(js_name = seriesInstanceUid)] series_instance_uid: Option<String>,
) -> Result<JsWsiSlideLayout, JsError> {
    let mut objects = parse_wsi_files(&headers)?;
    if let Some(uid) = series_instance_uid {
        for object in &mut objects {
            object.put(DataElement::new(
                dcmnorm_dictionary::tags::SERIES_INSTANCE_UID,
                VR::UI,
                PrimitiveValue::from(uid.as_str()),
            ));
        }
    }
    let refs: Vec<&DefaultDicomObject> = objects.iter().collect();
    let layout = describe_wsi_layout(&refs).map_err(to_js_err)?;
    let value = wsi_layout_json(&layout)
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(to_js_err)?;
    Ok(value.unchecked_into())
}

#[wasm_bindgen(typescript_custom_section)]
const TS_EDIT_WSI: &'static str = r##"
/** A region of a slide in pixels of its base level (the largest). */
export interface WsiRegionToRedact {
  /** Left edge; a negative value counts from the right end. */
  x: number;
  /** Top edge; a negative value counts from the bottom. */
  y: number;
  /** Pixels, or a percentage of the base level such as "25%". */
  width: number | string;
  height: number | string;
}

export interface EditWsiOptions {
  /** Painted over on every magnification level that shows them. */
  redact?: WsiRegionToRedact[];
  /** "#RRGGBB", "R,G,B" or [R, G, B] (default black). */
  redactColor?: string | [number, number, number];
  /** Images to leave out, by the third value of their Image Type. */
  drop?: Array<"LABEL" | "OVERVIEW" | "THUMBNAIL">;
  /**
   * Attributes to set in every file: keyword, tag or path into sequences
   * ("SpecimenDescriptionSequence.SpecimenIdentifier" for every item, "Seq[0].Keyword" for one) to
   * value. "" empties the attribute, a sequence too.
   */
  set?: Record<string, string | number | boolean | null | Array<string | number>>;
  /** Attributes to remove from every file: keywords, tags or paths. */
  remove?: string[];
  /** Remove all private attributes at the top level. */
  removePrivateTags?: boolean;
}

export interface EditedWsiFile {
  /** The file read, and the one written: null when it was left out, or for files in memory. */
  input: string | null;
  output: string | null;
  inputIndex: number;
  /** "OTHER": not a VL Whole Slide Microscopy Image. */
  kind: "LEVEL" | "THUMBNAIL" | "LABEL" | "OVERVIEW" | "OTHER";
  dropped: boolean;
  tiles: number;
  /** Tiles that a region touches. */
  tilesRedacted: number;
  /** All tiles were encoded again, not only those that a region touches. */
  allTilesEncoded: boolean;
  /** Specimen Label in Image: "YES" when the image says that it shows the label of the slide. */
  specimenLabelInImage: string | null;
  /** What did not go as asked but is no error. */
  notes: string[];
}

export interface EditedWsi extends EditedWsiFile {
  /** The changed DICOM file; null when it was left out. */
  bytes: Uint8Array | null;
}
"##;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "EditWsiOptions | undefined")]
    pub type JsEditWsiOptions;
    #[wasm_bindgen(typescript_type = "EditedWsi[]")]
    pub type JsEditedWsis;
}

/// Changes the DICOM files of one slide (`files`: `Uint8Array`s of its levels, label, overview,
/// thumbnail) as `options` say: regions painted over on every magnification level that shows them,
/// images left out by kind, attributes set or removed. Only the tiles that a region touches are
/// encoded again. With regions, give all the levels. The result is in the order of `files`.
#[wasm_bindgen(js_name = editWsi)]
pub fn edit_wsi_js(
    files: Array,
    options: Option<JsEditWsiOptions>,
) -> Result<JsEditedWsis, JsError> {
    let options = match options.map(JsValue::from) {
        Some(value) if !value.is_null() && !value.is_undefined() => {
            let json = js_sys::JSON::stringify(&value)
                .ok()
                .and_then(|text| text.as_string())
                .ok_or_else(|| JsError::new("the options can't be written as JSON"))?;
            WsiEditOptions::from_json(&json).map_err(to_js_err)?
        }
        _ => WsiEditOptions::default(),
    };
    let inputs = files
        .iter()
        .enumerate()
        .map(|(index, file)| {
            file.dyn_into::<Uint8Array>()
                .map(|bytes| bytes.to_vec())
                .map_err(|_| JsError::new(&format!("files[{index}] is not a Uint8Array")))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let edited = edit_wsi_bytes(&inputs, &options).map_err(to_js_err)?;
    let out = Array::new();
    for (report, bytes) in edited {
        let json = wsi_edit_report_json(std::slice::from_ref(&report));
        let value = json["files"][0]
            .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
            .map_err(to_js_err)?;
        let bytes = bytes.map_or(JsValue::NULL, |bytes| {
            Uint8Array::from(bytes.as_slice()).into()
        });
        Reflect::set(&value, &JsValue::from_str("bytes"), &bytes)
            .map_err(|_| JsError::new("the result can't be made"))?;
        out.push(&value);
    }
    Ok(JsValue::from(out).unchecked_into())
}

/// Stitches a VL Whole Slide Microscopy image into one JPEG/PNG/raw image: `files` are the
/// pyramid levels (one or more `Uint8Array`s of the same series). The region (base level pixels,
/// default the whole slide) renders from the coarsest level that still has the requested output
/// resolution; only intersecting tiles are decoded. TILED_FULL and TILED_SPARSE are supported;
/// missing sparse tiles are filled with `backgroundColor`.
#[wasm_bindgen(js_name = renderWsi)]
pub fn render_wsi_files(
    files: Array,
    options: Option<JsRenderWsiOptions>,
) -> Result<JsRenderedWsi, JsError> {
    let objects = parse_wsi_files(&files)?;
    let refs: Vec<&DefaultDicomObject> = objects.iter().collect();
    render_wsi_js(&refs, options)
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
pub fn read_tags(bytes: &[u8], tags_input: Vec<String>) -> Result<String, JsError> {
    let requests = parse_filter_requests(&tags_input).map_err(to_js_err)?;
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

/// C-FIND matching (PS3.4 C.2.2.2), the Node binding's `findMatches`: returns each candidate that
/// matches `identifierJson`, pruned to the keys the Identifier asked for, as standard DICOM JSON
/// (hex keys). Both the Identifier and the candidates are standard DICOM JSON. Throws on JSON that
/// isn't DICOM JSON, or on an invalid key (the message names it).
#[wasm_bindgen(js_name = findMatches)]
pub fn find_matches(
    identifier_json: &str,
    candidates_json: Vec<String>,
    options: Option<JsFindMatchesOptions>,
) -> Result<Vec<String>, JsError> {
    let opts: FindMatchesOptionsInput = parse_optional(options.map(JsValue::from))?;
    let defaults = FindMatchOptions::default();
    let options = FindMatchOptions {
        case_insensitive_person_names: opts
            .case_insensitive_person_names
            .unwrap_or(defaults.case_insensitive_person_names),
        case_insensitive_text: opts
            .case_insensitive_text
            .unwrap_or(defaults.case_insensitive_text),
        combined_date_time: opts
            .combined_date_time
            .unwrap_or(defaults.combined_date_time),
        empty_value: opts.empty_value.unwrap_or(defaults.empty_value),
        multiple_value: opts.multiple_value.unwrap_or(defaults.multiple_value),
        match_missing_values: opts
            .match_missing_values
            .unwrap_or(defaults.match_missing_values),
    };
    find_matches_json(identifier_json, &candidates_json, &options).map_err(to_js_err)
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
    // takes the object apart as it writes: a sparse slide level's many per-frame items never
    // exist twice (as objects and as a JSON tree)
    dcmnorm::dicom_io::write_dicom_json_owned(
        object,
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
        set_attributes_from_map(&mut object, &sets).map_err(to_js_err)?;
    }

    if let Some(removes) = opts.remove {
        for key in removes {
            remove_attribute_path(&mut object, &key).map_err(to_js_err)?;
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

/// The frames whose stored bytes have something wrong with them, in the order of the frames. Ask this of the source of
/// a transcode: its frames look whole. A JPEG 2000 frame that isn't listed has everything. Of JPEG and JPEG-LS frames
/// only the bit depth is checked, and others aren't. A frame is decoded only if its codestream is deeper than
/// BitsStored.
#[wasm_bindgen(js_name = frameWarnings)]
pub fn frame_warnings(bytes: &[u8]) -> Result<JsFrameWarningList, JsError> {
    let object = read_dicom_bytes(bytes).map_err(to_js_err)?;
    let list = js_sys::Array::new();
    for warning in dcmnorm::dicom_io::frame_warnings(&object) {
        let entry = Object::new();
        for (key, value) in [
            ("frameIndex", JsValue::from_f64(warning.frame_index as f64)),
            ("warning", warning.warning.into()),
        ] {
            Reflect::set(&entry, &key.into(), &value)
                .map_err(|_| JsError::new("failed to set a warning"))?;
        }
        list.push(&entry);
    }
    Ok(JsValue::from(list).unchecked_into())
}

/// The overlay planes of an image (groups 6000 to 601E) with their pixels on `frames` (from 0; default the
/// first), apart from the picture. The bytes before Pixel Data are enough, except for a plane that is
/// `isEmbedded` in it.
#[wasm_bindgen(js_name = readOverlays)]
pub fn read_overlays(
    bytes: &[u8],
    frames: Option<Vec<u32>>,
) -> Result<JsOverlayPlaneList, JsError> {
    let object = read_dicom_bytes(bytes).map_err(to_js_err)?;
    let frames: Vec<usize> = frames
        .unwrap_or_else(|| vec![0])
        .into_iter()
        .map(|frame| frame as usize)
        .collect();
    let list = js_sys::Array::new();
    for plane in dcmnorm::dicom_io::overlay_planes(&object, &frames) {
        let of = &plane.summary;
        let text = |value: &Option<String>| value.as_deref().map_or(JsValue::NULL, JsValue::from);
        let origin = js_sys::Array::of2(&plane.origin.0.into(), &plane.origin.1.into());
        let bits: js_sys::Array = plane
            .frames
            .iter()
            .map(|bits| {
                bits.as_deref()
                    .map_or(JsValue::NULL, |bits| Uint8Array::from(bits).into())
            })
            .collect();
        let entry = Object::new();
        for (key, value) in [
            ("group", JsValue::from(of.group)),
            ("rows", of.rows.into()),
            ("columns", of.columns.into()),
            ("type", text(&of.overlay_type)),
            ("label", text(&of.label)),
            ("origin", origin.into()),
            ("isEmbedded", plane.embedded.into()),
            ("frames", bits.into()),
        ] {
            Reflect::set(&entry, &key.into(), &value)
                .map_err(|_| JsError::new("failed to set an overlay plane"))?;
        }
        list.push(&entry);
    }
    Ok(JsValue::from(list).unchecked_into())
}

/// Renders a single frame of a DICOM dataset to JPEG, PNG, or raw pixel bytes.
#[wasm_bindgen(js_name = renderFrame)]
pub fn render_frame(
    bytes: &[u8],
    options: Option<JsRenderFrameOptions>,
) -> Result<JsRenderedFrame, JsError> {
    let opts: RenderFrameOptionsInput = parse_optional(options.map(JsValue::from))?;
    let (format_str, pipeline_options) = opts.into_pipeline_options()?;
    let (format, mime_type) = parse_render_output_format(format_str.as_deref())?;

    let object = read_dicom_bytes(bytes).map_err(to_js_err)?;
    let rendered = dcm_render_dicom_frame(&object, format, &pipeline_options).map_err(to_js_err)?;
    build_rendered_frame_js(rendered, mime_type)
}

/// What to know before relying on the frames of a video in DICOM `bytes`: that NumberOfFrames is
/// not the number of frames the video stream holds (the number that counts when the video is
/// converted or rendered), that per-frame attributes describe another number, that only one view of
/// a stereo video is read or each frame holds both, or that the video is incomplete. `undefined` if
/// there is nothing to say, the data is no video, or its video stream can't be read. Throws if
/// `bytes` can't be read as DICOM.
#[wasm_bindgen(js_name = videoFrameCountNote)]
pub fn video_frame_count_note(bytes: &[u8]) -> Result<Option<String>, JsError> {
    let object = read_dicom_bytes(bytes).map_err(to_js_err)?;
    Ok(dcm_video_frame_count_note(&object))
}

/// What converting DICOM `bytes` to `transferSyntaxUid` changes for good: H.264 (`.102`, `.104`)
/// makes colour of grey video, with the file's window fixed in or, if it shows next to nothing,
/// ignored, and an odd Rows or Columns grows by one. Also says if the SOP Class allows grey only, so
/// that strict readers may refuse the result.
///
/// `undefined` if there is nothing of the kind to say; whether the conversion works is told by doing
/// it. Only grey video with a window has to be decoded for this.
#[wasm_bindgen(js_name = videoConversionNote)]
pub fn video_conversion_note(
    bytes: &[u8],
    transfer_syntax_uid: &str,
) -> Result<Option<String>, JsError> {
    let object = read_dicom_bytes(bytes).map_err(to_js_err)?;
    Ok(dcm_video_conversion_note(&object, transfer_syntax_uid))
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
