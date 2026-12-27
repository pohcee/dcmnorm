//! Writing a segmentation: [`build_segmentation`] makes the object that [`read_segmentation`] would
//! describe with the same words.
//!
//! The description (`spec`) has the members of [`Segmentation::to_json`], so what was read can be written
//! again; "Write a segmentation" in `docs/cli.md` lists them. What it leaves out is taken from the source
//! images: the patient, the study, the frame of reference, the size and the geometry of the planes.

use std::collections::HashMap;

use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;
use serde_json::{json, Value as Json};

use super::*;
use crate::dicom_io::derived_object::{
    derived_uid, put_instance_references, put_us, references_of, ImageReference, NewObject,
    ObjectBuildEnv, ObjectKind, Spec, SpecResult,
};
use crate::dicom_io::placed_frames_write::*;
use crate::dicom_io::spatial_registration::{
    code_item, copy_patient_and_study, put_sequence, put_str, put_type2,
};

/// sRGB as Recommended Display CIELab Value: what [`cielab_to_srgb`] turns back into the same colour.
pub(in crate::dicom_io) fn srgb_to_cielab(rgb: [u8; 3]) -> [u16; 3] {
    let [r, g, b] = rgb.map(|value| {
        let value = f64::from(value) / 255.0;
        if value <= 0.04045 {
            value / 12.92
        } else {
            ((value + 0.055) / 1.055).powf(2.4)
        }
    });
    // To D50, with the Bradford adaptation from D65 in it.
    let x = 0.4360747 * r + 0.3850649 * g + 0.1430804 * b;
    let y = 0.2225045 * r + 0.7168786 * g + 0.0606169 * b;
    let z = 0.0139322 * r + 0.0971045 * g + 0.7141733 * b;
    let f = |t: f64| {
        if t > 216.0 / 24389.0 {
            t.cbrt()
        } else {
            (24389.0 / 27.0 * t + 16.0) / 116.0
        }
    };
    let (fx, fy, fz) = (f(x / 0.9642), f(y), f(z / 0.8251));
    let scaled = |value: f64, of: f64| (value / of * 65535.0).round().clamp(0.0, 65535.0) as u16;
    [
        scaled(116.0 * fy - 16.0, 100.0),
        scaled(500.0 * (fx - fy) + 128.0, 255.0),
        scaled(200.0 * (fy - fz) + 128.0, 255.0),
    ]
}

/// `#rrggbb`.
pub(in crate::dicom_io) fn parse_color(text: &str) -> Option<[u8; 3]> {
    let hex = text
        .strip_prefix('#')
        .filter(|h| h.len() == 6 && h.is_ascii())?;
    let part = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).ok();
    Some([part(0)?, part(2)?, part(4)?])
}

/// The sides of the body, as the codes that modify a property type (CID 244).
const LATERALITY: [(&str, &str, &str); 4] = [
    ("R", "24028007", "Right"),
    ("L", "7771000", "Left"),
    ("B", "51440002", "Right and left"),
    ("U", "66459002", "Unilateral"),
];

/// The side in the codes of the sequence `modifier` that modify the property type `kind`.
pub(in crate::dicom_io) fn laterality_of(kind: &Item, modifier: Tag) -> Option<&'static str> {
    items_of(kind, modifier)
        .iter()
        .filter_map(|code| text_of(code, tags::CODE_VALUE))
        .find_map(|value| LATERALITY.iter().find(|(_, code, _)| *code == value))
        .map(|(letter, ..)| *letter)
}

/// An item of the Segment Sequence, and its number.
fn segment_item(spec: &Spec) -> SpecResult<(u16, Item)> {
    let number = spec
        .whole("number", 65535)?
        .ok_or_else(|| spec.missing("number"))? as u16;
    let mut item = Item::new_empty();
    put_us(&mut item, tags::SEGMENT_NUMBER, number);
    put_segment_description(&mut item, spec)?;
    Ok((number, item))
}

/// The Segment Description macro but for the number (C.8.20.4), which surfaces have too.
pub(in crate::dicom_io) fn put_segment_description(item: &mut Item, spec: &Spec) -> SpecResult<()> {
    let label = spec
        .line("label", 64)?
        .ok_or_else(|| spec.missing("label"))?;
    put_str(item, tags::SEGMENT_LABEL, VR::LO, label);
    if let Some(description) = spec.text("description")? {
        put_str(item, tags::SEGMENT_DESCRIPTION, VR::ST, description);
    }
    let tissue = || code_item("85756007", "SCT", "Tissue");
    let category = spec.code("category")?.unwrap_or_else(tissue);
    put_sequence(
        item,
        tags::SEGMENTED_PROPERTY_CATEGORY_CODE_SEQUENCE,
        vec![category],
    );
    let modifier = tags::SEGMENTED_PROPERTY_TYPE_MODIFIER_CODE_SEQUENCE;
    let kind = property_type(spec, modifier)?.unwrap_or_else(tissue);
    put_sequence(
        item,
        tags::SEGMENTED_PROPERTY_TYPE_CODE_SEQUENCE,
        vec![kind],
    );
    if let Some(region) = spec.code("anatomicRegion")? {
        put_sequence(item, tags::ANATOMIC_REGION_SEQUENCE, vec![region]);
    }

    let algorithm = Algorithm::of(spec)?;
    put_str(item, tags::SEGMENT_ALGORITHM_TYPE, VR::CS, algorithm.kind);
    if let Some(name) = algorithm.name {
        put_str(item, tags::SEGMENT_ALGORITHM_NAME, VR::LO, name);
        if algorithm.version.is_some() {
            put_sequence(
                item,
                tags::SEGMENTATION_ALGORITHM_IDENTIFICATION_SEQUENCE,
                vec![algorithm.identification(name)],
            );
        }
    }
    if let Some(rgb) = color_of(spec)? {
        put_cielab(item, rgb);
    }
    if let Some(uid) = spec.uid("trackingUid")? {
        // Each of the two asks for the other.
        let id = spec.text("trackingId")?.unwrap_or(label);
        put_str(item, tags::TRACKING_ID, VR::UT, id);
        put_str(item, tags::TRACKING_UID, VR::UI, uid);
    }
    Ok(())
}

/// The member `type` with its `laterality` as a code that modifies it, in the sequence `modifier`.
/// A side without a type is one of a tissue.
pub(in crate::dicom_io) fn property_type(spec: &Spec, modifier: Tag) -> SpecResult<Option<Item>> {
    let kind = spec.code("type")?;
    let Some(side) = spec.text("laterality")? else {
        return Ok(kind);
    };
    let (_, value, meaning) = LATERALITY
        .iter()
        .find(|(letter, ..)| *letter == side)
        .ok_or_else(|| format!("{} must be R, L, B or U", spec.name("laterality")))?;
    let mut kind = kind.unwrap_or_else(|| code_item("85756007", "SCT", "Tissue"));
    put_sequence(&mut kind, modifier, vec![code_item(value, "SCT", meaning)]);
    Ok(Some(kind))
}

/// How something was drawn: the members `algorithmType`, `algorithmName` and so on.
pub(in crate::dicom_io) struct Algorithm<'a> {
    /// MANUAL, SEMIAUTOMATIC or AUTOMATIC.
    pub kind: &'a str,
    /// There is one unless it is MANUAL.
    pub name: Option<&'a str>,
    pub version: Option<&'a str>,
    family: Option<Item>,
}

impl<'a> Algorithm<'a> {
    pub fn of(spec: &Spec<'a>) -> SpecResult<Self> {
        let kind = spec.text("algorithmType")?.unwrap_or("MANUAL");
        if !matches!(kind, "MANUAL" | "SEMIAUTOMATIC" | "AUTOMATIC") {
            return Err(format!(
                "{} must be MANUAL, SEMIAUTOMATIC or AUTOMATIC",
                spec.name("algorithmType")
            ));
        }
        let name = spec.line("algorithmName", 64)?;
        if kind != "MANUAL" && name.is_none() {
            return Err(format!(
                "{}: what isn't MANUAL has to name its algorithm",
                spec.missing("algorithmName")
            ));
        }
        Ok(Algorithm {
            kind,
            name,
            version: spec.line("algorithmVersion", 64)?,
            family: spec.code("algorithmFamily")?,
        })
    }

    /// The Algorithm Identification macro (10-19), which can't leave the version out.
    pub fn identification(self, name: &str) -> Item {
        let mut item = Item::new_empty();
        let family = self
            .family
            .unwrap_or_else(|| code_item("123110", "DCM", "Artificial Intelligence"));
        put_sequence(
            &mut item,
            tags::ALGORITHM_FAMILY_CODE_SEQUENCE,
            vec![family],
        );
        put_str(&mut item, tags::ALGORITHM_NAME, VR::LO, name);
        let version = self.version.unwrap_or("unknown");
        put_str(&mut item, tags::ALGORITHM_VERSION, VR::LO, version);
        item
    }
}

/// The member `color`, `#rrggbb`.
pub(in crate::dicom_io) fn color_of(spec: &Spec) -> SpecResult<Option<[u8; 3]>> {
    let Some(color) = spec.text("color")? else {
        return Ok(None);
    };
    parse_color(color)
        .map(Some)
        .ok_or_else(|| format!("{} must be #rrggbb", spec.name("color")))
}

pub(in crate::dicom_io) fn put_cielab(item: &mut Item, rgb: [u8; 3]) {
    let value = PrimitiveValue::U16(srgb_to_cielab(rgb).to_vec().into());
    item.put(DataElement::new(
        tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE,
        VR::US,
        value,
    ));
}

/// The segment of each of `count` frames; none in a label map.
fn segments_of(
    list: &Spec,
    kind: SegmentationKind,
    known: &[u16],
    count: usize,
) -> SpecResult<Vec<Option<u16>>> {
    if kind == SegmentationKind::LabelMap {
        return Ok(vec![None; count]);
    }
    let numbers = list
        .indices("segment")?
        .ok_or_else(|| list.missing("segment"))?;
    if numbers.len() != count {
        return Err(format!(
            "frames.segment has {} entries, frames.plane has {count}",
            numbers.len()
        ));
    }
    let of = |(at, number): (usize, i64)| {
        let number = u16::try_from(number).ok().filter(|n| known.contains(n));
        number
            .map(Some)
            .ok_or_else(|| format!("frames.segment[{at}] is no segment"))
    };
    numbers.into_iter().enumerate().map(of).collect()
}

/// The frames' pixels as Pixel Data takes them, and whether segments share a pixel (`None`: not told,
/// since tiles lie across each other).
struct PixelWriter {
    kind: SegmentationKind,
    pixels: usize,
    wide: bool,
    max: u16,
    known: Vec<bool>,
    bytes: Vec<u8>,
    bit: usize,
    /// What is covered so far at a place that several frames share.
    covered: HashMap<(usize, u32, u32), Vec<u64>>,
    overlap: Option<bool>,
}

impl PixelWriter {
    fn add(&mut self, frame: &NewFrame, shared: bool, data: &[u8]) -> Result<(), String> {
        let wanted = self.pixels * if self.wide { 2 } else { 1 };
        if data.len() != wanted {
            return Err(format!(
                "it has {} bytes, a frame takes {wanted}",
                data.len()
            ));
        }
        match self.kind {
            SegmentationKind::Binary => {
                self.bytes.resize((self.bit + self.pixels).div_ceil(8), 0);
                for (at, _) in data.iter().enumerate().filter(|(_, &value)| value != 0) {
                    let bit = self.bit + at;
                    self.bytes[bit / 8] |= 1 << (bit % 8);
                }
                self.bit += self.pixels;
            }
            SegmentationKind::Fractional => {
                if let Some(value) = data.iter().find(|&&value| u16::from(value) > self.max) {
                    return Err(format!(
                        "it has the value {value}, over maxFractionalValue ({})",
                        self.max
                    ));
                }
                self.bytes.extend_from_slice(data);
            }
            SegmentationKind::LabelMap => {
                let unknown = if self.wide {
                    data.chunks_exact(2)
                        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                        .find(|&value| !self.known[usize::from(value)])
                } else {
                    data.iter()
                        .map(|&value| u16::from(value))
                        .find(|&value| !self.known[usize::from(value)])
                };
                if let Some(value) = unknown {
                    return Err(format!("it has the value {value}, which is no segment"));
                }
                self.bytes.extend_from_slice(data);
            }
        }
        if shared && self.overlap == Some(false) {
            let key = (frame.plane, frame.column, frame.row);
            let covered = self
                .covered
                .entry(key)
                .or_insert_with(|| vec![0; self.pixels.div_ceil(64)]);
            for (word, values) in covered.iter_mut().zip(data.chunks(64)) {
                let mut own = 0u64;
                for (bit, &value) in values.iter().enumerate() {
                    own |= u64::from(value != 0) << bit;
                }
                if *word & own != 0 {
                    self.overlap = Some(true);
                    self.covered.clear();
                    break;
                }
                *word |= own;
            }
        }
        Ok(())
    }
}

/// Makes a segmentation of `spec`, whose words are those of [`Segmentation::to_json`]. `sources` are the
/// headers of the images that it is of; without them, `spec` has to say everything. `pixels(i)` gives
/// frame `i` as [`Segmentation::decode_frame`] does: a byte (two in a label map with `bytesPerPixel` 2)
/// for each pixel, row by row.
pub fn build_segmentation(
    spec: &Json,
    sources: &[Item],
    env: &ObjectBuildEnv,
    mut pixels: impl FnMut(usize) -> Result<Vec<u8>, String>,
) -> Result<DefaultDicomObject, SegmentationError> {
    let invalid = SegmentationError::Invalid;
    let spec = &Spec::new(spec).map_err(invalid)?;
    let plan = Plan::of(spec, sources).map_err(invalid)?;
    let mut writer = plan.pixel_writer();
    let mut at_place: HashMap<_, u32> = HashMap::new();
    let place_of = |frame: &NewFrame| (frame.plane, frame.column, frame.row);
    for frame in &plan.frames {
        *at_place.entry(place_of(frame)).or_default() += 1;
    }
    for (at, frame) in plan.frames.iter().enumerate() {
        let fail = |reason| SegmentationError::Frame { frame: at, reason };
        let data = pixels(at).map_err(fail)?;
        writer
            .add(frame, at_place[&place_of(frame)] > 1, &data)
            .map_err(fail)?;
    }
    plan.finish(spec, sources, env, writer).map_err(invalid)
}

/// A description that has been checked, before any pixel is read.
struct Plan {
    kind: SegmentationKind,
    rows: u16,
    columns: u16,
    wide: bool,
    max_fractional_value: u16,
    fractional_type: &'static str,
    segments: Vec<Item>,
    numbers: Vec<u16>,
    references: Vec<ImageReference>,
    places: Places,
    frames: Vec<NewFrame>,
}

impl Plan {
    fn of(spec: &Spec, sources: &[Item]) -> SpecResult<Self> {
        let kind = match spec.text("type")? {
            Some("binary") => SegmentationKind::Binary,
            Some("fractional") => SegmentationKind::Fractional,
            Some("labelmap") => SegmentationKind::LabelMap,
            Some(other) => {
                return Err(format!(
                    "type {other:?} must be binary, fractional or labelmap"
                ));
            }
            None => return Err(spec.missing("type")),
        };
        let size = |key: &str, tag| {
            spec.whole(key, 65535)?
                .or_else(|| number_of(sources.first()?, tag))
                .filter(|&n| n > 0 && n <= 65535)
                .map(|n| n as u16)
                .ok_or_else(|| spec.missing(key))
        };
        let (rows, columns) = (size("rows", tags::ROWS)?, size("columns", tags::COLUMNS)?);

        let mut segments = Vec::new();
        let mut numbers: Vec<u16> = Vec::new();
        for segment in spec.parts("segments")? {
            let (number, item) = segment_item(&segment)?;
            if numbers.contains(&number) {
                return Err(format!("segment number {number} is there twice"));
            }
            numbers.push(number);
            segments.push(item);
        }
        if kind == SegmentationKind::LabelMap {
            if !numbers.contains(&0) {
                let background = code_item("125040", "DCM", "Background");
                let mut item = Item::new_empty();
                put_us(&mut item, tags::SEGMENT_NUMBER, 0);
                put_str(&mut item, tags::SEGMENT_LABEL, VR::LO, "Background");
                put_str(&mut item, tags::SEGMENT_ALGORITHM_TYPE, VR::CS, "MANUAL");
                for tag in [
                    tags::SEGMENTED_PROPERTY_CATEGORY_CODE_SEQUENCE,
                    tags::SEGMENTED_PROPERTY_TYPE_CODE_SEQUENCE,
                ] {
                    put_sequence(&mut item, tag, vec![background.clone()]);
                }
                segments.insert(0, item);
                numbers.insert(0, 0);
            }
            if spec.whole("background", 65535)?.unwrap_or(0) != 0 {
                return Err("background must be 0".to_owned());
            }
        } else if !numbers.iter().copied().eq(1..=numbers.len() as u16) {
            return Err(
                "the segments of a binary or fractional segmentation are numbered 1, 2, 3, ... in this order"
                    .to_owned(),
            );
        }
        if numbers.iter().all(|&number| number == 0) {
            return Err("a segmentation needs at least one segment".to_owned());
        }
        let highest = numbers.iter().copied().max().unwrap_or(0);
        let wide = match spec.whole("bytesPerPixel", 2)? {
            _ if kind != SegmentationKind::LabelMap => false,
            None => highest > 255,
            Some(1) if highest <= 255 => false,
            Some(2) => true,
            Some(_) => {
                return Err("bytesPerPixel must be 1 or 2, and 2 for a number over 255".to_owned());
            }
        };
        let max_fractional_value = spec
            .whole("maxFractionalValue", 255)?
            .filter(|&max| max > 0)
            .unwrap_or(255) as u16;
        let fractional_type = match spec.text("fractionalType")? {
            None | Some("PROBABILITY") => "PROBABILITY",
            Some("OCCUPANCY") => "OCCUPANCY",
            Some(other) => {
                return Err(format!(
                    "fractionalType {other:?} must be PROBABILITY or OCCUPANCY"
                ));
            }
        };
        let references = references_of(spec, sources)?;
        let places = Places::of(spec, sources, &references)?;
        let frames = frames_of(spec, &places, references.len(), |list, count| {
            segments_of(list, kind, &numbers, count)
        })?;
        // Pixel Data without compression states its length in 32 bits.
        let bits = match kind {
            SegmentationKind::Binary => 1,
            _ if wide => 16,
            _ => 8,
        };
        let total = u64::from(rows) * u64::from(columns) * frames.len() as u64 * bits;
        if total.div_ceil(8) > u64::from(u32::MAX - 1) {
            return Err("its pixels don't fit in one object (4 GiB)".to_owned());
        }
        Ok(Plan {
            kind,
            rows,
            columns,
            wide,
            max_fractional_value,
            fractional_type,
            segments,
            numbers,
            references,
            places,
            frames,
        })
    }

    fn pixel_writer(&self) -> PixelWriter {
        let mut known = vec![false; 1 << 16];
        for &number in &self.numbers {
            known[usize::from(number)] = true;
        }
        let across = self.places.layout == FrameLayout::Slide
            && self.frames.iter().any(|frame| {
                frame.column % u32::from(self.columns) != 0 || frame.row % u32::from(self.rows) != 0
            });
        let alone = self.kind == SegmentationKind::LabelMap || self.numbers.len() == 1;
        PixelWriter {
            kind: self.kind,
            pixels: usize::from(self.rows) * usize::from(self.columns),
            wide: self.wide,
            max: self.max_fractional_value,
            known,
            bytes: Vec::new(),
            bit: 0,
            covered: HashMap::new(),
            overlap: (alone || !across).then_some(false),
        }
    }

    fn finish(
        self,
        spec: &Spec,
        sources: &[Item],
        env: &ObjectBuildEnv,
        writer: PixelWriter,
    ) -> SpecResult<DefaultDicomObject> {
        let labels = self.kind == SegmentationKind::LabelMap;
        let mut new = NewObject::begin(
            spec,
            sources,
            env,
            &ObjectKind {
                sop_class_uid: if labels {
                    LABEL_MAP_SEGMENTATION_SOP_CLASS_UID
                } else {
                    SEGMENTATION_SOP_CLASS_UID
                },
                modality: "SEG",
                series_number: 9910,
                series_description: "Segmentations",
            },
        )?;
        new.put_content(spec, "SEGMENTATION")?;
        if let Some(uid) = &self.places.frame_of_reference {
            let indicator = sources
                .first()
                .and_then(|source| text_of(source, tags::POSITION_REFERENCE_INDICATOR));
            new.put_frame_of_reference(uid, indicator.as_deref());
        }
        let organization = derived_uid(&new.sop_instance_uid, "dimension organization");
        let own_study = new.study_instance_uid.clone();
        let to: &mut Item = &mut new.object;
        put_str(to, tags::IMAGE_TYPE, VR::CS, "DERIVED\\PRIMARY");
        put_instance_references(to, &self.references, &own_study);
        let layers = Layers {
            dimension: (!labels).then_some((
                tags::REFERENCED_SEGMENT_NUMBER,
                tags::SEGMENT_IDENTIFICATION_SEQUENCE,
                "Segment",
            )),
            put: &|item, number| {
                let mut identification = Item::new_empty();
                put_us(&mut identification, tags::REFERENCED_SEGMENT_NUMBER, number);
                put_sequence(
                    item,
                    tags::SEGMENT_IDENTIFICATION_SEQUENCE,
                    vec![identification],
                );
            },
            shared: Item::new_empty(),
            derivation: ("113076", "Segmentation"),
        };
        put_functional_groups(
            to,
            layers,
            &self.places,
            &self.frames,
            &self.references,
            &organization,
        );
        if let Some(slide) = &self.places.slide {
            put_slide(to, slide, sources.first());
        }
        if self.places.layout == FrameLayout::Image {
            put_type2(to, tags::PATIENT_ORIENTATION, VR::CS, None);
        }

        let (allocated, stored) = match self.kind {
            SegmentationKind::Binary => (1, 1),
            _ if self.wide => (16, 16),
            _ => (8, 8),
        };
        for (tag, value) in [
            (tags::SAMPLES_PER_PIXEL, 1),
            (tags::ROWS, self.rows),
            (tags::COLUMNS, self.columns),
            (tags::BITS_ALLOCATED, allocated),
            (tags::BITS_STORED, stored),
            (tags::HIGH_BIT, stored - 1),
            (tags::PIXEL_REPRESENTATION, 0),
        ] {
            put_us(to, tag, value);
        }
        put_str(to, tags::PHOTOMETRIC_INTERPRETATION, VR::CS, "MONOCHROME2");
        put_str(to, tags::PRESENTATION_LUT_SHAPE, VR::CS, "IDENTITY");
        put_str(
            to,
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            &self.frames.len().to_string(),
        );
        put_lossy(to, sources);

        let name = match self.kind {
            SegmentationKind::Binary => "BINARY",
            SegmentationKind::Fractional => "FRACTIONAL",
            SegmentationKind::LabelMap => "LABELMAP",
        };
        put_str(to, tags::SEGMENTATION_TYPE, VR::CS, name);
        if self.kind == SegmentationKind::Fractional {
            put_str(
                to,
                tags::SEGMENTATION_FRACTIONAL_TYPE,
                VR::CS,
                self.fractional_type,
            );
            put_us(
                to,
                tags::MAXIMUM_FRACTIONAL_VALUE,
                self.max_fractional_value,
            );
        }
        if labels {
            put_us(to, tags::PIXEL_PADDING_VALUE, 0);
        }
        let overlap = match writer.overlap {
            Some(true) => "YES",
            Some(false) => "NO",
            None => "UNDEFINED",
        };
        put_str(to, tags::SEGMENTS_OVERLAP, VR::CS, overlap);
        put_sequence(to, tags::SEGMENT_SEQUENCE, self.segments);

        let mut bytes = writer.bytes;
        if bytes.len() % 2 == 1 {
            bytes.push(0);
        }
        let (vr, value) = if self.wide {
            let samples: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            (VR::OW, PrimitiveValue::U16(samples.into()))
        } else {
            (VR::OB, PrimitiveValue::U8(bytes.into()))
        };
        to.put(DataElement::new(tags::PIXEL_DATA, vr, value));
        new.finish(&OWN_ATTRIBUTES)
    }
}

/// What `spec.attributes` can't set, because it has to agree with the pixels and with each other.
const OWN_ATTRIBUTES: [Tag; 16] = [
    tags::PIXEL_DATA,
    tags::ROWS,
    tags::COLUMNS,
    tags::NUMBER_OF_FRAMES,
    tags::BITS_ALLOCATED,
    tags::BITS_STORED,
    tags::HIGH_BIT,
    tags::PIXEL_REPRESENTATION,
    tags::SAMPLES_PER_PIXEL,
    tags::SEGMENTATION_TYPE,
    tags::SEGMENT_SEQUENCE,
    tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
    tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
    tags::DIMENSION_ORGANIZATION_SEQUENCE,
    tags::DIMENSION_INDEX_SEQUENCE,
    tags::FRAME_OF_REFERENCE_UID,
];

/// [`build_segmentation`] of frames that follow one after the other in `data`.
pub fn build_segmentation_of_bytes(
    spec: &Json,
    sources: &[Item],
    env: &ObjectBuildEnv,
    data: &[u8],
) -> Result<DefaultDicomObject, SegmentationError> {
    let length = frame_length(spec, data.len())?;
    build_segmentation(spec, sources, env, |at| {
        Ok(data[at * length..(at + 1) * length].to_vec())
    })
}

/// How long each frame is in `total` bytes of all frames that the description has.
pub fn frame_length(spec: &Json, total: usize) -> Result<usize, SegmentationError> {
    let planes = spec.pointer("/frames/plane").and_then(Json::as_array);
    let count = planes.map_or(0, Vec::len);
    // Without frames, building it says what is missing.
    if count > 0 && !total.is_multiple_of(count) {
        return Err(SegmentationError::Invalid(format!(
            "the data has {total} bytes, which {count} frames can't share evenly"
        )));
    }
    Ok(total / count.max(1))
}

/// `segmentation`, read from `source`, as one of another kind. `changes` are members of the description
/// that replace what was read, such as `seriesDescription`; the object gets UIDs of its own. Images in
/// `changes` are places in the `references` that it has, as in any description. What contradicts where the
/// pixels of `segmentation` lie is refused.
///
/// A label map can't hold segments that overlap: those are refused. A fractional segment holds the pixels
/// that are in it by half or more when it becomes binary or a label map.
pub fn convert_segmentation<R: Read + Seek + ?Sized>(
    segmentation: &Segmentation,
    source: &mut R,
    kind: SegmentationKind,
    changes: &Json,
    header: &Item,
    env: &ObjectBuildEnv,
) -> Result<DefaultDicomObject, SegmentationError> {
    let refuse = |message: String| Err(SegmentationError::Invalid(message));
    if let Some(problem) = &segmentation.problem {
        return refuse(format!(
            "where the segmentation lies isn't known: {problem}"
        ));
    }
    let mut spec = segmentation.to_json();
    for key in [
        "sopInstanceUid",
        "seriesInstanceUid",
        "contentDate",
        "contentTime",
        "manufacturer",
    ] {
        spec[key] = Json::Null;
    }
    if kind == SegmentationKind::Fractional && segmentation.kind != SegmentationKind::Fractional {
        spec["maxFractionalValue"] = json!(1);
        spec["fractionalType"] = json!("OCCUPANCY");
    }
    // Said of every image, or it isn't said.
    let mut preserved = [
        tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
    ]
    .into_iter()
    .flat_map(|tag| items_of(header, tag))
    .flat_map(|frame| items_of(frame, tags::DERIVATION_IMAGE_SEQUENCE))
    .flat_map(|item| items_of(item, tags::SOURCE_IMAGE_SEQUENCE))
    .map(|item| text_of(item, tags::SPATIAL_LOCATIONS_PRESERVED).as_deref() == Some("YES"))
    .peekable();
    spec["spatialLocationsPreserved"] =
        json!(preserved.peek().is_some() && preserved.all(|yes| yes));
    let mut known = segmentation.known_geometry();
    if kind == SegmentationKind::Fractional {
        // The pixels are taken as they are.
        known["maxFractionalValue"] = spec["maxFractionalValue"].clone();
    }
    put_changes(&mut spec, changes, &known).map_err(SegmentationError::Invalid)?;
    spec["type"] = json!(kind.name());
    let given = |list: &&str| changes.get(list).is_some_and(|list| !list.is_null());
    let of_references = |spec: &mut Json, lists: &[&str]| {
        let kept: Vec<&str> = lists.iter().copied().filter(given).collect();
        name_by_references(spec, &segmentation.images(), &kept).map_err(SegmentationError::Invalid)
    };
    // The images it was made of aren't at hand: its own header stands for the patient and the study.
    let mut own = Item::new_empty();
    copy_patient_and_study(&mut own, header);
    copy_specimen(&mut own, header);
    for tag in [
        tags::POSITION_REFERENCE_INDICATOR,
        tags::LOSSY_IMAGE_COMPRESSION,
        tags::LOSSY_IMAGE_COMPRESSION_RATIO,
        tags::LOSSY_IMAGE_COMPRESSION_METHOD,
    ] {
        if let Some(element) = header.get(tag) {
            own.put(element.clone());
        }
    }
    let sources = [own];

    let from_labels = segmentation.kind == SegmentationKind::LabelMap;
    let to_labels = kind == SegmentationKind::LabelMap;
    if from_labels == to_labels {
        let half = segmentation.max_fractional_value.unwrap_or(1).div_ceil(2);
        let narrow = kind == SegmentationKind::Binary;
        of_references(&mut spec, &["planes", "frames"])?;
        return build_segmentation(&spec, &sources, env, |at| {
            let mut frame = segmentation
                .read_frame(source, at)
                .map_err(|e| e.to_string())?;
            if narrow {
                for value in &mut frame {
                    *value = u8::from(u16::from(*value) >= half);
                }
            }
            Ok(frame)
        });
    }
    let place = |frame: &PlacedFrame| (frame.plane, frame.column, frame.row);
    let entry = |list: &mut Json, key: &str, value: i64| {
        if let Some(list) = list[key].as_array_mut() {
            list.push(json!(value));
        }
    };
    let slide = segmentation.layout == Some(FrameLayout::Slide);
    let mut frames = json!({ "segment": [], "plane": [], "source": [], "sourceFrame": [],
        "column": if slide { json!([]) } else { Json::Null }, "row": if slide { json!([]) } else { Json::Null } });
    let mut add = |segment: i64, frame: &PlacedFrame| {
        let (of, of_frame) = frame
            .sources
            .first()
            .map_or((-1, -1), |&(s, f)| (i64::from(s), i64::from(f)));
        entry(&mut frames, "segment", segment);
        entry(&mut frames, "plane", frame.plane.map_or(-1, i64::from));
        entry(&mut frames, "source", of);
        entry(&mut frames, "sourceFrame", of_frame);
        entry(&mut frames, "column", i64::from(frame.column));
        entry(&mut frames, "row", i64::from(frame.row));
    };
    if to_labels {
        // Of each place and moment a label map has one frame; these would be another moment there.
        if segmentation.placed.of_no_moment > 0 {
            return refuse(format!(
                "{} frames lie where others name their images, and don't say which image they are of: a label map can't hold those",
                segmentation.placed.of_no_moment
            ));
        }
        let wide = segmentation.segments.iter().any(|s| s.number > 255);
        let half = segmentation.max_fractional_value.unwrap_or(1).div_ceil(2);
        let mut at_place: Vec<(_, Vec<usize>)> = Vec::new();
        let mut known = HashMap::new();
        for (at, frame) in segmentation.frames.iter().enumerate() {
            let next = at_place.len();
            let to = *known.entry(place(frame)).or_insert(next);
            if to == next {
                at_place.push((place(frame), Vec::new()));
                add(-1, frame);
            }
            let there = &mut at_place[to].1;
            if there
                .iter()
                .any(|&other| segmentation.frames[other].segment == frame.segment)
            {
                return refuse(format!(
                    "several frames of segment {} lie in one place, and nothing says which image each is of: a label map would mix them",
                    frame.segment.unwrap_or(0)
                ));
            }
            there.push(at);
        }
        spec["frames"] = frames;
        spec["bytesPerPixel"] = json!(if wide { 2 } else { 1 });
        of_references(&mut spec, &["planes"])?;
        return build_segmentation(&spec, &sources, env, |at| {
            let mut labels = vec![0u16; segmentation.pixels()];
            for &from in &at_place[at].1 {
                let number = segmentation.frames[from].segment.unwrap_or(0);
                let frame = segmentation
                    .read_frame(source, from)
                    .map_err(|e| e.to_string())?;
                for (to, value) in labels.iter_mut().zip(frame) {
                    if u16::from(value) < half {
                        continue;
                    }
                    if *to != 0 && *to != number {
                        return Err(format!(
                            "segments {to} and {number} share a pixel, which a label map can't hold"
                        ));
                    }
                    *to = number;
                }
            }
            Ok(if wide {
                labels.iter().flat_map(|v| v.to_le_bytes()).collect()
            } else {
                labels.iter().map(|&v| v as u8).collect()
            })
        });
    }

    // A label map: its segments get a frame each where they are, and the numbers 1, 2, 3.
    let background = segmentation.background.unwrap_or(0);
    let read = |source: &mut R, at: usize| -> Result<Vec<u16>, SegmentationError> {
        let frame = segmentation.read_frame(source, at)?;
        Ok(if segmentation.bytes_per_pixel() == 2 {
            frame
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect()
        } else {
            frame.into_iter().map(u16::from).collect()
        })
    };
    let mut numbers: Vec<u16> = segmentation
        .segments
        .iter()
        .map(|segment| segment.number)
        .filter(|&number| number != background)
        .collect();
    let mut on_frame: Vec<Vec<u16>> = Vec::new();
    for at in 0..segmentation.frames.len() {
        let mut present = vec![false; 1 << 16];
        for value in read(source, at)? {
            present[usize::from(value)] = true;
        }
        let values = (0..=65535).filter(|&value| present[usize::from(value)]);
        on_frame.push(values.filter(|&value| value != background).collect());
    }
    // What no segment describes isn't lost: it becomes a segment that says so.
    let known: HashSet<u16> = numbers.iter().copied().collect();
    let unknown: BTreeSet<u16> = on_frame
        .iter()
        .flatten()
        .copied()
        .filter(|value| *value != 0 && !known.contains(value))
        .collect();
    numbers.extend(&unknown);
    let new_of: HashMap<u16, usize> = numbers.iter().enumerate().map(|(i, &n)| (n, i)).collect();
    let mut wanted: Vec<(usize, usize)> = Vec::new();
    for (at, values) in on_frame.iter().enumerate() {
        wanted.extend(
            values
                .iter()
                .filter_map(|value| Some((*new_of.get(value)?, at))),
        );
    }
    wanted.sort_unstable();
    for &(new, at) in &wanted {
        add(new as i64 + 1, &segmentation.frames[at]);
    }
    spec["frames"] = frames;
    // `changes` may name them in another order.
    let mut segments = Vec::new();
    for segment in spec["segments"].as_array().into_iter().flatten() {
        let number = &segment["number"];
        if *number == json!(background) {
            continue;
        }
        let Some(new) = numbers.iter().position(|&own| *number == json!(own)) else {
            return refuse(format!(
                "segments describes {number}, which the label map doesn't have"
            ));
        };
        let mut segment = segment.clone();
        segment["number"] = json!(new + 1);
        segments.push((new, segment));
    }
    for value in unknown {
        let new = new_of[&value];
        if !segments.iter().any(|(described, _)| *described == new) {
            segments.push((
                new,
                json!({ "number": new + 1, "label": format!("Value {value}"),
                    "description": "The label map has this value but describes no segment for it" }),
            ));
        }
    }
    segments.sort_by_key(|(new, _)| *new);
    let segments = segments.into_iter().map(|(_, segment)| segment).collect();
    spec["segments"] = Json::Array(segments);
    of_references(&mut spec, &["planes"])?;
    build_segmentation(&spec, &sources, env, |i| {
        let (new, at) = wanted[i];
        let frame = read(source, at).map_err(|e| e.to_string())?;
        Ok(frame
            .into_iter()
            .map(|value| u8::from(value == numbers[new]))
            .collect())
    })
}
