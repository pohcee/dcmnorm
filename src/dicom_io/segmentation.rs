//! DICOM segmentations made of pixels: Segmentation Storage (`...66.4`, BINARY and FRACTIONAL) and
//! Label Map Segmentation Storage (`...66.7`), PS3.3 A.51 and C.8.20.
//!
//! [`read_segmentation`] reads a file's header, never its Pixel Data, and says what is in it: the
//! segments, and for every frame which segment it is of and where it lies. [`Segmentation::read_frame`]
//! then reads one frame. A one-bit frame may begin inside a byte, so no `(offset, length)` alone finds
//! it (which is why [`index_frames`] lists none for such files): [`Segmentation::frame_range`] gives the
//! bytes that hold it and [`Segmentation::decode_frame`] knows the bit it begins with.
//!
//! # Where a frame lies ([`SegmentationLayout`])
//!
//! - `Planes`: planes in the patient, in one Frame of Reference. They needn't be those of the images.
//! - `Image`: pixel for pixel on a frame of an image that has no such geometry (an X-ray, a cine).
//! - `Slide`: tiles of a total pixel matrix. In a `TILED_FULL` object their order alone says where they lie.
//!
//! A file that doesn't say it, or contradicts itself, is read all the same: `layout` is `None` and
//! `problem` says why, so that a caller can name the file and must not draw it.
//!
//! Rows, columns, tiles and frames count from 0 here, segments as the file numbers them.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;
use std::io::{Cursor, Read, Seek, SeekFrom};

use dcmnorm_core::Tag;
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, OpenFileOptions, ReadPreamble};
use serde_json::{json, Value as Json};

use super::derived_object::hex_color;
use super::frame_decoder::{decode_one_bit_frame, FrameDecodeError, FrameDecoder};
use super::frame_index::{index_frames, IndexFramesOptions, PixelFacts};
use super::io::{read_dicom_bytes, transcode_dcmnorm_object_owned, write_dicom_bytes};
use super::render::read_palette_channel;
use super::spatial_registration::{code_json, floats_of, items_of, sop_class_of, text_of, Item};
use super::types::ReadError;
#[cfg(not(target_arch = "wasm32"))]
use super::volume_export::VolumeGeometry;

mod annotations;
#[cfg(not(target_arch = "wasm32"))]
mod mask;
mod rtstruct;
pub mod shapes;
mod surface;
mod write;

pub use annotations::{
    build_annotations, read_annotations, SlideAnnotations, ANNOTATIONS_SOP_CLASS_UID,
};
#[cfg(not(target_arch = "wasm32"))]
pub use mask::{build_segmentation_from_mask, read_mask_volume, MaskSamples, MaskVolume};
pub use rtstruct::{
    build_structure_set, read_structure_set, segmentation_from_structure_set,
    structure_set_from_segmentation, StructureSet, STRUCTURE_SET_SOP_CLASS_UID,
};
#[cfg(not(target_arch = "wasm32"))]
pub use surface::surface_segmentation_from_segmentation;
pub use surface::{
    build_surface_segmentation, read_surface_segmentation, SurfaceSegmentation,
    SURFACE_SEGMENTATION_SOP_CLASS_UID,
};
#[cfg(test)]
pub(super) use write::srgb_to_cielab;
pub use write::{
    build_segmentation, build_segmentation_of_bytes, convert_segmentation, frame_length,
};

pub const SEGMENTATION_SOP_CLASS_UID: &str = uids::SEGMENTATION_STORAGE;
pub const LABEL_MAP_SEGMENTATION_SOP_CLASS_UID: &str = uids::LABEL_MAP_SEGMENTATION_STORAGE;

const EXPLICIT_VR_BIG_ENDIAN: &str = "1.2.840.10008.1.2.2";

/// How many source images are kept of those that a file names once for all frames, for each of them: with
/// very many frames only the first two of each.
const MAX_SHARED_SOURCES: usize = 1 << 24;

/// Whether [`read_segmentation`] reads objects of this SOP class.
pub fn is_segmentation_sop_class(uid: &str) -> bool {
    matches!(
        uid,
        SEGMENTATION_SOP_CLASS_UID | LABEL_MAP_SEGMENTATION_SOP_CLASS_UID
    )
}

#[derive(Debug)]
pub enum SegmentationError {
    /// Another SOP class: its UID.
    NotASegmentation(String),
    /// The object can't be a segmentation as it is.
    Invalid(String),
    /// Reading the source failed.
    Read(ReadError),
    /// There is no such frame: the frame asked for, and how many there are.
    NoSuchFrame { frame: usize, frames: usize },
    /// Frame `frame` can't be read or decoded.
    Frame { frame: usize, reason: String },
    /// The frames can't be put together as the volume asked for.
    Volume(String),
}

impl fmt::Display for SegmentationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotASegmentation(sop_class) => write!(
                f,
                "not a segmentation (SOP Class UID {sop_class:?}; expected {SEGMENTATION_SOP_CLASS_UID} or {LABEL_MAP_SEGMENTATION_SOP_CLASS_UID})"
            ),
            Self::Invalid(message) => write!(f, "invalid segmentation: {message}"),
            Self::Read(error) => write!(f, "failed to read the segmentation: {error}"),
            Self::NoSuchFrame { frame, frames } => {
                write!(f, "there is no frame {frame}: the segmentation has {frames}, from 0")
            }
            Self::Frame { frame, reason } => write!(f, "frame {frame}: {reason}"),
            Self::Volume(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for SegmentationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Read(error) => Some(error),
            _ => None,
        }
    }
}

/// Segmentation Type (0062,0001).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SegmentationKind {
    /// A frame is of one segment, its pixels 0 or 1.
    Binary,
    /// A frame is of one segment, its pixels 0 to `max_fractional_value`.
    Fractional,
    /// A frame is of all segments, a pixel the number of the one that it belongs to.
    LabelMap,
}

impl SegmentationKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Binary => "binary",
            Self::Fractional => "fractional",
            Self::LabelMap => "labelmap",
        }
    }
}

/// How the frames are tied to the images: see the module's documentation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SegmentationLayout {
    Planes,
    Image,
    Slide,
}

impl SegmentationLayout {
    pub fn name(self) -> &'static str {
        match self {
            Self::Planes => "planes",
            Self::Image => "image",
            Self::Slide => "slide",
        }
    }
}

/// An item of the Segment Sequence. The JSON members are the codes as `{codeValue,
/// codingSchemeDesignator, codeMeaning}`, or null.
#[derive(Clone, Debug, PartialEq)]
pub struct SegmentInfo {
    pub number: u16,
    pub label: Option<String>,
    pub description: Option<String>,
    pub category: Json,
    pub property_type: Json,
    pub anatomic_region: Json,
    /// MANUAL, SEMIAUTOMATIC or AUTOMATIC.
    pub algorithm_type: Option<String>,
    pub algorithm_name: Option<String>,
    pub algorithm_version: Option<String>,
    pub algorithm_family: Json,
    /// R, L, B (both) or U (one, not said which), from the code that modifies the type.
    pub laterality: Option<&'static str>,
    /// Recommended Display CIELab Value, or the palette's entry of a label map, as sRGB.
    pub color: Option<[u8; 3]>,
    pub tracking_id: Option<String>,
    pub tracking_uid: Option<String>,
}

impl SegmentInfo {
    fn to_json(&self) -> Json {
        json!({
            "number": self.number,
            "label": self.label,
            "description": self.description,
            "category": self.category,
            "type": self.property_type,
            "anatomicRegion": self.anatomic_region,
            "algorithmType": self.algorithm_type,
            "algorithmName": self.algorithm_name,
            "algorithmVersion": self.algorithm_version,
            "algorithmFamily": self.algorithm_family,
            "laterality": self.laterality,
            "color": self.color.map(hex_color),
            "trackingId": self.tracking_id,
            "trackingUid": self.tracking_uid,
        })
    }
}

/// An image that the segmentation names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SegmentationReference {
    pub sop_class_uid: Option<String>,
    pub sop_instance_uid: String,
    pub series_instance_uid: Option<String>,
}

/// What frames of several segments can have in common: the place they lie in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SegmentationPlane {
    /// The centre of the first pixel in patient coordinates, and the directions of a row and a column.
    Patient {
        position: [f64; 3],
        orientation: [f64; 6],
    },
    /// Frame `frame` of the image `references[source]`.
    Image { source: u32, frame: u32 },
    /// A focal plane of a slide, with its Z offset in micrometres if the file gives one.
    Slide { z_offset: Option<f64> },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SegmentationFrame {
    /// `None` in a label map, and where the file names none.
    pub segment: Option<u16>,
    /// In `planes`; `None` without a layout.
    pub plane: Option<u32>,
    /// `Slide`: the frame's first pixel in the total pixel matrix.
    pub column: u32,
    pub row: u32,
    /// The images that the frame was made from: in `references`, and which frame of it.
    pub sources: Vec<(u32, u32)>,
}

/// A segmentation's description, and what is needed to read its frames.
#[derive(Clone, Debug)]
pub struct Segmentation {
    pub kind: SegmentationKind,
    pub sop_class_uid: String,
    pub sop_instance_uid: Option<String>,
    pub series_instance_uid: Option<String>,
    pub study_instance_uid: Option<String>,
    pub frame_of_reference_uid: Option<String>,
    pub patient_id: Option<String>,
    pub content_label: Option<String>,
    pub content_description: Option<String>,
    pub content_creator: Option<String>,
    pub content_date: Option<String>,
    pub content_time: Option<String>,
    pub series_description: Option<String>,
    pub manufacturer: Option<String>,
    pub rows: u16,
    pub columns: u16,
    /// PROBABILITY or OCCUPANCY.
    pub fractional_type: Option<String>,
    /// The value of a pixel that is wholly in the segment. `Fractional` only.
    pub max_fractional_value: Option<u16>,
    /// Label map: the value of the pixels that belong to nothing, if the file names it.
    pub background: Option<u16>,
    /// YES, NO or UNDEFINED, if the file says so.
    pub segments_overlap: Option<String>,
    pub segments: Vec<SegmentInfo>,
    pub references: Vec<SegmentationReference>,
    pub layout: Option<SegmentationLayout>,
    /// Why there is no layout.
    pub problem: Option<String>,
    /// `Planes`: sorted along the normal when all are parallel, else as they come.
    pub planes: Vec<SegmentationPlane>,
    pub frames: Vec<SegmentationFrame>,
    /// Millimetres from one row to the next, and from one column to the next.
    pub pixel_spacing: Option<[f64; 2]>,
    pub slice_thickness: Option<f64>,
    pub spacing_between_slices: Option<f64>,
    /// `Slide`: columns and rows of the total pixel matrix.
    pub total_pixel_matrix: Option<[u32; 2]>,
    /// `Slide`: its first pixel in slide coordinates (millimetres).
    pub total_pixel_matrix_origin: Option<[f64; 2]>,
    pub slide_orientation: Option<[f64; 6]>,
    /// What the file does against the standard without being unreadable.
    pub warnings: Vec<String>,
    facts: PixelFacts,
    value_offset: u64,
    spans: Option<Vec<(u64, u64)>>,
    /// Of a file that is deflated as a whole, inflated: the offsets are in here.
    inflated: Option<Vec<u8>>,
}

/// The first item of the functional group `macro_tag`: the frame's own, else the shared one.
struct Groups<'a> {
    shared: Option<&'a Item>,
    per_frame: &'a [Item],
}

impl<'a> Groups<'a> {
    fn new(object: &'a Item) -> Self {
        Groups {
            shared: items_of(object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE).first(),
            per_frame: items_of(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE),
        }
    }

    fn get(&self, frame: usize, macro_tag: Tag) -> Option<&'a Item> {
        [self.per_frame.get(frame), self.shared]
            .into_iter()
            .flatten()
            .find_map(|item| items_of(item, macro_tag).first())
    }
}

fn number_of<T: std::str::FromStr>(item: &Item, tag: Tag) -> Option<T> {
    text_of(item, tag)?.split('\\').next()?.trim().parse().ok()
}

fn finite<const N: usize>(item: &Item, tag: Tag) -> Option<[f64; N]> {
    let values: [f64; N] = floats_of(item, tag)?.try_into().ok()?;
    values.iter().all(|v| v.is_finite()).then_some(values)
}

fn first_code(item: &Item, tag: Tag) -> Json {
    code_json(items_of(item, tag).first())
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn halves(orientation: [f64; 6]) -> ([f64; 3], [f64; 3]) {
    let [a, b, c, d, e, f] = orientation;
    ([a, b, c], [d, e, f])
}

/// The normal of a plane, or `None` when its two directions aren't of length 1 and at right angles.
fn normal_of(orientation: [f64; 6]) -> Option<[f64; 3]> {
    let (row, column) = halves(orientation);
    let unit = |v: [f64; 3]| (dot(v, v).sqrt() - 1.0).abs() < 0.01;
    (unit(row) && unit(column) && dot(row, column).abs() < 0.01).then(|| {
        [
            row[1] * column[2] - row[2] * column[1],
            row[2] * column[0] - row[0] * column[2],
            row[0] * column[1] - row[1] * column[0],
        ]
    })
}

/// A PCS value (CIELab under D50, scaled to 16 bits: C.10.7.1.1) as sRGB, clipped to its range.
pub(super) fn cielab_to_srgb(lab: [u16; 3]) -> [u8; 3] {
    let lightness = f64::from(lab[0]) * 100.0 / 65535.0;
    let a = f64::from(lab[1]) * 255.0 / 65535.0 - 128.0;
    let b = f64::from(lab[2]) * 255.0 / 65535.0 - 128.0;
    let fy = (lightness + 16.0) / 116.0;
    let linear = |t: f64| {
        if t > 6.0 / 29.0 {
            t * t * t
        } else {
            (116.0 * t - 16.0) * 27.0 / 24389.0
        }
    };
    let x = 0.9642 * linear(fy + a / 500.0);
    let y = linear(fy);
    let z = 0.8251 * linear(fy - b / 200.0);
    // From D50 to sRGB, with the Bradford adaptation to D65 in it.
    let rgb = [
        3.1338561 * x - 1.6168667 * y - 0.4906146 * z,
        -0.9787684 * x + 1.9161415 * y + 0.0334540 * z,
        0.0719453 * x - 0.2289914 * y + 1.4052427 * z,
    ];
    rgb.map(|value| {
        let value = if value <= 0.0031308 {
            12.92 * value
        } else {
            1.055 * value.powf(1.0 / 2.4) - 0.055
        };
        (value * 255.0).round().clamp(0.0, 255.0) as u8
    })
}

/// The colour that a label map's palette has for each value, if it has one.
fn palette_of(object: &DefaultDicomObject) -> impl Fn(u16) -> Option<[u8; 3]> {
    let channel = |descriptor, data| read_palette_channel(object, descriptor, data).ok();
    let channels = (text_of(object, tags::PHOTOMETRIC_INTERPRETATION).as_deref()
        == Some("PALETTE COLOR"))
    .then(|| {
        Some([
            channel(
                tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
                tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DATA,
            )?,
            channel(
                tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
                tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DATA,
            )?,
            channel(
                tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
                tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DATA,
            )?,
        ])
    })
    .flatten();
    move |value| {
        let mut color = [0; 3];
        for (to, channel) in color.iter_mut().zip(channels.as_ref()?) {
            let at = i64::from(value) - i64::from(channel.first_mapped);
            *to = *channel.values.get(usize::try_from(at).ok()?)?;
        }
        Some(color)
    }
}

/// Reads the description of the segmentation in `source` (a Part 10 file, from its start). Pixel
/// Data isn't read, except where the whole file is deflated: that is inflated and kept.
pub fn read_segmentation<R: Read + Seek + ?Sized>(
    source: &mut R,
) -> Result<Segmentation, SegmentationError> {
    let options = IndexFramesOptions::default();
    let mut inflated = None;
    let index = match index_frames(source, &options) {
        Err(ReadError::UnsupportedTransferSyntax { uid })
            if uid == uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN =>
        {
            let bytes = inflate(source)?;
            let index = index_frames(&mut Cursor::new(&bytes), &options);
            inflated = Some(bytes);
            index
        }
        other => other,
    }
    .map_err(SegmentationError::Read)?;
    let Some(facts) = index.pixel else {
        return Err(no_pixel_data(source, inflated.as_deref()));
    };
    let object = OpenFileOptions::new()
        .read_preamble(ReadPreamble::Always)
        .from_reader(index.header.as_slice())
        .map_err(SegmentationError::Read)?;
    let mut segmentation = describe(&object, facts)?;
    segmentation.value_offset = index.value_offset;
    segmentation.spans = index.spans;
    segmentation.inflated = inflated;
    if !index.complete {
        segmentation
            .warnings
            .push("the file ends before its last frame does".to_owned());
    }
    Ok(segmentation)
}

/// The Part 10 bytes of a deflated `source` as Explicit VR Little Endian.
fn inflate<R: Read + Seek + ?Sized>(source: &mut R) -> Result<Vec<u8>, SegmentationError> {
    let io = |source, context| SegmentationError::Read(ReadError::Io { source, context });
    let mut bytes = Vec::new();
    source
        .seek(SeekFrom::Start(0))
        .map_err(|e| io(e, "seeking to the source's start"))?;
    source
        .read_to_end(&mut bytes)
        .map_err(|e| io(e, "reading a deflated file"))?;
    let object = read_dicom_bytes(&bytes).map_err(SegmentationError::Read)?;
    let mut object = transcode_dcmnorm_object_owned(object, uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .map_err(|e| SegmentationError::Invalid(e.to_string()))?;
    write_dicom_bytes(&mut object).map_err(|e| SegmentationError::Invalid(e.to_string()))
}

/// Why an object without Pixel Data isn't read: it may well be something else altogether.
fn no_pixel_data<R: Read + Seek + ?Sized>(
    source: &mut R,
    inflated: Option<&[u8]>,
) -> SegmentationError {
    let mut bytes = Vec::new();
    let read = match inflated {
        Some(bytes) => read_dicom_bytes(bytes),
        None => {
            let _ = source.seek(SeekFrom::Start(0));
            let _ = source.read_to_end(&mut bytes);
            read_dicom_bytes(&bytes)
        }
    };
    match read.map(|object| sop_class_of(&object)) {
        Ok(sop_class) if !is_segmentation_sop_class(&sop_class) => {
            SegmentationError::NotASegmentation(sop_class)
        }
        _ => SegmentationError::Invalid("it has no Pixel Data".to_owned()),
    }
}

fn describe(
    object: &DefaultDicomObject,
    facts: PixelFacts,
) -> Result<Segmentation, SegmentationError> {
    let invalid = |message: String| Err(SegmentationError::Invalid(message));
    let sop_class = sop_class_of(object);
    if !is_segmentation_sop_class(&sop_class) {
        return Err(SegmentationError::NotASegmentation(sop_class));
    }
    let label_map_class = sop_class == LABEL_MAP_SEGMENTATION_SOP_CLASS_UID;
    let mut warnings = Vec::new();
    let kind = match text_of(object, tags::SEGMENTATION_TYPE).as_deref() {
        Some("BINARY") => SegmentationKind::Binary,
        Some("FRACTIONAL") => SegmentationKind::Fractional,
        Some("LABELMAP") => SegmentationKind::LabelMap,
        None if label_map_class => {
            warnings.push("Segmentation Type is missing".to_owned());
            SegmentationKind::LabelMap
        }
        Some(other) => return invalid(format!("Segmentation Type {other:?} is not known")),
        None => return invalid("Segmentation Type is missing".to_owned()),
    };
    if (kind == SegmentationKind::LabelMap) != label_map_class {
        warnings.push(format!(
            "a {} segmentation doesn't belong in SOP Class {sop_class}",
            kind.name()
        ));
    }
    let bits_fit = match (kind, facts.bits_allocated) {
        (SegmentationKind::Binary, 1) | (SegmentationKind::Fractional, 8) => true,
        (SegmentationKind::LabelMap, 8 | 16) => true,
        // Seen in files of older writers.
        (SegmentationKind::Binary, 8) => {
            warnings.push("a binary segmentation with 8 bits for a pixel".to_owned());
            true
        }
        _ => false,
    };
    if !bits_fit || facts.samples_per_pixel != 1 {
        return invalid(format!(
            "a {} segmentation can't have {} bits and {} samples for a pixel",
            kind.name(),
            facts.bits_allocated,
            facts.samples_per_pixel
        ));
    }
    if facts.rows == 0 || facts.columns == 0 {
        return invalid("its frames have no pixels".to_owned());
    }
    let max_fractional_value = (kind == SegmentationKind::Fractional).then(|| {
        number_of(object, tags::MAXIMUM_FRACTIONAL_VALUE)
            .filter(|&value| value > 0)
            .unwrap_or_else(|| {
                warnings.push("Maximum Fractional Value is missing: taken as 255".to_owned());
                255
            })
    });

    let mut segmentation = Segmentation {
        kind,
        sop_class_uid: sop_class,
        sop_instance_uid: text_of(object, tags::SOP_INSTANCE_UID),
        series_instance_uid: text_of(object, tags::SERIES_INSTANCE_UID),
        study_instance_uid: text_of(object, tags::STUDY_INSTANCE_UID),
        frame_of_reference_uid: text_of(object, tags::FRAME_OF_REFERENCE_UID),
        patient_id: text_of(object, tags::PATIENT_ID),
        content_label: text_of(object, tags::CONTENT_LABEL),
        content_description: text_of(object, tags::CONTENT_DESCRIPTION),
        content_creator: text_of(object, tags::CONTENT_CREATOR_NAME),
        content_date: text_of(object, tags::CONTENT_DATE),
        content_time: text_of(object, tags::CONTENT_TIME),
        series_description: text_of(object, tags::SERIES_DESCRIPTION),
        manufacturer: text_of(object, tags::MANUFACTURER),
        rows: facts.rows,
        columns: facts.columns,
        fractional_type: text_of(object, tags::SEGMENTATION_FRACTIONAL_TYPE),
        max_fractional_value,
        background: (kind == SegmentationKind::LabelMap)
            .then(|| number_of(object, tags::PIXEL_PADDING_VALUE))
            .flatten(),
        segments_overlap: text_of(object, tags::SEGMENTS_OVERLAP),
        segments: segments_of(object, &mut warnings),
        references: Vec::new(),
        layout: None,
        problem: None,
        planes: Vec::new(),
        frames: vec![SegmentationFrame::default(); facts.number_of_frames as usize],
        pixel_spacing: None,
        slice_thickness: None,
        spacing_between_slices: None,
        total_pixel_matrix: None,
        total_pixel_matrix_origin: None,
        slide_orientation: None,
        warnings,
        facts,
        value_offset: 0,
        spans: None,
        inflated: None,
    };
    let groups = Groups::new(object);
    segmentation.read_references(object, &groups);
    let laid_out = segmentation
        .read_frame_segments(&groups)
        .and_then(|()| segmentation.lay_out(object, &groups));
    match laid_out {
        Ok(layout) => {
            segmentation.layout = Some(layout);
            segmentation.note_repeated_frames();
        }
        Err(problem) => {
            segmentation.problem = Some(problem);
            segmentation.planes.clear();
            for frame in &mut segmentation.frames {
                (frame.plane, frame.column, frame.row) = (None, 0, 0);
            }
        }
    }
    Ok(segmentation)
}

fn segments_of(object: &DefaultDicomObject, warnings: &mut Vec<String>) -> Vec<SegmentInfo> {
    let palette = palette_of(object);
    let mut segments: Vec<SegmentInfo> = Vec::new();
    for (at, item) in items_of(object, tags::SEGMENT_SEQUENCE).iter().enumerate() {
        let Some(number) = number_of::<u16>(item, tags::SEGMENT_NUMBER) else {
            warnings.push(format!("segment {} of the list has no number", at + 1));
            continue;
        };
        if segments.iter().any(|segment| segment.number == number) {
            warnings.push(format!("segment number {number} is there twice"));
            continue;
        }
        let algorithm =
            items_of(item, tags::SEGMENTATION_ALGORITHM_IDENTIFICATION_SEQUENCE).first();
        let lab = text_of(item, tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE).and_then(|text| {
            let values: Option<Vec<u16>> =
                text.split('\\').map(|v| v.trim().parse().ok()).collect();
            <[u16; 3]>::try_from(values?).ok()
        });
        segments.push(SegmentInfo {
            number,
            label: text_of(item, tags::SEGMENT_LABEL),
            description: text_of(item, tags::SEGMENT_DESCRIPTION),
            category: first_code(item, tags::SEGMENTED_PROPERTY_CATEGORY_CODE_SEQUENCE),
            property_type: first_code(item, tags::SEGMENTED_PROPERTY_TYPE_CODE_SEQUENCE),
            anatomic_region: first_code(item, tags::ANATOMIC_REGION_SEQUENCE),
            algorithm_type: text_of(item, tags::SEGMENT_ALGORITHM_TYPE),
            algorithm_name: text_of(item, tags::SEGMENT_ALGORITHM_NAME)
                .or_else(|| text_of(algorithm?, tags::ALGORITHM_NAME)),
            algorithm_version: algorithm.and_then(|a| text_of(a, tags::ALGORITHM_VERSION)),
            algorithm_family: algorithm.map_or(Json::Null, |a| {
                first_code(a, tags::ALGORITHM_FAMILY_CODE_SEQUENCE)
            }),
            laterality: items_of(item, tags::SEGMENTED_PROPERTY_TYPE_CODE_SEQUENCE)
                .first()
                .and_then(|kind| {
                    let modifier = tags::SEGMENTED_PROPERTY_TYPE_MODIFIER_CODE_SEQUENCE;
                    write::laterality_of(kind, modifier)
                }),
            color: lab.map(cielab_to_srgb).or_else(|| palette(number)),
            tracking_id: text_of(item, tags::TRACKING_ID),
            tracking_uid: text_of(item, tags::TRACKING_UID),
        });
    }
    if segments.is_empty() {
        warnings.push("it describes no segments".to_owned());
    }
    segments
}

/// Positions and directions as whole numbers (a thousandth of a millimetre, a hundred-thousandth),
/// so that the frames of one plane are found with a map.
fn plane_key(position: [f64; 3], orientation: [f64; 6]) -> ([i64; 3], [i64; 6]) {
    (
        position.map(|v| (v * 1e3).round() as i64),
        orientation.map(|v| (v * 1e5).round() as i64),
    )
}

impl Segmentation {
    /// The images named by the object and by each of its frames.
    fn read_references(&mut self, object: &DefaultDicomObject, groups: &Groups<'_>) {
        let mut known: HashMap<String, u32> = HashMap::new();
        let mut add = |list: &mut Vec<SegmentationReference>, item: &Item, series: Option<&str>| {
            let sop_instance_uid = text_of(item, tags::REFERENCED_SOP_INSTANCE_UID)?;
            Some(*known.entry(sop_instance_uid.clone()).or_insert_with(|| {
                list.push(SegmentationReference {
                    sop_class_uid: text_of(item, tags::REFERENCED_SOP_CLASS_UID),
                    sop_instance_uid,
                    series_instance_uid: series.map(str::to_owned),
                });
                list.len() as u32 - 1
            }))
        };
        for series in items_of(object, tags::REFERENCED_SERIES_SEQUENCE) {
            let uid = text_of(series, tags::SERIES_INSTANCE_UID);
            for item in items_of(series, tags::REFERENCED_INSTANCE_SEQUENCE) {
                add(&mut self.references, item, uid.as_deref());
            }
        }
        fn derivations_of(item: Option<&Item>) -> &[Item] {
            item.map_or(&[], |item| items_of(item, tags::DERIVATION_IMAGE_SEQUENCE))
        }
        // Said once for all frames, several images are those of the whole: 3D Slicer lists its volume's.
        // A frame with a position lies there then, on none of them in particular.
        let shared = derivations_of(groups.shared);
        let shared_images: usize = shared
            .iter()
            .map(|item| items_of(item, tags::SOURCE_IMAGE_SEQUENCE).len())
            .sum();
        // What is said once is read once, however many frames there are.
        let mut of_shared: Option<Vec<(u32, u32)>> = None;
        let most = (MAX_SHARED_SOURCES / self.frames.len().max(1)).max(2);
        for at in 0..self.frames.len() {
            let own = derivations_of(groups.per_frame.get(at));
            let is_of_all = own.is_empty()
                && shared_images > 1
                && [
                    tags::PLANE_POSITION_SEQUENCE,
                    tags::PLANE_POSITION_SLIDE_SEQUENCE,
                ]
                .iter()
                .any(|&tag| groups.get(at, tag).is_some());
            let mut read = |derivations: &[Item]| {
                let mut sources = Vec::new();
                for derivation in derivations {
                    for item in items_of(derivation, tags::SOURCE_IMAGE_SEQUENCE) {
                        let Some(source) = add(&mut self.references, item, None) else {
                            continue;
                        };
                        let numbers = text_of(item, tags::REFERENCED_FRAME_NUMBER)
                            .unwrap_or_else(|| "1".to_owned());
                        let numbers = numbers.split('\\').filter_map(|n| n.trim().parse().ok());
                        sources.extend(numbers.map(|n: u32| (source, n.saturating_sub(1))));
                    }
                }
                sources
            };
            self.frames[at].sources = if own.is_empty() {
                let all = of_shared.get_or_insert_with(|| read(shared));
                if is_of_all {
                    continue;
                }
                all[..all.len().min(most)].to_vec()
            } else {
                read(own)
            };
        }
        for item in items_of(object, tags::SOURCE_IMAGE_SEQUENCE) {
            add(&mut self.references, item, None);
        }
    }

    /// Which segment each frame is of. An error is a problem of the whole object.
    fn read_frame_segments(&mut self, groups: &Groups<'_>) -> Result<(), String> {
        let (frames, items) = (self.frames.len(), groups.per_frame.len());
        if items != 0 && items != frames {
            return Err(format!("it has {frames} frames, but describes {items}"));
        }
        if self.kind == SegmentationKind::LabelMap {
            return Ok(());
        }
        let known: HashSet<_> = self.segments.iter().map(|s| s.number).collect();
        let mut unknown = BTreeSet::new();
        for (at, frame) in self.frames.iter_mut().enumerate() {
            frame.segment = groups
                .get(at, tags::SEGMENT_IDENTIFICATION_SEQUENCE)
                .and_then(|item| number_of(item, tags::REFERENCED_SEGMENT_NUMBER));
            if let Some(number) = frame.segment {
                if !known.contains(&number) {
                    unknown.insert(number);
                }
            }
        }
        for number in unknown {
            self.warnings.push(format!(
                "frames are of segment {number}, which isn't described"
            ));
        }
        Ok(())
    }

    fn require_segments(&self) -> Result<(), String> {
        let missing = self.kind != SegmentationKind::LabelMap
            && self.frames.iter().any(|frame| frame.segment.is_none());
        match self.frames.iter().position(|f| f.segment.is_none()) {
            Some(at) if missing => Err(format!("frame {at} doesn't say which segment it is of")),
            _ => Ok(()),
        }
    }

    fn lay_out(
        &mut self,
        object: &DefaultDicomObject,
        groups: &Groups<'_>,
    ) -> Result<SegmentationLayout, String> {
        let organization = text_of(object, tags::DIMENSION_ORGANIZATION_TYPE);
        let count = |tag| (0..self.frames.len()).any(|at| groups.get(at, tag).is_some());
        if object.get(tags::TOTAL_PIXEL_MATRIX_COLUMNS).is_some()
            || matches!(organization.as_deref(), Some("TILED_FULL" | "TILED_SPARSE"))
            || count(tags::PLANE_POSITION_SLIDE_SEQUENCE)
        {
            self.lay_out_slide(
                object,
                groups,
                organization.as_deref() == Some("TILED_FULL"),
            )?;
            return Ok(SegmentationLayout::Slide);
        }
        let planes = count(tags::PLANE_POSITION_SEQUENCE);
        self.require_segments()?;
        if planes {
            self.lay_out_planes(groups)?;
            return Ok(SegmentationLayout::Planes);
        }
        self.lay_out_images()?;
        Ok(SegmentationLayout::Image)
    }

    /// Pixel spacing and the like, which all frames have to share.
    fn read_measures(&mut self, groups: &Groups<'_>) -> Result<(), String> {
        for at in 0..self.frames.len() {
            let measures = groups.get(at, tags::PIXEL_MEASURES_SEQUENCE);
            let spacing = measures
                .and_then(|item| finite::<2>(item, tags::PIXEL_SPACING))
                .filter(|spacing| spacing.iter().all(|&v| v > 0.0))
                .ok_or_else(|| format!("frame {at} has no pixel spacing"))?;
            let same = |a: [f64; 2], b: [f64; 2]| {
                a.iter()
                    .zip(b)
                    .all(|(a, b)| (a - b).abs() <= 1e-4 * b.abs())
            };
            if self
                .pixel_spacing
                .is_some_and(|first| !same(first, spacing))
            {
                return Err("its frames have different pixel spacings".to_owned());
            }
            if at == 0 {
                self.pixel_spacing = Some(spacing);
                let positive = |tag| {
                    measures
                        .and_then(|item| finite::<1>(item, tag))
                        .map(|[value]| value)
                        .filter(|&value| value > 0.0)
                };
                self.slice_thickness = positive(tags::SLICE_THICKNESS);
                self.spacing_between_slices = positive(tags::SPACING_BETWEEN_SLICES);
            }
        }
        Ok(())
    }

    fn lay_out_planes(&mut self, groups: &Groups<'_>) -> Result<(), String> {
        if self.frame_of_reference_uid.is_none() {
            return Err(
                "its frames have positions in the patient, but it names no frame of reference"
                    .to_owned(),
            );
        }
        self.read_measures(groups)?;
        let mut known: HashMap<_, u32> = HashMap::new();
        let mut found: Vec<([f64; 3], [f64; 6], [f64; 3])> = Vec::new();
        for (at, frame) in self.frames.iter_mut().enumerate() {
            let position = groups
                .get(at, tags::PLANE_POSITION_SEQUENCE)
                .and_then(|item| finite::<3>(item, tags::IMAGE_POSITION_PATIENT))
                .ok_or_else(|| format!("frame {at} has no position in the patient"))?;
            let orientation = groups
                .get(at, tags::PLANE_ORIENTATION_SEQUENCE)
                .and_then(|item| finite::<6>(item, tags::IMAGE_ORIENTATION_PATIENT))
                .ok_or_else(|| format!("frame {at} has no orientation in the patient"))?;
            let normal = normal_of(orientation).ok_or_else(|| {
                format!("the orientation of frame {at} isn't two directions at right angles")
            })?;
            let plane = *known
                .entry(plane_key(position, orientation))
                .or_insert_with(|| {
                    found.push((position, orientation, normal));
                    found.len() as u32 - 1
                });
            frame.plane = Some(plane);
        }
        let first = found[0].2;
        let parallel = found.iter().all(|(_, _, n)| dot(*n, first) > 1.0 - 1e-4);
        let mut order: Vec<usize> = (0..found.len()).collect();
        if parallel {
            order.sort_by(|&a, &b| dot(found[a].0, first).total_cmp(&dot(found[b].0, first)));
        }
        let mut new_place = vec![0; found.len()];
        for (place, &old) in order.iter().enumerate() {
            new_place[old] = place as u32;
        }
        for frame in &mut self.frames {
            frame.plane = frame.plane.map(|plane| new_place[plane as usize]);
        }
        self.planes = order
            .iter()
            .map(|&at| SegmentationPlane::Patient {
                position: found[at].0,
                orientation: found[at].1,
            })
            .collect();
        Ok(())
    }

    fn lay_out_images(&mut self) -> Result<(), String> {
        if self.frame_of_reference_uid.is_some() {
            // A.51.5.1 wants planes then; without them only the images can say where the pixels are.
            self.warnings.push(
                "it names a frame of reference, but its frames have no positions in it".to_owned(),
            );
        }
        let mut known: HashMap<(u32, u32), u32> = HashMap::new();
        let mut several = false;
        for (at, frame) in self.frames.iter_mut().enumerate() {
            let &source = frame.sources.first().ok_or_else(|| {
                format!("frame {at} has no position and names no image that it belongs to")
            })?;
            several |= frame.sources.len() > 1;
            frame.plane = Some(*known.entry(source).or_insert_with(|| {
                self.planes.push(SegmentationPlane::Image {
                    source: source.0,
                    frame: source.1,
                });
                self.planes.len() as u32 - 1
            }));
        }
        if several {
            self.warnings.push(
                "frames without a position name several images: each is taken for the first's"
                    .to_owned(),
            );
        }
        Ok(())
    }

    fn lay_out_slide(
        &mut self,
        object: &DefaultDicomObject,
        groups: &Groups<'_>,
        full: bool,
    ) -> Result<(), String> {
        let size = |tag| number_of::<u32>(object, tag).filter(|&n| n > 0);
        let (columns, rows) = size(tags::TOTAL_PIXEL_MATRIX_COLUMNS)
            .zip(size(tags::TOTAL_PIXEL_MATRIX_ROWS))
            .ok_or("its frames are tiles, but the size of the whole is missing")?;
        self.total_pixel_matrix = Some([columns, rows]);
        self.slide_orientation = finite(object, tags::IMAGE_ORIENTATION_SLIDE);
        self.total_pixel_matrix_origin = items_of(object, tags::TOTAL_PIXEL_MATRIX_ORIGIN_SEQUENCE)
            .first()
            .and_then(|item| {
                let [x] = finite(item, tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM)?;
                let [y] = finite(item, tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM)?;
                Some([x, y])
            });
        self.read_measures(groups)?;
        if full {
            return self.lay_out_tiled_full(object, [columns, rows]);
        }
        self.require_segments()?;
        let mut known: HashMap<i64, u32> = HashMap::new();
        for (at, frame) in self.frames.iter_mut().enumerate() {
            let place = groups.get(at, tags::PLANE_POSITION_SLIDE_SEQUENCE);
            // From 1 in the file.
            let from_one = |tag| place.and_then(|item| number_of::<u32>(item, tag)?.checked_sub(1));
            let (column, row) = from_one(tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX)
                .zip(from_one(tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX))
                .ok_or_else(|| format!("frame {at} has no place in the total pixel matrix"))?;
            if column >= columns || row >= rows {
                return Err(format!("frame {at} lies outside the total pixel matrix"));
            }
            (frame.column, frame.row) = (column, row);
            let z_offset = place
                .and_then(|item| finite::<1>(item, tags::Z_OFFSET_IN_SLIDE_COORDINATE_SYSTEM))
                .map(|[z]| z);
            let key = (z_offset.unwrap_or(0.0) * 1e3).round() as i64;
            frame.plane = Some(*known.entry(key).or_insert_with(|| {
                self.planes.push(SegmentationPlane::Slide { z_offset });
                self.planes.len() as u32 - 1
            }));
        }
        Ok(())
    }

    /// C.7.6.17.3: tiles along a row, then the rows, the focal planes, the optical paths and the
    /// segments by their number.
    fn lay_out_tiled_full(
        &mut self,
        object: &DefaultDicomObject,
        [columns, rows]: [u32; 2],
    ) -> Result<(), String> {
        let count = |tag| number_of::<u64>(object, tag).unwrap_or(1).max(1);
        if count(tags::NUMBER_OF_OPTICAL_PATHS) > 1 {
            return Err("its tiles are of several optical paths".to_owned());
        }
        let focal_planes = count(tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES);
        let mut numbers: Vec<u16> = self.segments.iter().map(|s| s.number).collect();
        numbers.sort_unstable();
        let each_of_a_segment = self.kind != SegmentationKind::LabelMap;
        let groups = if each_of_a_segment {
            numbers.len() as u64
        } else {
            1
        };
        let across = u64::from(columns.div_ceil(u32::from(self.columns)));
        let down = u64::from(rows.div_ceil(u32::from(self.rows)));
        let expected = across
            .checked_mul(down)
            .and_then(|n| n.checked_mul(focal_planes))
            .and_then(|n| n.checked_mul(groups));
        if expected != Some(self.frames.len() as u64) {
            return Err(format!(
                "it says that it holds every tile ({across} x {down}, {focal_planes} focal planes, {groups} segments), but it has {} frames",
                self.frames.len()
            ));
        }
        for (at, frame) in self.frames.iter_mut().enumerate() {
            let at = at as u64;
            let tile = at % (across * down);
            frame.column = (tile % across) as u32 * u32::from(self.columns);
            frame.row = (tile / across) as u32 * u32::from(self.rows);
            let layer = at / (across * down);
            frame.plane = Some((layer % focal_planes) as u32);
            if each_of_a_segment {
                frame.segment = Some(numbers[(layer / focal_planes) as usize]);
            }
        }
        self.planes = vec![SegmentationPlane::Slide { z_offset: None }; focal_planes as usize];
        Ok(())
    }

    /// Two frames of one segment in one place: moments of a 4D scan, or a mistake.
    fn note_repeated_frames(&mut self) {
        let mut seen = std::collections::HashSet::new();
        let repeated = self
            .frames
            .iter()
            .filter(|f| !seen.insert((f.segment, f.plane, f.column, f.row)))
            .count();
        if repeated > 0 {
            self.warnings.push(format!(
                "{repeated} frames lie where another frame of the same segment is"
            ));
        }
    }

    /// Bytes of a pixel that `decode_frame` gives: 2 in a label map of 16 bits, else 1.
    pub fn bytes_per_pixel(&self) -> usize {
        if self.facts.bits_allocated == 16 {
            2
        } else {
            1
        }
    }

    /// The file's own.
    pub fn transfer_syntax_uid(&self) -> &str {
        if self.inflated.is_some() {
            return uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN;
        }
        &self.facts.transfer_syntax_uid
    }

    fn pixels(&self) -> usize {
        usize::from(self.rows) * usize::from(self.columns)
    }

    fn check_frame(&self, frame: usize) -> Result<(), SegmentationError> {
        let frames = self.frames.len();
        if frame >= frames {
            return Err(SegmentationError::NoSuchFrame { frame, frames });
        }
        Ok(())
    }

    /// The bytes that hold frame `frame`, and the bit of the first one that it begins with.
    fn place_of(&self, frame: usize) -> Result<(u64, u64, u32), SegmentationError> {
        self.check_frame(frame)?;
        if self.facts.bits_allocated == 1 && !self.facts.encapsulated {
            // index_frames has checked that all frames fit in the value.
            let pixels = self.pixels() as u64;
            let first = frame as u64 * pixels;
            let start = first / 8;
            let end = (first + pixels).div_ceil(8);
            return Ok((self.value_offset + start, end - start, (first % 8) as u32));
        }
        let fail = |reason: &str| SegmentationError::Frame {
            frame,
            reason: reason.to_owned(),
        };
        let spans = self
            .spans
            .as_ref()
            .ok_or_else(|| fail("where the frames are in the file can't be told"))?;
        let &(offset, length) = spans
            .get(frame)
            .ok_or_else(|| fail("the file ends before it"))?;
        Ok((offset, length, 0))
    }

    /// The bytes of the source to read for [`Self::decode_frame`]: `(offset, length)`. Two frames
    /// can share a byte. `None` when nothing has to be read, because the file was deflated as a whole
    /// and is held in here: `decode_frame` then ignores the bytes that it is given.
    pub fn frame_range(&self, frame: usize) -> Result<Option<(u64, u64)>, SegmentationError> {
        let (offset, length, _) = self.place_of(frame)?;
        Ok(self.inflated.is_none().then_some((offset, length)))
    }

    /// The pixels of frame `frame` from the bytes of its [`Self::frame_range`], row by row: 0 or 1 in a
    /// binary segmentation, the stored value in a fractional one, the segment's number in a label map
    /// (little-endian, [`Self::bytes_per_pixel`] each).
    pub fn decode_frame(&self, frame: usize, bytes: &[u8]) -> Result<Vec<u8>, SegmentationError> {
        let (offset, length, first_bit) = self.place_of(frame)?;
        let fail = |reason: String| SegmentationError::Frame { frame, reason };
        let bytes = match &self.inflated {
            Some(all) => usize::try_from(offset)
                .ok()
                .zip(usize::try_from(length).ok())
                .and_then(|(start, length)| all.get(start..start.checked_add(length)?))
                .ok_or_else(|| fail("the file ends inside it".to_owned()))?,
            None => bytes,
        };
        if bytes.len() as u64 != length {
            return Err(fail(format!(
                "{} bytes were given, it takes {length}",
                bytes.len()
            )));
        }
        let failed = |error: FrameDecodeError| fail(error.to_string());
        if self.facts.bits_allocated == 1 {
            if self.facts.transfer_syntax_uid == EXPLICIT_VR_BIG_ENDIAN {
                return Err(fail(
                    "one-bit pixels in Explicit VR Big Endian aren't supported".to_owned(),
                ));
            }
            if self.pixels() > FrameDecoder::MAX_NATIVE_FRAME_BYTES {
                return Err(fail("it has too many pixels".to_owned()));
            }
            let packed = if self.facts.encapsulated {
                Cow::Owned(decode_one_bit_frame(&self.facts, bytes).map_err(failed)?)
            } else {
                Cow::Borrowed(bytes)
            };
            return unpack(&packed, first_bit as usize, self.pixels())
                .ok_or_else(|| fail("it has too few pixels".to_owned()));
        }
        // Label maps with a palette are read for their numbers, not their colours.
        let facts = PixelFacts {
            photometric_interpretation: "MONOCHROME2".to_owned(),
            pixel_representation: 0,
            ..self.facts.clone()
        };
        let mut decoder =
            FrameDecoder::with_max_frame_bytes(&facts, FrameDecoder::MAX_NATIVE_FRAME_BYTES)
                .map_err(failed)?;
        let mut samples = vec![0; decoder.frame_bytes()];
        decoder.decode_into(bytes, &mut samples).map_err(failed)?;
        if self.facts.bits_allocated == 16 {
            return Ok(samples);
        }
        let binary = self.kind == SegmentationKind::Binary;
        Ok(samples
            .iter()
            .step_by(2)
            .map(|&value| if binary { u8::from(value != 0) } else { value })
            .collect())
    }

    /// Reads and decodes frame `frame` of `source`, the one that the segmentation was read from.
    pub fn read_frame<R: Read + Seek + ?Sized>(
        &self,
        source: &mut R,
        frame: usize,
    ) -> Result<Vec<u8>, SegmentationError> {
        let mut bytes = Vec::new();
        if let Some((offset, length)) = self.frame_range(frame)? {
            let read = source
                .seek(SeekFrom::Start(offset))
                .and_then(|_| source.take(length).read_to_end(&mut bytes));
            match read {
                Ok(read) if read as u64 == length => {}
                Ok(_) => {
                    let reason = "the file ends inside it".to_owned();
                    return Err(SegmentationError::Frame { frame, reason });
                }
                Err(source) => {
                    let context = "reading a frame";
                    return Err(SegmentationError::Read(ReadError::Io { source, context }));
                }
            }
        }
        self.decode_frame(frame, &bytes)
    }

    /// The pixels of several frames, one after the other as they are asked for.
    pub fn read_frames<R: Read + Seek + ?Sized>(
        &self,
        source: &mut R,
        frames: &[usize],
    ) -> Result<Vec<u8>, SegmentationError> {
        let mut pixels = Vec::new();
        for &frame in frames {
            pixels.extend(self.read_frame(source, frame)?);
        }
        Ok(pixels)
    }

    /// The description as JSON (`docs/cli.md`, "Describe a segmentation"). What there is of every frame
    /// is in one list per member, which stays small with thousands of frames.
    pub fn to_json(&self) -> Json {
        let mut frames_of: HashMap<_, usize> = HashMap::new();
        for frame in &self.frames {
            *frames_of.entry(frame.segment).or_default() += 1;
        }
        let codes = |segment: &SegmentInfo| {
            let frames = (self.kind != SegmentationKind::LabelMap)
                .then(|| frames_of.get(&Some(segment.number)).copied().unwrap_or(0));
            let mut words = segment.to_json();
            words["frames"] = json!(frames);
            words
        };
        let planes = self.planes.iter().map(|plane| match plane {
            SegmentationPlane::Patient {
                position,
                orientation,
            } => json!({ "position": position, "orientation": orientation }),
            SegmentationPlane::Image { source, frame } => {
                json!({ "source": source, "sourceFrame": frame })
            }
            SegmentationPlane::Slide { z_offset } => json!({ "zOffset": z_offset }),
        });
        let references = self.references.iter().map(|reference| {
            json!({
                "sopClassUid": reference.sop_class_uid,
                "sopInstanceUid": reference.sop_instance_uid,
                "seriesInstanceUid": reference.series_instance_uid,
            })
        });
        let each = |of: &dyn Fn(&SegmentationFrame) -> i64| -> Vec<i64> {
            self.frames.iter().map(of).collect()
        };
        let slide = self.layout == Some(SegmentationLayout::Slide);
        let first = |f: &SegmentationFrame| f.sources.first().copied();
        json!({
            "type": self.kind.name(),
            "sopClassUid": self.sop_class_uid,
            "sopInstanceUid": self.sop_instance_uid,
            "seriesInstanceUid": self.series_instance_uid,
            "studyInstanceUid": self.study_instance_uid,
            "frameOfReferenceUid": self.frame_of_reference_uid,
            "transferSyntaxUid": self.transfer_syntax_uid(),
            "patientId": self.patient_id,
            "contentLabel": self.content_label,
            "contentDescription": self.content_description,
            "contentCreator": self.content_creator,
            "contentDate": self.content_date,
            "contentTime": self.content_time,
            "seriesDescription": self.series_description,
            "manufacturer": self.manufacturer,
            "rows": self.rows,
            "columns": self.columns,
            "numberOfFrames": self.frames.len(),
            "bytesPerPixel": self.bytes_per_pixel(),
            "fractionalType": self.fractional_type,
            "maxFractionalValue": self.max_fractional_value,
            "background": self.background,
            "segmentsOverlap": self.segments_overlap,
            "segments": self.segments.iter().map(codes).collect::<Vec<_>>(),
            "layout": self.layout.map(SegmentationLayout::name),
            "problem": self.problem,
            "pixelSpacing": self.pixel_spacing,
            "sliceThickness": self.slice_thickness,
            "spacingBetweenSlices": self.spacing_between_slices,
            "totalPixelMatrix": self.total_pixel_matrix.map(|[columns, rows]| json!({
                "columns": columns,
                "rows": rows,
                "origin": self.total_pixel_matrix_origin,
                "orientation": self.slide_orientation,
            })),
            "planes": planes.collect::<Vec<_>>(),
            "references": references.collect::<Vec<_>>(),
            "frames": {
                "segment": each(&|f| f.segment.map_or(-1, i64::from)),
                "plane": each(&|f| f.plane.map_or(-1, i64::from)),
                "column": slide.then(|| each(&|f| i64::from(f.column))),
                "row": slide.then(|| each(&|f| i64::from(f.row))),
                "source": each(&|f| first(f).map_or(-1, |(source, _)| i64::from(source))),
                "sourceFrame": each(&|f| first(f).map_or(-1, |(_, frame)| i64::from(frame))),
            },
            "warnings": self.warnings,
        })
    }
}

/// `count` one-bit pixels from bit `first` on, a byte each.
fn unpack(packed: &[u8], first: usize, count: usize) -> Option<Vec<u8>> {
    if packed.len() < (first + count).div_ceil(8) {
        return None;
    }
    let pixel = |at: usize| packed[at / 8] >> (at % 8) & 1;
    Some((first..first + count).map(pixel).collect())
}

/// Segments put together as one volume of evenly spaced slices, for a file of another format.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Debug)]
pub struct SegmentationVolume {
    /// Columns, rows and slices.
    pub dims: (u32, u32, u32),
    pub geometry: VolumeGeometry,
    pub samples: SegmentationSamples,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Debug, PartialEq)]
pub enum SegmentationSamples {
    /// Segment numbers, 0 for none of them.
    Labels8(Vec<u8>),
    /// The same, when a number is over 255.
    Labels16(Vec<u16>),
    /// Of one fractional segment: 0 to 1.
    Fraction(Vec<f32>),
}

/// The largest volume that is put together, in voxels.
#[cfg(not(target_arch = "wasm32"))]
const MAX_VOXELS: u64 = 1 << 32;

#[cfg(not(target_arch = "wasm32"))]
impl Segmentation {
    /// The segments `numbers` (all when empty) as one volume in the patient. It reaches from the first
    /// slice in the file to the last; slices between them that the file leaves out, as empty ones may be,
    /// are empty. The numbers of the segments are the voxels' values, or of a fractional segment its
    /// share, 0 to 1.
    ///
    /// Refused: another layout than planes, slices that aren't parallel, evenly spaced and straight above each
    /// other, segments that share a voxel (take one at a time), and several fractional segments.
    pub fn read_volume<R: Read + Seek + ?Sized>(
        &self,
        source: &mut R,
        numbers: &[u16],
    ) -> Result<SegmentationVolume, SegmentationError> {
        let refuse = |message: String| Err(SegmentationError::Volume(message));
        if let Some(problem) = &self.problem {
            return refuse(format!(
                "where the segmentation lies isn't known: {problem}"
            ));
        }
        for number in numbers {
            if !self.segments.iter().any(|s| s.number == *number) {
                let known: Vec<_> = self.segments.iter().map(|s| s.number.to_string()).collect();
                return refuse(format!(
                    "there is no segment {number}; there are {}",
                    known.join(", ")
                ));
            }
        }
        let (geometry, slice_of_plane, slices) = self.volume_geometry()?;
        let dims = (u32::from(self.columns), u32::from(self.rows), slices);
        let pixels = self.pixels();
        let voxels = pixels as u64 * u64::from(slices);
        if voxels > MAX_VOXELS {
            return refuse(format!("a volume of {voxels} voxels is too large"));
        }
        let wanted = |number: u16| numbers.is_empty() || numbers.contains(&number);
        let frames = || {
            self.frames.iter().enumerate().filter_map(|(at, frame)| {
                let slice = slice_of_plane[frame.plane? as usize] as usize;
                let known = frame.segment.is_none_or(wanted);
                known.then_some((at, frame.segment, slice * pixels))
            })
        };
        let mut seen = std::collections::HashSet::new();
        if let Some((_, segment, _)) = frames().find(|&(_, s, start)| !seen.insert((s, start))) {
            let of = segment.map_or(String::new(), |number| format!(" of segment {number}"));
            return refuse(format!("several frames{of} lie in one place"));
        }
        let samples = if let Some(max) = self.max_fractional_value {
            let mut of: Vec<_> = frames().filter_map(|(_, segment, _)| segment).collect();
            of.sort_unstable();
            of.dedup();
            if of.len() > 1 {
                return refuse(
                    "several fractional segments don't fit in one volume: choose one".to_owned(),
                );
            }
            let mut volume = vec![0f32; voxels as usize];
            for (at, _, start) in frames() {
                let frame = self.read_frame(source, at)?;
                for (to, value) in volume[start..].iter_mut().zip(frame) {
                    *to = (f32::from(value) / f32::from(max)).min(1.0);
                }
            }
            SegmentationSamples::Fraction(volume)
        } else {
            let mut volume = vec![0u16; voxels as usize];
            for (at, segment, start) in frames() {
                let frame = self.read_frame(source, at)?;
                let volume = &mut volume[start..start + pixels];
                let Some(number) = segment else {
                    let values: Box<dyn Iterator<Item = u16>> = if self.bytes_per_pixel() == 2 {
                        Box::new(
                            frame
                                .as_chunks::<2>()
                                .0
                                .iter()
                                .map(|&pair| u16::from_le_bytes(pair)),
                        )
                    } else {
                        Box::new(frame.iter().map(|&value| u16::from(value)))
                    };
                    for (to, value) in volume.iter_mut().zip(values) {
                        if wanted(value) && Some(value) != self.background {
                            *to = value;
                        }
                    }
                    continue;
                };
                for (to, value) in volume.iter_mut().zip(frame) {
                    if value == 0 {
                        continue;
                    }
                    if *to != 0 {
                        return refuse(format!(
                            "segments {to} and {number} share a voxel: choose one at a time"
                        ));
                    }
                    *to = number;
                }
            }
            match volume.iter().max() {
                Some(&max) if max > 255 => SegmentationSamples::Labels16(volume),
                _ => SegmentationSamples::Labels8(volume.iter().map(|&v| v as u8).collect()),
            }
        };
        Ok(SegmentationVolume {
            dims,
            geometry,
            samples,
        })
    }

    /// The volume's geometry, the slice of each plane, and how many slices there are.
    fn volume_geometry(&self) -> Result<(VolumeGeometry, Vec<u32>, u32), SegmentationError> {
        let refuse = |message: &str| Err(SegmentationError::Volume(message.to_owned()));
        let planes: Option<Vec<_>> = self
            .planes
            .iter()
            .map(|plane| match *plane {
                SegmentationPlane::Patient {
                    position,
                    orientation,
                } => Some((position, orientation, normal_of(orientation)?)),
                _ => None,
            })
            .collect();
        let (Some(planes), Some([row_spacing_mm, col_spacing_mm])) = (planes, self.pixel_spacing)
        else {
            return refuse(
                "only a segmentation with positions in the patient makes a volume; this one lies on an image or a slide",
            );
        };
        let Some(&(origin, orientation, normal)) = planes.first() else {
            return refuse("the segmentation has no frames");
        };
        if planes.iter().any(|(_, _, n)| dot(*n, normal) <= 1.0 - 1e-4)
            || planes
                .iter()
                .any(|(_, o, _)| o.iter().zip(orientation).any(|(a, b)| (a - b).abs() > 1e-3))
        {
            return refuse("its slices aren't parallel");
        }
        let (row_dir, col_dir) = halves(orientation);
        let mut heights = Vec::with_capacity(planes.len());
        for (position, _, _) in &planes {
            let from = [0, 1, 2].map(|i| position[i] - origin[i]);
            if dot(from, row_dir).abs() > 0.1 * col_spacing_mm
                || dot(from, col_dir).abs() > 0.1 * row_spacing_mm
            {
                return refuse("its slices aren't straight above each other (a tilted gantry?)");
            }
            heights.push(dot(from, normal));
        }
        let gaps = || heights.windows(2).map(|pair| pair[1] - pair[0]);
        let smallest = gaps().fold(f64::INFINITY, f64::min);
        // Empty slices may be missing, so that a gap is a multiple of the step. The step that then fits
        // all slices is taken, not the one stated, whose error would add up from slice to slice.
        let fit = |step: f64| {
            let steps: Vec<f64> = gaps().map(|gap| (gap / step).round()).collect();
            let step = heights.last()? / steps.iter().sum::<f64>();
            let mut slice = 0.0;
            let mut slices = vec![0u32];
            for (steps, height) in steps.iter().zip(&heights[1..]) {
                slice += steps;
                // f64 as u32 saturates: such a volume is too large anyway.
                slices.push(slice as u32);
                if *steps < 1.0 || (height - slice * step).abs() > 0.05 * step {
                    return None;
                }
            }
            Some((step, slices))
        };
        let (step_mm, slices) = if planes.len() == 1 {
            let stated = self.spacing_between_slices.or(self.slice_thickness);
            (stated.unwrap_or(1.0), vec![0])
        } else {
            let fitting = self.spacing_between_slices.into_iter().chain([smallest]);
            match fitting.filter(|&step| step > 0.0).find_map(fit) {
                Some(found) => found,
                None => return refuse("its slices aren't evenly spaced"),
            }
        };
        let depth = slices.last().map_or(1, |last| last.saturating_add(1));
        let geometry = VolumeGeometry {
            row_dir,
            col_dir,
            normal_dir: normal,
            col_spacing_mm,
            row_spacing_mm,
            step_mm,
            origin,
        };
        Ok((geometry, slices, depth))
    }
}

#[cfg(test)]
mod tests {
    use super::{cielab_to_srgb, unpack};

    #[test]
    fn colours_are_those_of_highdicom() {
        // highdicom.color.CIELabColor.from_rgb(...).value -> to_rgb()
        assert_eq!(cielab_to_srgb([32096, 50189, 45210]), [220, 40, 40]);
        assert_eq!(cielab_to_srgb([26270, 36869, 16621]), [40, 90, 200]);
        assert_eq!(cielab_to_srgb([0, 32896, 32896]), [0, 0, 0]);
        assert_eq!(cielab_to_srgb([65535, 32896, 32896]), [255, 255, 255]);
    }

    #[test]
    fn pixels_are_unpacked_from_any_bit() {
        assert_eq!(unpack(&[0b1010_0000, 0b1], 5, 4), Some(vec![1, 0, 1, 1]));
        assert_eq!(unpack(&[0xFF], 5, 4), None);
    }
}
