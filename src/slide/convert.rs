//! A [`Slide`] to DICOM VL Whole Slide Microscopy Image instances (PS3.3 A.32.8), one per
//! pyramid level plus one per label, overview and thumbnail, all in one series with one Frame
//! of Reference and Container Identifier.
//!
//! Tiles are copied as they are stored: JPEG tiles become JPEG Baseline (or Extended /
//! Lossless) fragments, JPEG 2000 tiles JPEG 2000 fragments, never decoded and re-encoded.
//! Tiles of uncompressed / LZW / deflate / PackBits images become native pixel data (Explicit
//! VR Little Endian), or, if asked, lossless JPEG 2000 or HTJ2K ([`RawTileEncoding`]).
//!
//! Output streams through a [`SlideSink`]: the header, then one frame at a time, so memory
//! stays at one tile whatever the slide's size. A level whose file leaves tiles out (sparse
//! TIFF) is written TILED_SPARSE with a position per frame; every other level TILED_FULL.
//!
//! Patient, study and series identity come from the caller's attributes (keyword, tag or path
//! to value, as `--set` takes them); what is not given is generated (UIDs) or left empty (type
//! 2 patient and study attributes).
//!
//! What the output conforms to (PS3.3 A.32.8, C.8.12.4):
//! - Photometric Interpretation is one the IOD allows: lossy JPEG of YCbCr is YBR_FULL_422
//!   whatever its chroma subsampling (4:4:4 included: the stream's frame header governs
//!   decoding, PS3.5 8.2.1), RGB JPEG gets an Adobe marker and is RGB, JPEG 2000 is YBR_ICT /
//!   YBR_RCT / RGB / MONOCHROME2, native is RGB or MONOCHROME2 (MinIsWhite samples are inverted
//!   exactly). A level coded any other way (lossless JPEG of YCbCr) is refused, but for JPEG 2000
//!   YCbCr with subsampled chroma (Aperio 33003), which is copied as YBR_FULL (see
//!   `wsi_photometric_allowed`); a label, overview or thumbnail coded so is decoded to native RGB.
//! - Pixel Spacing and Imaged Volume Width / Height are type 1: they come from the file's
//!   microns per pixel, or from a `PixelSpacing` attribute the caller gives (the base level's,
//!   in mm, `row\column`); a slide with neither is refused, since no value could be written
//!   that is both present and true.
//! - Every tile of a level must be coded as its first: same size (the tile size), codec,
//!   components, precision and subsampling. A file that mixes them is refused.
//! - An encapsulated level of more than one frame gets an Extended Offset Table (7FE0,0001 /
//!   7FE0,0002; the Basic Offset Table stays empty), so that a reader finds every frame without
//!   walking the fragments, past 4 GiB too. A sink that can [`SlideSink::patch`] gets it for
//!   free (the values are written after the frames); otherwise a level of at least
//!   [`EOT_PREPASS_MIN_FRAMES`] frames, or of 4 GiB or more, whose frames are copied as they
//!   are stored is read twice (once for the frame lengths), and other levels go without it.

use std::collections::HashMap;
use std::io;

use dcmnorm_core::header::Length;
use dcmnorm_core::value::DataSetSequence;
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, FileMetaTableBuilder, InMemDicomObject};

use super::codec::{TS_EXPLICIT_VR_LITTLE_ENDIAN, TS_JPEG2000_LOSSLESS};
use super::{Slide, SlideError, SlideExtraImage, SlidePixelFormat};
use crate::dicom_io::WsiExtraKind;

pub const VL_WHOLE_SLIDE_MICROSCOPY_IMAGE_STORAGE: &str = "1.2.840.10008.5.1.4.1.1.77.1.6";
const TS_HTJ2K_LOSSLESS: &str = "1.2.840.10008.1.2.4.201";

/// Receives the converted instances, one after another: `begin`, any number of `write`s (the
/// bytes of a DICOM Part 10 file in order), maybe `patch`es, `end`.
pub trait SlideSink {
    fn begin(&mut self, info: &SlideInstanceInfo) -> io::Result<()>;
    fn write(&mut self, chunk: &[u8]) -> io::Result<()>;
    fn end(&mut self) -> io::Result<()>;

    /// Whether [`SlideSink::patch`] works. A sink that can rewrite bytes it was given lets the
    /// converter write a level's Extended Offset Table after its frames, at no extra cost.
    fn can_patch(&self) -> bool {
        false
    }

    /// Overwrites `bytes` at `offset` (from the first byte of the current instance) of what was
    /// already written; never past the end. Called only when [`SlideSink::can_patch`] is true,
    /// before `end`.
    fn patch(&mut self, offset: u64, bytes: &[u8]) -> io::Result<()> {
        let _ = (offset, bytes);
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "this sink can't rewrite what it was given",
        ))
    }
}

/// Without a sink that can patch, the fewest frames a level must have for the converter to read
/// its tiles twice to write an Extended Offset Table (levels of 4 GiB or more always get one).
pub const EOT_PREPASS_MIN_FRAMES: usize = 1024;

/// What instance is about to be written.
#[derive(Clone, Debug, PartialEq)]
pub struct SlideInstanceInfo {
    pub sop_instance_uid: String,
    /// `VOLUME`, `LABEL`, `OVERVIEW` or `THUMBNAIL` (ImageType value 3).
    pub kind: &'static str,
    /// The pyramid level, for a VOLUME instance.
    pub level_index: Option<usize>,
    /// The extra's index ([`Slide::read_extra`]), for the others.
    pub extra_index: Option<usize>,
    pub transfer_syntax_uid: String,
    pub number_of_frames: usize,
}

/// One written instance.
#[derive(Clone, Debug, PartialEq)]
pub struct ConvertedInstance {
    pub info: SlideInstanceInfo,
    pub bytes_written: u64,
}

/// How tiles stored without compression (or with LZW / deflate / PackBits) are written.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RawTileEncoding {
    /// Native pixel data, Explicit VR Little Endian.
    #[default]
    Native,
    /// Lossless JPEG 2000 (1.2.840.10008.1.2.4.90).
    Jpeg2000Lossless,
    /// Lossless HTJ2K (1.2.840.10008.1.2.4.201).
    Htj2kLossless,
}

impl RawTileEncoding {
    pub fn parse(text: &str) -> Option<Self> {
        match text.trim().to_ascii_lowercase().as_str() {
            "native" | "raw" | "explicit" | "none" => Some(Self::Native),
            "jpeg2000" | "j2k" | "jpeg2000-lossless" => Some(Self::Jpeg2000Lossless),
            "htj2k" | "htj2k-lossless" => Some(Self::Htj2kLossless),
            _ => None,
        }
    }
}

/// Conversion settings.
pub struct SlideConvertOptions<'a> {
    /// DICOM attributes for every instance (keyword, `(gggg,eeee)` or path -> value), applied
    /// over the defaults. SOPInstanceUID and SOPClassUID are ignored.
    pub attributes: Vec<(String, String)>,
    /// Makes a new UID.
    pub new_uid: &'a dyn Fn() -> String,
    /// The current date and time as DICOM DT (YYYYMMDDHHMMSS), for ContentDate/Time when the
    /// file has no acquisition time; `None` uses the system clock (native builds) or leaves
    /// them empty.
    pub now: Option<String>,
    pub raw_encoding: RawTileEncoding,
    /// Write the label, overview and thumbnail images too (default true).
    pub include_extras: bool,
}

impl<'a> SlideConvertOptions<'a> {
    pub fn new(new_uid: &'a dyn Fn() -> String) -> Self {
        Self {
            attributes: Vec::new(),
            new_uid,
            now: None,
            raw_encoding: RawTileEncoding::Native,
            include_extras: true,
        }
    }
}

/// Parses caller attributes from JSON: an object of keyword (or tag, or path) to a string,
/// number, boolean, null (empty) or an array of those (several values).
/// Attributes the converter writes itself and a caller's attributes can't replace, by whatever
/// spelling (keyword, `(gggg,eeee)`, `ggggeeee`): the SOP identifiers (and their File Meta
/// Information counterparts) and what describes the pixel data streamed after the header.
pub(crate) fn is_protected_attribute(key: &str) -> bool {
    use dcmnorm_dictionary::tags;
    let key = key.trim();
    if key.contains(['.', '[']) {
        return false; // a path into a sequence
    }
    let Ok(tag) = crate::dicom_io::parse_tag_key(key) else {
        return false;
    };
    tag.group() == 0x0002
        || [
            tags::SOP_CLASS_UID,
            tags::SOP_INSTANCE_UID,
            tags::ROWS,
            tags::COLUMNS,
            tags::SAMPLES_PER_PIXEL,
            tags::PHOTOMETRIC_INTERPRETATION,
            tags::PLANAR_CONFIGURATION,
            tags::BITS_ALLOCATED,
            tags::BITS_STORED,
            tags::HIGH_BIT,
            tags::PIXEL_REPRESENTATION,
            tags::NUMBER_OF_FRAMES,
            tags::TOTAL_PIXEL_MATRIX_COLUMNS,
            tags::TOTAL_PIXEL_MATRIX_ROWS,
            tags::EXTENDED_OFFSET_TABLE,
            tags::EXTENDED_OFFSET_TABLE_LENGTHS,
            tags::PIXEL_DATA,
            // the base level's spacing, which the converter writes per level (pixel_spacing_of)
            tags::PIXEL_SPACING,
        ]
        .contains(&tag)
}

pub fn attributes_from_json(text: &str) -> Result<Vec<(String, String)>, SlideError> {
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|error| SlideError::Format(format!("attributes JSON: {error}")))?;
    let object = value.as_object().ok_or_else(|| {
        SlideError::Format("attributes JSON must be an object of keyword to value".into())
    })?;
    let scalar = |key: &str, v: &serde_json::Value| -> Result<String, SlideError> {
        Ok(match v {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::Bool(b) => b.to_string(),
            serde_json::Value::Null => String::new(),
            _ => {
                return Err(SlideError::Format(format!(
                    "attributes JSON: {key} must be a string, number or list of them (use a path key such as Seq[0].Keyword for sequences)"
                )))
            }
        })
    };
    let mut out = Vec::new();
    for (key, v) in object {
        let text = match v {
            serde_json::Value::Array(items) => items
                .iter()
                .map(|item| scalar(key, item))
                .collect::<Result<Vec<_>, _>>()?
                .join("\\"),
            other => scalar(key, other)?,
        };
        out.push((key.clone(), text));
    }
    Ok(out)
}

/// What is shared by every instance of one conversion.
struct Shared {
    study_uid: String,
    series_uid: String,
    frame_of_reference_uid: String,
    dimension_organization_uid: String,
    container_identifier: String,
    specimen_uid: String,
    content_datetime: Option<String>,
    attributes: HashMap<String, String>,
    /// Micrometres per pixel of the base level, (x along a row, y down a column).
    base_mpp: (f64, f64),
}

/// The base level's micrometres per pixel: the caller's `PixelSpacing` attribute (mm,
/// `row\column` or one value for both) if given, else the file's. `None` when neither says.
fn base_mpp(
    slide: &Slide,
    attributes: &[(String, String)],
) -> Result<Option<(f64, f64)>, SlideError> {
    let given = attributes
        .iter()
        .rev()
        .find(|(key, _)| {
            crate::dicom_io::parse_tag_key(key.trim()).ok() == Some(tags::PIXEL_SPACING)
                && !key.contains(['.', '['])
        })
        .map(|(_, value)| value.trim())
        .filter(|value| !value.is_empty());
    if let Some(text) = given {
        let values: Vec<f64> = text
            .split('\\')
            .map(|v| v.trim().parse::<f64>())
            .collect::<Result<_, _>>()
            .map_err(|_| SlideError::Format(format!("PixelSpacing {text:?}: not numbers")))?;
        let (row, column) = match values.as_slice() {
            [both] => (*both, *both),
            [row, column] => (*row, *column),
            _ => {
                return Err(SlideError::Format(format!(
                    "PixelSpacing {text:?}: expected row\\column spacing in mm"
                )))
            }
        };
        if !(row.is_finite() && column.is_finite() && row > 0.0 && column > 0.0) {
            return Err(SlideError::Format(format!(
                "PixelSpacing {text:?}: spacing must be positive"
            )));
        }
        return Ok(Some((column * 1000.0, row * 1000.0)));
    }
    Ok(match (slide.vendor.mpp_x, slide.vendor.mpp_y) {
        (Some(x), Some(y)) if x > 0.0 && y > 0.0 && x.is_finite() && y.is_finite() => Some((x, y)),
        _ => None,
    })
}

fn given<'a>(attributes: &'a [(String, String)], keyword: &str) -> Option<&'a str> {
    attributes
        .iter()
        .find(|(key, _)| key.trim() == keyword)
        .map(|(_, value)| value.as_str())
        .filter(|value| !value.trim().is_empty())
}

/// Converts the slide, writing each instance to `sink`. Levels first (base first), then the
/// extras. Returns what was written.
pub fn convert_slide(
    slide: &Slide,
    options: &SlideConvertOptions<'_>,
    sink: &mut dyn SlideSink,
) -> Result<Vec<ConvertedInstance>, SlideError> {
    let attrs = &options.attributes;
    let new_uid = options.new_uid;
    let study_uid = given(attrs, "StudyInstanceUID")
        .map(str::to_string)
        .unwrap_or_else(new_uid);
    let series_uid = given(attrs, "SeriesInstanceUID")
        .map(str::to_string)
        .unwrap_or_else(new_uid);
    let frame_of_reference_uid = given(attrs, "FrameOfReferenceUID")
        .map(str::to_string)
        .unwrap_or_else(new_uid);
    let container_identifier = given(attrs, "ContainerIdentifier")
        .map(str::to_string)
        .unwrap_or_else(|| {
            series_uid
                .chars()
                .rev()
                .take(16)
                .collect::<String>()
                .chars()
                .rev()
                .collect()
        });
    let base_mpp = base_mpp(slide, attrs)?.ok_or_else(|| {
        SlideError::Unsupported(
            "the file doesn't record its pixel size (microns per pixel), and the VL Whole Slide \
             Microscopy IOD requires Pixel Spacing and the imaged size: give the base level's \
             PixelSpacing in mm (row\\column) as an attribute"
                .into(),
        )
    })?;
    let shared = Shared {
        base_mpp,
        study_uid,
        series_uid,
        frame_of_reference_uid,
        dimension_organization_uid: new_uid(),
        container_identifier,
        specimen_uid: new_uid(),
        content_datetime: slide
            .vendor
            .acquisition_datetime
            .clone()
            .or_else(|| options.now.clone())
            .or_else(system_now),
        attributes: attrs
            .iter()
            .filter(|(key, _)| !is_protected_attribute(key))
            .cloned()
            .collect(),
    };
    let mut written = Vec::new();
    for level_index in 0..slide.levels.len() {
        written.push(write_level(
            slide,
            level_index,
            &shared,
            options,
            sink,
            written.len() + 1,
        )?);
    }
    if options.include_extras {
        for extra_index in 0..slide.extras.len() {
            written.push(write_extra(
                slide,
                extra_index,
                &shared,
                options,
                sink,
                written.len() + 1,
            )?);
        }
    }
    Ok(written)
}

/// The system clock as DICOM DT (UTC), on builds that have one.
fn system_now() -> Option<String> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs() as i64;
        Some(format_utc(seconds))
    }
    #[cfg(target_arch = "wasm32")]
    {
        None
    }
}

/// Unix seconds as `YYYYMMDDHHMMSS` (UTC).
pub fn format_utc(seconds: i64) -> String {
    let days = seconds.div_euclid(86_400);
    let rem = seconds.rem_euclid(86_400);
    // civil from days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}{m:02}{d:02}{:02}{:02}{:02}",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

// ---------------------------------------------------------------------------------------------
// element helpers
// ---------------------------------------------------------------------------------------------

fn put_str(item: &mut InMemDicomObject, tag: Tag, vr: VR, value: &str) {
    item.put(DataElement::new(
        tag,
        vr,
        PrimitiveValue::Strs(vec![value.to_string()].into()),
    ));
}

fn put_strs(item: &mut InMemDicomObject, tag: Tag, vr: VR, values: &[&str]) {
    item.put(DataElement::new(
        tag,
        vr,
        PrimitiveValue::Strs(
            values
                .iter()
                .map(|v| v.to_string())
                .collect::<Vec<_>>()
                .into(),
        ),
    ));
}

fn put_empty(item: &mut InMemDicomObject, tag: Tag, vr: VR) {
    item.put(DataElement::new(tag, vr, PrimitiveValue::Empty));
}

fn put_opt(item: &mut InMemDicomObject, tag: Tag, vr: VR, value: Option<&str>) {
    match value.map(str::trim).filter(|v| !v.is_empty()) {
        Some(value) => put_str(item, tag, vr, value),
        None => put_empty(item, tag, vr),
    }
}

fn put_u16(item: &mut InMemDicomObject, tag: Tag, value: u16) {
    item.put(DataElement::new(
        tag,
        VR::US,
        PrimitiveValue::U16(vec![value].into()),
    ));
}

fn put_u32(item: &mut InMemDicomObject, tag: Tag, value: u32) {
    item.put(DataElement::new(
        tag,
        VR::UL,
        PrimitiveValue::U32(vec![value].into()),
    ));
}

fn put_i32(item: &mut InMemDicomObject, tag: Tag, value: i32) {
    item.put(DataElement::new(
        tag,
        VR::SL,
        PrimitiveValue::I32(vec![value].into()),
    ));
}

fn put_f32(item: &mut InMemDicomObject, tag: Tag, value: f32) {
    item.put(DataElement::new(
        tag,
        VR::FL,
        PrimitiveValue::F32(vec![value].into()),
    ));
}

fn put_ds(item: &mut InMemDicomObject, tag: Tag, values: &[f64]) {
    item.put(DataElement::new(
        tag,
        VR::DS,
        PrimitiveValue::Strs(
            values
                .iter()
                .map(|&v| format_ds(v))
                .collect::<Vec<_>>()
                .into(),
        ),
    ));
}

fn put_seq(item: &mut InMemDicomObject, tag: Tag, items: Vec<InMemDicomObject>) {
    item.put(DataElement::new(
        tag,
        VR::SQ,
        DataSetSequence::new(items, Length::UNDEFINED),
    ));
}

fn code(value: &str, scheme: &str, meaning: &str) -> InMemDicomObject {
    let mut item = InMemDicomObject::new_empty();
    put_str(&mut item, tags::CODE_VALUE, VR::SH, value);
    put_str(&mut item, tags::CODING_SCHEME_DESIGNATOR, VR::SH, scheme);
    put_str(&mut item, tags::CODE_MEANING, VR::LO, meaning);
    item
}

/// An sRGB ICC profile, for colour images whose file has none (builds with the `render`
/// feature, which has the colour management library).
#[cfg(feature = "render")]
fn srgb_icc_profile() -> Option<Vec<u8>> {
    moxcms::ColorProfile::new_srgb().encode().ok()
}

#[cfg(not(feature = "render"))]
fn srgb_icc_profile() -> Option<Vec<u8>> {
    None
}

/// A DS value in at most 16 characters.
pub(crate) fn format_ds(value: f64) -> String {
    if !value.is_finite() {
        return "0".into();
    }
    if value == value.trunc() && value.abs() < 1e15 {
        return format!("{}", value as i64);
    }
    for precision in (1..=15).rev() {
        let text = format!("{value:.precision$}");
        let text = text.trim_end_matches('0').trim_end_matches('.').to_string();
        if text.len() <= 16 {
            return text;
        }
    }
    let text = format!("{value:.6e}");
    text.chars().take(16).collect()
}

/// DICOM DT split into DA and TM.
fn split_datetime(dt: &str) -> (String, String) {
    let digits: String = dt.chars().take_while(|c| c.is_ascii_digit()).collect();
    let date = digits.get(0..8).unwrap_or("").to_string();
    let time = digits.get(8..).unwrap_or("").to_string();
    (date, time)
}

// ---------------------------------------------------------------------------------------------
// instances
// ---------------------------------------------------------------------------------------------

/// Pixel module values of the frames as written.
struct FramePixels {
    transfer_syntax_uid: String,
    samples_per_pixel: u16,
    photometric: String,
    bits_allocated: u16,
    bits_stored: u16,
    lossy_method: Option<&'static str>,
    encapsulated: bool,
}

impl FramePixels {
    fn from_format(format: &SlidePixelFormat) -> Self {
        Self {
            transfer_syntax_uid: format.transfer_syntax_uid.to_string(),
            samples_per_pixel: format.samples_per_pixel,
            photometric: format.photometric_interpretation.to_string(),
            bits_allocated: format.bits_allocated,
            bits_stored: format.bits_stored,
            lossy_method: format.lossy_method,
            encapsulated: format.transfer_syntax_uid != TS_EXPLICIT_VR_LITTLE_ENDIAN,
        }
    }
}

/// Encodes a raw frame to lossless JPEG 2000 / HTJ2K, as `encoding` asks.
fn encode_raw_frame(
    frame: &[u8],
    columns: u32,
    rows: u32,
    pixels: &FramePixels,
    encoding: RawTileEncoding,
) -> Result<Vec<u8>, SlideError> {
    let (rows16, cols16) = (rows as u16, columns as u16);
    match encoding {
        RawTileEncoding::Native => Ok(frame.to_vec()),
        RawTileEncoding::Jpeg2000Lossless => crate::dicom_io::encode_jpeg2000_frame_for_slide(
            frame,
            rows16,
            cols16,
            pixels.samples_per_pixel,
            pixels.bits_allocated,
            pixels.bits_stored,
        )
        .map_err(|error| SlideError::Format(format!("JPEG 2000 encode: {error}"))),
        RawTileEncoding::Htj2kLossless => crate::dicom_io::encode_htj2k_frame_for_slide(
            frame,
            rows16,
            cols16,
            pixels.samples_per_pixel,
            pixels.bits_allocated,
            pixels.bits_stored,
        )
        .map_err(|error| SlideError::Format(format!("HTJ2K encode: {error}"))),
    }
}

/// Applies `encoding` to the pixel description of raw frames; `first` is the first encoded
/// frame (its MCT flag sets the photometric interpretation).
fn encoded_pixels(mut pixels: FramePixels, encoding: RawTileEncoding, first: &[u8]) -> FramePixels {
    if pixels.encapsulated || encoding == RawTileEncoding::Native {
        return pixels;
    }
    pixels.transfer_syntax_uid = match encoding {
        RawTileEncoding::Jpeg2000Lossless => TS_JPEG2000_LOSSLESS,
        _ => TS_HTJ2K_LOSSLESS,
    }
    .to_string();
    pixels.encapsulated = true;
    if pixels.samples_per_pixel == 3 {
        let codestream = super::codec::j2k_codestream(first);
        if dcmnorm_jpeg2000::codestream::uses_mct(codestream) == Some(true) {
            pixels.photometric = "YBR_RCT".into();
        }
    }
    pixels
}

struct Header<'a> {
    kind: &'static str,
    image_type: Vec<String>,
    total_columns: u32,
    total_rows: u32,
    columns: u32,
    rows: u32,
    number_of_frames: usize,
    pixels: &'a FramePixels,
    /// (row, column) spacing in mm.
    spacing_mm: Option<[f64; 2]>,
    /// Frame positions (1-based column, row, optical path index) for TILED_SPARSE.
    sparse_positions: Option<Vec<(u32, u32, usize)>>,
    optical_paths: usize,
    instance_number: usize,
    /// Bytes of the lossy-compressed data as stored in the slide file (for Lossy Image
    /// Compression Ratio); `None` when not known.
    stored_bytes: Option<u64>,
    /// The ICC profile of a colour image (type 1C): the level's or the extra's own; sRGB when
    /// `None`.
    icc_profile: Option<Vec<u8>>,
    /// Zero-filled Extended Offset Table and Lengths of this many frames, for the converter
    /// to fill in.
    extended_offset_table: Option<usize>,
}

fn build_header(
    slide: &Slide,
    shared: &Shared,
    header: &Header<'_>,
    sop_instance_uid: &str,
) -> Result<DefaultDicomObject, SlideError> {
    let meta = FileMetaTableBuilder::new()
        .media_storage_sop_class_uid(VL_WHOLE_SLIDE_MICROSCOPY_IMAGE_STORAGE)
        .media_storage_sop_instance_uid(sop_instance_uid)
        .transfer_syntax(header.pixels.transfer_syntax_uid.as_str())
        .build()
        .map_err(|error| SlideError::Format(format!("file meta: {error}")))?;
    let mut object = DefaultDicomObject::new_empty_with_meta(meta);
    let o: &mut InMemDicomObject = &mut object;
    let vendor = &slide.vendor;
    put_strs(
        o,
        tags::IMAGE_TYPE,
        VR::CS,
        &header
            .image_type
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
    );
    put_str(
        o,
        tags::SOP_CLASS_UID,
        VR::UI,
        VL_WHOLE_SLIDE_MICROSCOPY_IMAGE_STORAGE,
    );
    put_str(o, tags::SOP_INSTANCE_UID, VR::UI, sop_instance_uid);
    let (content_date, content_time) = shared
        .content_datetime
        .as_deref()
        .map(split_datetime)
        .unwrap_or_default();
    put_opt(o, tags::STUDY_DATE, VR::DA, Some(&content_date));
    put_opt(o, tags::STUDY_TIME, VR::TM, Some(&content_time));
    put_opt(o, tags::CONTENT_DATE, VR::DA, Some(&content_date));
    put_opt(o, tags::CONTENT_TIME, VR::TM, Some(&content_time));
    if let Some(dt) = shared.content_datetime.as_deref() {
        put_str(o, tags::ACQUISITION_DATE_TIME, VR::DT, dt);
    } else {
        put_empty(o, tags::ACQUISITION_DATE_TIME, VR::DT);
    }
    put_empty(o, tags::ACCESSION_NUMBER, VR::SH);
    put_str(o, tags::MODALITY, VR::CS, "SM");
    put_opt(
        o,
        tags::MANUFACTURER,
        VR::LO,
        Some(vendor.vendor.as_deref().unwrap_or("UNKNOWN")),
    );
    put_empty(o, tags::REFERRING_PHYSICIAN_NAME, VR::PN);
    put_opt(
        o,
        tags::MANUFACTURER_MODEL_NAME,
        VR::LO,
        Some(vendor.scanner.as_deref().unwrap_or("UNKNOWN")),
    );
    put_empty(o, tags::PATIENT_NAME, VR::PN);
    put_empty(o, tags::PATIENT_ID, VR::LO);
    put_empty(o, tags::PATIENT_BIRTH_DATE, VR::DA);
    put_empty(o, tags::PATIENT_SEX, VR::CS);
    put_opt(
        o,
        tags::DEVICE_SERIAL_NUMBER,
        VR::LO,
        Some(vendor.scanner_serial.as_deref().unwrap_or("UNKNOWN")),
    );
    put_opt(
        o,
        tags::SOFTWARE_VERSIONS,
        VR::LO,
        Some(
            &vendor
                .software
                .clone()
                .map(|s| s.chars().take(64).collect::<String>())
                .unwrap_or_else(|| "UNKNOWN".into()),
        ),
    );
    put_str(o, tags::STUDY_INSTANCE_UID, VR::UI, &shared.study_uid);
    put_str(o, tags::SERIES_INSTANCE_UID, VR::UI, &shared.series_uid);
    put_empty(o, tags::STUDY_ID, VR::SH);
    put_str(o, tags::SERIES_NUMBER, VR::IS, "1");
    put_str(
        o,
        tags::INSTANCE_NUMBER,
        VR::IS,
        &header.instance_number.to_string(),
    );
    put_str(
        o,
        tags::FRAME_OF_REFERENCE_UID,
        VR::UI,
        &shared.frame_of_reference_uid,
    );
    put_str(
        o,
        tags::POSITION_REFERENCE_INDICATOR,
        VR::LO,
        "SLIDE_CORNER",
    );
    // Multi-frame Dimension
    let mut organization = InMemDicomObject::new_empty();
    put_str(
        &mut organization,
        tags::DIMENSION_ORGANIZATION_UID,
        VR::UI,
        &shared.dimension_organization_uid,
    );
    put_seq(o, tags::DIMENSION_ORGANIZATION_SEQUENCE, vec![organization]);
    let mut dimension_items = Vec::new();
    for (pointer, group) in [
        (
            tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
            tags::PLANE_POSITION_SLIDE_SEQUENCE,
        ),
        (
            tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
            tags::PLANE_POSITION_SLIDE_SEQUENCE,
        ),
    ] {
        let mut item = InMemDicomObject::new_empty();
        put_str(
            &mut item,
            tags::DIMENSION_ORGANIZATION_UID,
            VR::UI,
            &shared.dimension_organization_uid,
        );
        item.put(DataElement::new(
            tags::DIMENSION_INDEX_POINTER,
            VR::AT,
            PrimitiveValue::Tags(vec![pointer].into()),
        ));
        item.put(DataElement::new(
            tags::FUNCTIONAL_GROUP_POINTER,
            VR::AT,
            PrimitiveValue::Tags(vec![group].into()),
        ));
        dimension_items.push(item);
    }
    put_seq(o, tags::DIMENSION_INDEX_SEQUENCE, dimension_items);
    // Image Pixel
    let pixels = header.pixels;
    put_u16(o, tags::SAMPLES_PER_PIXEL, pixels.samples_per_pixel);
    put_str(
        o,
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        &pixels.photometric,
    );
    if pixels.samples_per_pixel > 1 {
        put_u16(o, tags::PLANAR_CONFIGURATION, 0);
    }
    put_str(
        o,
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        &header.number_of_frames.to_string(),
    );
    put_u16(o, tags::ROWS, header.rows as u16);
    put_u16(o, tags::COLUMNS, header.columns as u16);
    put_u16(o, tags::BITS_ALLOCATED, pixels.bits_allocated);
    put_u16(o, tags::BITS_STORED, pixels.bits_stored);
    put_u16(o, tags::HIGH_BIT, pixels.bits_stored.saturating_sub(1));
    put_u16(o, tags::PIXEL_REPRESENTATION, 0);
    // Whole Slide Microscopy Image
    let label_like = matches!(header.kind, "LABEL" | "OVERVIEW");
    put_str(
        o,
        tags::BURNED_IN_ANNOTATION,
        VR::CS,
        if label_like { "YES" } else { "NO" },
    );
    put_str(
        o,
        tags::SPECIMEN_LABEL_IN_IMAGE,
        VR::CS,
        if label_like { "YES" } else { "NO" },
    );
    put_str(o, tags::VOLUMETRIC_PROPERTIES, VR::CS, "VOLUME");
    put_str(o, tags::FOCUS_METHOD, VR::CS, "AUTO");
    put_str(o, tags::EXTENDED_DEPTH_OF_FIELD, VR::CS, "NO");
    match pixels.lossy_method {
        Some(method) => {
            put_str(o, tags::LOSSY_IMAGE_COMPRESSION, VR::CS, "01");
            // Type 1C with Lossy Image Compression 01: uncompressed size over the size stored
            let uncompressed = header.number_of_frames as f64
                * f64::from(header.columns)
                * f64::from(header.rows)
                * f64::from(pixels.samples_per_pixel)
                * f64::from(pixels.bits_allocated.div_ceil(8));
            let ratio = match header.stored_bytes {
                Some(stored) if stored > 0 => {
                    (uncompressed / stored as f64 * 100.0).round() / 100.0
                }
                _ => 1.0,
            };
            put_ds(o, tags::LOSSY_IMAGE_COMPRESSION_RATIO, &[ratio.max(1.0)]);
            put_str(o, tags::LOSSY_IMAGE_COMPRESSION_METHOD, VR::CS, method);
        }
        None => put_str(o, tags::LOSSY_IMAGE_COMPRESSION, VR::CS, "00"),
    }
    if pixels.photometric == "MONOCHROME2" {
        // Type 1C for MONOCHROME2 in this module, with these enumerated values
        put_ds(o, tags::RESCALE_INTERCEPT, &[0.0]);
        put_ds(o, tags::RESCALE_SLOPE, &[1.0]);
    }
    if pixels.photometric == "MONOCHROME2" {
        put_str(o, tags::PRESENTATION_LUT_SHAPE, VR::CS, "IDENTITY");
    }
    if let Some([row, column]) = header.spacing_mm {
        put_f32(
            o,
            tags::IMAGED_VOLUME_WIDTH,
            (f64::from(header.total_columns) * column) as f32,
        );
        put_f32(
            o,
            tags::IMAGED_VOLUME_HEIGHT,
            (f64::from(header.total_rows) * row) as f32,
        );
    }
    if header.kind == "VOLUME" {
        // Type 1C for VOLUME images; slide files don't record the depth of the imaged volume
        // (one focal plane), so 0, as other converters write it
        put_f32(o, tags::IMAGED_VOLUME_DEPTH, 0.0);
    }
    put_u32(o, tags::TOTAL_PIXEL_MATRIX_COLUMNS, header.total_columns);
    put_u32(o, tags::TOTAL_PIXEL_MATRIX_ROWS, header.total_rows);
    put_u32(o, tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES, 1);
    let mut origin = InMemDicomObject::new_empty();
    put_ds(
        &mut origin,
        tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
        &[0.0],
    );
    put_ds(
        &mut origin,
        tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
        &[0.0],
    );
    put_seq(o, tags::TOTAL_PIXEL_MATRIX_ORIGIN_SEQUENCE, vec![origin]);
    put_ds(
        o,
        tags::IMAGE_ORIENTATION_SLIDE,
        &[0.0, -1.0, 0.0, -1.0, 0.0, 0.0],
    );
    put_str(
        o,
        tags::DIMENSION_ORGANIZATION_TYPE,
        VR::CS,
        if header.sparse_positions.is_some() {
            "TILED_SPARSE"
        } else {
            "TILED_FULL"
        },
    );
    put_seq(o, tags::ACQUISITION_CONTEXT_SEQUENCE, Vec::new());
    if header.kind == "LABEL" {
        // Slide Label module (label images): type 2, empty as nothing is read off the label
        put_empty(o, tags::LABEL_TEXT, VR::UT);
        put_empty(o, tags::BARCODE_VALUE, VR::LT);
    }
    // Optical Path
    let paths: Vec<&super::SlideOpticalPath> = slide
        .optical_paths
        .iter()
        .take(header.optical_paths.max(1))
        .collect();
    put_u32(o, tags::NUMBER_OF_OPTICAL_PATHS, paths.len() as u32);
    let color = pixels.samples_per_pixel == 3;
    let path_items = paths
        .iter()
        .map(|path| {
            let mut item = InMemDicomObject::new_empty();
            put_str(
                &mut item,
                tags::OPTICAL_PATH_IDENTIFIER,
                VR::SH,
                &path.identifier,
            );
            if let Some(description) = &path.description {
                put_str(
                    &mut item,
                    tags::OPTICAL_PATH_DESCRIPTION,
                    VR::ST,
                    description,
                );
            }
            let illumination = if path.brightfield {
                code("111744", "DCM", "Brightfield illumination")
            } else {
                code("111743", "DCM", "Epifluorescence illumination")
            };
            put_seq(
                &mut item,
                tags::ILLUMINATION_TYPE_CODE_SEQUENCE,
                vec![illumination],
            );
            put_seq(
                &mut item,
                tags::ILLUMINATION_COLOR_CODE_SEQUENCE,
                vec![code("414298005", "SCT", "Full Spectrum")],
            );
            if let Some(power) = vendor.objective_power {
                put_ds(&mut item, tags::OBJECTIVE_LENS_POWER, &[power]);
            }
            if color {
                // Type 1C for colour images: the file's profile, else sRGB (what any viewer
                // assumes for an untagged image)
                if let Some(icc) = header.icc_profile.clone().or_else(srgb_icc_profile) {
                    let mut bytes = icc;
                    if bytes.len() % 2 == 1 {
                        bytes.push(0);
                    }
                    item.put(DataElement::new(
                        tags::ICC_PROFILE,
                        VR::OB,
                        PrimitiveValue::U8(bytes.into()),
                    ));
                }
            }
            item
        })
        .collect();
    put_seq(o, tags::OPTICAL_PATH_SEQUENCE, path_items);
    if let Some(frames) = header.extended_offset_table {
        for tag in [
            tags::EXTENDED_OFFSET_TABLE,
            tags::EXTENDED_OFFSET_TABLE_LENGTHS,
        ] {
            o.put(DataElement::new(
                tag,
                VR::OV,
                PrimitiveValue::U64(vec![0u64; frames].into()),
            ));
        }
    }
    // Specimen
    put_str(
        o,
        tags::CONTAINER_IDENTIFIER,
        VR::LO,
        &shared.container_identifier,
    );
    put_seq(
        o,
        tags::ISSUER_OF_THE_CONTAINER_IDENTIFIER_SEQUENCE,
        Vec::new(),
    );
    put_seq(
        o,
        tags::CONTAINER_TYPE_CODE_SEQUENCE,
        vec![code("433466003", "SCT", "Microscope slide")],
    );
    let mut specimen = InMemDicomObject::new_empty();
    put_str(
        &mut specimen,
        tags::SPECIMEN_IDENTIFIER,
        VR::LO,
        &shared.container_identifier,
    );
    put_str(
        &mut specimen,
        tags::SPECIMEN_UID,
        VR::UI,
        &shared.specimen_uid,
    );
    put_seq(
        &mut specimen,
        tags::ISSUER_OF_THE_SPECIMEN_IDENTIFIER_SEQUENCE,
        Vec::new(),
    );
    put_seq(
        &mut specimen,
        tags::SPECIMEN_PREPARATION_SEQUENCE,
        Vec::new(),
    );
    put_seq(o, tags::SPECIMEN_DESCRIPTION_SEQUENCE, vec![specimen]);
    // Shared functional groups
    let mut shared_group = InMemDicomObject::new_empty();
    if let Some([row, column]) = header.spacing_mm {
        let mut measures = InMemDicomObject::new_empty();
        // Slice Thickness (depth of field, type 1C but for labels and overviews) is not
        // recorded by slide files: 0, as for Imaged Volume Depth
        put_ds(&mut measures, tags::SLICE_THICKNESS, &[0.0]);
        put_ds(&mut measures, tags::PIXEL_SPACING, &[row, column]);
        put_seq(
            &mut shared_group,
            tags::PIXEL_MEASURES_SEQUENCE,
            vec![measures],
        );
    }
    let mut frame_type = InMemDicomObject::new_empty();
    put_strs(
        &mut frame_type,
        tags::FRAME_TYPE,
        VR::CS,
        &header
            .image_type
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
    );
    put_seq(
        &mut shared_group,
        tags::WHOLE_SLIDE_MICROSCOPY_IMAGE_FRAME_TYPE_SEQUENCE,
        vec![frame_type],
    );
    if paths.len() == 1 {
        let mut path = InMemDicomObject::new_empty();
        put_str(
            &mut path,
            tags::OPTICAL_PATH_IDENTIFIER,
            VR::SH,
            &paths[0].identifier,
        );
        put_seq(
            &mut shared_group,
            tags::OPTICAL_PATH_IDENTIFICATION_SEQUENCE,
            vec![path],
        );
    }
    put_seq(
        o,
        tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
        vec![shared_group],
    );
    if let Some(positions) = &header.sparse_positions {
        let spacing = header.spacing_mm;
        let items = positions
            .iter()
            .map(|&(column, row, path)| {
                let mut item = InMemDicomObject::new_empty();
                let mut position = InMemDicomObject::new_empty();
                put_i32(
                    &mut position,
                    tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
                    column as i32,
                );
                put_i32(
                    &mut position,
                    tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
                    row as i32,
                );
                if let Some([row_mm, col_mm]) = spacing {
                    // ImageOrientationSlide 0\-1\0\-1\0\0: columns run along -Y, rows along -X
                    put_ds(
                        &mut position,
                        tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                        &[-(f64::from(row - 1) * row_mm)],
                    );
                    put_ds(
                        &mut position,
                        tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                        &[-(f64::from(column - 1) * col_mm)],
                    );
                    put_ds(
                        &mut position,
                        tags::Z_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                        &[0.0],
                    );
                }
                put_seq(
                    &mut item,
                    tags::PLANE_POSITION_SLIDE_SEQUENCE,
                    vec![position],
                );
                if paths.len() > 1 {
                    let mut path_item = InMemDicomObject::new_empty();
                    put_str(
                        &mut path_item,
                        tags::OPTICAL_PATH_IDENTIFIER,
                        VR::SH,
                        &paths[path.min(paths.len() - 1)].identifier,
                    );
                    put_seq(
                        &mut item,
                        tags::OPTICAL_PATH_IDENTIFICATION_SEQUENCE,
                        vec![path_item],
                    );
                }
                item
            })
            .collect();
        put_seq(o, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE, items);
    }
    // caller attributes last
    if !shared.attributes.is_empty() {
        crate::dicom_io::set_attributes_from_map(&mut object, &shared.attributes)
            .map_err(|error| SlideError::Format(format!("attributes: {error}")))?;
    }
    Ok(object)
}

/// Where the values of a header's Extended Offset Table and Lengths are in the instance's bytes.
#[derive(Clone, Copy, Debug, PartialEq)]
struct EotPositions {
    offsets: u64,
    lengths: u64,
}

/// The value positions of the (7FE0,0001) and (7FE0,0002) elements of `frames` entries in a
/// serialized header (Explicit VR Little Endian: tag, `OV`, 2 reserved bytes, 4-byte length).
fn find_eot(bytes: &[u8], frames: usize) -> Option<EotPositions> {
    let find = |element: u8| -> Option<u64> {
        let mut pattern = vec![0xE0, 0x7F, element, 0x00, b'O', b'V', 0, 0];
        pattern.extend_from_slice(&u32::try_from(frames * 8).ok()?.to_le_bytes());
        let at = bytes
            .windows(pattern.len())
            .rposition(|window| window == pattern.as_slice())?;
        Some((at + pattern.len()) as u64)
    };
    Some(EotPositions {
        offsets: find(0x01)?,
        lengths: find(0x02)?,
    })
}

/// The Extended Offset Table and Lengths of frames of these lengths: each frame is one item
/// (8-byte header, value padded to even length) after the empty Basic Offset Table; offsets
/// count from the first byte of the first frame's item (PS3.5 A.4), lengths are the frames'
/// own (unpadded).
fn eot_values(lengths: &[u64]) -> (Vec<u64>, Vec<u64>) {
    let mut offsets = Vec::with_capacity(lengths.len());
    let mut at = 0u64;
    for &length in lengths {
        offsets.push(at);
        at += 8 + length + length % 2;
    }
    (offsets, lengths.to_vec())
}

fn le_bytes(values: &[u64]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_le_bytes()).collect()
}

/// Writes the header (everything before Pixel Data) and the Pixel Data element header. Returns
/// the bytes written and, when the header has an Extended Offset Table of `eot_frames`
/// entries, where its values are.
fn begin_instance(
    object: &mut DefaultDicomObject,
    pixels: &FramePixels,
    native_length: u64,
    eot_frames: Option<usize>,
    sink: &mut dyn SlideSink,
) -> Result<(u64, Option<EotPositions>), SlideError> {
    let bytes = crate::dicom_io::write_dicom_bytes(object)
        .map_err(|error| SlideError::Format(format!("writing the DICOM header: {error}")))?;
    let eot = match eot_frames {
        Some(frames) => Some(find_eot(&bytes, frames).ok_or_else(|| {
            SlideError::Format("the Extended Offset Table is not where it was written".into())
        })?),
        None => None,
    };
    sink.write(&bytes).map_err(io_error)?;
    let mut element = Vec::with_capacity(12);
    element.extend_from_slice(&[0xE0, 0x7F, 0x10, 0x00]);
    if pixels.encapsulated {
        element.extend_from_slice(b"OB\0\0");
        element.extend_from_slice(&u32::MAX.to_le_bytes());
        // empty Basic Offset Table
        element.extend_from_slice(&[0xFE, 0xFF, 0x00, 0xE0, 0, 0, 0, 0]);
    } else {
        element.extend_from_slice(if pixels.bits_allocated > 8 {
            b"OW\0\0"
        } else {
            b"OB\0\0"
        });
        let length = u32::try_from(native_length + native_length % 2)
            .map_err(|_| SlideError::Unsupported("a level larger than 4 GiB of native pixel data; use --raw-encoding jpeg2000 or htj2k".into()))?;
        element.extend_from_slice(&length.to_le_bytes());
    }
    sink.write(&element).map_err(io_error)?;
    Ok((bytes.len() as u64 + element.len() as u64, eot))
}

/// Whether the VL Whole Slide Microscopy IOD allows this photometric interpretation with this
/// transfer syntax (PS3.3 C.8.12.4.1.5).
///
/// One exception, for levels only (`level`): YBR_FULL JPEG 2000, Aperio 33003 tiles whose chroma
/// is subsampled inside the codestream (what Aperio usually writes). No flag makes them decode to
/// RGB and re-coding them wouldn't be lossless, so they are copied and described as they are
/// (PS3.5 allows YBR_FULL for JPEG 2000), rather than leave those slides unconvertible.
fn wsi_photometric_allowed(pixels: &FramePixels, level: bool) -> bool {
    use super::codec::{TS_JPEG2000, TS_JPEG_BASELINE, TS_JPEG_EXTENDED};
    let ts = pixels.transfer_syntax_uid.as_str();
    match pixels.photometric.as_str() {
        "MONOCHROME2" => pixels.samples_per_pixel == 1,
        "RGB" => pixels.samples_per_pixel == 3,
        "YBR_FULL_422" => ts == TS_JPEG_BASELINE || ts == TS_JPEG_EXTENDED,
        "YBR_ICT" => ts == TS_JPEG2000,
        "YBR_RCT" => ts == TS_JPEG2000_LOSSLESS || ts == TS_HTJ2K_LOSSLESS,
        "YBR_FULL" => level && (ts == TS_JPEG2000 || ts == TS_JPEG2000_LOSSLESS),
        _ => false,
    }
}

/// How a tile is coded, from its own header: what must be the same for every tile of a level.
#[derive(Clone, Debug, PartialEq)]
enum TileCoding {
    Jpeg {
        sof: u8,
        precision: u8,
        width: u32,
        height: u32,
        /// (horizontal, vertical) sampling of each component.
        sampling: Vec<(u8, u8)>,
    },
    Jpeg2000 {
        width: u32,
        height: u32,
        precisions: Vec<u8>,
        signed: Vec<bool>,
    },
    Native {
        bytes: usize,
    },
}

impl TileCoding {
    fn of(data: &[u8], transfer_syntax_uid: &str) -> Option<Self> {
        if transfer_syntax_uid == TS_EXPLICIT_VR_LITTLE_ENDIAN {
            return Some(Self::Native { bytes: data.len() });
        }
        if let Some(info) = super::codec::jpeg_info(data) {
            return Some(Self::Jpeg {
                sof: info.sof,
                precision: info.precision,
                width: u32::from(info.width),
                height: u32::from(info.height),
                sampling: info.components.iter().map(|c| (c.1, c.2)).collect(),
            });
        }
        let siz = dcmnorm_jpeg2000::codestream::read_siz(super::codec::j2k_codestream(data))?;
        Some(Self::Jpeg2000 {
            width: siz.width,
            height: siz.height,
            precisions: siz.precisions,
            signed: siz.signed,
        })
    }

    /// Why a level's first tile doesn't fit the level's frame size and pixel format, if it
    /// doesn't.
    fn misfit(&self, columns: u32, rows: u32, format: &SlidePixelFormat) -> Option<String> {
        let samples = usize::from(format.samples_per_pixel);
        let (width, height, components, precision) = match self {
            Self::Native { bytes } => {
                let expected = columns as usize
                    * rows as usize
                    * samples
                    * usize::from(format.bits_allocated.div_ceil(8));
                return (*bytes != expected)
                    .then(|| format!("{bytes} bytes of samples, not {expected}"));
            }
            Self::Jpeg {
                width,
                height,
                sampling,
                precision,
                ..
            } => (*width, *height, sampling.len(), u16::from(*precision)),
            Self::Jpeg2000 {
                width,
                height,
                precisions,
                ..
            } => (
                *width,
                *height,
                precisions.len(),
                u16::from(precisions.iter().copied().max().unwrap_or(0)),
            ),
        };
        if (width, height) != (columns, rows) {
            Some(format!(
                "{width} x {height}, not the {columns} x {rows} tile size"
            ))
        } else if components != samples {
            Some(format!("{components} components, not {samples}"))
        } else if precision != format.bits_stored {
            Some(format!("{precision}-bit, not {}-bit", format.bits_stored))
        } else {
            None
        }
    }
}

fn write_frame(
    frame: &[u8],
    pixels: &FramePixels,
    sink: &mut dyn SlideSink,
) -> Result<u64, SlideError> {
    if pixels.encapsulated {
        let padded = frame.len() % 2;
        let mut head = Vec::with_capacity(8);
        head.extend_from_slice(&[0xFE, 0xFF, 0x00, 0xE0]);
        head.extend_from_slice(&((frame.len() + padded) as u32).to_le_bytes());
        sink.write(&head).map_err(io_error)?;
        sink.write(frame).map_err(io_error)?;
        if padded == 1 {
            sink.write(&[0]).map_err(io_error)?;
        }
        Ok(8 + frame.len() as u64 + padded as u64)
    } else {
        sink.write(frame).map_err(io_error)?;
        Ok(frame.len() as u64)
    }
}

fn finish_instance(
    pixels: &FramePixels,
    native_length: u64,
    sink: &mut dyn SlideSink,
) -> Result<u64, SlideError> {
    let mut written = 0;
    if pixels.encapsulated {
        sink.write(&[0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0])
            .map_err(io_error)?;
        written += 8;
    } else if native_length % 2 == 1 {
        sink.write(&[0]).map_err(io_error)?;
        written += 1;
    }
    sink.end().map_err(io_error)?;
    Ok(written)
}

fn io_error(error: io::Error) -> SlideError {
    SlideError::Io(format!("writing the output: {error}"))
}

fn write_level(
    slide: &Slide,
    level_index: usize,
    shared: &Shared,
    options: &SlideConvertOptions<'_>,
    sink: &mut dyn SlideSink,
    instance_number: usize,
) -> Result<ConvertedInstance, SlideError> {
    let level = &slide.levels[level_index];
    let paths = level.images.len();
    let (across, down) = (level.tiles_across(), level.tiles_down());
    let (tw, th) = (level.tile_width(), level.tile_height());
    // frames in TILED_FULL order (path, row, column), present tiles only when sparse
    let mut cells = Vec::new();
    for path in 0..paths {
        for row in 0..down {
            for column in 0..across {
                if !level.sparse || slide.has_tile(level_index, column, row, path) {
                    cells.push((path, column, row));
                }
            }
        }
    }
    if cells.is_empty() {
        return Err(SlideError::Format(format!(
            "level {level_index} has no stored tile"
        )));
    }
    let stored = FramePixels::from_format(&level.pixel_format);
    if !wsi_photometric_allowed(&stored, true) {
        return Err(SlideError::Unsupported(format!(
            "level {level_index}: {} tiles in transfer syntax {} have no photometric \
             interpretation the VL Whole Slide Microscopy IOD allows",
            stored.photometric, stored.transfer_syntax_uid
        )));
    }
    let raw_encoding = options.raw_encoding;
    let reencoded = !stored.encapsulated && raw_encoding != RawTileEncoding::Native;
    // every tile must be coded as the first, which must fit the level's frame size and format
    let mut first_coding: Option<TileCoding> = None;
    let mut read = |cell: (usize, u32, u32)| -> Result<Vec<u8>, SlideError> {
        let (path, column, row) = cell;
        let tile = slide.read_tile(level_index, column, row, path)?;
        let coding = TileCoding::of(&tile.data, tile.transfer_syntax_uid).ok_or_else(|| {
            SlideError::Format(format!(
                "level {level_index} tile ({column}, {row}) has no readable codestream header"
            ))
        })?;
        match &first_coding {
            None => {
                if let Some(why) = coding.misfit(tw, th, &level.pixel_format) {
                    return Err(SlideError::Format(format!(
                        "level {level_index} tile ({column}, {row}) is {why}"
                    )));
                }
                first_coding = Some(coding);
            }
            Some(first) if *first != coding => {
                return Err(SlideError::Unsupported(format!(
                    "level {level_index} mixes tile codings (tile ({column}, {row}) is \
                     {coding:?}, the first {first:?}): one DICOM instance can't hold them"
                )));
            }
            Some(_) => {}
        }
        if reencoded {
            encode_raw_frame(&tile.data, tw, th, &stored, raw_encoding)
        } else {
            Ok(tile.data)
        }
    };
    let stored_bytes = cells
        .iter()
        .map(|&(path, column, row)| slide.stored_tile_bytes(level_index, column, row, path))
        .fold(0u64, u64::saturating_add);
    // the Extended Offset Table: patched in after the frames, or from a first read of them
    let frames = cells.len();
    let prepass = stored.encapsulated
        && !sink.can_patch()
        && frames > 1
        && (frames >= EOT_PREPASS_MIN_FRAMES || stored_bytes >= 1 << 32);
    let prepass_lengths: Option<Vec<u64>> = if prepass {
        let mut lengths = Vec::with_capacity(frames);
        for &cell in &cells {
            lengths.push(read(cell)?.len() as u64);
        }
        Some(lengths)
    } else {
        None
    };
    let first = read(cells[0])?;
    let pixels = encoded_pixels(
        FramePixels::from_format(&level.pixel_format),
        raw_encoding,
        &first,
    );
    let patch_eot = pixels.encapsulated && frames > 1 && sink.can_patch();
    let with_eot = patch_eot || prepass_lengths.is_some();
    let base_width = slide.levels[0].width();
    let base_height = slide.levels[0].height();
    let (x, y) = shared.base_mpp;
    let spacing_mm = Some([
        y * f64::from(base_height) / f64::from(level.height()) / 1000.0,
        x * f64::from(base_width) / f64::from(level.width()) / 1000.0,
    ]);
    let header = Header {
        kind: "VOLUME",
        image_type: super::level_image_type(level_index),
        total_columns: level.width(),
        total_rows: level.height(),
        columns: tw,
        rows: th,
        number_of_frames: frames,
        pixels: &pixels,
        spacing_mm,
        sparse_positions: level.sparse.then(|| {
            cells
                .iter()
                .map(|&(path, column, row)| (column * tw + 1, row * th + 1, path))
                .collect()
        }),
        optical_paths: paths,
        instance_number,
        stored_bytes: Some(stored_bytes),
        icc_profile: level.images[0]
            .icc_profile
            .clone()
            .or_else(|| slide.icc_profile.clone()),
        extended_offset_table: with_eot.then_some(frames),
    };
    let sop_instance_uid = (options.new_uid)();
    let info = SlideInstanceInfo {
        sop_instance_uid: sop_instance_uid.clone(),
        kind: "VOLUME",
        level_index: Some(level_index),
        extra_index: None,
        transfer_syntax_uid: pixels.transfer_syntax_uid.clone(),
        number_of_frames: frames,
    };
    let mut object = build_header(slide, shared, &header, &sop_instance_uid)?;
    if let Some(lengths) = &prepass_lengths {
        let (offsets, lengths) = eot_values(lengths);
        object.put(DataElement::new(
            tags::EXTENDED_OFFSET_TABLE,
            VR::OV,
            PrimitiveValue::U64(offsets.into()),
        ));
        object.put(DataElement::new(
            tags::EXTENDED_OFFSET_TABLE_LENGTHS,
            VR::OV,
            PrimitiveValue::U64(lengths.into()),
        ));
    }
    sink.begin(&info).map_err(io_error)?;
    let frame_bytes = u64::from(tw)
        * u64::from(th)
        * u64::from(pixels.samples_per_pixel)
        * u64::from(pixels.bits_allocated / 8);
    let native_length = frame_bytes * frames as u64;
    let (mut written, eot_at) = begin_instance(
        &mut object,
        &pixels,
        native_length,
        patch_eot.then_some(frames),
        sink,
    )?;
    let mut lengths = Vec::with_capacity(if with_eot { frames } else { 0 });
    let mut put = |index: usize, frame: &[u8], sink: &mut dyn SlideSink| {
        if let Some(expected) = prepass_lengths.as_ref().map(|l| l[index]) {
            if expected != frame.len() as u64 {
                return Err(SlideError::Io(format!(
                    "tile {index} of level {level_index} read {} bytes, {expected} the first time",
                    frame.len()
                )));
            }
        }
        if patch_eot {
            lengths.push(frame.len() as u64);
        }
        write_frame(frame, &pixels, sink)
    };
    written += put(0, &first, sink)?;
    drop(first);
    for (index, &cell) in cells.iter().enumerate().skip(1) {
        let frame = read(cell)?;
        written += put(index, &frame, sink)?;
    }
    if let Some(at) = eot_at {
        let (offsets, lengths) = eot_values(&lengths);
        sink.patch(at.offsets, &le_bytes(&offsets))
            .map_err(io_error)?;
        sink.patch(at.lengths, &le_bytes(&lengths))
            .map_err(io_error)?;
    }
    written += finish_instance(&pixels, native_length, sink)?;
    Ok(ConvertedInstance {
        info,
        bytes_written: written,
    })
}

fn write_extra(
    slide: &Slide,
    extra_index: usize,
    shared: &Shared,
    options: &SlideConvertOptions<'_>,
    sink: &mut dyn SlideSink,
    instance_number: usize,
) -> Result<ConvertedInstance, SlideError> {
    let extra = &slide.extras[extra_index];
    let mut image = slide.read_extra(extra_index)?;
    if !wsi_photometric_allowed(&FramePixels::from_format(&image.pixel_format), false) {
        // coded in a way the IOD has no photometric interpretation for (JPEG 2000 YCbCr with no
        // component transformation, lossless JPEG of YCbCr): decoded to native RGB
        image = decode_extra_to_rgb(image)?;
    }
    if image.columns > 65535 || image.rows > 65535 {
        return Err(SlideError::Unsupported(format!(
            "the {} image is {} x {}, larger than one DICOM frame",
            extra.kind.as_str(),
            image.columns,
            image.rows
        )));
    }
    let mut pixels = FramePixels::from_format(&image.pixel_format);
    let frame = if !pixels.encapsulated && options.raw_encoding != RawTileEncoding::Native {
        encode_raw_frame(
            &image.data,
            image.columns,
            image.rows,
            &pixels,
            options.raw_encoding,
        )?
    } else {
        image.data
    };
    pixels = encoded_pixels(pixels, options.raw_encoding, &frame);
    let kind = extra.kind.as_str();
    let thumbnail = extra.kind == WsiExtraKind::Thumbnail;
    let image_type: Vec<String> = if thumbnail {
        ["DERIVED", "PRIMARY", "THUMBNAIL", "RESAMPLED"]
    } else {
        ["ORIGINAL", "PRIMARY", kind, "NONE"]
    }
    .iter()
    .map(|s| s.to_string())
    .collect();
    let spacing_mm = match (thumbnail, slide.levels.first()) {
        (true, Some(base)) => {
            let (x, y) = shared.base_mpp;
            Some([
                y * f64::from(base.height()) / f64::from(image.rows) / 1000.0,
                x * f64::from(base.width()) / f64::from(image.columns) / 1000.0,
            ])
        }
        _ => None,
    };
    let header = Header {
        kind,
        image_type,
        total_columns: image.columns,
        total_rows: image.rows,
        columns: image.columns,
        rows: image.rows,
        number_of_frames: 1,
        pixels: &pixels,
        spacing_mm,
        sparse_positions: None,
        // a label or overview is a brightfield photograph: the base's first path
        optical_paths: if pixels.samples_per_pixel == 3 {
            1
        } else {
            slide.optical_paths.len().min(1)
        },
        instance_number,
        stored_bytes: slide.stored_extra_bytes(extra_index),
        // its own profile; else a thumbnail (a reduced copy of the scan) has the slide's, and a
        // label or overview (a separate photograph, by another camera) none: sRGB
        icc_profile: match &extra.source {
            super::SlideExtraSource::Image(tiff_image) => tiff_image.icc_profile.clone(),
            super::SlideExtraSource::Encoded { .. } => None,
        }
        .or_else(|| thumbnail.then(|| slide.icc_profile.clone()).flatten()),
        extended_offset_table: None,
    };
    let sop_instance_uid = (options.new_uid)();
    let info = SlideInstanceInfo {
        sop_instance_uid: sop_instance_uid.clone(),
        kind,
        level_index: None,
        extra_index: Some(extra_index),
        transfer_syntax_uid: pixels.transfer_syntax_uid.clone(),
        number_of_frames: 1,
    };
    let mut object = build_header(slide, shared, &header, &sop_instance_uid)?;
    sink.begin(&info).map_err(io_error)?;
    let native_length = frame.len() as u64;
    let (mut written, _) = begin_instance(&mut object, &pixels, native_length, None, sink)?;
    written += write_frame(&frame, &pixels, sink)?;
    written += finish_instance(&pixels, native_length, sink)?;
    Ok(ConvertedInstance {
        info,
        bytes_written: written,
    })
}

/// An extra image's frame decoded to 8-bit native RGB (or MONOCHROME2).
fn decode_extra_to_rgb(image: SlideExtraImage) -> Result<SlideExtraImage, SlideError> {
    let ts = image.pixel_format.transfer_syntax_uid;
    let ycbcr = image
        .pixel_format
        .photometric_interpretation
        .starts_with("YBR");
    let (data, samples) = if ts == super::codec::TS_JPEG2000 || ts == TS_JPEG2000_LOSSLESS {
        let (data, samples, _, _) = super::codec::decode_j2k_pixels(&image.data, ycbcr)?;
        (data, samples)
    } else {
        let (data, samples, _, _) = super::codec::decode_jpeg_pixels(&image.data, !ycbcr)?;
        (data, samples)
    };
    Ok(SlideExtraImage {
        data,
        columns: image.columns,
        rows: image.rows,
        pixel_format: SlidePixelFormat {
            transfer_syntax_uid: TS_EXPLICIT_VR_LITTLE_ENDIAN,
            samples_per_pixel: samples,
            photometric_interpretation: if samples == 3 { "RGB" } else { "MONOCHROME2" },
            bits_allocated: 8,
            bits_stored: 8,
            lossy_method: image.pixel_format.lossy_method,
        },
    })
}

/// Writes each instance as a file in a directory: `level-<n>.dcm`, `label.dcm`, `overview.dcm`,
/// `thumbnail.dcm` (numbered when a kind repeats). Files are written under a temporary name and
/// renamed when complete.
#[cfg(not(target_arch = "wasm32"))]
pub struct DirectorySink {
    directory: std::path::PathBuf,
    current: Option<(
        std::io::BufWriter<std::fs::File>,
        std::path::PathBuf,
        std::path::PathBuf,
    )>,
    used: std::collections::HashSet<String>,
    /// The files written, in order.
    pub files: Vec<std::path::PathBuf>,
}

#[cfg(not(target_arch = "wasm32"))]
impl DirectorySink {
    pub fn new(directory: impl Into<std::path::PathBuf>) -> io::Result<Self> {
        let directory = directory.into();
        std::fs::create_dir_all(&directory)?;
        Ok(Self {
            directory,
            current: None,
            used: Default::default(),
            files: Vec::new(),
        })
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl SlideSink for DirectorySink {
    fn begin(&mut self, info: &SlideInstanceInfo) -> io::Result<()> {
        let stem = match info.level_index {
            Some(level) => format!("level-{level}"),
            None => info.kind.to_ascii_lowercase(),
        };
        let mut name = format!("{stem}.dcm");
        let mut n = 2;
        while !self.used.insert(name.clone()) {
            name = format!("{stem}-{n}.dcm");
            n += 1;
        }
        let path = self.directory.join(&name);
        // unique to this sink and created only if absent: two conversions into one directory
        // can't write into each other's file
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let unique = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let temporary = self
            .directory
            .join(format!(".{name}.{}-{unique}.partial", std::process::id()));
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        self.current = Some((std::io::BufWriter::new(file), temporary, path));
        Ok(())
    }

    fn write(&mut self, chunk: &[u8]) -> io::Result<()> {
        use std::io::Write;
        match &mut self.current {
            Some((writer, _, _)) => writer.write_all(chunk),
            None => Err(io::Error::other("write before begin")),
        }
    }

    fn can_patch(&self) -> bool {
        true
    }

    fn patch(&mut self, offset: u64, bytes: &[u8]) -> io::Result<()> {
        use std::io::{Seek, SeekFrom, Write};
        let Some((writer, _, _)) = &mut self.current else {
            return Err(io::Error::other("patch before begin"));
        };
        writer.flush()?;
        let file = writer.get_mut();
        let end = file.stream_position()?;
        if offset.saturating_add(bytes.len() as u64) > end {
            return Err(io::Error::other("patch past what was written"));
        }
        file.seek(SeekFrom::Start(offset))?;
        file.write_all(bytes)?;
        file.seek(SeekFrom::Start(end))?;
        Ok(())
    }

    fn end(&mut self) -> io::Result<()> {
        use std::io::Write;
        let (mut writer, temporary, path) = self
            .current
            .take()
            .ok_or_else(|| io::Error::other("end before begin"))?;
        writer.flush()?;
        drop(writer);
        std::fs::rename(&temporary, &path)?;
        self.files.push(path);
        Ok(())
    }
}

/// Converts a slide file on disk into `directory` (created if needed); `attributes_json` is the
/// caller's attributes ([`attributes_from_json`]). Returns the files written.
#[cfg(not(target_arch = "wasm32"))]
pub fn convert_slide_file(
    path: impl AsRef<std::path::Path>,
    directory: impl AsRef<std::path::Path>,
    attributes_json: Option<&str>,
    raw_encoding: RawTileEncoding,
) -> Result<Vec<(ConvertedInstance, std::path::PathBuf)>, SlideError> {
    let slide = super::open_slide_file(path)?;
    let mut sink = DirectorySink::new(directory.as_ref())
        .map_err(|error| SlideError::Io(error.to_string()))?;
    let new_uid = crate::dicom_io::generate_uid;
    let mut options = SlideConvertOptions::new(&new_uid);
    options.attributes = attributes_from_json(attributes_json.unwrap_or(""))?;
    options.raw_encoding = raw_encoding;
    let written = convert_slide(&slide, &options, &mut sink)?;
    Ok(written.into_iter().zip(sink.files).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_utc_and_ds() {
        assert_eq!(format_utc(0), "19700101000000");
        assert_eq!(format_utc(951_782_400), "20000229000000");
        assert_eq!(format_ds(0.000_249_9), "0.0002499");
        assert!(format_ds(1.0 / 3.0).len() <= 16);
        assert_eq!(format_ds(-1.0), "-1");
    }

    #[test]
    fn parses_attribute_json() {
        let attrs = attributes_from_json(
            r#"{"PatientName":"Doe^J","SeriesNumber":3,"ImageType":["A","B"],"PatientSex":null}"#,
        )
        .unwrap();
        assert!(attrs.contains(&("SeriesNumber".into(), "3".into())));
        assert!(attrs.contains(&("ImageType".into(), "A\\B".into())));
        assert!(attrs.contains(&("PatientSex".into(), "".into())));
        assert!(attributes_from_json("[1]").is_err());
    }
}
