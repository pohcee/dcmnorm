//! DICOM segmentations made of pixels: Segmentation Storage (`...66.4`, BINARY and FRACTIONAL) and
//! Label Map Segmentation Storage (`...66.7`), PS3.3 A.51 and C.8.20.
//!
//! [`read_segmentation`] reads a file's header, never its Pixel Data, and says what is in it: the
//! segments, and for every frame which segment it is of and where it lies. [`Segmentation::read_frame`]
//! then reads one frame. A one-bit frame may begin inside a byte, so no `(offset, length)` alone finds
//! it (which is why [`index_frames`] lists none for such files): [`Segmentation::frame_range`] gives the
//! bytes that hold it and [`Segmentation::decode_frame`] knows the bit it begins with.
//!
//! # Where a frame lies ([`FrameLayout`])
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
use std::io::{Read, Seek};
use std::ops::Deref;

use dcmnorm_core::Tag;
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::DefaultDicomObject;
use serde_json::{json, Value as Json};

use super::derived_object::hex_color;
use super::frame_decoder::{decode_one_bit_frame, FrameDecodeError, FrameDecoder};
use super::frame_index::PixelFacts;
use super::placed_frames::*;
use super::render::read_palette_channel;
use super::spatial_registration::{code_json, floats_of, items_of, text_of, Item};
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

/// A segmentation's description, and what is needed to read its frames. Where they lie, and what else a
/// segmentation shares with other objects of such frames, is in [`PlacedFrames`]: its members are read as
/// this one's own.
#[derive(Clone, Debug)]
pub struct Segmentation {
    pub kind: SegmentationKind,
    /// PROBABILITY or OCCUPANCY.
    pub fractional_type: Option<String>,
    /// The value of a pixel that is wholly in the segment. `Fractional` only.
    pub max_fractional_value: Option<u16>,
    /// Label map: the value of the pixels that belong to nothing, if the file names it.
    pub background: Option<u16>,
    /// YES, NO or UNDEFINED, if the file says so.
    pub segments_overlap: Option<String>,
    pub segments: Vec<SegmentInfo>,
    pub placed: PlacedFrames,
}

impl Deref for Segmentation {
    type Target = PlacedFrames;

    fn deref(&self) -> &PlacedFrames {
        &self.placed
    }
}

impl From<FrameError> for SegmentationError {
    fn from(error: FrameError) -> Self {
        match error {
            FrameError::NoSuchFrame { frame, frames } => Self::NoSuchFrame { frame, frames },
            FrameError::Frame { frame, reason } => Self::Frame { frame, reason },
            FrameError::Read(error) => Self::Read(error),
        }
    }
}

fn first_code(item: &Item, tag: Tag) -> Json {
    code_json(items_of(item, tag).first())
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
    match open(source, false) {
        Ok((object, frames)) => describe(&object, frames),
        Err(OpenError::Read(error)) => Err(SegmentationError::Read(error)),
        Err(OpenError::Invalid(message)) => Err(SegmentationError::Invalid(message)),
        Err(OpenError::NoPixels(Some(sop_class))) if !is_segmentation_sop_class(&sop_class) => {
            Err(SegmentationError::NotASegmentation(sop_class))
        }
        Err(OpenError::NoPixels(_)) => Err(SegmentationError::Invalid(
            "it has no Pixel Data".to_owned(),
        )),
    }
}

fn describe(
    object: &DefaultDicomObject,
    mut placed: PlacedFrames,
) -> Result<Segmentation, SegmentationError> {
    let invalid = |message: String| Err(SegmentationError::Invalid(message));
    let sop_class = placed.sop_class_uid.clone();
    let facts = &placed.facts;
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
    let segments = segments_of(object, &mut warnings);
    placed.warnings.append(&mut warnings);
    let mut segmentation = Segmentation {
        kind,
        fractional_type: text_of(object, tags::SEGMENTATION_FRACTIONAL_TYPE),
        max_fractional_value,
        background: (kind == SegmentationKind::LabelMap)
            .then(|| number_of(object, tags::PIXEL_PADDING_VALUE))
            .flatten(),
        segments_overlap: text_of(object, tags::SEGMENTS_OVERLAP),
        segments,
        placed,
    };
    let groups = Groups::new(object);
    let problem = segmentation.read_frame_segments(&groups).err();
    let numbers: Vec<u16> = segmentation.segments.iter().map(|s| s.number).collect();
    let placing = Placing {
        segments: (kind != SegmentationKind::LabelMap).then_some(&numbers),
        can_be_a_picture: false,
        always_in_a_frame: false,
    };
    segmentation.placed.place(object, &groups, placing, problem);
    segmentation.placed.split_moments();
    if segmentation.layout.is_some() {
        segmentation.note_repeated_frames();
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

impl Segmentation {
    /// Which segment each frame is of. An error is a problem of the whole object.
    fn read_frame_segments(&mut self, groups: &Groups<'_>) -> Result<(), String> {
        self.check_groups(groups)?;
        if self.kind == SegmentationKind::LabelMap {
            return Ok(());
        }
        let known: HashSet<_> = self.segments.iter().map(|s| s.number).collect();
        let mut unknown = BTreeSet::new();
        for (at, frame) in self.placed.frames.iter_mut().enumerate() {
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
            self.placed.warnings.push(format!(
                "frames are of segment {number}, which isn't described"
            ));
        }
        Ok(())
    }

    /// Two frames of one segment in one place, of which nothing says what tells them apart.
    fn note_repeated_frames(&mut self) {
        let mut seen = HashSet::new();
        let repeated = self
            .frames
            .iter()
            .filter(|f| !seen.insert((f.segment, f.plane, f.column, f.row)))
            .count();
        if repeated > 0 {
            self.placed.warnings.push(format!(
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

    /// The bytes that hold frame `frame`, and the bit of the first one that it begins with.
    fn place_of(&self, frame: usize) -> Result<((u64, u64), u32), SegmentationError> {
        if self.facts.bits_allocated == 1 && !self.facts.encapsulated {
            self.check_frame(frame)?;
            // index_frames has checked that all frames fit in the value.
            let pixels = self.pixels() as u64;
            let first = frame as u64 * pixels;
            let start = first / 8;
            let end = (first + pixels).div_ceil(8);
            return Ok(((self.value_offset + start, end - start), (first % 8) as u32));
        }
        Ok((self.span_of(frame)?, 0))
    }

    /// The bytes of the source to read for [`Self::decode_frame`]: `(offset, length)`. Two frames
    /// can share a byte. `None` when nothing has to be read, because the file was deflated as a whole
    /// and is held in here: `decode_frame` then ignores the bytes that it is given.
    pub fn frame_range(&self, frame: usize) -> Result<Option<(u64, u64)>, SegmentationError> {
        let (span, _) = self.place_of(frame)?;
        Ok((!self.is_inflated()).then_some(span))
    }

    /// The pixels of frame `frame` from the bytes of its [`Self::frame_range`], row by row: 0 or 1 in a
    /// binary segmentation, the stored value in a fractional one, the segment's number in a label map
    /// (little-endian, [`Self::bytes_per_pixel`] each).
    pub fn decode_frame(&self, frame: usize, bytes: &[u8]) -> Result<Vec<u8>, SegmentationError> {
        let (span, first_bit) = self.place_of(frame)?;
        let fail = |reason: String| SegmentationError::Frame { frame, reason };
        let bytes = self.bytes_of(frame, span, bytes)?;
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
        let bytes = match self.frame_range(frame)? {
            Some(span) => read_span(source, frame, span)?,
            None => Vec::new(),
        };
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
        let mut description = self.placed.to_json();
        for (name, value) in [
            ("type", json!(self.kind.name())),
            ("bytesPerPixel", json!(self.bytes_per_pixel())),
            ("fractionalType", json!(self.fractional_type)),
            ("maxFractionalValue", json!(self.max_fractional_value)),
            ("background", json!(self.background)),
            ("segmentsOverlap", json!(self.segments_overlap)),
            ("segments", self.segments.iter().map(codes).collect()),
        ] {
            description[name] = value;
        }
        let numbers = self.frames.iter().map(|f| f.segment.map_or(-1, i64::from));
        description["frames"]["segment"] = numbers.collect();
        description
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
        let (geometry, slice_of_plane, slices) =
            self.volume_geometry().map_err(SegmentationError::Volume)?;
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
