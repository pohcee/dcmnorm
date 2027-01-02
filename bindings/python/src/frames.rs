//! Frame APIs: `index_frames` (where every frame's bytes are, from the header and bounded
//! windowed reads), `FrameDecoder` / `frame_decoder_support` / `decode_frame` (one frame straight
//! to stored samples or RGBA8) and `single_frame_object` (one frame as its own Part 10 object).
//! The same index and decoder as the Node and wasm bindings' `indexFrames` / `FrameDecoder`, with
//! the same error codes, carried by `FrameError.code`:
//!
//! | code | raised by | meaning |
//! |---|---|---|
//! | `DV_FRAMES_IMPOSSIBLE` | `index_frames` | NumberOfFrames the Pixel Data can't hold |
//! | `DV_FRAMES_IO` | `index_frames`, `decode_frame` | reading the file failed |
//! | `DV_FRAMES_INVALID` | `index_frames` | not a readable Part 10 source |
//! | `DV_FRAME_ARGUMENT` | all | a bad argument (facts, options, frame number) |
//! | `unsupported:<reason>` | `FrameDecoder`, `decode_frame` | not handled here: render the frame |
//! | `bad_span` | `decode`, `decode_frame`, `single_frame_object` | not one frame's bytes |
//! | `codec` | `FrameDecoder`, `decode`, `decode_frame` | the codec failed, or "frame too large" |
//!
//! A frame decodes to at most `MAX_NATIVE_FRAME_BYTES` (2 GiB - 1) bytes: a header claiming more
//! is refused with `codec` before anything is allocated.
//!
//! Also `write_spatial_registration` / `read_spatial_registration`, the Node binding's
//! functions of the same names, `read_segmentation` / `read_segmentation_frames`, and
//! `read_parametric_map` / `read_parametric_map_frames`.

use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;

use pyo3::create_exception;
use pyo3::exceptions::{PyIndexError, PyTypeError};
use pyo3::prelude::*;
use pyo3::pybacked::PyBackedBytes;
use pyo3::types::{PyBytes, PyString, PyTuple};

use ::dcmnorm::dicom_io::{
    build_spatial_registration, frame_decoder_support as dcm_frame_decoder_support,
    index_frames as dcm_index_frames, read_dicom_file,
    read_parametric_map as dcm_read_parametric_map, read_segmentation as dcm_read_segmentation,
    read_spatial_registration as dcm_read_reg, single_frame_part10, write_dicom_bytes,
    write_dicom_file, write_dicom_json_with_options, DicomJsonFormat, DicomJsonKeyStyle,
    DicomJsonWriteOptions, FrameDecodeError, FrameDecoder as DcmFrameDecoder,
    FrameIndex as DcmFrameIndex, FrameIndexMethod, FrameSampleFormat, IndexFramesOptions,
    PixelFacts as DcmPixelFacts, ReadError,
};

use crate::objects::array_of;
use crate::{guarded, to_py_err, DcmnormError};

create_exception!(
    dcmnorm,
    FrameError,
    DcmnormError,
    "A frame API failure; `code` says which (see `index_frames`)."
);

/// A coded failure, raised as `FrameError` with `code` set.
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

    fn into_py(self, py: Python<'_>) -> PyErr {
        let err = FrameError::new_err(self.message);
        let _ = err.value(py).setattr("code", self.code);
        err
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
fn caught<T>(code: &str, f: impl FnOnce() -> Result<T, Coded>) -> Result<T, Coded> {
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
fn new_decoder(facts: &DcmPixelFacts) -> Result<DcmFrameDecoder, Coded> {
    DcmFrameDecoder::with_max_frame_bytes(facts, DcmFrameDecoder::MAX_NATIVE_FRAME_BYTES)
        .map_err(|e| decode_error(&e))
}

/// `len` zero bytes, or `codec` "frame too large" when they can't be allocated (instead of
/// aborting the process).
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

// -------------------------------------------------------------------------------------------
// Types
// -------------------------------------------------------------------------------------------

/// The pixel layout a frame decoder needs, from the header (`FrameIndex.pixel`).
#[pyclass(get_all, eq, module = "dcmnorm")]
#[derive(Clone, PartialEq)]
pub struct PixelFacts {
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
    /// Native 8-bit OW in Explicit VR Big Endian: bytes swapped within 16-bit words.
    byte_swapped: bool,
    /// An overlay lies in the bits of each sample above BitsStored.
    overlay_in_pixels: bool,
}

#[pymethods]
impl PixelFacts {
    #[new]
    #[pyo3(signature = (*, transfer_syntax_uid, rows, columns, samples_per_pixel, bits_allocated,
        bits_stored, high_bit, pixel_representation, photometric_interpretation,
        planar_configuration=0, number_of_frames=1, encapsulated=false, has_icc_profile=false,
        has_modality_lut_sequence=false, byte_swapped=false, overlay_in_pixels=false))]
    #[allow(clippy::too_many_arguments)]
    fn new(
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
        byte_swapped: bool,
        overlay_in_pixels: bool,
    ) -> Self {
        PixelFacts {
            transfer_syntax_uid,
            rows,
            columns,
            samples_per_pixel,
            bits_allocated,
            bits_stored,
            high_bit,
            pixel_representation,
            photometric_interpretation,
            planar_configuration,
            number_of_frames,
            encapsulated,
            has_icc_profile,
            has_modality_lut_sequence,
            byte_swapped,
            overlay_in_pixels,
        }
    }

    fn __repr__(&self) -> String {
        format!(
            "PixelFacts(transfer_syntax_uid='{}', rows={}, columns={}, samples_per_pixel={}, bits_allocated={}, photometric_interpretation='{}', number_of_frames={})",
            self.transfer_syntax_uid,
            self.rows,
            self.columns,
            self.samples_per_pixel,
            self.bits_allocated,
            self.photometric_interpretation,
            self.number_of_frames
        )
    }
}

impl From<&DcmPixelFacts> for PixelFacts {
    fn from(f: &DcmPixelFacts) -> Self {
        PixelFacts {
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

impl From<&PixelFacts> for DcmPixelFacts {
    fn from(f: &PixelFacts) -> Self {
        DcmPixelFacts {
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

/// Per-frame grey values: a tuple of floats per field, one entry per frame; NaN = absent. Built
/// once: every read returns the same tuple.
#[pyclass(get_all, frozen, module = "dcmnorm")]
pub struct FrameValues {
    slope: Py<PyTuple>,
    intercept: Py<PyTuple>,
    window_center: Py<PyTuple>,
    window_width: Py<PyTuple>,
    invert: bool,
}

/// Where every frame's bytes are. Offsets are absolute byte offsets into the source. Built once:
/// `spans` and `values` return the same objects on every read, so a loop over the frames costs
/// nothing per read.
#[pyclass(frozen, module = "dcmnorm")]
pub struct FrameIndex {
    /// Always 1.
    #[pyo3(get)]
    version: u32,
    /// None: no Pixel Data.
    #[pyo3(get)]
    pixel: Option<PixelFacts>,
    /// Offset of the (7FE0,0010) element header; -1 without Pixel Data.
    #[pyo3(get)]
    pixel_data_offset: i64,
    /// First byte of Pixel Data's value.
    #[pyo3(get)]
    value_offset: u64,
    /// Native: the declared length; encapsulated: through the end of the delimiter item.
    #[pyo3(get)]
    value_length: u64,
    /// False: the source ends inside Pixel Data.
    #[pyo3(get)]
    complete: bool,
    /// 'native', 'eot', 'bot', 'scan', or None without spans.
    #[pyo3(get)]
    method: Option<String>,
    /// A tuple of (offset, length) per frame, or None (see `unsupported`). Native: the frame's
    /// raw bytes. Encapsulated: from the first fragment's item tag through the end of its last
    /// fragment.
    #[pyo3(get)]
    spans: Option<Py<PyTuple>>,
    /// The same spans, for `span(i)` and `decode_frame` without touching Python objects.
    frames: Option<Vec<(u64, u64)>>,
    /// Encapsulated fragments (excluding the BOT item); 0 native.
    #[pyo3(get)]
    fragments: u32,
    /// Why `spans` is None: 'bitpacked', 'byteswapped', 'fragments_ambiguous', 'no_pixel_data'.
    #[pyo3(get)]
    unsupported: Option<String>,
    /// Grey only; None for colour.
    #[pyo3(get)]
    values: Option<Py<FrameValues>>,
    /// The source bytes before Pixel Data (the compact header); empty without Pixel Data.
    #[pyo3(get)]
    header: Py<PyBytes>,
}

#[pymethods]
impl FrameIndex {
    /// The number of frames with spans; 0 when `spans` is None.
    #[getter]
    fn frame_count(&self) -> usize {
        self.frames.as_ref().map_or(0, Vec::len)
    }

    /// Frame `i`'s (offset, length); a negative `i` counts from the end, as for `spans[i]`.
    /// Raises IndexError when out of range or there are no spans.
    fn span(&self, i: i64) -> PyResult<(u64, u64)> {
        let frames = self.frames.as_deref().ok_or_else(|| {
            PyIndexError::new_err(format!(
                "no frame spans ({})",
                self.unsupported.as_deref().unwrap_or("no_pixel_data")
            ))
        })?;
        let count = frames.len() as i64;
        let at = if i < 0 { i + count } else { i };
        usize::try_from(at)
            .ok()
            .and_then(|at| frames.get(at))
            .copied()
            .ok_or_else(|| {
                PyIndexError::new_err(format!(
                    "frame {i} is out of range (the source has {count})"
                ))
            })
    }

    fn __repr__(&self) -> String {
        let text = |value: &Option<String>| {
            value
                .as_ref()
                .map_or("None".to_owned(), |v| format!("'{v}'"))
        };
        format!(
            "FrameIndex(method={}, frames={}, complete={}, unsupported={})",
            text(&self.method),
            self.frame_count(),
            if self.complete { "True" } else { "False" },
            text(&self.unsupported)
        )
    }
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

fn index_to_py(py: Python<'_>, index: DcmFrameIndex) -> PyResult<FrameIndex> {
    let spans = index
        .spans
        .as_ref()
        .map(|spans| PyTuple::new(py, spans.iter().copied()).map(Bound::unbind))
        .transpose()?;
    let floats = |values: &[f64]| PyTuple::new(py, values.iter().copied()).map(Bound::unbind);
    let values = index
        .values
        .as_ref()
        .map(|v| -> PyResult<Py<FrameValues>> {
            Py::new(
                py,
                FrameValues {
                    slope: floats(&v.slope)?,
                    intercept: floats(&v.intercept)?,
                    window_center: floats(&v.window_center)?,
                    window_width: floats(&v.window_width)?,
                    invert: v.invert,
                },
            )
        })
        .transpose()?;
    Ok(FrameIndex {
        version: 1,
        pixel: index.pixel.as_ref().map(PixelFacts::from),
        pixel_data_offset: index.pixel_data_offset.map_or(-1, |o| o as i64),
        value_offset: index.value_offset,
        value_length: index.value_length,
        complete: index.complete,
        method: index.method.map(|m| method_name(m).to_owned()),
        spans,
        frames: index.spans,
        fragments: index.fragments,
        unsupported: index.unsupported.map(str::to_owned),
        values,
        header: PyBytes::new(py, &index.header).unbind(),
    })
}

/// A decoded frame: stored samples ('uint16' / 'int16', little-endian) or 'rgba8'.
#[pyclass(get_all, module = "dcmnorm")]
pub struct DecodedFrame {
    width: u32,
    height: u32,
    /// 'uint16', 'int16' or 'rgba8'.
    sample_format: String,
    /// width * height * (2 | 4) bytes.
    data: Py<PyBytes>,
    /// As `FrameDecoder.warning`: what was wrong with the frame, which was decoded nevertheless; None if nothing.
    warning: Option<String>,
}

#[pymethods]
impl DecodedFrame {
    fn __repr__(&self) -> String {
        format!(
            "DecodedFrame(width={}, height={}, sample_format='{}')",
            self.width, self.height, self.sample_format
        )
    }
}

// -------------------------------------------------------------------------------------------
// Sources
// -------------------------------------------------------------------------------------------

enum Source {
    Path(PathBuf),
    Bytes(PyBackedBytes),
}

fn source_from(value: &Bound<'_, PyAny>) -> PyResult<Source> {
    if let Ok(bytes) = value.extract::<PyBackedBytes>() {
        return Ok(Source::Bytes(bytes));
    }
    if let Ok(view) = value.downcast::<pyo3::types::PyMemoryView>() {
        return Ok(Source::Bytes(view.call_method0("tobytes")?.extract()?));
    }
    if let Ok(path) = value.extract::<PathBuf>() {
        return Ok(Source::Path(path));
    }
    Err(PyTypeError::new_err(
        "a frame source is a path or bytes-like (it is read at random offsets)",
    ))
}

impl Source {
    fn index(&self, options: &IndexFramesOptions) -> Result<DcmFrameIndex, Coded> {
        caught("DV_FRAMES_INVALID", || self.index_unguarded(options))
    }

    fn index_unguarded(&self, options: &IndexFramesOptions) -> Result<DcmFrameIndex, Coded> {
        match self {
            Source::Path(path) => {
                let mut file = File::open(path)
                    .map_err(|e| Coded::new("DV_FRAMES_IO", format!("{}: {e}", path.display())))?;
                dcm_index_frames(&mut file, options).map_err(|e| index_error(&e))
            }
            Source::Bytes(bytes) => {
                dcm_index_frames(&mut Cursor::new(&bytes[..]), options).map_err(|e| index_error(&e))
            }
        }
    }

    fn read_span(&self, offset: u64, length: u64) -> Result<Vec<u8>, Coded> {
        let out_of_range = || {
            Coded::new(
                "bad_span",
                format!("bad frame span: {offset}+{length} is past the end of the source"),
            )
        };
        match self {
            Source::Bytes(bytes) => {
                let end = offset
                    .checked_add(length)
                    .filter(|&end| end <= bytes.len() as u64)
                    .ok_or_else(out_of_range)?;
                Ok(bytes[offset as usize..end as usize].to_vec())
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

fn index_options(
    window: Option<usize>,
    use_offset_tables: bool,
) -> Result<IndexFramesOptions, Coded> {
    let mut options = IndexFramesOptions {
        use_offset_tables,
        ..IndexFramesOptions::default()
    };
    if let Some(window) = window {
        if !(1..=16 * 1024 * 1024).contains(&window) {
            return Err(Coded::argument(
                "window must be a whole number of bytes, 1 to 16 MiB",
            ));
        }
        options.window = window;
    }
    Ok(options)
}

// -------------------------------------------------------------------------------------------
// Functions
// -------------------------------------------------------------------------------------------

/// Where every frame of a Part 10 `source` (a path, or bytes-like) is, reading only its header
/// and, for encapsulated Pixel Data, the Extended / Basic Offset Table when it validates, else
/// windows of `window` bytes (default 4 MiB) of the fragment item headers: a path's pixel data is
/// never read. `use_offset_tables=False` always scans (the recovery path when a span from an
/// offset table turned out wrong). Raises `FrameError` (`code` 'DV_FRAMES_IMPOSSIBLE',
/// 'DV_FRAMES_IO', 'DV_FRAMES_INVALID' or 'DV_FRAME_ARGUMENT').
#[pyfunction]
#[pyo3(signature = (source, *, window=None, use_offset_tables=true))]
fn index_frames(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    window: Option<usize>,
    use_offset_tables: bool,
) -> PyResult<FrameIndex> {
    let source = source_from(source)?;
    let options = index_options(window, use_offset_tables).map_err(|e| e.into_py(py))?;
    let index = py
        .allow_threads(|| source.index(&options))
        .map_err(|e| e.into_py(py))?;
    index_to_py(py, index)
}

/// The facts and span of frame `frame`, or why there are none.
fn pick_frame(
    pixel: Option<DcmPixelFacts>,
    spans: Option<&[(u64, u64)]>,
    unsupported: Option<&str>,
    frame: i64,
) -> Result<(DcmPixelFacts, u64, u64), Coded> {
    let (Some(pixel), Some(spans)) = (pixel, spans) else {
        let reason = unsupported.unwrap_or("no_pixel_data");
        return Err(Coded::new(
            format!("unsupported:{reason}"),
            format!("unsupported: {reason}"),
        ));
    };
    let &(offset, length) = usize::try_from(frame)
        .ok()
        .and_then(|f| spans.get(f))
        .ok_or_else(|| {
            Coded::argument(format!(
                "frame {frame} is out of range (the source has {})",
                spans.len()
            ))
        })?;
    Ok((pixel, offset, length))
}

/// The samples of a frame, their format, its columns and rows, and what is wrong with it.
type DecodedSpan = (Vec<u8>, FrameSampleFormat, u32, u32, Option<&'static str>);

/// Reads `[offset, offset + length)` of `source` and decodes it.
fn decode_span(
    source: &Source,
    (facts, offset, length): (DcmPixelFacts, u64, u64),
) -> Result<DecodedSpan, Coded> {
    caught("codec", || {
        let mut decoder = new_decoder(&facts)?;
        let span = source.read_span(offset, length)?;
        let mut data = zeroed(decoder.frame_bytes())?;
        decoder
            .decode_into(&span, &mut data)
            .map_err(|e| decode_error(&e))?;
        Ok((
            data,
            decoder.sample_format(),
            u32::from(facts.columns),
            u32::from(facts.rows),
            decoder.warning(),
        ))
    })
}

/// Frame `frame` (0-based) of `source` (a path, or bytes-like) decoded to stored samples
/// ('uint16' / 'int16' grey, little-endian, masked to BitsStored and sign-extended (JPEG 2000: to the depth of the codestream if that is greater); no rescale
/// or window applied) or 'rgba8'. Reads only that frame's span of a file. Pass `index` (from
/// `index_frames` of the same source) to decode many frames without re-indexing; without it a
/// 'bad_span' from offset-table spans re-indexes by scanning once. Raises `FrameError`.
#[pyfunction]
#[pyo3(signature = (source, frame=0, *, index=None))]
fn decode_frame(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    frame: i64,
    index: Option<PyRef<'_, FrameIndex>>,
) -> PyResult<DecodedFrame> {
    let source = source_from(source)?;
    // A given index: only this frame's facts and span cross into the decode.
    let given = index.map(|i| {
        pick_frame(
            i.pixel.as_ref().map(DcmPixelFacts::from),
            i.frames.as_deref(),
            i.unsupported.as_deref(),
            frame,
        )
    });
    let result = py.allow_threads(|| match given {
        Some(picked) => decode_span(&source, picked?),
        None => {
            let pick = |index: &DcmFrameIndex| {
                pick_frame(
                    index.pixel.clone(),
                    index.spans.as_deref(),
                    index.unsupported,
                    frame,
                )
            };
            let index = source.index(&index_options(None, true)?)?;
            match decode_span(&source, pick(&index)?) {
                Err(error)
                    if error.code == "bad_span"
                        && matches!(
                            index.method,
                            Some(FrameIndexMethod::Eot | FrameIndexMethod::Bot)
                        ) =>
                {
                    let scanned = source.index(&index_options(None, false)?)?;
                    decode_span(&source, pick(&scanned)?)
                }
                other => other,
            }
        }
    });
    let (data, format, width, height, warning) = result.map_err(|e| e.into_py(py))?;
    Ok(DecodedFrame {
        width,
        height,
        sample_format: format_name(format).to_owned(),
        data: PyBytes::new(py, &data).unbind(),
        warning: warning.map(str::to_owned),
    })
}

/// None when `FrameDecoder` handles frames with these facts, else the reason ('bits_allocated',
/// 'samples_per_pixel', 'photometric', 'transfer_syntax'). A J2K / HTJ2K codestream that
/// disagrees with the facts is only found by decoding ('unsupported:codestream_mismatch').
#[pyfunction]
fn frame_decoder_support(pixel: PyRef<'_, PixelFacts>) -> Option<&'static str> {
    dcm_frame_decoder_support(&DcmPixelFacts::from(&*pixel)).err()
}

/// Decodes the frames of one source straight to stored samples ('uint16' / 'int16' grey,
/// little-endian, masked to BitsStored and sign-extended (JPEG 2000: to the depth of the codestream if that is greater)) or 'rgba8'. Keeps a scratch buffer
/// between frames. The constructor raises `FrameError` with code 'unsupported:<reason>' for a
/// layout it doesn't handle (render those frames instead) or 'codec' (a frame too large).
#[pyclass(module = "dcmnorm")]
pub struct FrameDecoder {
    inner: DcmFrameDecoder,
    width: u32,
    height: u32,
}

#[pymethods]
impl FrameDecoder {
    #[new]
    fn new(py: Python<'_>, pixel: PyRef<'_, PixelFacts>) -> PyResult<Self> {
        let facts = DcmPixelFacts::from(&*pixel);
        let inner = new_decoder(&facts).map_err(|e| e.into_py(py))?;
        Ok(FrameDecoder {
            inner,
            width: u32::from(facts.columns),
            height: u32::from(facts.rows),
        })
    }

    #[getter]
    fn width(&self) -> u32 {
        self.width
    }

    #[getter]
    fn height(&self) -> u32 {
        self.height
    }

    /// 'uint16', 'int16' or 'rgba8'.
    #[getter]
    fn sample_format(&self) -> &'static str {
        format_name(self.inner.sample_format())
    }

    /// width * height * (2 | 4): the length of a decoded frame; at most 2 GiB - 1 (the
    /// constructor refuses a larger frame).
    #[getter]
    fn frame_bytes(&self) -> usize {
        self.inner.frame_bytes()
    }

    /// What was wrong with the last frame decoded, which was decoded nevertheless; None if nothing.
    /// 'end_marker_missing': its JPEG 2000 codestream lacks only the end marker (EOC), and its samples are right.
    /// 'bit_depth_uncertain': its JPEG 2000, JPEG or JPEG-LS samples are deeper than BitsStored says, and some need that. They are given as the
    /// codestream has them, but the window of the header may be about other values.
    /// 'color_order_uncertain': the header says RGB, and its JPEG 2000 codestream packs the colors into one 24-bit component.
    /// Red and blue may be swapped.
    /// 'completeness_unknown': it can't be told whether part of its JPEG 2000 image data is missing.
    /// 'image_data_missing': part of its JPEG 2000 image data isn't there, so it has less detail than it should or
    /// blank parts. Say so wherever it is shown.
    #[getter]
    fn warning(&self) -> Option<&'static str> {
        self.inner.warning()
    }

    /// One frame's `span` (the bytes of one `FrameIndex.spans` entry) decoded, as bytes of
    /// `frame_bytes`. Raises `FrameError`: 'bad_span' (not one frame's bytes: re-index with
    /// `use_offset_tables=False` once), 'unsupported:codestream_mismatch' or 'codec'.
    fn decode<'py>(
        &mut self,
        py: Python<'py>,
        span: PyBackedBytes,
    ) -> PyResult<Bound<'py, PyBytes>> {
        let inner = &mut self.inner;
        let data = py
            .allow_threads(|| {
                caught("codec", || {
                    let mut out = zeroed(inner.frame_bytes())?;
                    inner
                        .decode_into(&span, &mut out)
                        .map_err(|e| decode_error(&e))?;
                    Ok(out)
                })
            })
            .map_err(|e| e.into_py(py))?;
        Ok(PyBytes::new(py, &data))
    }
}

/// One frame as its own 1-frame Part 10 object: `header` (`FrameIndex.header`) with only the
/// per-frame group item `frame_index`, NumberOfFrames 1 and `span` as its Pixel Data, for
/// `render_frame` and the other whole-object functions. A header that doesn't parse (or has no
/// per-frame item for that frame) raises `FrameError` with code 'bad_span'.
#[pyfunction]
fn single_frame_object<'py>(
    py: Python<'py>,
    header: PyBackedBytes,
    frame_index: usize,
    span: PyBackedBytes,
    pixel: PyRef<'_, PixelFacts>,
) -> PyResult<Bound<'py, PyBytes>> {
    let facts = DcmPixelFacts::from(&*pixel);
    let bytes = py
        .allow_threads(|| {
            caught("codec", || {
                single_frame_part10(&header, frame_index, &span, &facts)
                    .map_err(|e| decode_error(&e))
            })
        })
        .map_err(|e| e.into_py(py))?;
    Ok(PyBytes::new(py, &bytes))
}

// -------------------------------------------------------------------------------------------
// Spatial Registration
// -------------------------------------------------------------------------------------------

/// The Spatial Registration `write_spatial_registration` built.
#[pyclass(get_all, module = "dcmnorm")]
pub struct WrittenSpatialRegistration {
    /// The written object in `read_spatial_registration`'s JSON form (a string).
    json: String,
    /// The written object as standard PS3.18 DICOM JSON (hex tag keys), for `write_json(...,
    /// format="standard")`.
    dataset: String,
    sop_instance_uid: String,
    series_instance_uid: String,
    /// The Part 10 file's bytes, when no `output_path` was given.
    data: Option<Py<PyBytes>>,
}

/// Reads a DICOM Spatial Registration object (1.2.840.10008.5.1.4.1.1.66.1; for a Deformable one,
/// .66.3, only its pre/post-deformation matrices) and returns its JSON form as a string: the
/// REG's own Frame of Reference, one entry per Registration Sequence item with its Frame of
/// Reference, the composed item -> REG matrix (row-major), its type and referenced images, and
/// `warnings` (IOD problems). Raises `DcmnormError` for anything that is not a registration.
#[pyfunction]
fn read_spatial_registration(py: Python<'_>, path: PathBuf) -> PyResult<String> {
    py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(&path).map_err(to_py_err)?;
            let json = dcm_read_reg(&object).map_err(to_py_err)?;
            serde_json::to_string(&json).map_err(to_py_err)
        })
    })
}

/// Describes a DICOM segmentation (SEG 1.2.840.10008.5.1.4.1.1.66.4 or label map .66.7) from its
/// header, as a JSON string: its segments (number, label, codes, colour), the images it was made
/// from, and the segment and place of every frame. The same JSON as `dcmnorm --seg-info` (docs/cli.md,
/// "Describe a segmentation"). Raises `DcmnormError` for any other object.
#[pyfunction]
fn read_segmentation(py: Python<'_>, path: PathBuf) -> PyResult<String> {
    py.allow_threads(|| {
        guarded(|| {
            let mut file = BufReader::new(File::open(&path).map_err(to_py_err)?);
            let segmentation = dcm_read_segmentation(&mut file).map_err(to_py_err)?;
            serde_json::to_string(&segmentation.to_json()).map_err(to_py_err)
        })
    })
}

/// The pixels of the segmentation's `frames` (from 0) as bytes, one frame after the other as asked
/// for, each row by row: 0 or 1 in a binary segmentation, 0 to `maxFractionalValue` in a fractional one,
/// segment numbers in a label map (`bytesPerPixel` each, little-endian). Only their bytes are read.
#[pyfunction]
fn read_segmentation_frames(
    py: Python<'_>,
    path: PathBuf,
    frames: Vec<usize>,
) -> PyResult<Py<PyBytes>> {
    let pixels = py.allow_threads(|| {
        guarded(|| {
            let mut file = BufReader::new(File::open(&path).map_err(to_py_err)?);
            let segmentation = dcm_read_segmentation(&mut file).map_err(to_py_err)?;
            segmentation
                .read_frames(&mut file, &frames)
                .map_err(to_py_err)
        })
    })?;
    Ok(PyBytes::new(py, &pixels).unbind())
}

/// Describes a DICOM parametric map (1.2.840.10008.5.1.4.1.1.30) from its header, as a JSON string: its
/// maps (name, quantity, unit), the images it was made from, and the place of every frame. The same JSON
/// as `dcmnorm --pm-info` (docs/cli.md, "Describe a parametric map"). Raises `DcmnormError` for any other
/// object.
#[pyfunction]
fn read_parametric_map(py: Python<'_>, path: PathBuf) -> PyResult<String> {
    py.allow_threads(|| {
        guarded(|| {
            let mut file = BufReader::new(File::open(&path).map_err(to_py_err)?);
            let map = dcm_read_parametric_map(&mut file).map_err(to_py_err)?;
            serde_json::to_string(&map.to_json()).map_err(to_py_err)
        })
    })
}

/// The values of `frames` (from 0) in map `map` (its number in `maps`, from 0), one frame after the other
/// as asked for, each row by row, in the map's unit: an `array.array` of floats, NaN where there is no
/// value. Only the frames' bytes are read.
#[pyfunction]
fn read_parametric_map_frames(
    py: Python<'_>,
    path: PathBuf,
    map: usize,
    frames: Vec<usize>,
) -> PyResult<PyObject> {
    let values: Vec<u8> = py.allow_threads(|| {
        guarded(|| {
            let mut file = BufReader::new(File::open(&path).map_err(to_py_err)?);
            let object = dcm_read_parametric_map(&mut file).map_err(to_py_err)?;
            let values = object
                .read_frames(&mut file, map, &frames)
                .map_err(to_py_err)?;
            Ok::<_, PyErr>(values.iter().flat_map(|v| v.to_ne_bytes()).collect())
        })
    })?;
    array_of(py, "f", values)
}

/// Builds a DICOM Spatial Registration instance from `spec` (a JSON string or a dict, the Node
/// binding's `writeSpatialRegistration` spec) and writes it to `output_path`, or returns its
/// bytes as `data` when `output_path` is None. The REG goes in the FIXED study and Frame of
/// Reference: item 1 maps the fixed frame with the identity, item 2 the moving frame with
/// `matrix` (moving -> fixed, row-major, what `register_volumes` returns).
///
/// spec: `{matrix: [16 numbers], matrixType?: 'RIGID' (default) | 'RIGID_SCALE' | 'AFFINE',
/// registrationType?: 'auto' | 'manual' | 'identity', fixed: {frameOfReferenceUid,
/// studyInstanceUid, seriesInstanceUid, instances?: [{sopClassUid, sopInstanceUid}]}, moving:
/// {...same}, copyPatientStudyFrom?: path to one fixed-study DICOM file, patient?: {patientName,
/// patientId, patientBirthDate, patientSex}, study?: {studyDate, studyTime, accessionNumber,
/// referringPhysicianName, studyId, studyDescription}, sopInstanceUid?, seriesInstanceUid?,
/// seriesNumber?, seriesDescription?, instanceNumber?, contentLabel?, contentDescription?,
/// contentCreatorName?, manufacturer?, comment?}`. Raises `DcmnormError` for a spec that would
/// not make a conformant object (missing UIDs, a non-rigid RIGID matrix, fixed and moving in one
/// Frame of Reference, ...).
#[pyfunction]
#[pyo3(signature = (spec, output_path=None))]
fn write_spatial_registration(
    py: Python<'_>,
    spec: &Bound<'_, PyAny>,
    output_path: Option<PathBuf>,
) -> PyResult<WrittenSpatialRegistration> {
    let spec_json: String = if spec.is_instance_of::<PyString>() {
        spec.extract()?
    } else {
        py.import("json")?
            .call_method1("dumps", (spec,))?
            .extract()?
    };
    let (json, dataset, sop_instance_uid, series_instance_uid, data) = py.allow_threads(|| {
        guarded(|| {
            let spec: serde_json::Value = serde_json::from_str(&spec_json)
                .map_err(|e| DcmnormError::new_err(format!("spec is not valid JSON: {e}")))?;
            let copy_from = match spec.get("copyPatientStudyFrom").and_then(|v| v.as_str()) {
                Some(path) => Some(read_dicom_file(path).map_err(to_py_err)?),
                None => None,
            };
            let mut object =
                build_spatial_registration(&spec, copy_from.as_ref()).map_err(to_py_err)?;
            let json = dcm_read_reg(&object).map_err(to_py_err)?;
            let dataset = write_dicom_json_with_options(
                &object,
                DicomJsonWriteOptions {
                    format: DicomJsonFormat::Standard,
                    key_style: DicomJsonKeyStyle::Hex,
                    ..Default::default()
                },
            )
            .map_err(to_py_err)?;
            let data = match &output_path {
                Some(path) => {
                    write_dicom_file(&mut object, path).map_err(to_py_err)?;
                    None
                }
                None => Some(write_dicom_bytes(&mut object).map_err(to_py_err)?),
            };
            let text = |key: &str| {
                json.get(key)
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_owned()
            };
            Ok((
                serde_json::to_string(&json).map_err(to_py_err)?,
                dataset,
                text("sopInstanceUid"),
                text("seriesInstanceUid"),
                data,
            ))
        })
    })?;
    Ok(WrittenSpatialRegistration {
        json,
        dataset,
        sop_instance_uid,
        series_instance_uid,
        data: data.map(|bytes| PyBytes::new(py, &bytes).unbind()),
    })
}

pub(crate) fn register(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add("FrameError", module.py().get_type::<FrameError>())?;
    module.add_function(wrap_pyfunction!(index_frames, module)?)?;
    module.add_function(wrap_pyfunction!(decode_frame, module)?)?;
    module.add_function(wrap_pyfunction!(frame_decoder_support, module)?)?;
    module.add_function(wrap_pyfunction!(single_frame_object, module)?)?;
    module.add_class::<PixelFacts>()?;
    module.add_class::<FrameValues>()?;
    module.add_class::<FrameIndex>()?;
    module.add_class::<FrameDecoder>()?;
    module.add_class::<DecodedFrame>()?;
    module.add_function(wrap_pyfunction!(write_spatial_registration, module)?)?;
    module.add_function(wrap_pyfunction!(read_spatial_registration, module)?)?;
    module.add_function(wrap_pyfunction!(read_parametric_map, module)?)?;
    module.add_function(wrap_pyfunction!(read_parametric_map_frames, module)?)?;
    module.add_function(wrap_pyfunction!(read_segmentation, module)?)?;
    module.add_function(wrap_pyfunction!(read_segmentation_frames, module)?)?;
    module.add_class::<WrittenSpatialRegistration>()?;
    Ok(())
}
