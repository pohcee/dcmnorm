//! napi side of the frame APIs: where every frame's bytes are in a file (`framesIndex`, wrapped
//! by `dcmnorm.js` as `indexFrames`), one frame decoded straight to stored samples or RGBA8
//! (`FrameDecoder`, `frameDecoderSupport`, and `framesDecode`, wrapped as `decodeFrame`) and one
//! frame as its own Part 10 object (`singleFrameObject`). The same API as the wasm package's
//! `indexFrames` / `FrameDecoder` / `frameDecoderSupport` / `singleFrameObject`, with the same
//! error codes, over a path or a Buffer instead of a browser source.
//!
//! The async functions resolve to a result object (`error: { code, message }` or the payload),
//! which `dcmnorm.js` turns into a thrown `Error` with that `code` (a rejected napi promise can
//! only carry napi's own status codes). The sync ones throw the coded `Error` themselves.
//!
//! | code | thrown by | meaning |
//! |---|---|---|
//! | `DV_FRAMES_IMPOSSIBLE` | `indexFrames` | NumberOfFrames the Pixel Data can't hold |
//! | `DV_FRAMES_IO` | `indexFrames`, `decodeFrame` | reading the file failed |
//! | `DV_FRAMES_INVALID` | `indexFrames` | not a readable Part 10 source |
//! | `DV_FRAME_ARGUMENT` | all | a bad argument (facts, options, frame number) |
//! | `unsupported:<reason>` | `FrameDecoder`, `decodeFrame` | not handled here; render the frame instead |
//! | `bad_span` | `decodeInto`, `decodeFrame`, `singleFrameObject` | the span is not one frame's bytes |
//! | `output_size` | `decodeInto` | `out` is not `frameBytes` long (a caller bug) |
//! | `codec` | `FrameDecoder`, `decodeInto`, `decodeFrame` | the codec failed |

use std::fs::File;
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;

use napi::bindgen_prelude::*;
use napi_derive::napi;

use dcmnorm::dicom_io::{
    frame_decoder_support as dcm_frame_decoder_support, index_frames as dcm_index_frames,
    single_frame_part10, FrameDecodeError, FrameDecoder as DcmFrameDecoder, FrameIndex,
    FrameIndexMethod, FrameSampleFormat, IndexFramesOptions as DcmIndexFramesOptions,
    PixelFacts as DcmPixelFacts, ReadError,
};

type StdResult<T, E> = std::result::Result<T, E>;

/// A coded failure: `code` as in the module doc, `message` the library's.
pub struct Coded {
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

    /// As a thrown JS `Error` whose `code` is `self.code`.
    fn into_napi(self) -> Error<String> {
        Error::new(self.code, self.message)
    }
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
fn guarded<T>(code: &str, f: impl FnOnce() -> StdResult<T, Coded>) -> StdResult<T, Coded> {
    match panic::catch_unwind(AssertUnwindSafe(f)) {
        Ok(result) => result,
        Err(payload) => {
            let message = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "dcmnorm panicked while processing this file".to_string());
            Err(Coded::new(
                code,
                format!("dcmnorm internal error: {message}"),
            ))
        }
    }
}

/// A decoder for `facts`, refusing a frame over `MAX_NATIVE_FRAME_BYTES` (`codec`, "frame too
/// large") before its buffer is allocated.
fn new_decoder(facts: &DcmPixelFacts) -> StdResult<DcmFrameDecoder, Coded> {
    DcmFrameDecoder::with_max_frame_bytes(facts, DcmFrameDecoder::MAX_NATIVE_FRAME_BYTES)
        .map_err(|e| decode_error(&e))
}

/// `len` zero bytes, or `codec` "frame too large" when they can't be allocated (instead of
/// aborting the process).
fn zeroed(len: usize) -> StdResult<Vec<u8>, Coded> {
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

/// The pixel layout a frame decoder needs, from the header (`FrameIndex.pixel`).
#[napi(object)]
#[derive(Clone)]
pub struct PixelFacts {
    pub transfer_syntax_uid: String,
    pub rows: u32,
    pub columns: u32,
    pub samples_per_pixel: u32,
    pub bits_allocated: u32,
    pub bits_stored: u32,
    pub high_bit: u32,
    pub pixel_representation: u32,
    pub photometric_interpretation: String,
    pub planar_configuration: u32,
    pub number_of_frames: u32,
    pub encapsulated: bool,
    pub has_icc_profile: bool,
    pub has_modality_lut_sequence: bool,
    /// Native 8-bit OW in Explicit VR Big Endian: bytes swapped within 16-bit words (absent =
    /// false).
    pub byte_swapped: Option<bool>,
    /// An overlay lies in the bits of each sample above BitsStored (absent = false).
    pub overlay_in_pixels: Option<bool>,
}

impl From<&DcmPixelFacts> for PixelFacts {
    fn from(f: &DcmPixelFacts) -> Self {
        PixelFacts {
            transfer_syntax_uid: f.transfer_syntax_uid.clone(),
            rows: u32::from(f.rows),
            columns: u32::from(f.columns),
            samples_per_pixel: u32::from(f.samples_per_pixel),
            bits_allocated: u32::from(f.bits_allocated),
            bits_stored: u32::from(f.bits_stored),
            high_bit: u32::from(f.high_bit),
            pixel_representation: u32::from(f.pixel_representation),
            photometric_interpretation: f.photometric_interpretation.clone(),
            planar_configuration: u32::from(f.planar_configuration),
            number_of_frames: f.number_of_frames,
            encapsulated: f.encapsulated,
            has_icc_profile: f.has_icc_profile,
            has_modality_lut_sequence: f.has_modality_lut_sequence,
            byte_swapped: Some(f.byte_swapped),
            overlay_in_pixels: f.overlay_in_pixels.then_some(true),
        }
    }
}

impl TryFrom<&PixelFacts> for DcmPixelFacts {
    type Error = Coded;

    fn try_from(f: &PixelFacts) -> StdResult<Self, Coded> {
        let short = |value: u32, name: &str| {
            u16::try_from(value).map_err(|_| {
                Coded::argument(format!("pixel facts: {name} {value} is out of range"))
            })
        };
        Ok(DcmPixelFacts {
            transfer_syntax_uid: f.transfer_syntax_uid.clone(),
            rows: short(f.rows, "rows")?,
            columns: short(f.columns, "columns")?,
            samples_per_pixel: short(f.samples_per_pixel, "samplesPerPixel")?,
            bits_allocated: short(f.bits_allocated, "bitsAllocated")?,
            bits_stored: short(f.bits_stored, "bitsStored")?,
            high_bit: short(f.high_bit, "highBit")?,
            pixel_representation: short(f.pixel_representation, "pixelRepresentation")?,
            photometric_interpretation: f.photometric_interpretation.clone(),
            planar_configuration: short(f.planar_configuration, "planarConfiguration")?,
            number_of_frames: f.number_of_frames,
            encapsulated: f.encapsulated,
            has_icc_profile: f.has_icc_profile,
            has_modality_lut_sequence: f.has_modality_lut_sequence,
            byte_swapped: f.byte_swapped.unwrap_or(false),
            overlay_in_pixels: f.overlay_in_pixels.unwrap_or(false),
        })
    }
}

/// Grey only; one entry per frame; NaN = absent.
#[napi(object)]
pub struct FrameValues {
    pub slope: Float64Array,
    pub intercept: Float64Array,
    pub window_center: Float64Array,
    pub window_width: Float64Array,
    pub invert: bool,
}

/// Where every frame's bytes are. Offsets are absolute byte offsets into the source.
#[napi(object, js_name = "FrameIndex", use_nullable = true)]
pub struct FrameIndexResult {
    /// Always 1.
    pub version: u32,
    /// null: no Pixel Data.
    pub pixel: Option<PixelFacts>,
    /// File offset of the (7FE0,0010) element header; -1 without Pixel Data.
    pub pixel_data_offset: f64,
    /// First byte of Pixel Data's value.
    pub value_offset: f64,
    /// Native: declared length; encapsulated: through the end of the delimiter item.
    pub value_length: f64,
    /// false: the source ends inside Pixel Data.
    pub complete: bool,
    /// 'native' | 'eot' | 'bot' | 'scan', or null without spans.
    pub method: Option<String>,
    /// [offset0, length0, offset1, length1, ...]. Native span: the frame's raw bytes.
    /// Encapsulated span: from the first fragment's item tag (FFFE,E000) through the end of its
    /// last fragment's value.
    pub spans: Option<Float64Array>,
    /// Encapsulated fragment count (excluding the BOT item); 0 native.
    pub fragments: u32,
    /// Why spans is null: 'bitpacked' | 'byteswapped' | 'fragments_ambiguous' | 'no_pixel_data'.
    pub unsupported: Option<String>,
    /// null for colour.
    pub values: Option<FrameValues>,
    /// Source bytes [0, pixelDataOffset): the compact header.
    pub header: Buffer,
}

/// How `indexFrames` reads the file.
#[napi(object)]
pub struct IndexFramesOptions {
    /// Bytes per windowed read of the fragment scan (default 4 MiB, at most 16 MiB).
    pub window: Option<f64>,
    /// Trust the Extended / Basic Offset Table when they validate (default true); false always
    /// scans.
    pub use_offset_tables: Option<bool>,
}

#[napi(object)]
pub struct NativeFrameError {
    pub code: String,
    pub message: String,
}

/// What `framesIndex` / `framesDecode` resolve to: `error`, or the payload.
#[napi(object)]
pub struct NativeFramesResult {
    pub error: Option<NativeFrameError>,
    pub index: Option<FrameIndexResult>,
    /// `framesDecode`: the decoded frame.
    pub data: Option<Buffer>,
    /// `framesDecode`: 'uint16' | 'int16' | 'rgba8'.
    pub sample_format: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// `framesDecode`: `FrameDecoder.warning` for the frame.
    pub warning: Option<String>,
}

fn method_name(method: FrameIndexMethod) -> &'static str {
    match method {
        FrameIndexMethod::Native => "native",
        FrameIndexMethod::Eot => "eot",
        FrameIndexMethod::Bot => "bot",
        FrameIndexMethod::Scan => "scan",
    }
}

fn format_name(format: FrameSampleFormat) -> &'static str {
    match format {
        FrameSampleFormat::Uint16 => "uint16",
        FrameSampleFormat::Int16 => "int16",
        FrameSampleFormat::Rgba8 => "rgba8",
    }
}

/// Offsets cross as f64: exact for any file below 2^53 bytes.
fn index_to_js(index: FrameIndex) -> FrameIndexResult {
    FrameIndexResult {
        version: 1,
        pixel: index.pixel.as_ref().map(PixelFacts::from),
        pixel_data_offset: index.pixel_data_offset.map_or(-1.0, |o| o as f64),
        value_offset: index.value_offset as f64,
        value_length: index.value_length as f64,
        complete: index.complete,
        method: index.method.map(|m| method_name(m).to_owned()),
        spans: index.spans.as_ref().map(|spans| {
            Float64Array::new(
                spans
                    .iter()
                    .flat_map(|&(offset, length)| [offset as f64, length as f64])
                    .collect(),
            )
        }),
        fragments: index.fragments,
        unsupported: index.unsupported.map(str::to_owned),
        values: index.values.map(|v| FrameValues {
            slope: Float64Array::new(v.slope),
            intercept: Float64Array::new(v.intercept),
            window_center: Float64Array::new(v.window_center),
            window_width: Float64Array::new(v.window_width),
            invert: v.invert,
        }),
        header: Buffer::from(index.header),
    }
}

/// A source as the JS layer passes it: a path or the object's bytes.
enum Source {
    Path(PathBuf),
    Bytes(Vec<u8>),
}

impl Source {
    fn new(path: Option<String>, bytes: Option<Buffer>) -> StdResult<Self, Coded> {
        match (path, bytes) {
            (Some(path), _) => Ok(Source::Path(PathBuf::from(path))),
            (None, Some(bytes)) => Ok(Source::Bytes(bytes.to_vec())),
            (None, None) => Err(Coded::argument("no DICOM source given")),
        }
    }

    /// `length` bytes at `offset`.
    fn read_span(&self, offset: u64, length: u64) -> StdResult<Vec<u8>, Coded> {
        let out_of_range = || {
            Coded::new(
                "bad_span",
                format!("bad frame span: {offset}+{length} is past the end of the source"),
            )
        };
        match self {
            Source::Bytes(bytes) => {
                let start = usize::try_from(offset).map_err(|_| out_of_range())?;
                let end = offset
                    .checked_add(length)
                    .and_then(|end| usize::try_from(end).ok())
                    .filter(|&end| end <= bytes.len())
                    .ok_or_else(out_of_range)?;
                Ok(bytes[start..end].to_vec())
            }
            Source::Path(path) => {
                let io = |e: std::io::Error| {
                    Coded::new("DV_FRAMES_IO", format!("{}: {e}", path.display()))
                };
                let mut file = File::open(path).map_err(io)?;
                let size = file.metadata().map_err(io)?.len();
                if offset.checked_add(length).is_none_or(|end| end > size) {
                    return Err(out_of_range());
                }
                let mut span = vec![0u8; usize::try_from(length).map_err(|_| out_of_range())?];
                file.seek(SeekFrom::Start(offset)).map_err(io)?;
                file.read_exact(&mut span).map_err(io)?;
                Ok(span)
            }
        }
    }
}

fn parse_options(options: Option<IndexFramesOptions>) -> StdResult<DcmIndexFramesOptions, Coded> {
    let mut parsed = DcmIndexFramesOptions::default();
    if let Some(options) = options {
        if let Some(window) = options.window {
            if !(window.is_finite()
                && window.fract() == 0.0
                && (1.0..=16_777_216.0).contains(&window))
            {
                return Err(Coded::argument(
                    "options.window must be a whole number of bytes, 1 to 16 MiB",
                ));
            }
            parsed.window = window as usize;
        }
        if let Some(flag) = options.use_offset_tables {
            parsed.use_offset_tables = flag;
        }
    }
    Ok(parsed)
}

fn index_source(source: &Source, options: &DcmIndexFramesOptions) -> StdResult<FrameIndex, Coded> {
    match source {
        Source::Path(path) => {
            let mut file = File::open(path)
                .map_err(|e| Coded::new("DV_FRAMES_IO", format!("{}: {e}", path.display())))?;
            dcm_index_frames(&mut file, options).map_err(|e| index_error(&e))
        }
        Source::Bytes(bytes) => dcm_index_frames(&mut Cursor::new(bytes.as_slice()), options)
            .map_err(|e| index_error(&e)),
    }
}

pub enum Output {
    Index(Box<FrameIndex>),
    Frame {
        data: Vec<u8>,
        format: FrameSampleFormat,
        width: u32,
        height: u32,
        warning: Option<&'static str>,
    },
}

type Job = Box<dyn FnOnce() -> StdResult<Output, Coded> + Send>;

pub struct FramesTask {
    job: Option<Job>,
    /// The code a panic in `job` is reported with.
    panic_code: &'static str,
}

impl Task for FramesTask {
    type Output = StdResult<Output, Coded>;
    type JsValue = NativeFramesResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let job = self.job.take().expect("a task runs once");
        Ok(guarded(self.panic_code, job))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        let mut result = NativeFramesResult {
            error: None,
            index: None,
            data: None,
            sample_format: None,
            width: None,
            height: None,
            warning: None,
        };
        match output {
            Err(error) => {
                result.error = Some(NativeFrameError {
                    code: error.code,
                    message: error.message,
                })
            }
            Ok(Output::Index(index)) => result.index = Some(index_to_js(*index)),
            Ok(Output::Frame {
                data,
                format,
                width,
                height,
                warning,
            }) => {
                result.data = Some(Buffer::from(data));
                result.sample_format = Some(format_name(format).to_owned());
                result.width = Some(width);
                result.height = Some(height);
                result.warning = warning.map(str::to_owned);
            }
        }
        Ok(result)
    }
}

fn task(
    panic_code: &'static str,
    job: impl FnOnce() -> StdResult<Output, Coded> + Send + 'static,
) -> AsyncTask<FramesTask> {
    AsyncTask::new(FramesTask {
        job: Some(Box::new(job)),
        panic_code,
    })
}

/// Internal: `indexFrames` in dcmnorm.js. Indexes the file at `path` (else `bytes`), reading
/// only its header and bounded windows of the fragment item headers.
#[napi]
pub fn frames_index(
    path: Option<String>,
    bytes: Option<Buffer>,
    options: Option<IndexFramesOptions>,
) -> AsyncTask<FramesTask> {
    let prepared = parse_options(options).and_then(|o| Ok((o, Source::new(path, bytes)?)));
    task("DV_FRAMES_INVALID", move || {
        let (options, source) = prepared?;
        index_source(&source, &options).map(|index| Output::Index(Box::new(index)))
    })
}

/// Internal: `decodeFrame` in dcmnorm.js. Reads the span `[offset, offset + length)` of the
/// file at `path` (else `bytes`) and decodes it with the facts `pixel`.
#[napi]
pub fn frames_decode(
    path: Option<String>,
    bytes: Option<Buffer>,
    pixel: PixelFacts,
    offset: f64,
    length: f64,
) -> AsyncTask<FramesTask> {
    let prepared = Source::new(path, bytes).and_then(|source| {
        let whole = |v: f64, name: &str| {
            if v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&v) {
                Ok(v as u64)
            } else {
                Err(Coded::argument(format!(
                    "{name} must be a whole number of bytes"
                )))
            }
        };
        Ok((
            source,
            DcmPixelFacts::try_from(&pixel)?,
            whole(offset, "offset")?,
            whole(length, "length")?,
        ))
    });
    task("codec", move || {
        let (source, facts, offset, length) = prepared?;
        let mut decoder = new_decoder(&facts)?;
        let span = source.read_span(offset, length)?;
        let mut data = zeroed(decoder.frame_bytes())?;
        decoder
            .decode_into(&span, &mut data)
            .map_err(|e| decode_error(&e))?;
        Ok(Output::Frame {
            data,
            format: decoder.sample_format(),
            width: u32::from(facts.columns),
            height: u32::from(facts.rows),
            warning: decoder.warning(),
        })
    })
}

#[napi(object, use_nullable = true)]
pub struct FrameDecoderSupport {
    pub supported: bool,
    /// The `unsupported:` suffix: 'bits_allocated' | 'samples_per_pixel' | 'photometric' |
    /// 'transfer_syntax'.
    pub reason: Option<String>,
}

/// Whether `FrameDecoder` handles frames with these facts. A J2K / HTJ2K codestream that
/// disagrees with the facts is only found by decoding (`unsupported:codestream_mismatch`).
#[napi]
pub fn frame_decoder_support(pixel: PixelFacts) -> Result<FrameDecoderSupport, String> {
    let facts = DcmPixelFacts::try_from(&pixel).map_err(Coded::into_napi)?;
    Ok(match dcm_frame_decoder_support(&facts) {
        Ok(()) => FrameDecoderSupport {
            supported: true,
            reason: None,
        },
        Err(reason) => FrameDecoderSupport {
            supported: false,
            reason: Some(reason.to_owned()),
        },
    })
}

/// Decodes the frames of one source straight to stored samples ('uint16' / 'int16' grey,
/// little-endian, masked to BitsStored and sign-extended (JPEG 2000: to the depth of the codestream if that is greater)) or 'rgba8'. Keeps a scratch buffer
/// between frames. Synchronous: for a file, `decodeFrame` does the read and the decode off the
/// main thread.
///
/// Thrown `code`s: `unsupported:<reason>` (constructor; `unsupported:codestream_mismatch` from
/// decoding when a J2K SIZ disagrees with the facts), `codec` (the codec failed: terminal),
/// `bad_span` (not one frame's bytes: re-index with `useOffsetTables: false` once),
/// `output_size` (`out` isn't `frameBytes` long).
#[napi]
pub struct FrameDecoder {
    inner: DcmFrameDecoder,
    width: u32,
    height: u32,
}

#[napi]
impl FrameDecoder {
    #[napi(constructor)]
    pub fn new(pixel: PixelFacts) -> Result<Self, String> {
        let facts = DcmPixelFacts::try_from(&pixel).map_err(Coded::into_napi)?;
        let inner = new_decoder(&facts).map_err(Coded::into_napi)?;
        Ok(FrameDecoder {
            inner,
            width: u32::from(facts.columns),
            height: u32::from(facts.rows),
        })
    }

    #[napi(getter)]
    pub fn width(&self) -> u32 {
        self.width
    }

    #[napi(getter)]
    pub fn height(&self) -> u32 {
        self.height
    }

    /// 'uint16' | 'int16' | 'rgba8'.
    #[napi(getter)]
    pub fn sample_format(&self) -> String {
        format_name(self.inner.sample_format()).to_owned()
    }

    /// `width * height * (2 | 4)`: the length `decodeInto`'s `out` must have. At most
    /// 2 GiB - 1 bytes: the constructor refuses a larger frame (`codec`, "frame too large").
    #[napi(getter)]
    pub fn frame_bytes(&self) -> f64 {
        self.inner.frame_bytes() as f64
    }

    /// What was wrong with the last frame decoded, which was decoded nevertheless; null if nothing.
    /// `'end_marker_missing'`: its JPEG 2000 codestream lacks only the end marker (EOC), and its samples are right.
    /// `'bit_depth_uncertain'`: its JPEG 2000, JPEG or JPEG-LS samples are deeper than BitsStored says, and some need that. They are given as the
    /// codestream has them, but the window of the header may be about other values.
    /// `'color_order_uncertain'`: the header says RGB, and its JPEG 2000 codestream packs the colors into one 24-bit component.
    /// Red and blue may be swapped.
    /// `'completeness_unknown'`: it can't be told whether part of its JPEG 2000 image data is missing.
    /// `'image_data_missing'`: part of its JPEG 2000 image data isn't there, so it has less detail than it should or
    /// blank parts. Say so wherever it is shown.
    #[napi(getter)]
    pub fn warning(&self) -> Option<String> {
        self.inner.warning().map(str::to_owned)
    }

    /// Decodes one frame's `span` (as `indexFrames` gives it, read from the source) into `out`.
    #[napi]
    pub fn decode_into(&mut self, span: &[u8], mut out: Uint8Array) -> Result<(), String> {
        // SAFETY: a synchronous call on the JS thread; nothing else touches `out` meanwhile.
        let out = unsafe { out.as_mut() };
        self.decode_slice(span, out).map_err(Coded::into_napi)
    }

    /// Decodes one frame's `span` into a new Buffer of `frameBytes`.
    #[napi]
    pub fn decode(&mut self, span: &[u8]) -> Result<Buffer, String> {
        let mut out = zeroed(self.inner.frame_bytes()).map_err(Coded::into_napi)?;
        self.decode_slice(span, &mut out)
            .map_err(Coded::into_napi)?;
        Ok(Buffer::from(out))
    }
}

impl FrameDecoder {
    fn decode_slice(&mut self, span: &[u8], out: &mut [u8]) -> StdResult<(), Coded> {
        let inner = &mut self.inner;
        guarded("codec", || {
            inner.decode_into(span, out).map_err(|e| decode_error(&e))
        })
    }
}

/// One frame as its own 1-frame Part 10 object: `header` (`FrameIndex.header`) with only the
/// per-frame group item `frameIndex`, NumberOfFrames 1 and `span` as its Pixel Data. A header
/// that doesn't parse (or has no per-frame item for that frame) throws with code `bad_span`.
#[napi]
pub fn single_frame_object(
    header: &[u8],
    frame_index: u32,
    span: &[u8],
    pixel: PixelFacts,
) -> Result<Buffer, String> {
    let facts = DcmPixelFacts::try_from(&pixel).map_err(Coded::into_napi)?;
    guarded("codec", || {
        single_frame_part10(header, frame_index as usize, span, &facts)
            .map_err(|e| decode_error(&e))
    })
    .map(Buffer::from)
    .map_err(Coded::into_napi)
}
