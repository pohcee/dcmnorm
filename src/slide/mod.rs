//! Whole slide image files as scanners write them, read without the file system and converted
//! to DICOM VL Whole Slide Microscopy Image (SOP class 1.2.840.10008.5.1.4.1.1.77.1.6) without
//! recompressing tiles.
//!
//! Layers, each usable on its own:
//! - [`source`]: [`SlideSource`], positional reads (a native file, bytes in memory, or a
//!   browser worker's `readAt` callback through the WebAssembly binding).
//! - [`tiff`]: TIFF / BigTIFF directory parsing (both byte orders, SubIFDs) and [`TiffImage`],
//!   one IFD as a tiled or stripped image.
//! - [`codec`]: tile bytes: JPEGTables merging, the Adobe marker for RGB JPEG, JPEG 2000
//!   codestreams, LZW / deflate / PackBits decoding.
//! - [`formats`]: one reader per vendor layout, each turning a [`TiffFile`] into a [`Slide`]'s
//!   levels, extras (label, overview, thumbnail), optical paths and [`SlideVendorInfo`]. A new
//!   TIFF-based format adds a detector and a builder there; a non-TIFF format can build a
//!   [`Slide`] the same way from its own parser.
//! - [`convert`]: a [`Slide`] to DICOM instances, streamed frame by frame into a [`SlideSink`].
//!
//! The description ([`Slide::layout`] / [`slide_layout_json`]) has the shape
//! [`crate::dicom_io::describe_wsi_layout`] gives for DICOM, plus the vendor metadata, so a
//! viewer can show a vendor file and its DICOM conversion the same way.
//!
//! Supported: Aperio SVS, generic tiled pyramidal TIFF, OME-TIFF, Philips TIFF, Leica SCN,
//! Ventana BIF and Hamamatsu NDPI ([`ndpi`]: each level is one JPEG with restart markers, cut
//! into tiles without recompression). Not supported: MIRAX, Zeiss CZI (refused by name).

pub mod codec;
pub mod convert;
pub mod formats;
pub mod ndpi;
pub mod source;
pub mod tiff;
pub mod xml;

#[cfg(test)]
mod test_support;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;

use std::fmt;

pub use convert::{
    convert_slide, ConvertedInstance, RawTileEncoding, SlideConvertOptions, SlideInstanceInfo,
    SlideSink, EOT_PREPASS_MIN_FRAMES,
};
#[cfg(not(target_arch = "wasm32"))]
pub use convert::{convert_slide_file, DirectorySink};
#[cfg(not(target_arch = "wasm32"))]
pub use source::FileSource;
pub use source::{BytesSource, SlideSource};
pub use tiff::{Ifd, TiffFile, TiffImage};

use crate::dicom_io::{
    wsi_layout_json, WsiDimensionOrganization, WsiExtraImage, WsiExtraKind, WsiLevelInfo,
    WsiLevelLayout, WsiOpticalPathInfo, WsiSkippedInstance, WsiSlideLayout, WsiSparseTile,
    WsiTileLayout,
};

use codec::{
    is_j2k_compression, is_jpeg_compression, is_raw_compression, jpeg_info, jpeg_transfer_syntax,
    TS_EXPLICIT_VR_LITTLE_ENDIAN, TS_JPEG2000,
};

/// Why a slide couldn't be read.
#[derive(Debug, Clone, PartialEq)]
pub enum SlideError {
    /// The file isn't a slide this reader knows (not a TIFF, or a TIFF with no tiled image).
    NotASlide(String),
    /// A known slide format or coding this reader doesn't handle.
    Unsupported(String),
    /// The file is damaged or inconsistent.
    Format(String),
    Io(String),
    /// The tile isn't in the file (a sparse TIFF leaves empty tiles out).
    MissingTile,
    /// A tile, extra or level index out of range.
    OutOfRange(String),
}

impl fmt::Display for SlideError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotASlide(message) => write!(f, "not a supported slide file: {message}"),
            Self::Unsupported(message) => write!(f, "unsupported slide: {message}"),
            Self::Format(message) => write!(f, "invalid slide file: {message}"),
            Self::Io(message) => write!(f, "slide read failed: {message}"),
            Self::MissingTile => write!(f, "the tile is not in the file (sparse level)"),
            Self::OutOfRange(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for SlideError {}

impl From<SlideError> for std::io::Error {
    fn from(error: SlideError) -> Self {
        let kind = match error {
            SlideError::Io(_) => std::io::ErrorKind::Other,
            _ => std::io::ErrorKind::InvalidData,
        };
        std::io::Error::new(kind, error.to_string())
    }
}

/// The slide file formats this module reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlideFormat {
    AperioSvs,
    GenericTiff,
    OmeTiff,
    PhilipsTiff,
    LeicaScn,
    VentanaBif,
    HamamatsuNdpi,
}

impl SlideFormat {
    /// The format id the bindings return (`isSlideFile`, the layout's `vendor.format`).
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::AperioSvs => "aperio-svs",
            Self::GenericTiff => "tiff",
            Self::OmeTiff => "ome-tiff",
            Self::PhilipsTiff => "philips-tiff",
            Self::LeicaScn => "leica-scn",
            Self::VentanaBif => "ventana-bif",
            Self::HamamatsuNdpi => "hamamatsu-ndpi",
        }
    }
}

/// What the file says about the scan, beyond the pixels.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SlideVendorInfo {
    pub format: Option<SlideFormat>,
    /// Scanner maker ("Aperio", "Philips", "Leica", "Ventana", "Hamamatsu", or what the file
    /// names).
    pub vendor: Option<String>,
    /// Scanner model or identifier.
    pub scanner: Option<String>,
    pub scanner_serial: Option<String>,
    pub software: Option<String>,
    /// Micrometres per pixel at the base level (x = along a row, y = down a column).
    pub mpp_x: Option<f64>,
    pub mpp_y: Option<f64>,
    /// Objective lens power (magnification), e.g. 20 or 40.
    pub objective_power: Option<f64>,
    /// When the scan was made, as DICOM DT (YYYYMMDDHHMMSS) when it could be read.
    pub acquisition_datetime: Option<String>,
    /// The file's own name/value metadata, as found.
    pub properties: Vec<(String, String)>,
}

/// One optical path (channel) of a slide.
#[derive(Clone, Debug, PartialEq)]
pub struct SlideOpticalPath {
    pub identifier: String,
    pub description: Option<String>,
    /// Brightfield (true) or fluorescence.
    pub brightfield: bool,
}

/// How a level's (or an extra's) pixels are coded, as DICOM describes them.
#[derive(Clone, Debug, PartialEq)]
pub struct SlidePixelFormat {
    pub transfer_syntax_uid: &'static str,
    pub samples_per_pixel: u16,
    pub photometric_interpretation: &'static str,
    pub bits_allocated: u16,
    pub bits_stored: u16,
    /// `ISO_10918_1` (JPEG) or `ISO_15444_1` (JPEG 2000) when the stored pixels went through
    /// lossy compression.
    pub lossy_method: Option<&'static str>,
}

/// One pyramid level: one TIFF image per optical path, all of the same geometry.
#[derive(Clone, Debug)]
pub struct SlideLevel {
    pub images: Vec<TiffImage>,
    pub pixel_format: SlidePixelFormat,
    /// Whether any tile is left out of the file (the level is described TILED_SPARSE).
    pub sparse: bool,
    /// Set when the level is one large JPEG (Hamamatsu NDPI) whose tiles are cut from its
    /// restart intervals: `images` then describes the tile grid only (every tile's offset and
    /// byte count are the whole JPEG's), and tiles are read through [`Slide::read_tile`].
    pub strip: Option<std::sync::Arc<ndpi::StripLevel>>,
}

impl SlideLevel {
    pub fn width(&self) -> u32 {
        self.images[0].width
    }
    pub fn height(&self) -> u32 {
        self.images[0].height
    }
    pub fn tile_width(&self) -> u32 {
        self.images[0].tile_width
    }
    pub fn tile_height(&self) -> u32 {
        self.images[0].tile_height
    }
    pub fn tiles_across(&self) -> u32 {
        self.images[0].tiles_across()
    }
    pub fn tiles_down(&self) -> u32 {
        self.images[0].tiles_down()
    }
}

/// Where an extra image's bytes are.
#[derive(Clone, Debug)]
pub enum SlideExtraSource {
    /// A TIFF image (tiled or stripped).
    Image(TiffImage),
    /// An encoded image the metadata carries (e.g. a base64 JPEG in XML).
    Encoded {
        bytes: Vec<u8>,
        columns: u32,
        rows: u32,
        pixel_format: SlidePixelFormat,
    },
}

/// A label, overview (macro) or thumbnail image.
#[derive(Clone, Debug)]
pub struct SlideExtra {
    pub kind: WsiExtraKind,
    /// The TIFF directory it came from (top-level IFD index), when it is one.
    pub ifd_index: Option<usize>,
    pub source: SlideExtraSource,
}

/// A tile's stored bytes and how they are coded.
#[derive(Clone, Debug, PartialEq)]
pub struct SlideTile {
    pub data: Vec<u8>,
    pub transfer_syntax_uid: &'static str,
}

/// An extra image as one frame.
#[derive(Clone, Debug, PartialEq)]
pub struct SlideExtraImage {
    pub data: Vec<u8>,
    pub columns: u32,
    pub rows: u32,
    pub pixel_format: SlidePixelFormat,
}

/// An open slide file.
pub struct Slide {
    source: Box<dyn SlideSource>,
    pub name: String,
    pub format: SlideFormat,
    pub little_endian: bool,
    /// Base (largest) first.
    pub levels: Vec<SlideLevel>,
    pub extras: Vec<SlideExtra>,
    /// TIFF directories left out, with the reason: (top-level IFD index, reason).
    pub skipped: Vec<(usize, String)>,
    pub optical_paths: Vec<SlideOpticalPath>,
    pub vendor: SlideVendorInfo,
    /// The base level's ICC profile, when the file has one.
    pub icc_profile: Option<Vec<u8>>,
}

impl fmt::Debug for Slide {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Slide")
            .field("name", &self.name)
            .field("format", &self.format)
            .field("levels", &self.levels.len())
            .field("extras", &self.extras.len())
            .finish()
    }
}

/// Opens a slide from any [`SlideSource`]. `name` (the file name) helps detection and error
/// messages only.
pub fn open_slide(source: Box<dyn SlideSource>, name: &str) -> Result<Slide, SlideError> {
    formats::open(source, name)
}

/// Opens a slide file on disk.
#[cfg(not(target_arch = "wasm32"))]
pub fn open_slide_file(path: impl AsRef<std::path::Path>) -> Result<Slide, SlideError> {
    let path = path.as_ref();
    let source = FileSource::open(path)
        .map_err(|error| SlideError::Io(format!("{}: {error}", path.display())))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    open_slide(Box::new(source), &name)
}

/// Cheap detection from the first bytes of a file (a few KiB are enough when the first
/// directory is near the start; otherwise the name's extension decides): the format id
/// ([`SlideFormat::as_str`]) or `None`. A plain `.tif` that turns out to have no tiled image
/// still says `"tiff"` here and is refused by [`open_slide`]. A DICOM file whose preamble holds
/// a TIFF header (dual-personality DICOM-TIFF) is not a slide file: pass at least 132 bytes so
/// its `DICM` marker is seen.
pub fn detect_slide_format(head: &[u8], name: &str) -> Option<&'static str> {
    formats::detect_head(head, name).map(|format| format.as_str())
}

impl Slide {
    pub fn source(&self) -> &dyn SlideSource {
        self.source.as_ref()
    }

    fn level(&self, index: usize) -> Result<&SlideLevel, SlideError> {
        self.levels.get(index).ok_or_else(|| {
            SlideError::OutOfRange(format!(
                "level {index} is out of range ({} levels)",
                self.levels.len()
            ))
        })
    }

    /// The stored bytes of tile (`column`, `row`) of a level and optical path, ready to be a
    /// DICOM frame: a complete JPEG (tables merged, Adobe marker added for RGB), a JPEG 2000
    /// codestream, or raw little-endian interleaved samples (Explicit VR Little Endian).
    pub fn read_tile(
        &self,
        level: usize,
        column: u32,
        row: u32,
        optical_path: usize,
    ) -> Result<SlideTile, SlideError> {
        let level = self.level(level)?;
        let image = level.images.get(optical_path).ok_or_else(|| {
            SlideError::OutOfRange(format!(
                "optical path {optical_path} is out of range ({} paths)",
                level.images.len()
            ))
        })?;
        if column >= image.tiles_across() || row >= image.tiles_down() {
            return Err(SlideError::OutOfRange(format!(
                "tile ({column}, {row}) is outside the {} x {} grid",
                image.tiles_across(),
                image.tiles_down()
            )));
        }
        let data = match &level.strip {
            Some(strip) => strip.read_tile(self.source(), column, row)?,
            None => read_block_frame(
                self.source(),
                image,
                column,
                row,
                self.little_endian,
                image.tile_width,
                image.tile_height,
            )?,
        };
        Ok(SlideTile {
            data,
            transfer_syntax_uid: level.pixel_format.transfer_syntax_uid,
        })
    }

    /// Whether tile (`column`, `row`) of the level is in the file (sparse TIFFs leave some out).
    pub fn has_tile(&self, level: usize, column: u32, row: u32, optical_path: usize) -> bool {
        self.levels
            .get(level)
            .and_then(|level| level.images.get(optical_path))
            .and_then(|image| {
                image
                    .tile_index(column, row, image.data_plane())
                    .map(|index| !image.tile_missing(index))
            })
            .unwrap_or(false)
    }

    /// The bytes tile (`column`, `row`) of a level and optical path takes in the file (every
    /// sample plane of a planar image), 0 when it is not stored.
    pub(crate) fn stored_tile_bytes(
        &self,
        level: usize,
        column: u32,
        row: u32,
        optical_path: usize,
    ) -> u64 {
        let Some(image) = self
            .levels
            .get(level)
            .and_then(|level| level.images.get(optical_path))
        else {
            return 0;
        };
        let planes = if image.channel.is_some() {
            image.data_plane()..image.data_plane() + 1
        } else if image.planar_separate {
            0..image.samples_per_pixel
        } else {
            0..1
        };
        planes
            .filter_map(|plane| image.tile_index(column, row, plane))
            .filter_map(|index| image.byte_counts.get(index))
            .fold(0u64, |total, &count| total.saturating_add(count))
    }

    /// The bytes an extra image takes in the file, when known.
    pub(crate) fn stored_extra_bytes(&self, index: usize) -> Option<u64> {
        match &self.extras.get(index)?.source {
            SlideExtraSource::Encoded { bytes, .. } => Some(bytes.len() as u64),
            SlideExtraSource::Image(image) => Some(
                image
                    .byte_counts
                    .iter()
                    .fold(0u64, |total, &count| total.saturating_add(count)),
            ),
        }
    }

    /// An extra image (label, overview, thumbnail) as one frame: passed through when the file
    /// holds it as one JPEG / JPEG 2000 image of its exact size, otherwise decoded and
    /// assembled as raw interleaved samples.
    pub fn read_extra(&self, index: usize) -> Result<SlideExtraImage, SlideError> {
        let extra = self.extras.get(index).ok_or_else(|| {
            SlideError::OutOfRange(format!(
                "extra image {index} is out of range ({} extras)",
                self.extras.len()
            ))
        })?;
        match &extra.source {
            SlideExtraSource::Encoded {
                bytes,
                columns,
                rows,
                pixel_format,
            } => Ok(SlideExtraImage {
                data: bytes.clone(),
                columns: *columns,
                rows: *rows,
                pixel_format: pixel_format.clone(),
            }),
            SlideExtraSource::Image(image) => {
                read_whole_image(self.source(), image, self.little_endian)
            }
        }
    }

    /// The pixel format an extra will have when read ([`Slide::read_extra`]), without reading it
    /// when that can be told from the headers.
    pub fn extra_size(&self, index: usize) -> Option<(u32, u32)> {
        self.extras.get(index).map(|extra| match &extra.source {
            SlideExtraSource::Encoded { columns, rows, .. } => (*columns, *rows),
            SlideExtraSource::Image(image) => (image.width, image.height),
        })
    }

    /// The slide's layout in the shape [`crate::dicom_io::describe_wsi_layout`] gives: levels
    /// with their tile grids (TILED_FULL, or TILED_SPARSE listing the tiles the file has), the
    /// extras (LABEL, OVERVIEW, THUMBNAIL), the directories left out and the optical paths.
    /// A level's `inputIndex` is its position in `levels`; an extra's is its position in
    /// `extras` (the index [`Slide::read_extra`] takes).
    pub fn layout(&self) -> WsiSlideLayout {
        let base_width = self.levels.first().map(|l| l.width()).unwrap_or(1).max(1);
        let base_height = self.levels.first().map(|l| l.height()).unwrap_or(1).max(1);
        let levels = self
            .levels
            .iter()
            .enumerate()
            .map(|(index, level)| {
                let paths = level.images.len();
                let tiles = if level.sparse {
                    let mut frames = Vec::new();
                    for (path, image) in level.images.iter().enumerate() {
                        for row in 0..image.tiles_down() {
                            for column in 0..image.tiles_across() {
                                let Some(slot) = image.tile_index(column, row, image.data_plane())
                                else {
                                    continue;
                                };
                                if image.tile_missing(slot) {
                                    continue;
                                }
                                frames.push(WsiSparseTile {
                                    frame: frames.len() as u32,
                                    column_px: column * image.tile_width,
                                    row_px: row * image.tile_height,
                                    focal_plane: 0,
                                    optical_path: path as u32,
                                });
                            }
                        }
                    }
                    WsiTileLayout::Sparse { frames }
                } else {
                    WsiTileLayout::Full {
                        tiles_across: level.tiles_across(),
                        tiles_down: level.tiles_down(),
                    }
                };
                let number_of_frames = match &tiles {
                    WsiTileLayout::Sparse { frames } => frames.len(),
                    WsiTileLayout::Full {
                        tiles_across,
                        tiles_down,
                    } => *tiles_across as usize * *tiles_down as usize * paths,
                };
                let downsample = f64::from(base_width) / f64::from(level.width().max(1));
                let downsample_y = f64::from(base_height) / f64::from(level.height().max(1));
                let pixel_spacing_mm = match (self.vendor.mpp_x, self.vendor.mpp_y) {
                    (Some(x), Some(y)) => {
                        Some([y * downsample_y / 1000.0, x * downsample / 1000.0])
                    }
                    _ => None,
                };
                WsiLevelLayout {
                    level: WsiLevelInfo {
                        index,
                        input_index: index,
                        total_columns: level.width(),
                        total_rows: level.height(),
                        tile_columns: level.tile_width(),
                        tile_rows: level.tile_height(),
                        number_of_frames,
                        dimension_organization: if level.sparse {
                            WsiDimensionOrganization::TiledSparse
                        } else {
                            WsiDimensionOrganization::TiledFull
                        },
                        focal_planes: 1,
                        optical_paths: paths,
                        samples_per_pixel: level.pixel_format.samples_per_pixel,
                        photometric_interpretation: level
                            .pixel_format
                            .photometric_interpretation
                            .to_string(),
                        transfer_syntax_uid: level.pixel_format.transfer_syntax_uid.to_string(),
                        image_type: level_image_type(index),
                        sop_instance_uid: None,
                        series_instance_uid: None,
                        pixel_spacing_mm,
                        downsample,
                    },
                    tiles,
                }
            })
            .collect();
        let extras = self
            .extras
            .iter()
            .enumerate()
            .map(|(index, extra)| {
                let (columns, rows) = self.extra_size(index).unwrap_or((0, 0));
                WsiExtraImage {
                    kind: extra.kind.clone(),
                    input_index: index,
                    sop_instance_uid: String::new(),
                    columns,
                    rows,
                }
            })
            .collect();
        let skipped = self
            .skipped
            .iter()
            .map(|(ifd, reason)| WsiSkippedInstance {
                input_index: *ifd,
                sop_instance_uid: String::new(),
                reason: reason.clone(),
            })
            .collect();
        let has_icc = self.icc_profile.is_some();
        let optical_paths = self
            .optical_paths
            .iter()
            .map(|path| WsiOpticalPathInfo {
                identifier: path.identifier.clone(),
                description: path.description.clone(),
                objective_lens_power: self.vendor.objective_power,
                has_icc_profile: has_icc,
            })
            .collect();
        WsiSlideLayout {
            levels,
            extras,
            skipped,
            optical_paths,
            channels: Vec::new(),
        }
    }
}

pub(crate) fn level_image_type(index: usize) -> Vec<String> {
    if index == 0 {
        ["ORIGINAL", "PRIMARY", "VOLUME", "NONE"]
    } else {
        ["DERIVED", "PRIMARY", "VOLUME", "RESAMPLED"]
    }
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// The layout JSON of [`crate::dicom_io::wsi_layout_json`] plus `vendor`: `{ format, vendor?,
/// scanner?, scannerSerial?, software?, mppX?, mppY?, objectivePower?, acquisitionDateTime?,
/// properties: { name: value } }`.
pub fn slide_layout_json(slide: &Slide) -> serde_json::Value {
    let mut value = wsi_layout_json(&slide.layout());
    value
        .as_object_mut()
        .expect("layout JSON is an object")
        .insert("vendor".into(), vendor_json(slide));
    value
}

fn vendor_json(slide: &Slide) -> serde_json::Value {
    use serde_json::{json, Map, Value};
    let info = &slide.vendor;
    let mut map = Map::new();
    map.insert("format".into(), json!(slide.format.as_str()));
    let mut text = |key: &str, value: &Option<String>| {
        if let Some(value) = value {
            map.insert(key.into(), json!(value));
        }
    };
    text("vendor", &info.vendor);
    text("scanner", &info.scanner);
    text("scannerSerial", &info.scanner_serial);
    text("software", &info.software);
    text("acquisitionDateTime", &info.acquisition_datetime);
    if let Some(v) = info.mpp_x {
        map.insert("mppX".into(), json!(v));
    }
    if let Some(v) = info.mpp_y {
        map.insert("mppY".into(), json!(v));
    }
    if let Some(v) = info.objective_power {
        map.insert("objectivePower".into(), json!(v));
    }
    let mut properties = Map::new();
    for (key, value) in &info.properties {
        properties
            .entry(key.clone())
            .or_insert_with(|| Value::String(value.clone()));
    }
    map.insert("properties".into(), Value::Object(properties));
    Value::Object(map)
}

/// The DICOM pixel format of an image's blocks, looking at one stored tile when the TIFF tags
/// don't say enough (JPEG subsampling, JPEG 2000 MCT).
pub(crate) fn pixel_format_of(
    source: &dyn SlideSource,
    image: &TiffImage,
) -> Result<SlidePixelFormat, SlideError> {
    let compression = image.compression;
    let spp = image.samples_per_pixel;
    if image.planar_separate && !is_raw_compression(compression) {
        // a tile is then a block per sample plane, which only the raw path assembles
        return Err(SlideError::Unsupported(
            "compressed tiles stored one sample plane at a time (PlanarConfiguration 2)".into(),
        ));
    }
    if !is_raw_compression(compression) {
        if image.channel.is_some() {
            return Err(SlideError::Unsupported(
                "compressed tiles holding several channels as samples of one pixel".into(),
            ));
        }
        if image.photometric == 0 {
            // DICOM has no lossless way to invert coded pixels, and MONOCHROME1 isn't allowed
            return Err(SlideError::Unsupported(
                "compressed MinIsWhite (MONOCHROME1) tiles".into(),
            ));
        }
    }
    if is_jpeg_compression(compression) {
        let sample = first_block(source, image)?;
        let stream = codec::merge_jpeg_tables(image.jpeg_tables.as_deref(), &sample);
        let info = jpeg_info(&stream)
            .ok_or_else(|| SlideError::Format("a JPEG tile has no frame header".into()))?;
        let rgb = jpeg_is_rgb(image, &info);
        return jpeg_pixel_format(&info, rgb);
    }
    if is_j2k_compression(compression) {
        let sample = first_block(source, image)?;
        let codestream = codec::j2k_codestream(&sample);
        let siz = dcmnorm_jpeg2000::codestream::read_siz(codestream)
            .ok_or_else(|| SlideError::Format("a JPEG 2000 tile has no SIZ header".into()))?;
        let components = siz.components();
        let mct = dcmnorm_jpeg2000::codestream::uses_mct(codestream).unwrap_or(false);
        let reversible = codec::j2k_reversible(codestream).unwrap_or(false);
        let photometric = if components == 1 {
            "MONOCHROME2"
        } else if components != 3 {
            return Err(SlideError::Unsupported(format!(
                "JPEG 2000 tiles with {components} components"
            )));
        } else if mct && reversible {
            "YBR_RCT"
        } else if mct {
            "YBR_ICT"
        } else if compression == tiff::COMPRESSION_APERIO_J2K_YCBCR {
            // read_block_frame sets the MCT flag of such tiles (see aperio_ycbcr_as_ict)
            if codec::aperio_ycbcr_as_ict(&mut codestream.to_vec()) {
                "YBR_ICT"
            } else {
                "YBR_FULL"
            }
        } else {
            "RGB"
        };
        let precision = u16::from(siz.max_precision());
        // A reversible (5-3) codestream may still have been truncated; it is described as
        // the lossless syntax, as the codestream itself is.
        return Ok(SlidePixelFormat {
            transfer_syntax_uid: if reversible {
                codec::TS_JPEG2000_LOSSLESS
            } else {
                TS_JPEG2000
            },
            samples_per_pixel: components,
            photometric_interpretation: photometric,
            bits_allocated: if precision > 8 { 16 } else { 8 },
            bits_stored: precision,
            lossy_method: (!reversible).then_some("ISO_15444_1"),
        });
    }
    if is_raw_compression(compression) {
        let bits = image.bits_per_sample;
        if bits != 8 && bits != 16 {
            return Err(SlideError::Unsupported(format!("{bits}-bit samples")));
        }
        if image.sample_format == 3 {
            return Err(SlideError::Unsupported("floating point samples".into()));
        }
        if image.sample_format == 2 {
            // VL Whole Slide Microscopy pixels are unsigned
            return Err(SlideError::Unsupported("signed integer samples".into()));
        }
        if image.predictor != 1 && image.predictor != 2 {
            return Err(SlideError::Unsupported(format!(
                "TIFF predictor {}",
                image.predictor
            )));
        }
        if let Some(channel) = image.channel {
            if image.photometric > 1 || channel >= spp {
                return Err(SlideError::Unsupported(format!(
                    "channel {channel} of an image with photometric {} and {spp} samples per pixel",
                    image.photometric
                )));
            }
            return Ok(SlidePixelFormat {
                transfer_syntax_uid: TS_EXPLICIT_VR_LITTLE_ENDIAN,
                samples_per_pixel: 1,
                photometric_interpretation: "MONOCHROME2",
                bits_allocated: bits,
                bits_stored: bits,
                lossy_method: None,
            });
        }
        let photometric = match (image.photometric, spp) {
            // MinIsWhite samples are inverted as they are read (raw_block)
            (0, 1) | (1, 1) => "MONOCHROME2",
            (2, 3) | (2, 4) => "RGB",
            (p, s) => {
                return Err(SlideError::Unsupported(format!(
                    "uncompressed TIFF photometric {p} with {s} samples per pixel"
                )))
            }
        };
        return Ok(SlidePixelFormat {
            transfer_syntax_uid: TS_EXPLICIT_VR_LITTLE_ENDIAN,
            samples_per_pixel: spp.min(3),
            photometric_interpretation: photometric,
            bits_allocated: bits,
            bits_stored: bits,
            lossy_method: None,
        });
    }
    Err(match compression {
        tiff::COMPRESSION_OLD_JPEG => {
            SlideError::Unsupported("old-style JPEG (TIFF compression 6)".into())
        }
        other => SlideError::Unsupported(format!("TIFF compression {other}")),
    })
}

/// The DICOM pixel format of JPEG frames with this frame header; `rgb` when the three
/// components are R, G and B (not YCbCr).
pub(crate) fn jpeg_pixel_format(
    info: &codec::JpegInfo,
    rgb: bool,
) -> Result<SlidePixelFormat, SlideError> {
    let ts = jpeg_transfer_syntax(info)?;
    let components = info.components.len() as u16;
    let photometric = if components == 1 {
        "MONOCHROME2"
    } else if components != 3 {
        return Err(SlideError::Unsupported(format!(
            "JPEG tiles with {components} components"
        )));
    } else if rgb {
        "RGB"
    } else if info.sof == 0xC3 {
        // lossless JPEG of YCbCr components; the VL Whole Slide Microscopy IOD has no value
        // for it (only RGB or MONOCHROME2 with lossless JPEG): the converter refuses it
        "YBR_FULL"
    } else {
        // Lossy JPEG of YCbCr components, whatever the chroma subsampling: YBR_FULL_422 is the
        // value PS3.5 8.2.1 gives lossy JPEG colour and the only YCbCr one the VL Whole Slide
        // Microscopy IOD allows with it (C.8.12.4.1.5). The sampling factors of the stream's
        // frame header (4:4:4 included) govern decoding (PS3.5 8.2.1 Note 1), so a 4:4:4 tile
        // is described this way and copied as it is, losslessly.
        "YBR_FULL_422"
    };
    Ok(SlidePixelFormat {
        transfer_syntax_uid: ts,
        samples_per_pixel: components,
        photometric_interpretation: photometric,
        bits_allocated: if info.precision > 8 { 16 } else { 8 },
        bits_stored: u16::from(info.precision),
        lossy_method: (info.sof != 0xC3).then_some("ISO_10918_1"),
    })
}

/// TIFF says RGB and the stream has no JFIF marker (which would mean YCbCr).
fn jpeg_is_rgb(image: &TiffImage, info: &codec::JpegInfo) -> bool {
    image.photometric == 2 && !info.has_jfif
}

fn first_block(source: &dyn SlideSource, image: &TiffImage) -> Result<Vec<u8>, SlideError> {
    let index = (0..image.offsets.len())
        .find(|&index| !image.tile_missing(index))
        .ok_or_else(|| SlideError::Format("the image has no stored tile".into()))?;
    image.read_block(source, index)
}

/// One block (tile or strip) as a DICOM frame of `frame_width` x `frame_height`.
fn read_block_frame(
    source: &dyn SlideSource,
    image: &TiffImage,
    column: u32,
    row: u32,
    little_endian: bool,
    frame_width: u32,
    frame_height: u32,
) -> Result<Vec<u8>, SlideError> {
    let index = image
        .tile_index(column, row, 0)
        .ok_or(SlideError::MissingTile)?;
    let compression = image.compression;
    if is_jpeg_compression(compression) {
        let block = image.read_block(source, index)?;
        let stream = codec::merge_jpeg_tables(image.jpeg_tables.as_deref(), &block);
        let rgb = jpeg_info(&stream)
            .is_some_and(|info| info.components.len() == 3 && jpeg_is_rgb(image, &info));
        return Ok(if rgb {
            codec::mark_jpeg_rgb(stream)
        } else {
            stream
        });
    }
    if is_j2k_compression(compression) {
        let block = image.read_block(source, index)?;
        let mut codestream = codec::j2k_codestream(&block).to_vec();
        if compression == tiff::COMPRESSION_APERIO_J2K_YCBCR {
            codec::aperio_ycbcr_as_ict(&mut codestream);
        }
        return Ok(codestream);
    }
    raw_block(
        source,
        image,
        column,
        row,
        little_endian,
        frame_width,
        frame_height,
    )
}

/// Largest pixel buffer a tile, strip or extra image is decoded into (1 GiB).
const MAX_PIXEL_BUFFER: u64 = 1 << 30;

/// The byte length of a `width` x `height` buffer of `samples` samples of `bytes` bytes, or an
/// error when it is over [`MAX_PIXEL_BUFFER`] (sizes come from the file, which may be corrupt or
/// hostile, and a 32-bit target's `usize` would wrap).
fn pixel_buffer_len(
    width: u64,
    height: u64,
    samples: u64,
    bytes: u64,
) -> Result<usize, SlideError> {
    width
        .checked_mul(height)
        .and_then(|n| n.checked_mul(samples))
        .and_then(|n| n.checked_mul(bytes))
        .filter(|&n| n <= MAX_PIXEL_BUFFER)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| {
            SlideError::Unsupported(format!(
                "a {width} x {height} image of {samples} samples is larger than this reader decodes"
            ))
        })
}

/// A raw-coded block decompressed to little-endian interleaved samples, padded to the frame size.
fn raw_block(
    source: &dyn SlideSource,
    image: &TiffImage,
    column: u32,
    row: u32,
    little_endian: bool,
    frame_width: u32,
    frame_height: u32,
) -> Result<Vec<u8>, SlideError> {
    let bytes = usize::from(image.bits_per_sample / 8).max(1);
    let spp = usize::from(image.samples_per_pixel);
    // one channel of a multi-sample image: that sample alone; otherwise up to three
    let channel = image.channel.map(usize::from);
    let keep = if channel.is_some() { 1 } else { spp.min(3) };
    let block_rows = image.block_rows(row) as usize;
    let width = image.tile_width as usize;
    // the sample planes read: all of a planar image, or only the channel's
    let planes: Vec<usize> = match (image.planar_separate, channel) {
        (true, Some(channel)) => vec![channel],
        (true, None) => (0..spp).collect(),
        (false, _) => vec![0],
    };
    let per_plane_samples = if image.planar_separate { 1 } else { spp };
    let mut decoded_planes = Vec::with_capacity(planes.len());
    for &plane in &planes {
        let index = image
            .tile_index(column, row, plane as u16)
            .ok_or(SlideError::MissingTile)?;
        let block = image.read_block(source, index)?;
        let expected = pixel_buffer_len(
            width as u64,
            block_rows as u64,
            per_plane_samples as u64,
            bytes as u64,
        )?;
        let mut data = codec::decompress_raw(image, &block, expected)?;
        if image.predictor == 2 {
            codec::undo_horizontal_predictor(
                &mut data,
                width,
                per_plane_samples,
                bytes,
                little_endian,
            );
        }
        decoded_planes.push(data);
    }
    let (fw, fh) = (frame_width as usize, frame_height as usize);
    let mut out = vec![
        0u8;
        pixel_buffer_len(
            u64::from(frame_width),
            u64::from(frame_height),
            keep as u64,
            bytes as u64
        )?
    ];
    // MINISBLACK is what DICOM calls MONOCHROME2; MINISWHITE (MONOCHROME1, which the VL Whole
    // Slide Microscopy IOD doesn't allow) is inverted to it, exactly (max - value)
    let invert = image.photometric == 0;
    let max = if bytes == 2 {
        u16::MAX
    } else {
        u16::from(u8::MAX)
    };
    for y in 0..block_rows.min(fh) {
        for x in 0..width.min(fw) {
            for s in 0..keep {
                let (plane, sample_index) = match (image.planar_separate, channel) {
                    (true, Some(_)) => (0, y * width + x),
                    (true, None) => (s, y * width + x),
                    (false, Some(channel)) => (0, (y * width + x) * spp + channel),
                    (false, None) => (0, (y * width + x) * spp + s),
                };
                let src =
                    &decoded_planes[plane][sample_index * bytes..sample_index * bytes + bytes];
                let dst = ((y * fw + x) * keep + s) * bytes;
                if bytes == 2 {
                    let mut value = if little_endian {
                        u16::from_le_bytes([src[0], src[1]])
                    } else {
                        u16::from_be_bytes([src[0], src[1]])
                    };
                    if invert {
                        value = max - value;
                    }
                    out[dst..dst + 2].copy_from_slice(&value.to_le_bytes());
                } else {
                    out[dst] = if invert { u8::MAX - src[0] } else { src[0] };
                }
            }
        }
    }
    Ok(out)
}

/// A whole image (an extra) as one frame.
fn read_whole_image(
    source: &dyn SlideSource,
    image: &TiffImage,
    little_endian: bool,
) -> Result<SlideExtraImage, SlideError> {
    let format = pixel_format_of(source, image)?;
    // the assembled image (up to 3 samples, whatever its blocks decode to) must fit before
    // anything is decoded
    pixel_buffer_len(
        u64::from(image.width),
        u64::from(image.height),
        3,
        u64::from(format.bits_allocated.div_ceil(8)),
    )?;
    let single = image.tiles_across() == 1
        && image.tiles_down() == 1
        && image.tile_width == image.width
        && image.tile_height == image.height;
    if single && !is_raw_compression(image.compression) {
        let data = read_block_frame(
            source,
            image,
            0,
            0,
            little_endian,
            image.width,
            image.height,
        )?;
        return Ok(SlideExtraImage {
            data,
            columns: image.width,
            rows: image.height,
            pixel_format: format,
        });
    }
    if is_raw_compression(image.compression) {
        let (width, height) = (image.width as usize, image.height as usize);
        let bytes = usize::from(format.bits_allocated / 8);
        let spp = usize::from(format.samples_per_pixel);
        let mut out = vec![0u8; width * height * spp * bytes];
        for row in 0..image.tiles_down() {
            for column in 0..image.tiles_across() {
                if image
                    .tile_index(column, row, 0)
                    .is_some_and(|i| image.tile_missing(i))
                {
                    continue;
                }
                let block = raw_block(
                    source,
                    image,
                    column,
                    row,
                    little_endian,
                    image.tile_width,
                    image.tile_height,
                )?;
                blit(
                    &mut out,
                    width,
                    height,
                    &block,
                    image.tile_width as usize,
                    image.tile_height as usize,
                    column as usize * image.tile_width as usize,
                    row as usize * image.tile_height as usize,
                    spp * bytes,
                );
            }
        }
        return Ok(SlideExtraImage {
            data: out,
            columns: image.width,
            rows: image.height,
            pixel_format: format,
        });
    }
    // Several JPEG / JPEG 2000 blocks: decode and assemble 8-bit samples.
    let (width, height) = (image.width as usize, image.height as usize);
    let mut out: Option<(Vec<u8>, usize)> = None;
    for row in 0..image.tiles_down() {
        for column in 0..image.tiles_across() {
            let Some(index) = image.tile_index(column, row, 0) else {
                continue;
            };
            if image.tile_missing(index) {
                continue;
            }
            let block = read_block_frame(
                source,
                image,
                column,
                row,
                little_endian,
                image.tile_width,
                image.tile_height,
            )?;
            let (pixels, spp, bw, bh) = if is_j2k_compression(image.compression) {
                let ycbcr = format.photometric_interpretation == "YBR_FULL";
                let (p, s, w, h) = codec::decode_j2k_pixels(&block, ycbcr)?;
                (p, s as usize, w as usize, h as usize)
            } else {
                let (p, s, w, h) =
                    codec::decode_jpeg_pixels(&block, format.photometric_interpretation == "RGB")?;
                (p, s as usize, w as usize, h as usize)
            };
            let (buffer, buffer_spp) = out.get_or_insert_with(|| {
                (
                    vec![if spp == 3 { 255 } else { 0 }; width * height * spp],
                    spp,
                )
            });
            if *buffer_spp != spp {
                return Err(SlideError::Format(
                    "the image's blocks differ in samples per pixel".into(),
                ));
            }
            blit(
                buffer,
                width,
                height,
                &pixels,
                bw,
                bh,
                column as usize * image.tile_width as usize,
                row as usize * image.tile_height as usize,
                spp,
            );
        }
    }
    let (data, spp) =
        out.ok_or_else(|| SlideError::Format("the image has no stored blocks".into()))?;
    Ok(SlideExtraImage {
        data,
        columns: image.width,
        rows: image.height,
        pixel_format: SlidePixelFormat {
            transfer_syntax_uid: TS_EXPLICIT_VR_LITTLE_ENDIAN,
            samples_per_pixel: spp as u16,
            photometric_interpretation: if spp == 3 { "RGB" } else { "MONOCHROME2" },
            bits_allocated: 8,
            bits_stored: 8,
            lossy_method: format.lossy_method,
        },
    })
}

/// Copies a `bw` x `bh` block of `pixel_bytes`-byte pixels into `out` (`width` x `height`) at
/// (`x0`, `y0`), clipped.
#[allow(clippy::too_many_arguments)]
fn blit(
    out: &mut [u8],
    width: usize,
    height: usize,
    block: &[u8],
    bw: usize,
    bh: usize,
    x0: usize,
    y0: usize,
    pixel_bytes: usize,
) {
    if x0 >= width || y0 >= height {
        return;
    }
    let copy_w = bw.min(width - x0);
    for y in 0..bh.min(height - y0) {
        let src = y * bw * pixel_bytes;
        let dst = ((y0 + y) * width + x0) * pixel_bytes;
        let len = copy_w * pixel_bytes;
        if src + len <= block.len() {
            out[dst..dst + len].copy_from_slice(&block[src..src + len]);
        }
    }
}
