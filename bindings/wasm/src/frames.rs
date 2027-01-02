//! Frame APIs for a page that decodes single frames itself: `indexFrames` (where every frame's
//! bytes are, from the header and bounded windowed reads), `frameDecoderSupport` / `FrameDecoder`
//! (one frame's span straight to stored u16/i16 samples or RGBA8) and `singleFrameObject` (one
//! frame as its own Part 10 object, for the legacy render route). Volumes and stacks of such
//! frames: `planVolume` (slice order and geometry from compact headers), `packStoredLayers`
//! (stored layers with per-layer rescale, as one texture), `finishVolume` (deshear and/or
//! downsample, as `exportVolumeTexture`) and `finishedVolumeSize` (how large that texture is).
//! Their errors are plain `Error`s with the library's message (the volume messages
//! `exportVolumeTexture` throws).
//!
//! Every error is a JS `Error` with the library's message and a stable machine-readable `code`:
//!
//! | code | thrown by | meaning |
//! |---|---|---|
//! | `DV_FRAMES_IMPOSSIBLE` | `indexFrames` | NumberOfFrames the Pixel Data can't hold |
//! | `DV_FRAMES_IO` | `indexFrames` | the source's `read` failed (or any I/O error); `cause` is what it threw |
//! | `DV_FRAMES_INVALID` | `indexFrames` | not a readable Part 10 source |
//! | `DV_FRAME_ARGUMENT` | all | a bad argument (facts, options) |
//! | `unsupported:<reason>` | `new FrameDecoder`, `decodeInto` | use the legacy route |
//! | `bad_span` | `decodeInto`, `singleFrameObject` | the span is not one frame's bytes; the page re-indexes |
//! | `output_size` | `decodeInto` | `out` is not `frameBytes` long (a caller bug) |
//! | `codec` | `new FrameDecoder`, `decodeInto` | the codec failed: terminal, no legacy retry |

use dcmnorm::dicom_io::{
    finish_volume, finished_volume_size, frame_decoder_support, index_frames, pack_stored_layers,
    plan_volume_of_frames_from_headers_bytes, single_frame_part10, ContentKind, FrameDecodeError,
    FrameDecoder, FrameIndex, FrameIndexMethod, FrameSampleFormat, IndexFramesOptions, PixelFacts,
    ReadError, StoredLayers, VolumeFramePlan,
};
use js_sys::{Array, Float64Array, Object, Reflect, Uint32Array, Uint8Array};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

use crate::dataset::{argument_error, get, get_string, Failure, SourceInput};
use crate::texture::{get_default_window, get_u32, texture_result, JsTextureExportResult};

#[wasm_bindgen(typescript_custom_section)]
const FRAME_TS_TYPES: &'static str = r#"
/** The pixel layout a frame decoder needs, from the header. */
export interface PixelFacts {
  transferSyntaxUid: string; rows: number; columns: number; samplesPerPixel: number;
  bitsAllocated: number; bitsStored: number; highBit: number; pixelRepresentation: 0 | 1;
  photometricInterpretation: string; planarConfiguration: 0 | 1; numberOfFrames: number;
  encapsulated: boolean; hasIccProfile: boolean; hasModalityLutSequence: boolean;
  /** Native 8-bit OW in Explicit VR Big Endian: bytes swapped within 16-bit words (absent = false). */
  byteSwapped?: boolean;
  /** An overlay lies in the bits of each sample above BitsStored (absent = false). */
  overlayInPixels?: boolean;
}

/** Grey only; one entry per frame; NaN = absent. */
export interface FrameValues {
  slope: Float64Array; intercept: Float64Array; windowCenter: Float64Array; windowWidth: Float64Array; invert: boolean;
}

/**
 * Native span: the frame's raw bytes. Encapsulated span: from the first fragment's item tag (FFFE,E000) through
 * the end of its last fragment's value (several fragments of one frame are contiguous).
 */
export interface FrameIndex {
  version: 1;
  /** null: no Pixel Data. */
  pixel: PixelFacts | null;
  /** File offset of the (7FE0,0010) element header; -1 without Pixel Data. */
  pixelDataOffset: number;
  /** First byte of Pixel Data's value. */
  valueOffset: number;
  /** Native: declared length; encapsulated: through the end of the delimiter item. */
  valueLength: number;
  /** false: the source (or the prefix that is there, see needBytes) ends inside Pixel Data or before it. */
  complete: boolean;
  /**
   * Only with the availableBytes option, when the prefix ends before the index does: no smaller prefix gives more.
   * spans then lists the first frames found whole in the prefix (none: empty), fewer when anything is in doubt. They
   * are provisional until complete is true: a later call may change or withdraw them, so compare its spans with the
   * ones you have and drop what was drawn from a span that changed or went. pixel and spans are null, with unsupported
   * null, while the header isn't all there. valueLength and fragments aren't final, and method is null until it's known.
   * Never set together with unsupported, which is final: waiting for more bytes doesn't give spans.
   */
  needBytes?: number;
  /**
   * With needBytes, once encapsulated fragments were seen: what was learnt about them (about 4 bytes each). Opaque, and
   * structured-cloneable. Hand it back as options.resume of the next call on the same, unchanged file.
   */
  resume?: Uint32Array;
  method: 'native' | 'eot' | 'bot' | 'scan' | null;
  /** [offset0, length0, offset1, length1, ...], absolute file offsets. */
  spans: Float64Array | null;
  /** Encapsulated fragment count (excluding the BOT item); 0 native. */
  fragments: number;
  /** Why spans is null. Final, also in a prefix (needBytes is then absent). */
  unsupported: 'bitpacked' | 'byteswapped' | 'fragments_ambiguous' | 'no_pixel_data' | null;
  /** null for colour. */
  values: FrameValues | null;
  /** Source bytes [0, pixelDataOffset): the compact header (a copy). */
  header: Uint8Array;
}

/** build_volume's geometry and slice order, from compact headers only. */
export interface VolumePlan {
  /** file = index into the headers argument; volume slice order. */
  slices: { file: number; frame: number }[];
  width: number; height: number; depth: number;
  rowSpacingMm: number; colSpacingMm: number; sliceSpacingMm: number;
  origin: number[]; rowDir: number[]; colDir: number[]; normalDir: number[];
  /** Gantry tilt: finishVolume must resample. */
  needsDeshear: boolean;
  /** Slice gaps differ: the volume texture is resampled by position (finishVolume). */
  irregularSpacing: boolean;
  /** Per-slice positions, flattened [x, y, z, ...]: read back by finishVolume. */
  positions: number[];
}

/** Same-sized layers of stored grey samples (little-endian u16, or i16 when signed), one slope/intercept per layer. */
export interface StoredLayers {
  width: number; height: number; depth: number;
  /** Every layer's; or one boolean per layer when the layers mix u16 and i16. */
  signed: boolean | boolean[];
  slopes: Float64Array | number[]; intercepts: Float64Array | number[];
}

export interface PackStoredLayersOptions {
  contentKind: 'framestack' | 'volume';
  windowCenter?: number; windowWidth?: number;
}

export interface FinishVolumeOptions {
  targetMaxDim?: number;
  windowCenter?: number; windowWidth?: number;
}

export interface IndexFramesOptions {
  /** Bytes per windowed read of the fragment scan (default 4 MiB). Not used with availableBytes. */
  window?: number;
  /** Trust the Extended / Basic Offset Table when they validate (default true); false always scans. */
  useOffsetTables?: boolean;
  /**
   * Only bytes [0, availableBytes) are there yet: nothing beyond is read, and frames that aren't whole in them are left
   * out (see FrameIndex.needBytes). The source's size is the whole file's. Its size or more: as without the option.
   *
   * One call reads and parses the header, and reads the Basic Offset Table and 16 bytes per encapsulated fragment there
   * (64 KiB blocks where fragments are up to 16 KiB); with resume only the new fragments' and up to 32 old ones'. So
   * don't call for every chunk that arrives: once needBytes is there, at most a few times a second or every few tens of
   * megabytes. The reads are many and small: read from a sync access handle, not a Blob.
   */
  availableBytes?: number;
  /**
   * The resume field of an earlier result for the same file, at any shorter or longer prefix: the fragments it covers
   * aren't read again. Valid only while the bytes that were there then stay the same. Drop it when the download starts
   * again or the object is replaced: the spans can be wrong otherwise, also in a complete result. Only a sample of the
   * fragments is checked; a misfit that is noticed (another header or size, junk) is ignored.
   */
  resume?: Uint32Array;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "PixelFacts")]
    pub type JsPixelFacts;

    #[wasm_bindgen(typescript_type = "FrameIndex")]
    pub type JsFrameIndex;

    #[wasm_bindgen(typescript_type = "IndexFramesOptions | undefined")]
    pub type JsIndexFramesOptions;

    #[wasm_bindgen(typescript_type = "{ supported: boolean; reason: string | null }")]
    pub type JsFrameDecoderSupport;

    #[wasm_bindgen(typescript_type = "Uint8Array[]")]
    pub type JsHeaderList;
    #[wasm_bindgen(typescript_type = "(readonly number[] | null | undefined)[]")]
    pub type JsFramesOfFiles;

    #[wasm_bindgen(typescript_type = "VolumePlan")]
    pub type JsVolumePlan;

    #[wasm_bindgen(typescript_type = "StoredLayers")]
    pub type JsStoredLayers;

    #[wasm_bindgen(typescript_type = "PackStoredLayersOptions")]
    pub type JsPackStoredLayersOptions;

    #[wasm_bindgen(typescript_type = "FinishVolumeOptions | undefined")]
    pub type JsFinishVolumeOptions;
}

/// `PixelFacts` as JS has it (camelCase).
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FactsJs {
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

impl From<&PixelFacts> for FactsJs {
    fn from(f: &PixelFacts) -> Self {
        FactsJs {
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

impl From<FactsJs> for PixelFacts {
    fn from(f: FactsJs) -> Self {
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

/// An `Error` with the library's message and a `code`.
pub(crate) fn coded(code: &str, message: &str) -> JsValue {
    let error = js_sys::Error::new(message);
    let _ = Reflect::set(&error, &"code".into(), &code.into());
    error.into()
}

/// The place of a `what` from 0 as it was given: as `u32`, JavaScript's 2^32 would be 0 and its 1.5 would
/// be 1.
pub(crate) fn number_from_0(number: f64, what: &str, code: &str) -> Result<usize, JsValue> {
    if number >= 0.0 && number <= f64::from(u32::MAX) && number.fract() == 0.0 {
        Ok(number as usize)
    } else {
        Err(coded(code, &format!("there is no {what} {number}")))
    }
}

fn facts_from(value: &JsValue) -> Result<PixelFacts, JsValue> {
    serde_wasm_bindgen::from_value::<FactsJs>(value.clone())
        .map(PixelFacts::from)
        .map_err(|error| coded("DV_FRAME_ARGUMENT", &format!("pixel facts: {error}")))
}

fn decode_error(error: &FrameDecodeError) -> JsValue {
    let code = match error {
        FrameDecodeError::Unsupported(reason) => format!("unsupported:{reason}"),
        FrameDecodeError::BadSpan(_) => "bad_span".to_owned(),
        FrameDecodeError::OutputSize { .. } => "output_size".to_owned(),
        FrameDecodeError::Codec(_) => "codec".to_owned(),
    };
    coded(&code, &error.to_string())
}

pub(crate) fn set(object: &Object, key: &str, value: impl Into<JsValue>) {
    let _ = Reflect::set(object, &key.into(), &value.into());
}

pub(crate) fn float_array(values: &[f64]) -> Float64Array {
    Float64Array::from(values)
}

fn index_error(error: &ReadError, failure: &Failure) -> JsValue {
    if let Some(error) = failure.take_error(|message| coded("DV_FRAMES_IO", message)) {
        return error;
    }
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
    coded(code, &error.to_string())
}

/// Offsets and lengths cross as f64 (`u64 as f64`). That is exact: every one is at most the
/// source size plus a u32 declared length, and the source size is at most 2^53 - 1
/// (`Number.MAX_SAFE_INTEGER`, validated in `SourceInput::parse`; byte arrays are far smaller).
/// A source within 2^32 of that limit is hypothetical.
fn index_to_js(index: FrameIndex) -> Result<JsValue, JsValue> {
    let object = Object::new();
    set(&object, "version", 1);
    let pixel = match &index.pixel {
        Some(facts) => serde_wasm_bindgen::to_value(&FactsJs::from(facts))
            .map_err(|error| coded("DV_FRAME_ARGUMENT", &error.to_string()))?,
        None => JsValue::NULL,
    };
    set(&object, "pixel", pixel);
    set(
        &object,
        "pixelDataOffset",
        index.pixel_data_offset.map_or(-1.0, |o| o as f64),
    );
    set(&object, "valueOffset", index.value_offset as f64);
    set(&object, "valueLength", index.value_length as f64);
    set(&object, "complete", index.complete);
    if let Some(need) = index.need_bytes {
        set(&object, "needBytes", need as f64);
    }
    if let Some(resume) = &index.resume {
        set(&object, "resume", Uint32Array::from(resume.as_slice()));
    }
    set(
        &object,
        "method",
        match index.method {
            Some(FrameIndexMethod::Native) => JsValue::from_str("native"),
            Some(FrameIndexMethod::Eot) => JsValue::from_str("eot"),
            Some(FrameIndexMethod::Bot) => JsValue::from_str("bot"),
            Some(FrameIndexMethod::Scan) => JsValue::from_str("scan"),
            None => JsValue::NULL,
        },
    );
    let spans = match &index.spans {
        Some(spans) => {
            let flat: Vec<f64> = spans
                .iter()
                .flat_map(|&(offset, length)| [offset as f64, length as f64])
                .collect();
            float_array(&flat).into()
        }
        None => JsValue::NULL,
    };
    set(&object, "spans", spans);
    set(&object, "fragments", index.fragments);
    set(
        &object,
        "unsupported",
        index.unsupported.map_or(JsValue::NULL, JsValue::from_str),
    );
    let values = match &index.values {
        Some(values) => {
            let v = Object::new();
            set(&v, "slope", float_array(&values.slope));
            set(&v, "intercept", float_array(&values.intercept));
            set(&v, "windowCenter", float_array(&values.window_center));
            set(&v, "windowWidth", float_array(&values.window_width));
            set(&v, "invert", values.invert);
            v.into()
        }
        None => JsValue::NULL,
    };
    set(&object, "values", values);
    set(&object, "header", Uint8Array::from(index.header.as_slice()));
    Ok(object.into())
}

/// More than any `resume` holds (one word per fragment, at most 2^22 of them, plus a bit each).
const MAX_RESUME_WORDS: u32 = 1 << 23;

/// Where every frame of a Part 10 `source` is, reading only the header and bounded windows of
/// the fragment item headers, never the pixel data. `source` is a `Uint8Array`, an `ArrayBuffer`
/// or a random-access `{ size, read(offset, length) }`.
///
/// `options.availableBytes` indexes a prefix of a source that is still arriving: the result has
/// the frames found whole in it, provisional until `complete`, and `needBytes`; a cut at its end
/// is never an error.
///
/// Throws an `Error` with `code` `DV_FRAMES_IMPOSSIBLE` (NumberOfFrames the Pixel Data can't
/// hold), `DV_FRAMES_IO` (the source's `read` failed) or `DV_FRAMES_INVALID` (not readable).
#[wasm_bindgen(js_name = indexFrames)]
pub fn index_frames_js(
    source: crate::dataset::JsDatasetSource,
    options: Option<JsIndexFramesOptions>,
) -> Result<JsFrameIndex, JsValue> {
    let options = options.map(JsValue::from).unwrap_or(JsValue::UNDEFINED);
    let mut parsed = IndexFramesOptions::default();
    if let Some(window) = get(&options, "window")? {
        let value = window
            .as_f64()
            .filter(|w| w.is_finite() && w.fract() == 0.0 && *w >= 1.0 && *w <= 16_777_216.0)
            .ok_or_else(|| {
                coded(
                    "DV_FRAME_ARGUMENT",
                    "options.window must be a whole number of bytes, 1 to 16 MiB",
                )
            })?;
        parsed.window = value as usize;
    }
    if let Some(flag) = get(&options, "useOffsetTables")? {
        parsed.use_offset_tables = flag.as_bool().ok_or_else(|| {
            coded(
                "DV_FRAME_ARGUMENT",
                "options.useOffsetTables must be a boolean",
            )
        })?;
    }
    if let Some(available) = get(&options, "availableBytes")? {
        let value = available
            .as_f64()
            .filter(|n| n.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(n))
            .ok_or_else(|| {
                coded(
                    "DV_FRAME_ARGUMENT",
                    "options.availableBytes must be a whole number of bytes",
                )
            })?;
        parsed.available = Some(value as u64);
    }
    // Opaque to the caller, so anything that isn't one is ignored, not an argument error.
    parsed.resume = get(&options, "resume")?
        .and_then(|resume| resume.dyn_into::<Uint32Array>().ok())
        .filter(|resume| resume.length() <= MAX_RESUME_WORDS)
        .map(|resume| resume.to_vec());
    let failure = Failure::default();
    let mut input = SourceInput::parse(&source.into(), &failure, "source")
        .map_err(|error| coded("DV_FRAME_ARGUMENT", &message_of(&error)))?;
    if let Some(available) = parsed.available {
        input.limit_reads(available);
    }
    let index = index_frames(&mut *input.reader(), &parsed)
        .map_err(|error| index_error(&error, &failure))?;
    if let Some(error) = failure.take_error(|message| coded("DV_FRAMES_IO", message)) {
        return Err(error);
    }
    Ok(index_to_js(index)?.unchecked_into())
}

pub(crate) fn message_of(error: &JsValue) -> String {
    error
        .dyn_ref::<js_sys::Error>()
        .map(|e| String::from(e.message()))
        .unwrap_or_else(|| format!("{error:?}"))
}

/// Whether `FrameDecoder` handles frames with these facts: `{ supported, reason }`, `reason` the
/// `unsupported:` suffix (`bits_allocated`, `samples_per_pixel`, `photometric`,
/// `transfer_syntax`). A J2K / HTJ2K codestream that disagrees with the facts is only found by
/// `decodeInto` (`unsupported:codestream_mismatch`).
#[wasm_bindgen(js_name = frameDecoderSupport)]
pub fn frame_decoder_support_js(pixel: JsPixelFacts) -> Result<JsFrameDecoderSupport, JsValue> {
    let facts = facts_from(&pixel.into())?;
    let object = Object::new();
    match frame_decoder_support(&facts) {
        Ok(()) => {
            set(&object, "supported", true);
            set(&object, "reason", JsValue::NULL);
        }
        Err(reason) => {
            set(&object, "supported", false);
            set(&object, "reason", reason);
        }
    }
    Ok(object.unchecked_into())
}

/// Decodes the frames of one source straight to stored samples (`uint16` / `int16` grey, masked
/// to BitsStored and sign-extended (JPEG 2000: to the depth of the codestream if that is greater)) or `rgba8`. Keeps a scratch buffer between frames; call
/// `free()` when done.
///
/// Error `code`s, for routing:
/// - `unsupported:<reason>` (from the constructor, or `unsupported:codestream_mismatch` from
///   `decodeInto` when a J2K SIZ disagrees with the facts): use the legacy route;
/// - `codec` from the constructor (frame too large) or from `decodeInto`: terminal, no legacy
///   retry;
/// - `bad_span`: the span isn't one frame's bytes; re-index (`useOffsetTables: false`) once;
/// - `output_size`: `out` isn't `frameBytes` long (a caller bug).
#[wasm_bindgen(js_name = FrameDecoder)]
pub struct JsFrameDecoder {
    inner: FrameDecoder,
    width: u32,
    height: u32,
}

#[wasm_bindgen(js_class = FrameDecoder)]
impl JsFrameDecoder {
    /// Throws `unsupported: <reason>` (code `unsupported:<reason>`) when the facts aren't handled.
    #[wasm_bindgen(constructor)]
    pub fn new(pixel: JsPixelFacts) -> Result<JsFrameDecoder, JsValue> {
        let facts = facts_from(&pixel.into())?;
        let inner = FrameDecoder::new(&facts).map_err(|error| decode_error(&error))?;
        Ok(JsFrameDecoder {
            inner,
            width: u32::from(facts.columns),
            height: u32::from(facts.rows),
        })
    }

    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.width
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.height
    }

    #[wasm_bindgen(getter, js_name = sampleFormat)]
    pub fn sample_format(&self) -> String {
        match self.inner.sample_format() {
            FrameSampleFormat::Uint16 => "uint16",
            FrameSampleFormat::Int16 => "int16",
            FrameSampleFormat::Rgba8 => "rgba8",
        }
        .to_owned()
    }

    /// `width * height * (2 | 4)`: the length `decodeInto`'s `out` must have.
    #[wasm_bindgen(getter, js_name = frameBytes)]
    pub fn frame_bytes(&self) -> usize {
        self.inner.frame_bytes()
    }

    /// Decodes one frame's `span` (as `indexFrames` gives it, read from the source) into `out`.
    /// Samples are little-endian. For `int16`, view the result as
    /// `new Int16Array(out.buffer, out.byteOffset, out.length / 2)`: keep `out.byteOffset` even
    /// (a fresh `Uint8Array(frameBytes)` is), or that view throws.
    #[wasm_bindgen(js_name = decodeInto)]
    pub fn decode_into(&mut self, span: &[u8], out: &mut [u8]) -> Result<(), JsValue> {
        self.inner
            .decode_into(span, out)
            .map_err(|error| decode_error(&error))
    }

    /// What was wrong with the last frame given to `decodeInto`, which decoded it nevertheless; `undefined` if nothing.
    /// `"end_marker_missing"`: its JPEG 2000 codestream lacks only the end marker (EOC), and its samples are right.
    /// `"bit_depth_uncertain"`: its JPEG 2000, JPEG or JPEG-LS samples are deeper than BitsStored says, and some need that. They are given as the
    /// codestream has them, but the window of the header may be about other values.
    /// `"color_order_uncertain"`: the header says RGB, and its JPEG 2000 codestream packs the colors into one 24-bit component.
    /// Red and blue may be swapped.
    /// `"completeness_unknown"`: it can't be told whether part of its JPEG 2000 image data is missing.
    /// `"image_data_missing"`: part of its JPEG 2000 image data isn't there, so it has less detail than it should or
    /// blank parts. Say so wherever it is shown.
    #[wasm_bindgen(getter)]
    pub fn warning(&self) -> Option<String> {
        self.inner.warning().map(str::to_owned)
    }
}

/// One frame as its own 1-frame Part 10 object: `header` (`FrameIndex.header`) with only
/// per-frame group item `frameIndex`, NumberOfFrames 1 and `span` as its Pixel Data, for the
/// legacy render route. A `header` that doesn't parse (or a frame the header has no per-frame
/// item for) throws with code `bad_span`: an internal inconsistency, a stale or mismatched index.
#[wasm_bindgen(js_name = singleFrameObject)]
pub fn single_frame_object(
    header: &[u8],
    frame_index: u32,
    span: &[u8],
    pixel: JsPixelFacts,
) -> Result<Uint8Array, JsValue> {
    let facts = facts_from(&pixel.into())?;
    let bytes = single_frame_part10(header, frame_index as usize, span, &facts)
        .map_err(|error| decode_error(&error))?;
    Ok(Uint8Array::from(bytes.as_slice()))
}

// -------------------------------------------------------------------------------------------
// Volumes and stacks of frames decoded one at a time
// -------------------------------------------------------------------------------------------

/// A plain `Error` with the library's message (as `exportVolumeTexture` throws it).
fn library_error(message: impl std::fmt::Display) -> JsValue {
    JsError::new(&message.to_string()).into()
}

fn numbers(values: &[f64]) -> JsValue {
    values
        .iter()
        .map(|v| JsValue::from_f64(*v))
        .collect::<Array>()
        .into()
}

fn required(object: &JsValue, key: &str, what: &str) -> Result<JsValue, JsValue> {
    get(object, key)?.ok_or_else(|| argument_error(format!("{what}.{key} is required")))
}

fn whole_u32(object: &JsValue, key: &str, what: &str) -> Result<u32, JsValue> {
    required(object, key, what)?
        .as_f64()
        .filter(|v| v.fract() == 0.0 && *v >= 0.0 && *v <= f64::from(u32::MAX))
        .map(|v| v as u32)
        .ok_or_else(|| argument_error(format!("{what}.{key} must be a whole number from 0")))
}

fn finite_f64(value: &JsValue, what: &str) -> Result<f64, JsValue> {
    value
        .as_f64()
        .filter(|v| v.is_finite())
        .ok_or_else(|| argument_error(format!("{what} must be a finite number")))
}

/// An array of numbers (or a typed array) as f64s.
fn number_list(object: &JsValue, key: &str, what: &str) -> Result<Vec<f64>, JsValue> {
    let value = required(object, key, what)?;
    if let Some(typed) = value.dyn_ref::<Float64Array>() {
        return Ok(typed.to_vec());
    }
    let array = value
        .dyn_into::<Array>()
        .map_err(|_| argument_error(format!("{what}.{key} must be an array of numbers")))?;
    array
        .iter()
        .map(|v| finite_f64(&v, &format!("{what}.{key}[]")))
        .collect()
}

fn vec3(object: &JsValue, key: &str, what: &str) -> Result<[f64; 3], JsValue> {
    let values = number_list(object, key, what)?;
    <[f64; 3]>::try_from(values.as_slice())
        .map_err(|_| argument_error(format!("{what}.{key} must hold 3 numbers")))
}

fn stored_layers_from(value: &JsValue) -> Result<StoredLayers, JsValue> {
    let what = "layers";
    let width = whole_u32(value, "width", what)?;
    let height = whole_u32(value, "height", what)?;
    let depth = whole_u32(value, "depth", what)?;
    let signed_value = get(value, "signed")?.unwrap_or(JsValue::FALSE);
    let (signed, layer_signed) = if let Some(flag) = signed_value.as_bool() {
        (flag, Vec::new())
    } else if let Some(array) = signed_value.dyn_ref::<Array>() {
        let flags = array
            .iter()
            .map(|v| {
                v.as_bool()
                    .ok_or_else(|| argument_error("layers.signed[] must be booleans"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        (flags.first().copied().unwrap_or(false), flags)
    } else {
        return Err(argument_error(
            "layers.signed must be a boolean or an array of booleans",
        ));
    };
    Ok(StoredLayers {
        width,
        height,
        depth,
        signed,
        slopes: number_list(value, "slopes", what)?,
        intercepts: number_list(value, "intercepts", what)?,
        layer_signed,
    })
}

fn plan_to_js(plan: &VolumeFramePlan) -> JsValue {
    let object = Object::new();
    let slices: Array = plan
        .slices
        .iter()
        .map(|&(file, frame)| {
            let slice = Object::new();
            set(&slice, "file", file as f64);
            set(&slice, "frame", frame as f64);
            JsValue::from(slice)
        })
        .collect();
    set(&object, "slices", slices);
    set(&object, "width", plan.width);
    set(&object, "height", plan.height);
    set(&object, "depth", plan.depth);
    set(&object, "rowSpacingMm", plan.row_spacing_mm);
    set(&object, "colSpacingMm", plan.col_spacing_mm);
    set(&object, "sliceSpacingMm", plan.slice_spacing_mm);
    set(&object, "origin", numbers(&plan.origin));
    set(&object, "rowDir", numbers(&plan.row_dir));
    set(&object, "colDir", numbers(&plan.col_dir));
    set(&object, "normalDir", numbers(&plan.normal_dir));
    set(&object, "needsDeshear", plan.needs_deshear);
    set(&object, "irregularSpacing", plan.irregular_spacing);
    let flat: Vec<f64> = plan.positions.iter().flatten().copied().collect();
    set(&object, "positions", numbers(&flat));
    object.into()
}

fn plan_from_js(value: &JsValue) -> Result<VolumeFramePlan, JsValue> {
    let what = "plan";
    let slices = required(value, "slices", what)?
        .dyn_into::<Array>()
        .map_err(|_| argument_error("plan.slices must be an array"))?
        .iter()
        .map(|slice| {
            Ok((
                whole_u32(&slice, "file", "plan.slices[]")? as usize,
                whole_u32(&slice, "frame", "plan.slices[]")? as usize,
            ))
        })
        .collect::<Result<Vec<_>, JsValue>>()?;
    let flat = number_list(value, "positions", what)?;
    if flat.len() % 3 != 0 {
        return Err(argument_error(
            "plan.positions must hold 3 numbers per slice",
        ));
    }
    let number = |key: &str| finite_f64(&required(value, key, what)?, &format!("plan.{key}"));
    let flag = |key: &str| -> Result<bool, JsValue> {
        Ok(get(value, key)?.and_then(|v| v.as_bool()).unwrap_or(false))
    };
    Ok(VolumeFramePlan {
        slices,
        width: whole_u32(value, "width", what)?,
        height: whole_u32(value, "height", what)?,
        depth: whole_u32(value, "depth", what)?,
        row_spacing_mm: number("rowSpacingMm")?,
        col_spacing_mm: number("colSpacingMm")?,
        slice_spacing_mm: number("sliceSpacingMm")?,
        origin: vec3(value, "origin", what)?,
        row_dir: vec3(value, "rowDir", what)?,
        col_dir: vec3(value, "colDir", what)?,
        normal_dir: vec3(value, "normalDir", what)?,
        needs_deshear: flag("needsDeshear")?,
        irregular_spacing: flag("irregularSpacing")?,
        positions: flat.as_chunks::<3>().0.to_vec(),
    })
}

fn frames_of_files(frames: Option<JsFramesOfFiles>) -> Result<Vec<Option<Vec<usize>>>, JsValue> {
    let Some(frames) = frames else {
        return Ok(Vec::new());
    };
    let wrong = || argument_error("frames must be an array of arrays of frame indices, or null");
    let list = JsValue::from(frames)
        .dyn_into::<Array>()
        .map_err(|_| wrong())?;
    list.iter()
        .map(|of_file| {
            if of_file.is_null() || of_file.is_undefined() {
                return Ok(None);
            }
            let indices = of_file.dyn_into::<Array>().map_err(|_| wrong())?;
            indices
                .iter()
                .map(|index| match index.as_f64() {
                    Some(v) if v >= 0.0 && v.fract() == 0.0 && v <= f64::from(u32::MAX) => {
                        Ok(v as usize)
                    }
                    _ => Err(wrong()),
                })
                .collect::<Result<Vec<_>, _>>()
                .map(Some)
        })
        .collect()
}

/// `build_volume`'s slice order and geometry from each file's compact header
/// (`FrameIndex.header`; a whole file, also one with no File Meta, works too). Reads no pixels.
/// Throws `build_volume`'s own messages (not enough slices, inconsistent geometry, mixed
/// Rows/Columns, a colour PhotometricInterpretation, ...). `frames[file]`: the indices (from 0) of
/// that file's frames that are slices of the volume, for an object that holds several volumes (the
/// time points of a perfusion scan); none: all of them.
#[wasm_bindgen(js_name = planVolume)]
pub fn plan_volume(
    headers: JsHeaderList,
    frames: Option<JsFramesOfFiles>,
) -> Result<JsVolumePlan, JsValue> {
    let list = JsValue::from(headers)
        .dyn_into::<Array>()
        .map_err(|_| argument_error("headers must be an array of Uint8Array"))?;
    let buffers = list
        .iter()
        .enumerate()
        .map(|(position, header)| {
            header
                .dyn_into::<Uint8Array>()
                .map(|bytes| bytes.to_vec())
                .map_err(|_| argument_error(format!("headers[{position}] must be a Uint8Array")))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let refs: Vec<&[u8]> = buffers.iter().map(Vec::as_slice).collect();
    let frames = frames_of_files(frames)?;
    let plan = plan_volume_of_frames_from_headers_bytes(&refs, &frames).map_err(library_error)?;
    Ok(plan_to_js(&plan).unchecked_into())
}

/// Same-sized layers of stored values (`samples`, layer after layer), each with its own
/// slope/intercept, packed as one uncompressed texture with the export's quantization rule
/// (`exportFrameStackTexture`'s samples for the same frames). A 'volume' result carries identity
/// geometry: the caller copies the plan's in.
#[wasm_bindgen(js_name = packStoredLayers)]
pub fn pack_stored_layers_js(
    samples: &[u8],
    layers: JsStoredLayers,
    options: JsPackStoredLayersOptions,
) -> Result<JsTextureExportResult, JsValue> {
    let layers = stored_layers_from(&layers.into())?;
    let options: JsValue = options.into();
    let kind = match get_string(&options, "contentKind")?.as_deref() {
        Some("framestack") => ContentKind::FrameStack,
        Some("volume") => ContentKind::Volume,
        _ => {
            return Err(argument_error(
                "options.contentKind must be 'framestack' or 'volume'",
            ))
        }
    };
    let default_window = get_default_window(&options)?;
    let packed =
        pack_stored_layers(samples, &layers, kind, default_window).map_err(library_error)?;
    Ok(texture_result(packed))
}

/// The size of the texture `finishVolume` gives for `plan` and `targetMaxDim`, before any frame is
/// decoded: `{width, height, depth}`.
#[wasm_bindgen(js_name = finishedVolumeSize, unchecked_return_type = "{ width: number; height: number; depth: number }")]
pub fn finished_volume_size_js(
    plan: JsVolumePlan,
    target_max_dim: Option<u32>,
) -> Result<JsValue, JsValue> {
    let plan = plan_from_js(&plan.into())?;
    let (width, height, depth) =
        finished_volume_size(&plan, target_max_dim).map_err(library_error)?;
    let size = Object::new();
    set(&size, "width", width);
    set(&size, "height", height);
    set(&size, "depth", depth);
    Ok(size.into())
}

/// The volume texture of `plan`'s slices from their stored layers (`samples` in plan order):
/// desheared and/or downsampled to `targetMaxDim`, as `exportVolumeTexture` gives it for the same
/// files (uncompressed).
#[wasm_bindgen(js_name = finishVolume)]
pub fn finish_volume_js(
    samples: &[u8],
    plan: JsVolumePlan,
    layers: JsStoredLayers,
    options: Option<JsFinishVolumeOptions>,
) -> Result<JsTextureExportResult, JsValue> {
    let plan = plan_from_js(&plan.into())?;
    let layers = stored_layers_from(&layers.into())?;
    let options = options.map(JsValue::from).unwrap_or(JsValue::UNDEFINED);
    let target_max_dim = get_u32(&options, "targetMaxDim")?;
    let default_window = get_default_window(&options)?;
    let packed = finish_volume(samples, &plan, &layers, target_max_dim, default_window)
        .map_err(library_error)?;
    Ok(texture_result(packed))
}
