//! Vendor layouts on top of TIFF: which directories are pyramid levels, which are the label,
//! overview and thumbnail, and what the metadata says (resolution, objective, scanner).
//!
//! Each format is a detector over the first directory ([`detect`]) and a builder that turns the
//! [`TiffFile`] into [`Slide`] parts. Formats:
//! - Aperio SVS: ImageDescription starting `Aperio`; tiled directories are levels, the second
//!   directory (stripped) the thumbnail, `label` / `macro` in the description the extras;
//!   `key = value` pairs after `|` are the properties (MPP, AppMag, ...).
//! - OME-TIFF: OME-XML in the first ImageDescription; the main Image's pyramid is its SubIFDs;
//!   RGB is one optical path, single-sample channels (one Z, one T) are one optical path each;
//!   Images named label / macro / thumbnail are extras.
//! - Philips TIFF: DP XML (`DPUfsImport`) in the first ImageDescription; tiled directories are
//!   levels, label and macro come from directories so described or from base64 JPEG in the XML.
//! - Leica SCN: SCN XML collection; the image whose view covers the whole collection is the
//!   overview (macro), the largest other image is the slide (others are left out: one region
//!   per file); each `dimension` is a level, by resolution index, per channel.
//! - Ventana BIF: XMP (`iScan`) in tag 700; `level=N` directories are levels, `Label Image`
//!   (`Label_Image`; a photograph of the whole slide, label included) the overview and
//!   `Thumbnail` the thumbnail. Tiles are placed on the TIFF grid as stored: the
//!   overlap the scanner records between neighbouring tiles (`TileJointInfo`) is not applied,
//!   so seams can be off by the overlap (a few pixels).
//! - Generic tiled TIFF: the largest tiled directory is the base, its SubIFDs (or the other
//!   tiled directories of its aspect ratio) the levels; descriptions naming label / macro /
//!   thumbnail make extras.
//!
//! - Hamamatsu NDPI: the NDPI format tag (65420; the TIFF reader's 64-bit NDPI layout) or a
//!   `.ndpi` name; levels are single JPEG strips cut at their restart markers ([`super::ndpi`]),
//!   the macro image is the overview.

use super::source::SlideSource;
use super::tiff::{Ifd, TiffFile, TiffImage, TAG_NDPI_FORMAT, TAG_XMP};
use super::xml::{self, Element};
use super::{
    pixel_format_of, Slide, SlideError, SlideExtra, SlideExtraSource, SlideFormat, SlideLevel,
    SlideOpticalPath, SlideVendorInfo,
};
use crate::dicom_io::WsiExtraKind;

pub(crate) fn detect(tiff: &TiffFile, name: &str) -> Result<SlideFormat, SlideError> {
    let first = &tiff.ifds[0];
    if tiff.ndpi
        || first.entries.contains_key(&TAG_NDPI_FORMAT)
        || name.to_ascii_lowercase().ends_with(".ndpi")
    {
        return Ok(SlideFormat::HamamatsuNdpi);
    }
    let description = first.description();
    // Trestle (MedScan) tiles overlap their neighbours by the amounts in OverlapsXY: laid on
    // the TIFF's grid, as a generic tiled TIFF would be, the slide would come out larger than
    // it is and repeat a strip of tissue at every tile edge
    if description.contains("OverlapsXY=")
        || first
            .ascii(super::tiff::TAG_SOFTWARE)
            .is_some_and(|software| software.starts_with("MedScan"))
    {
        return Err(SlideError::Unsupported(
            "Trestle TIFF (overlapping tiles) is not supported".into(),
        ));
    }
    let trimmed = description.trim_start();
    if trimmed.starts_with("Aperio") {
        return Ok(SlideFormat::AperioSvs);
    }
    if description.contains("<OME") {
        return Ok(SlideFormat::OmeTiff);
    }
    if trimmed.starts_with('<') && description.contains("DPUfsImport") {
        return Ok(SlideFormat::PhilipsTiff);
    }
    if description.contains("leica-microsystems.com/scn")
        || (trimmed.starts_with('<') && description.contains("<scn"))
    {
        return Ok(SlideFormat::LeicaScn);
    }
    let ventana = tiff.ifds.iter().any(|ifd| {
        ifd.bytes(TAG_XMP)
            .is_some_and(|xmp| String::from_utf8_lossy(xmp).contains("iScan"))
            || ifd.description().starts_with("level=")
    }) || name.to_ascii_lowercase().ends_with(".bif");
    if ventana {
        return Ok(SlideFormat::VentanaBif);
    }
    Ok(SlideFormat::GenericTiff)
}

/// Detection from the head of a file (see [`super::detect_slide_format`]).
pub(crate) fn detect_head(head: &[u8], name: &str) -> Option<SlideFormat> {
    if !super::tiff::is_tiff_magic(head) || is_dicom_head(head) {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    if [".mrxs", ".czi", ".vms", ".vmu"]
        .iter()
        .any(|ext| lower.ends_with(ext))
    {
        return None;
    }
    let source = super::BytesSource::new(head.to_vec());
    if let Ok(tiff) = TiffFile::open(&source) {
        return detect(&tiff, name).ok();
    }
    // The first directory is past the head: the first IFD alone may still be readable.
    if lower.ends_with(".svs") {
        Some(SlideFormat::AperioSvs)
    } else if lower.ends_with(".ndpi") {
        Some(SlideFormat::HamamatsuNdpi)
    } else if lower.ends_with(".scn") {
        Some(SlideFormat::LeicaScn)
    } else if lower.ends_with(".bif") {
        Some(SlideFormat::VentanaBif)
    } else if lower.ends_with(".ome.tif")
        || lower.ends_with(".ome.tiff")
        || lower.ends_with(".ome.btf")
    {
        Some(SlideFormat::OmeTiff)
    } else {
        Some(SlideFormat::GenericTiff)
    }
}

/// Parts a format builder returns.
struct Parts {
    /// Per level, per optical path.
    levels: Vec<Vec<TiffImage>>,
    /// Levels set up by the format itself (NDPI), base first, ahead of `levels`.
    ready_levels: Vec<SlideLevel>,
    extras: Vec<(WsiExtraKind, Option<usize>, ExtraPart)>,
    skipped: Vec<(usize, String)>,
    optical_paths: Vec<SlideOpticalPath>,
    vendor: SlideVendorInfo,
}

enum ExtraPart {
    Image(TiffImage),
    Jpeg(Vec<u8>),
}

impl Parts {
    fn new() -> Self {
        Self {
            levels: Vec::new(),
            ready_levels: Vec::new(),
            extras: Vec::new(),
            skipped: Vec::new(),
            optical_paths: Vec::new(),
            vendor: SlideVendorInfo::default(),
        }
    }
}

/// A DICOM file whose preamble holds a TIFF header (a "dual personality" DICOM-TIFF WSI
/// instance): `DICM` at byte 128. It is read as DICOM, never as a slide file.
pub(crate) fn is_dicom_head(head: &[u8]) -> bool {
    head.get(128..132) == Some(b"DICM")
}

pub(crate) fn open(source: Box<dyn SlideSource>, name: &str) -> Result<Slide, SlideError> {
    if source.size() >= 132
        && is_dicom_head(
            &source
                .read_at(0, 132)
                .map_err(|error| SlideError::Io(error.to_string()))?,
        )
    {
        return Err(SlideError::NotASlide(
            "a DICOM file (its preamble holds a TIFF header): read it as DICOM".into(),
        ));
    }
    let tiff = TiffFile::open(source.as_ref())?;
    let format = detect(&tiff, name)?;
    let mut parts = match format {
        SlideFormat::AperioSvs => aperio(&tiff)?,
        SlideFormat::OmeTiff => ome(&tiff)?,
        SlideFormat::PhilipsTiff => philips(&tiff)?,
        SlideFormat::LeicaScn => leica(&tiff)?,
        SlideFormat::VentanaBif => ventana(&tiff)?,
        SlideFormat::GenericTiff => generic(&tiff)?,
        SlideFormat::HamamatsuNdpi => ndpi(&tiff, source.as_ref()),
    };
    parts.vendor.format = Some(format);
    if parts.levels.is_empty() && parts.ready_levels.is_empty() {
        return Err(SlideError::NotASlide(format!(
            "{name}: no tiled image to use as the slide's base level"
        )));
    }
    if parts.optical_paths.is_empty() {
        parts.optical_paths.push(SlideOpticalPath {
            identifier: "1".into(),
            description: None,
            brightfield: true,
        });
    }
    // levels: pixel format, sparse flag; drop those that can't be read
    let mut levels = std::mem::take(&mut parts.ready_levels);
    for images in std::mem::take(&mut parts.levels) {
        let ifd = images[0].path[0];
        let format = match pixel_format_of(source.as_ref(), &images[0]) {
            Ok(format) => format,
            Err(error) => {
                if levels.is_empty() {
                    return Err(error);
                }
                parts.skipped.push((ifd, error.to_string()));
                continue;
            }
        };
        let consistent = images.iter().all(|image| {
            image.width == images[0].width
                && image.height == images[0].height
                && image.tile_width == images[0].tile_width
                && image.tile_height == images[0].tile_height
                && image.compression == images[0].compression
                && image.samples_per_pixel == images[0].samples_per_pixel
                && image.bits_per_sample == images[0].bits_per_sample
                && image.sample_format == images[0].sample_format
                && image.photometric == images[0].photometric
                && image.planar_separate == images[0].planar_separate
        });
        if !consistent {
            parts.skipped.push((
                ifd,
                "its optical paths differ in size, tiling, compression or sample format".into(),
            ));
            continue;
        }
        if images[0].tile_width > 65535 || images[0].tile_height > 65535 {
            parts
                .skipped
                .push((ifd, "its tiles are larger than a DICOM frame can be".into()));
            continue;
        }
        let sparse = images.iter().any(|image| {
            let per_plane = image.tiles_across() as usize * image.tiles_down() as usize;
            let first = usize::from(image.data_plane()) * per_plane;
            (first..first + per_plane).any(|i| image.tile_missing(i))
        });
        levels.push(SlideLevel {
            images,
            pixel_format: format,
            sparse,
            strip: None,
        });
    }
    if levels.is_empty() {
        return Err(SlideError::NotASlide(format!(
            "{name}: no readable pyramid level"
        )));
    }
    let paths = levels[0].images.len();
    parts.optical_paths.truncate(paths.max(1));
    while parts.optical_paths.len() < paths {
        let n = parts.optical_paths.len() + 1;
        parts.optical_paths.push(SlideOpticalPath {
            identifier: n.to_string(),
            description: None,
            brightfield: false,
        });
    }
    // later levels must have the base's paths
    let mut kept = Vec::with_capacity(levels.len());
    for level in levels {
        if level.images.len() != paths {
            parts.skipped.push((
                level.images[0].path[0],
                "it has a different number of optical paths than the base level".into(),
            ));
        } else {
            kept.push(level);
        }
    }
    let levels = kept;
    let mut extras = Vec::new();
    for (kind, ifd_index, part) in parts.extras {
        let source_part = match part {
            ExtraPart::Image(image) => SlideExtraSource::Image(image),
            ExtraPart::Jpeg(bytes) => match super::codec::jpeg_info(&bytes) {
                Some(info) if !info.components.is_empty() => {
                    let Ok(pixel_format) = super::jpeg_pixel_format(&info, false) else {
                        continue;
                    };
                    SlideExtraSource::Encoded {
                        columns: u32::from(info.width),
                        rows: u32::from(info.height),
                        pixel_format,
                        bytes,
                    }
                }
                _ => continue,
            },
        };
        extras.push(SlideExtra {
            kind,
            ifd_index,
            source: source_part,
        });
    }
    parts.skipped.sort_by_key(|(ifd, _)| *ifd);
    let icc_profile = levels[0].images[0].icc_profile.clone();
    Ok(Slide {
        source,
        name: name.to_string(),
        format,
        little_endian: tiff.little_endian,
        levels,
        extras,
        skipped: parts.skipped,
        optical_paths: parts.optical_paths,
        vendor: parts.vendor,
        icc_profile,
    })
}

fn image_at(tiff: &TiffFile, index: usize) -> Result<TiffImage, SlideError> {
    TiffImage::from_ifd(&tiff.ifds[index], vec![index])
}

fn sub_image(ifd: &Ifd, top: usize, sub: usize) -> Result<TiffImage, SlideError> {
    TiffImage::from_ifd(&ifd.sub_ifds[sub], vec![top, sub])
}

/// Sorts levels largest first and drops repeated sizes.
fn sort_levels(levels: &mut Vec<Vec<TiffImage>>, skipped: &mut Vec<(usize, String)>) {
    levels.sort_by(|a, b| (b[0].width, b[0].height).cmp(&(a[0].width, a[0].height)));
    let mut kept: Vec<Vec<TiffImage>> = Vec::with_capacity(levels.len());
    for level in levels.drain(..) {
        if kept.last().is_some_and(|last| {
            last[0].width == level[0].width && last[0].height == level[0].height
        }) {
            skipped.push((level[0].path[0], "another level has the same size".into()));
        } else {
            kept.push(level);
        }
    }
    *levels = kept;
}

/// The extra an image description or name names: its first word (words split at spaces,
/// `_`, `-`, `.` and `:`, any case) is `label`, `macro`, `overview` or `thumbnail` ("Label",
/// "Label_Image", "macro image", "Thumbnail 1"). Anchored, not a substring: a description
/// that only mentions one of them ("labelled ...", "H&E, see label", a scanner's free text)
/// names no extra.
fn extra_kind_from_text(text: &str) -> Option<WsiExtraKind> {
    let first = text
        .trim()
        .split(|c: char| c.is_whitespace() || matches!(c, '_' | '-' | '.' | ':'))
        .next()?
        .to_ascii_lowercase();
    match first.as_str() {
        "label" => Some(WsiExtraKind::Label),
        "macro" | "overview" => Some(WsiExtraKind::Overview),
        "thumbnail" => Some(WsiExtraKind::Thumbnail),
        _ => None,
    }
}

/// Micrometres per pixel from TIFF X/YResolution (unit inch or cm), when plausible for a slide.
pub(crate) fn tiff_resolution_mpp(ifd: &Ifd) -> Option<(f64, f64)> {
    let unit = ifd.unsigned(super::tiff::TAG_RESOLUTION_UNIT).unwrap_or(2);
    let per_unit_um = match unit {
        2 => 25_400.0,
        3 => 10_000.0,
        _ => return None,
    };
    let x = ifd.float(super::tiff::TAG_X_RESOLUTION)?;
    let y = ifd.float(super::tiff::TAG_Y_RESOLUTION).unwrap_or(x);
    if x <= 0.0 || y <= 0.0 {
        return None;
    }
    let (mx, my) = (per_unit_um / x, per_unit_um / y);
    (mx < 100.0 && my < 100.0).then_some((mx, my))
}

// ------------------------------------------------------------------------------------------
// Hamamatsu NDPI
// ------------------------------------------------------------------------------------------

fn ndpi(tiff: &TiffFile, source: &dyn SlideSource) -> Parts {
    let built = super::ndpi::build(tiff, source);
    let mut parts = Parts::new();
    parts.ready_levels = built.levels;
    parts.extras = built
        .extras
        .into_iter()
        .map(|(kind, index, image)| (kind, Some(index), ExtraPart::Image(image)))
        .collect();
    parts.skipped = built.skipped;
    parts.vendor = built.vendor;
    parts
}

// ------------------------------------------------------------------------------------------
// Aperio SVS
// ------------------------------------------------------------------------------------------

/// The `key = value` pairs of an Aperio description.
pub(crate) fn aperio_properties(description: &str) -> Vec<(String, String)> {
    let mut parts = description.split('|');
    let mut properties = Vec::new();
    if let Some(head) = parts.next() {
        let first_line = head.lines().next().unwrap_or("").trim();
        if !first_line.is_empty() {
            properties.push(("Description".to_string(), first_line.to_string()));
        }
    }
    for part in parts {
        if let Some((key, value)) = part.split_once('=') {
            properties.push((key.trim().to_string(), value.trim().to_string()));
        }
    }
    properties
}

fn aperio(tiff: &TiffFile) -> Result<Parts, SlideError> {
    let mut parts = Parts::new();
    let properties = aperio_properties(&tiff.ifds[0].description());
    let get = |key: &str| {
        properties
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.clone())
    };
    let mpp = get("MPP")
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| *v > 0.0);
    parts.vendor.vendor = Some("Aperio".into());
    parts.vendor.scanner = get("ScanScope ID");
    parts.vendor.mpp_x = mpp;
    parts.vendor.mpp_y = mpp;
    parts.vendor.objective_power = get("AppMag").and_then(|v| v.parse().ok());
    parts.vendor.acquisition_datetime =
        aperio_datetime(get("Date").as_deref(), get("Time").as_deref());
    parts.vendor.software = properties
        .first()
        .filter(|(k, _)| k == "Description")
        .map(|(_, v)| v.clone());
    parts.vendor.properties = properties;
    for (index, ifd) in tiff.ifds.iter().enumerate() {
        let image = match image_at(tiff, index) {
            Ok(image) => image,
            Err(error) => {
                parts.skipped.push((index, error.to_string()));
                continue;
            }
        };
        let description = ifd.description();
        if index > 0 && !image.tiled {
            let kind =
                aperio_extra_kind(&description).or((index == 1).then_some(WsiExtraKind::Thumbnail));
            match kind {
                Some(kind) => parts
                    .extras
                    .push((kind, Some(index), ExtraPart::Image(image))),
                None => parts.skipped.push((
                    index,
                    "a stripped image that is not the label, macro or thumbnail".into(),
                )),
            }
            continue;
        }
        if let Some(kind) = aperio_extra_kind(&description).filter(|_| index > 0) {
            parts
                .extras
                .push((kind, Some(index), ExtraPart::Image(image)));
            continue;
        }
        if image.tiled {
            parts.levels.push(vec![image]);
        } else {
            parts
                .skipped
                .push((index, "the base image is not tiled".into()));
        }
    }
    sort_levels(&mut parts.levels, &mut parts.skipped);
    Ok(parts)
}

/// An Aperio extra names itself at the start of a line after the first (`label 415x422`,
/// `macro 1280x431`); the property pairs (a file name, say) are not looked at.
fn aperio_extra_kind(description: &str) -> Option<WsiExtraKind> {
    let head = description.split('|').next().unwrap_or("");
    head.lines().skip(1).find_map(|line| {
        let word = line.split_whitespace().next()?.to_ascii_lowercase();
        match word.as_str() {
            "label" => Some(WsiExtraKind::Label),
            "macro" => Some(WsiExtraKind::Overview),
            "thumbnail" => Some(WsiExtraKind::Thumbnail),
            _ => None,
        }
    })
}

/// Aperio's `Date = MM/DD/YY` and `Time = HH:MM:SS` as DICOM DT.
fn aperio_datetime(date: Option<&str>, time: Option<&str>) -> Option<String> {
    let date = date?;
    let mut fields = date.split('/');
    let (month, day, year) = (
        fields.next()?.trim(),
        fields.next()?.trim(),
        fields.next()?.trim(),
    );
    let year: u32 = year.parse().ok()?;
    let year = if year < 100 { 2000 + year } else { year };
    let (month, day): (u32, u32) = (month.parse().ok()?, day.parse().ok()?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut out = format!("{year:04}{month:02}{day:02}");
    if let Some(time) = time {
        let digits: String = time
            .trim()
            .split(':')
            .map(|f| format!("{:0>2}", f.trim()))
            .collect();
        if digits.len() == 6 && digits.chars().all(|c| c.is_ascii_digit()) {
            out.push_str(&digits);
        }
    }
    Some(out)
}

// ------------------------------------------------------------------------------------------
// Generic tiled TIFF
// ------------------------------------------------------------------------------------------

fn generic(tiff: &TiffFile) -> Result<Parts, SlideError> {
    let mut parts = Parts::new();
    let mut tiled = Vec::new();
    for (index, ifd) in tiff.ifds.iter().enumerate() {
        let image = match image_at(tiff, index) {
            Ok(image) => image,
            Err(error) => {
                parts.skipped.push((index, error.to_string()));
                continue;
            }
        };
        if let Some(kind) = extra_kind_from_text(&ifd.description()) {
            parts
                .extras
                .push((kind, Some(index), ExtraPart::Image(image)));
        } else if image.tiled {
            tiled.push((index, image));
        } else {
            parts.skipped.push((index, "not tiled".into()));
        }
    }
    let Some(base_pos) = tiled
        .iter()
        .enumerate()
        .max_by_key(|(_, (_, image))| {
            (
                u64::from(image.width) * u64::from(image.height),
                std::cmp::Reverse(image.path[0]),
            )
        })
        .map(|(pos, _)| pos)
    else {
        return Ok(parts);
    };
    let (base_index, base) = tiled.remove(base_pos);
    let aspect = f64::from(base.width) / f64::from(base.height);
    let ifd = &tiff.ifds[base_index];
    let mut levels = vec![vec![base.clone()]];
    for sub in 0..ifd.sub_ifds.len() {
        match sub_image(ifd, base_index, sub) {
            Ok(image) if image.tiled => levels.push(vec![image]),
            Ok(_) => parts
                .skipped
                .push((base_index, format!("SubIFD {sub} is not tiled"))),
            Err(error) => parts.skipped.push((base_index, error.to_string())),
        }
    }
    for (index, image) in tiled {
        let ratio = f64::from(image.width) / f64::from(image.height);
        if (ratio / aspect - 1.0).abs() < 0.05 && image.width < base.width {
            levels.push(vec![image]);
        } else {
            parts.skipped.push((
                index,
                "a tiled image that isn't a reduced copy of the base".into(),
            ));
        }
    }
    parts.levels = levels;
    sort_levels(&mut parts.levels, &mut parts.skipped);
    if let Some((x, y)) = tiff_resolution_mpp(ifd) {
        parts.vendor.mpp_x = Some(x);
        parts.vendor.mpp_y = Some(y);
    }
    use super::tiff::{TAG_DATE_TIME, TAG_MAKE, TAG_MODEL, TAG_SOFTWARE};
    parts.vendor.vendor = ifd.ascii(TAG_MAKE).filter(|s| !s.trim().is_empty());
    parts.vendor.scanner = ifd.ascii(TAG_MODEL).filter(|s| !s.trim().is_empty());
    parts.vendor.software = ifd.ascii(TAG_SOFTWARE).filter(|s| !s.trim().is_empty());
    parts.vendor.acquisition_datetime = ifd.ascii(TAG_DATE_TIME).and_then(|s| tiff_datetime(&s));
    let description = ifd.description();
    if !description.trim().is_empty() {
        parts
            .vendor
            .properties
            .push(("ImageDescription".into(), description));
    }
    Ok(parts)
}

/// TIFF DateTime `YYYY:MM:DD HH:MM:SS` as DICOM DT.
fn tiff_datetime(text: &str) -> Option<String> {
    let digits: String = text.chars().filter(char::is_ascii_digit).collect();
    (digits.len() == 14).then_some(digits)
}

/// ISO 8601 (`2020-01-02T03:04:05...`) as DICOM DT (seconds precision).
fn iso_datetime(text: &str) -> Option<String> {
    let digits: String = text
        .trim()
        .chars()
        .take(19)
        .filter(char::is_ascii_digit)
        .collect();
    match digits.len() {
        14 | 8 => Some(digits),
        _ => None,
    }
}

// ------------------------------------------------------------------------------------------
// OME-TIFF
// ------------------------------------------------------------------------------------------

fn ome(tiff: &TiffFile) -> Result<Parts, SlideError> {
    let mut parts = Parts::new();
    let description = tiff.ifds[0].description();
    let root =
        xml::parse(&description).ok_or_else(|| SlideError::Format("unreadable OME-XML".into()))?;
    let ome = root
        .find("OME")
        .ok_or_else(|| SlideError::Format("OME-XML has no OME element".into()))?;
    // instrument
    if let Some(objective) = ome.descendants_named("Objective").first() {
        parts.vendor.objective_power = objective.attr_f64("NominalMagnification");
    }
    if let Some(microscope) = ome.descendants_named("Microscope").first() {
        parts.vendor.vendor = microscope.attr("Manufacturer").map(str::to_string);
        parts.vendor.scanner = microscope.attr("Model").map(str::to_string);
        parts.vendor.scanner_serial = microscope.attr("SerialNumber").map(str::to_string);
    }
    parts.vendor.software = ome.attr("Creator").map(str::to_string);
    let mut next_ifd = 0usize;
    let mut main_done = false;
    for image in ome.children_named("Image") {
        let Some(pixels) = image.child("Pixels") else {
            continue;
        };
        // counts and IFD numbers come from the XML: saturate rather than wrap or panic
        let size = |name: &str| {
            usize::try_from(pixels.attr_u64(name).unwrap_or(1).max(1)).unwrap_or(usize::MAX)
        };
        let (size_z, size_t) = (size("SizeZ"), size("SizeT"));
        let channels: Vec<&Element> = pixels.children_named("Channel").collect();
        let channel_planes = if channels.is_empty() {
            size("SizeC")
        } else {
            channels.len()
        };
        let tiff_data: Vec<&Element> = pixels.children_named("TiffData").collect();
        let first_ifd = tiff_data
            .iter()
            .filter_map(|data| data.attr_u64("IFD"))
            .min()
            .map(|ifd| usize::try_from(ifd).unwrap_or(usize::MAX))
            .unwrap_or(next_ifd);
        let planes = if tiff_data.iter().any(|d| d.attr("PlaneCount").is_some()) {
            let count = tiff_data
                .iter()
                .filter_map(|d| d.attr_u64("PlaneCount"))
                .fold(0u64, u64::saturating_add);
            usize::try_from(count).unwrap_or(usize::MAX)
        } else {
            channel_planes.saturating_mul(size_z).saturating_mul(size_t)
        };
        next_ifd = first_ifd.saturating_add(planes.max(1));
        let name = image.attr("Name").unwrap_or("");
        let id = image.attr("ID").unwrap_or("");
        if first_ifd >= tiff.ifds.len() {
            continue;
        }
        if let Some(kind) = extra_kind_from_text(name) {
            match image_at(tiff, first_ifd) {
                Ok(tiff_image) => {
                    parts
                        .extras
                        .push((kind, Some(first_ifd), ExtraPart::Image(tiff_image)))
                }
                Err(error) => parts.skipped.push((first_ifd, error.to_string())),
            }
            continue;
        }
        if main_done {
            parts.skipped.push((
                first_ifd,
                format!("OME Image {id} ({name}) is not the first image; one image per slide"),
            ));
            continue;
        }
        main_done = true;
        let base = image_at(tiff, first_ifd)?;
        // Channels stored as the samples of one MINISBLACK directory (SamplesPerPixel = SizeC,
        // contiguous or planar; one Channel element per sample, or one for all of them with
        // SamplesPerPixel = SizeC, as tifffile writes): one optical path per sample, each read as
        // MONOCHROME2.
        let samples = usize::from(base.samples_per_pixel);
        let sample_channels = base.photometric <= 1
            && samples > 1
            && (size("SizeC") == samples || channel_planes == samples);
        let path_ifds: Vec<usize> = if sample_channels {
            if size_z > 1 || size_t > 1 {
                parts.skipped.push((
                    first_ifd,
                    "several focal planes or time points: only the first plane is read".into(),
                ));
            }
            vec![first_ifd; usize::from(base.samples_per_pixel)]
        } else if base.samples_per_pixel >= 3 || channel_planes <= 1 {
            vec![first_ifd]
        } else if size_z == 1 && size_t == 1 {
            (first_ifd
                ..first_ifd
                    .saturating_add(channel_planes)
                    .min(tiff.ifds.len()))
                .collect()
        } else {
            parts.skipped.push((
                first_ifd,
                "several focal planes or time points: only the first plane is read".into(),
            ));
            vec![first_ifd]
        };
        // per path: base + SubIFDs
        let mut per_path: Vec<Vec<TiffImage>> = Vec::new();
        for (path, &ifd_index) in path_ifds.iter().enumerate() {
            let ifd = &tiff.ifds[ifd_index];
            let mut images = vec![image_at(tiff, ifd_index)?];
            for sub in 0..ifd.sub_ifds.len() {
                images.push(sub_image(ifd, ifd_index, sub)?);
            }
            if sample_channels {
                for image in &mut images {
                    image.channel = Some(path as u16);
                }
            }
            images.sort_by_key(|image| std::cmp::Reverse((image.width, image.height)));
            per_path.push(images);
        }
        let count = per_path.iter().map(Vec::len).min().unwrap_or(0);
        for level in 0..count {
            let images: Vec<TiffImage> = per_path
                .iter()
                .map(|images| images[level].clone())
                .collect();
            if images[0].tiled {
                parts.levels.push(images);
            } else if level == 0 {
                return Err(SlideError::NotASlide("the OME image is not tiled".into()));
            }
        }
        // physical size
        let unit_factor = |unit: Option<&str>| match unit.unwrap_or("µm") {
            "nm" => 0.001,
            "mm" => 1000.0,
            "cm" => 10_000.0,
            "m" => 1_000_000.0,
            _ => 1.0,
        };
        parts.vendor.mpp_x = pixels
            .attr_f64("PhysicalSizeX")
            .map(|v| v * unit_factor(pixels.attr("PhysicalSizeXUnit")));
        parts.vendor.mpp_y = pixels
            .attr_f64("PhysicalSizeY")
            .map(|v| v * unit_factor(pixels.attr("PhysicalSizeYUnit")))
            .or(parts.vendor.mpp_x);
        parts.vendor.acquisition_datetime = image
            .child("AcquisitionDate")
            .and_then(|d| iso_datetime(d.trimmed_text()));
        let rgb = base.samples_per_pixel >= 3 && !sample_channels;
        for (index, _) in path_ifds.iter().enumerate() {
            let channel = channels.get(index);
            let identifier = channel
                .and_then(|c| c.attr("ID"))
                .map(str::to_string)
                .unwrap_or_else(|| (index + 1).to_string());
            let fluorescence = channel
                .and_then(|c| c.attr("IlluminationType"))
                .is_some_and(|t| t.eq_ignore_ascii_case("Epifluorescence"))
                || (!rgb && path_ifds.len() > 1);
            parts.optical_paths.push(SlideOpticalPath {
                identifier: truncate(&identifier, 16),
                description: channel.and_then(|c| c.attr("Name")).map(str::to_string),
                brightfield: !fluorescence,
            });
        }
        parts
            .vendor
            .properties
            .push(("ImageName".into(), name.to_string()));
        if let Some(kind) = pixels.attr("Type") {
            parts
                .vendor
                .properties
                .push(("PixelType".into(), kind.to_string()));
        }
        if let Some(order) = pixels.attr("DimensionOrder") {
            parts
                .vendor
                .properties
                .push(("DimensionOrder".into(), order.to_string()));
        }
    }
    if !main_done {
        return Err(SlideError::NotASlide(
            "the OME-XML names no main image".into(),
        ));
    }
    sort_levels(&mut parts.levels, &mut parts.skipped);
    Ok(parts)
}

fn truncate(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

// ------------------------------------------------------------------------------------------
// Philips TIFF
// ------------------------------------------------------------------------------------------

/// A Philips `<Attribute Name="...">` value: quotes around each value removed.
fn philips_value(element: &Element) -> String {
    element.trimmed_text().trim_matches('"').to_string()
}

fn philips(tiff: &TiffFile) -> Result<Parts, SlideError> {
    let mut parts = Parts::new();
    let description = tiff.ifds[0].description();
    let root = xml::parse(&description)
        .ok_or_else(|| SlideError::Format("unreadable Philips XML".into()))?;
    parts.vendor.vendor = Some("Philips".into());
    // top-level attributes (outside the scanned images)
    let top = root
        .find("DataObject")
        .ok_or_else(|| SlideError::Format("Philips XML has no DataObject".into()))?;
    for attribute in top.children_named("Attribute") {
        let name = attribute.attr("Name").unwrap_or("");
        if name == "PIM_DP_SCANNED_IMAGES"
            || attribute.children.iter().any(|c| c.local_name() == "Array")
        {
            continue;
        }
        let value = philips_value(attribute);
        match name {
            "DICOM_MANUFACTURER" => parts.vendor.vendor = Some(value.clone()),
            "DICOM_MANUFACTURERS_MODEL_NAME" => parts.vendor.scanner = Some(value.clone()),
            "DICOM_DEVICE_SERIAL_NUMBER" => parts.vendor.scanner_serial = Some(value.clone()),
            "DICOM_SOFTWARE_VERSIONS" => parts.vendor.software = Some(value.replace("\" \"", "\\")),
            "DICOM_ACQUISITION_DATETIME" => {
                parts.vendor.acquisition_datetime = Some(
                    value
                        .chars()
                        .filter(char::is_ascii_digit)
                        .take(14)
                        .collect(),
                )
            }
            _ => {}
        }
        if !name.is_empty() {
            parts.vendor.properties.push((name.to_string(), value));
        }
    }
    let mut xml_extras = Vec::new();
    for scanned in root.descendants_named("DataObject") {
        if scanned.attr("ObjectType") != Some("DPScannedImage") {
            continue;
        }
        let attribute = |name: &str| {
            scanned
                .children_named("Attribute")
                .find(|a| a.attr("Name") == Some(name))
        };
        let kind = attribute("PIM_DP_IMAGE_TYPE")
            .map(philips_value)
            .unwrap_or_default();
        match kind.as_str() {
            "WSI" => {
                if let Some(spacing) = scanned
                    .descendants_named("Attribute")
                    .into_iter()
                    .find(|a| a.attr("Name") == Some("DICOM_PIXEL_SPACING"))
                {
                    let values: Vec<f64> = spacing
                        .trimmed_text()
                        .split(|c: char| c == '"' || c.is_whitespace())
                        .filter_map(|v| v.parse().ok())
                        .collect();
                    if let (Some(&row), Some(&col)) =
                        (values.first(), values.get(1).or(values.first()))
                    {
                        // mm -> µm
                        parts.vendor.mpp_y = Some(row * 1000.0);
                        parts.vendor.mpp_x = Some(col * 1000.0);
                    }
                }
                if let Some(power) = scanned
                    .descendants_named("Attribute")
                    .into_iter()
                    .find(|a| {
                        a.attr("Name") == Some("DICOM_OBJECTIVE_LENS_POWER")
                            || a.attr("Name") == Some("PIM_DP_OBJECTIVE_POWER")
                    })
                {
                    parts.vendor.objective_power = philips_value(power).parse().ok();
                }
            }
            "LABELIMAGE" | "MACROIMAGE" => {
                let kind = if kind == "LABELIMAGE" {
                    WsiExtraKind::Label
                } else {
                    WsiExtraKind::Overview
                };
                if let Some(data) = attribute("PIM_DP_IMAGE_DATA") {
                    use base64::Engine;
                    let text: String = data.text.chars().filter(|c| !c.is_whitespace()).collect();
                    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(text) {
                        xml_extras.push((kind, bytes));
                    }
                }
            }
            _ => {}
        }
    }
    let mut ifd_extra_kinds = Vec::new();
    for (index, ifd) in tiff.ifds.iter().enumerate() {
        let image = match image_at(tiff, index) {
            Ok(image) => image,
            Err(error) => {
                parts.skipped.push((index, error.to_string()));
                continue;
            }
        };
        let description = ifd.description();
        if index > 0 {
            if let Some(kind) = extra_kind_from_text(&description) {
                ifd_extra_kinds.push(kind.clone());
                parts
                    .extras
                    .push((kind, Some(index), ExtraPart::Image(image)));
                continue;
            }
        }
        if image.tiled {
            parts.levels.push(vec![image]);
        } else {
            parts.skipped.push((index, "not tiled".into()));
        }
    }
    for (kind, bytes) in xml_extras {
        if !ifd_extra_kinds.contains(&kind) {
            parts.extras.push((kind, None, ExtraPart::Jpeg(bytes)));
        }
    }
    sort_levels(&mut parts.levels, &mut parts.skipped);
    Ok(parts)
}

// ------------------------------------------------------------------------------------------
// Leica SCN
// ------------------------------------------------------------------------------------------

fn leica(tiff: &TiffFile) -> Result<Parts, SlideError> {
    let mut parts = Parts::new();
    let description = tiff.ifds[0].description();
    let root =
        xml::parse(&description).ok_or_else(|| SlideError::Format("unreadable SCN XML".into()))?;
    let collection = root
        .find("collection")
        .ok_or_else(|| SlideError::Format("SCN XML has no collection".into()))?;
    parts.vendor.vendor = Some("Leica".into());
    let (cx, cy) = (
        collection.attr_u64("sizeX").unwrap_or(0),
        collection.attr_u64("sizeY").unwrap_or(0),
    );
    if let Some(barcode) = collection.child("barcode") {
        parts
            .vendor
            .properties
            .push(("barcode".into(), barcode.trimmed_text().to_string()));
    }
    struct LeicaImage<'a> {
        element: &'a Element,
        macro_image: bool,
        pixels: u64,
    }
    let images: Vec<LeicaImage<'_>> = collection
        .children_named("image")
        .map(|element| {
            let view = element.child("view");
            let macro_image = view.is_some_and(|v| {
                v.attr_u64("sizeX") == Some(cx) && v.attr_u64("sizeY") == Some(cy)
            });
            let pixels = element
                .child("pixels")
                .map(|p| {
                    p.attr_u64("sizeX")
                        .unwrap_or(0)
                        .saturating_mul(p.attr_u64("sizeY").unwrap_or(0))
                })
                .unwrap_or(0);
            LeicaImage {
                element,
                macro_image,
                pixels,
            }
        })
        .collect();
    let dimensions = |element: &Element| -> Vec<(u64, u64, u64, u64, usize)> {
        // (channel, z, r, sizeX, ifd)
        element
            .child("pixels")
            .map(|p| {
                p.children_named("dimension")
                    .filter_map(|d| {
                        Some((
                            d.attr_u64("c").unwrap_or(0),
                            d.attr_u64("z").unwrap_or(0),
                            d.attr_u64("r").unwrap_or(0),
                            d.attr_u64("sizeX").unwrap_or(0),
                            usize::try_from(d.attr_u64("ifd")?).ok()?,
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    // overview
    for image in images.iter().filter(|i| i.macro_image) {
        if let Some(&(_, _, _, _, ifd)) = dimensions(image.element)
            .iter()
            .filter(|d| d.0 == 0 && d.1 == 0)
            .min_by_key(|d| d.2)
        {
            if ifd < tiff.ifds.len() {
                match image_at(tiff, ifd) {
                    Ok(tiff_image) => parts.extras.push((
                        WsiExtraKind::Overview,
                        Some(ifd),
                        ExtraPart::Image(tiff_image),
                    )),
                    Err(error) => parts.skipped.push((ifd, error.to_string())),
                }
            }
        }
    }
    let main = images
        .iter()
        .filter(|i| !i.macro_image)
        .max_by_key(|i| i.pixels)
        .ok_or_else(|| SlideError::NotASlide("the SCN collection has no main image".into()))?;
    for other in images
        .iter()
        .filter(|i| !i.macro_image && !std::ptr::eq(i.element, main.element))
    {
        if let Some(&(_, _, _, _, ifd)) = dimensions(other.element).first() {
            parts.skipped.push((
                ifd,
                "another scanned region of the slide; one region per slide is read".into(),
            ));
        }
    }
    let element = main.element;
    let dims = dimensions(element);
    let mut channels: Vec<u64> = dims.iter().map(|d| d.0).collect();
    channels.sort_unstable();
    channels.dedup();
    let mut resolutions: Vec<u64> = dims.iter().filter(|d| d.1 == 0).map(|d| d.2).collect();
    resolutions.sort_unstable();
    resolutions.dedup();
    for r in resolutions {
        let mut images = Vec::new();
        for &c in &channels {
            if let Some(&(_, _, _, _, ifd)) = dims.iter().find(|d| d.0 == c && d.1 == 0 && d.2 == r)
            {
                if ifd < tiff.ifds.len() {
                    images.push(image_at(tiff, ifd)?);
                }
            }
        }
        if images.len() == channels.len() && images[0].tiled {
            parts.levels.push(images);
        }
    }
    // resolution: view size (nm) / pixels
    if let (Some(view), Some(base)) = (
        element.child("view"),
        dims.iter()
            .filter(|d| d.1 == 0 && d.0 == 0)
            .min_by_key(|d| d.2),
    ) {
        if let (Some(view_x), Some(view_y), Some(base_image)) = (
            view.attr_f64("sizeX"),
            view.attr_f64("sizeY"),
            tiff.ifds.get(base.4),
        ) {
            let px = base_image
                .unsigned(super::tiff::TAG_IMAGE_WIDTH)
                .unwrap_or(0) as f64;
            let py = base_image
                .unsigned(super::tiff::TAG_IMAGE_LENGTH)
                .unwrap_or(0) as f64;
            if px > 0.0 && py > 0.0 {
                parts.vendor.mpp_x = Some(view_x / px / 1000.0);
                parts.vendor.mpp_y = Some(view_y / py / 1000.0);
            }
        }
    }
    if let Some(device) = element.child("device") {
        parts.vendor.scanner = device.attr("model").map(str::to_string);
        parts.vendor.software = device.attr("version").map(str::to_string);
    }
    if let Some(objective) = element.find("objective") {
        parts.vendor.objective_power = objective.trimmed_text().parse().ok();
    }
    parts.vendor.acquisition_datetime = element
        .child("creationDate")
        .and_then(|d| iso_datetime(d.trimmed_text()));
    let fluorescence = element
        .find("illuminationSource")
        .is_some_and(|s| s.trimmed_text().eq_ignore_ascii_case("fluorescence"));
    let channel_names: Vec<String> = element
        .descendants_named("channel")
        .iter()
        .filter_map(|c| c.attr("name").map(str::to_string))
        .collect();
    for (index, _) in channels.iter().enumerate() {
        parts.optical_paths.push(SlideOpticalPath {
            identifier: (index + 1).to_string(),
            description: channel_names.get(index).cloned(),
            brightfield: !fluorescence,
        });
    }
    if let Some(name) = element.attr("name") {
        parts
            .vendor
            .properties
            .push(("imageName".into(), name.to_string()));
    }
    Ok(parts)
}

// ------------------------------------------------------------------------------------------
// Ventana BIF
// ------------------------------------------------------------------------------------------

fn ventana(tiff: &TiffFile) -> Result<Parts, SlideError> {
    let mut parts = Parts::new();
    parts.vendor.vendor = Some("Ventana".into());
    for (index, ifd) in tiff.ifds.iter().enumerate() {
        let description = ifd.description();
        if let Some(xmp) = ifd.bytes(TAG_XMP) {
            let text = String::from_utf8_lossy(xmp);
            if let Some(root) = xml::parse(&text) {
                if let Some(iscan) = root.find("iScan") {
                    for (key, value) in &iscan.attributes {
                        parts.vendor.properties.push((key.clone(), value.clone()));
                    }
                    if parts.vendor.objective_power.is_none() {
                        parts.vendor.objective_power = iscan.attr_f64("Magnification");
                    }
                    if parts.vendor.mpp_x.is_none() {
                        parts.vendor.mpp_x = iscan.attr_f64("ScanRes").filter(|v| *v > 0.0);
                        parts.vendor.mpp_y = parts.vendor.mpp_x;
                    }
                    if parts.vendor.scanner.is_none() {
                        parts.vendor.scanner = iscan
                            .attr("ScannerModel")
                            .or(iscan.attr("UnitNumber"))
                            .map(str::to_string);
                    }
                    if parts.vendor.acquisition_datetime.is_none() {
                        parts.vendor.acquisition_datetime =
                            iscan.attr("BuildDate").and_then(ventana_datetime);
                    }
                }
            }
        }
        let image = match image_at(tiff, index) {
            Ok(image) => image,
            Err(error) => {
                parts.skipped.push((index, error.to_string()));
                continue;
            }
        };
        let lower = description.to_ascii_lowercase();
        if lower.starts_with("label") {
            // "Label Image" / "Label_Image" is a photograph of the whole slide, label included:
            // the overview (OpenSlide calls it the macro)
            parts
                .extras
                .push((WsiExtraKind::Overview, Some(index), ExtraPart::Image(image)));
        } else if lower.starts_with("thumbnail") {
            // a reduced image of the scanned area
            parts.extras.push((
                WsiExtraKind::Thumbnail,
                Some(index),
                ExtraPart::Image(image),
            ));
        } else if lower.starts_with("level=") || (description.is_empty() && image.tiled) {
            if image.tiled {
                parts.levels.push(vec![image]);
            } else {
                parts
                    .skipped
                    .push((index, "a pyramid level that is not tiled".into()));
            }
        } else {
            parts.skipped.push((
                index,
                format!("not a pyramid level ({})", description.trim()),
            ));
        }
    }
    sort_levels(&mut parts.levels, &mut parts.skipped);
    Ok(parts)
}

/// Ventana `BuildDate="MM/DD/YYYY HH:MM:SS"` (also `MM_DD_YYYY`) as DICOM DT.
fn ventana_datetime(text: &str) -> Option<String> {
    let mut fields = text.split(['/', '_', ' ', ':']).filter(|f| !f.is_empty());
    let month: u32 = fields.next()?.parse().ok()?;
    let day: u32 = fields.next()?.parse().ok()?;
    let year: u32 = fields.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || year < 1900 {
        return None;
    }
    let mut out = format!("{year:04}{month:02}{day:02}");
    let rest: Vec<u32> = fields.filter_map(|f| f.parse().ok()).collect();
    if rest.len() >= 3 {
        out.push_str(&format!("{:02}{:02}{:02}", rest[0], rest[1], rest[2]));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aperio_properties_and_date() {
        let props = aperio_properties("Aperio Image Library v10.0.50\r\n1000x800 [0,0 1000x800] (256x256) JPEG/RGB Q=70|AppMag = 20|MPP = 0.4990|Date = 12/29/09|Time = 09:59:15");
        assert_eq!(props[0].1, "Aperio Image Library v10.0.50");
        assert!(props.contains(&("MPP".into(), "0.4990".into())));
        assert_eq!(
            aperio_datetime(Some("12/29/09"), Some("09:59:15")).as_deref(),
            Some("20091229095915")
        );
        assert_eq!(
            ventana_datetime("05/07/2014 14:22:01").as_deref(),
            Some("20140507142201")
        );
        assert_eq!(
            iso_datetime("2016-02-18T11:20:12.123Z").as_deref(),
            Some("20160218112012")
        );
    }
}
