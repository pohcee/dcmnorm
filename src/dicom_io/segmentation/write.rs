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
    derived_uid, put_at, put_instance_references, put_ul, put_us, reference_item, references_of,
    ImageReference, NewObject, ObjectBuildEnv, ObjectKind, Spec, SpecResult,
};
use crate::dicom_io::spatial_registration::{
    code_item, copy_patient_and_study, ds_value, put_sequence, put_str, put_type2,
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

/// Where a frame of a source image lies, as far as its header says it.
#[derive(Clone, Debug, Default)]
pub(super) struct SourceGeometry {
    pub position: Option<[f64; 3]>,
    pub orientation: Option<[f64; 6]>,
    pub spacing: Option<[f64; 2]>,
    pub thickness: Option<f64>,
    between: Option<f64>,
}

impl SourceGeometry {
    pub fn of(source: &Item, frame: usize) -> Self {
        let groups = Groups::new(source);
        // A plain image has the attributes itself.
        let item = |tag| groups.get(frame, tag).unwrap_or(source);
        let measures = item(tags::PIXEL_MEASURES_SEQUENCE);
        let positive = |tag| {
            finite::<1>(measures, tag)
                .map(|[value]| value)
                .filter(|&value| value > 0.0)
        };
        SourceGeometry {
            position: finite(
                item(tags::PLANE_POSITION_SEQUENCE),
                tags::IMAGE_POSITION_PATIENT,
            ),
            orientation: finite(
                item(tags::PLANE_ORIENTATION_SEQUENCE),
                tags::IMAGE_ORIENTATION_PATIENT,
            ),
            spacing: finite::<2>(measures, tags::PIXEL_SPACING)
                .filter(|spacing| spacing.iter().all(|&v| v > 0.0)),
            thickness: positive(tags::SLICE_THICKNESS),
            between: positive(tags::SPACING_BETWEEN_SLICES),
        }
    }
}

/// The step between the planes of all sources, when they are parallel and evenly spaced.
fn step_of(sources: &[Item]) -> Option<f64> {
    let mut heights = Vec::new();
    let mut normal = None;
    for source in sources {
        let frames = number_of::<usize>(source, tags::NUMBER_OF_FRAMES).unwrap_or(1);
        for frame in 0..frames {
            let geometry = SourceGeometry::of(source, frame);
            let own = normal_of(geometry.orientation?)?;
            let first = *normal.get_or_insert(own);
            if dot(first, own) < 1.0 - 1e-4 {
                return None;
            }
            heights.push(dot(geometry.position?, first));
        }
    }
    heights.sort_by(f64::total_cmp);
    heights.dedup_by(|a, b| (*a - *b).abs() < 1e-3);
    let gaps = || heights.windows(2).map(|pair| pair[1] - pair[0]);
    let step = (heights.last()? - heights.first()?) / gaps().count().max(1) as f64;
    (step > 0.0 && gaps().all(|gap| (gap - step).abs() < 0.01 * step))
        .then_some((step * 1e6).round() / 1e6)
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

/// Where the planes lie, checked and completed.
struct Places {
    layout: SegmentationLayout,
    planes: Vec<SegmentationPlane>,
    /// The source and its frame that each plane is of, if it is known.
    of_plane: Vec<Option<(u32, u32)>>,
    /// Whether its pixels are those of that frame, one for one.
    pixel_for_pixel: Vec<bool>,
    spacing: Option<[f64; 2]>,
    thickness: Option<f64>,
    between: Option<f64>,
    frame_of_reference: Option<String>,
    /// `Slide`.
    slide: Option<SlideMatrix>,
}

struct SlideMatrix {
    columns: u32,
    rows: u32,
    origin: [f64; 2],
    orientation: [f64; 6],
}

fn index_of(spec: &Spec, key: &str, count: usize, what: &str) -> SpecResult<Option<u32>> {
    let index = spec.whole(key, u32::MAX)?;
    match index {
        Some(index) if index as usize >= count => Err(format!(
            "{} is {index}, but there are {count} {what}",
            spec.name(key)
        )),
        _ => Ok(index),
    }
}

impl Places {
    fn of(spec: &Spec, sources: &[Item], references: &[ImageReference]) -> SpecResult<Self> {
        let of_reference: Vec<Option<&Item>> = {
            let mut by_uid = HashMap::new();
            for source in sources {
                by_uid.insert(text_of(source, tags::SOP_INSTANCE_UID), source);
            }
            let find = |r: &ImageReference| by_uid.get(&Some(r.sop_instance_uid.clone())).copied();
            references.iter().map(find).collect()
        };
        let layout = match spec.text("layout")? {
            Some("planes") => SegmentationLayout::Planes,
            Some("image") => SegmentationLayout::Image,
            Some("slide") => SegmentationLayout::Slide,
            Some(other) => {
                return Err(format!("layout {other:?} must be planes, image or slide"));
            }
            None => return Err(spec.missing("layout")),
        };
        let first = sources
            .first()
            .map(|source| SourceGeometry::of(source, 0))
            .unwrap_or_default();
        let mut places = Places {
            layout,
            planes: Vec::new(),
            of_plane: Vec::new(),
            pixel_for_pixel: Vec::new(),
            spacing: spec.numbers("pixelSpacing")?.or(first.spacing),
            thickness: spec.number("sliceThickness")?.or(first.thickness),
            between: spec.number("spacingBetweenSlices")?.or(first.between),
            frame_of_reference: spec
                .uid("frameOfReferenceUid")?
                .map(str::to_owned)
                .or_else(|| text_of(sources.first()?, tags::FRAME_OF_REFERENCE_UID)),
            slide: None,
        };
        let positive = |v: &f64| v.is_finite() && *v > 0.0;
        let measures = [places.thickness, places.between];
        if !places.spacing.iter().flatten().all(positive)
            || !measures.iter().flatten().all(positive)
        {
            return Err(
                "pixelSpacing, sliceThickness and spacingBetweenSlices must be greater than 0"
                    .to_owned(),
            );
        }
        let count = references.len();
        let same_pixels = match spec.get("spatialLocationsPreserved") {
            None => None,
            Some(Json::Bool(yes)) => Some(*yes),
            Some(_) => return Err("spatialLocationsPreserved must be true or false".to_owned()),
        };
        let size = [
            spec.whole("rows", 65535)?
                .or_else(|| number_of(sources.first()?, tags::ROWS)),
            spec.whole("columns", 65535)?
                .or_else(|| number_of(sources.first()?, tags::COLUMNS)),
        ];
        for plane in spec.parts("planes")? {
            let source = index_of(&plane, "source", count, "references")?;
            // The images of a slide are its level.
            let level = layout == SegmentationLayout::Slide && !sources.is_empty();
            let source = source.or(level.then_some(0));
            let frame = plane.whole("sourceFrame", u32::MAX)?.unwrap_or(0);
            let of_plane = source.map(|source| (source, frame));
            let header = source.and_then(|source| of_reference[source as usize]);
            let geometry = header.map(|h| SourceGeometry::of(h, frame as usize));
            if let Some(header) = header {
                let frames = number_of::<u32>(header, tags::NUMBER_OF_FRAMES).unwrap_or(1);
                if frame >= frames.max(1) {
                    return Err(format!(
                        "{} is {frame}, but the image has {frames} frames",
                        plane.name("sourceFrame")
                    ));
                }
            }
            places.of_plane.push(of_plane);
            places.planes.push(match layout {
                SegmentationLayout::Planes => {
                    let position = plane.numbers("position")?;
                    let orientation = plane.numbers("orientation")?;
                    SegmentationPlane::Patient {
                        position: position
                            .or_else(|| geometry.as_ref()?.position)
                            .ok_or_else(|| plane.missing("position"))?,
                        orientation: orientation
                            .or_else(|| geometry.as_ref()?.orientation)
                            .ok_or_else(|| plane.missing("orientation"))?,
                    }
                }
                SegmentationLayout::Image => SegmentationPlane::Image {
                    source: source.ok_or_else(|| plane.missing("source"))?,
                    frame,
                },
                SegmentationLayout::Slide => SegmentationPlane::Slide {
                    z_offset: plane.number("zOffset")?,
                },
            });
            let coincides = || {
                let (header, geometry) = (header?, geometry.as_ref()?);
                let own = [tags::ROWS, tags::COLUMNS].map(|tag| number_of::<u32>(header, tag));
                Some(own == size && places.coincides(places.planes.last()?, geometry))
            };
            let coincides = layout == SegmentationLayout::Image
                || same_pixels.or_else(coincides).unwrap_or(false);
            places.pixel_for_pixel.push(coincides);
        }
        if places.planes.is_empty() {
            return Err("planes is missing or empty".to_owned());
        }
        match layout {
            SegmentationLayout::Planes => places.check_planes(sources)?,
            SegmentationLayout::Image => places.check_images(spec, &of_reference)?,
            SegmentationLayout::Slide => places.check_slide(spec, sources)?,
        }
        Ok(places)
    }

    /// Whether a plane lies where a source's frame does, to a hundredth of a pixel.
    fn coincides(&self, plane: &SegmentationPlane, source: &SourceGeometry) -> bool {
        let SegmentationPlane::Patient {
            position,
            orientation,
        } = plane
        else {
            return false;
        };
        let (Some(spacing), Some(at), Some(turn), Some(step)) = (
            self.spacing,
            source.position,
            source.orientation,
            source.spacing,
        ) else {
            return false;
        };
        let near =
            |a: &[f64], b: &[f64], most: f64| a.iter().zip(b).all(|(a, b)| (a - b).abs() <= most);
        near(position, &at, 0.01 * step[0].min(step[1]))
            && near(orientation, &turn, 1e-5)
            && near(&spacing, &step, 1e-5 * step[0].min(step[1]))
    }

    fn check_planes(&mut self, sources: &[Item]) -> SpecResult<()> {
        if self.frame_of_reference.is_none() {
            return Err("frameOfReferenceUid is missing: planes in the patient need it".to_owned());
        }
        if self.spacing.is_none() {
            return Err("pixelSpacing is missing: planes in the patient need it".to_owned());
        }
        for (at, plane) in self.planes.iter().enumerate() {
            let SegmentationPlane::Patient { orientation, .. } = plane else {
                continue;
            };
            if normal_of(*orientation).is_none() {
                return Err(format!(
                    "planes[{at}].orientation isn't two directions at right angles"
                ));
            }
        }
        self.between = self.between.or_else(|| step_of(sources));
        Ok(())
    }

    /// PS3.3 A.51.5.1: pixel for pixel, so the images have the same size and nothing says where the
    /// patient is.
    fn check_images(&mut self, spec: &Spec, of_reference: &[Option<&Item>]) -> SpecResult<()> {
        let (rows, columns) = (spec.whole("rows", 65535)?, spec.whole("columns", 65535)?);
        for (at, plane) in self.planes.iter().enumerate() {
            let SegmentationPlane::Image { source, .. } = plane else {
                continue;
            };
            let Some(header) = of_reference[*source as usize] else {
                continue;
            };
            let size = |tag| number_of::<u32>(header, tag);
            let differs = |given: Option<u32>, tag| given.is_some_and(|n| size(tag) != Some(n));
            if differs(rows, tags::ROWS) || differs(columns, tags::COLUMNS) {
                return Err(format!(
                    "planes[{at}]: the image has another size than the segmentation"
                ));
            }
        }
        self.frame_of_reference = None;
        Ok(())
    }

    fn check_slide(&mut self, spec: &Spec, sources: &[Item]) -> SpecResult<()> {
        let source = sources.first();
        let matrix = spec.part("totalPixelMatrix")?;
        let origin_of = |source: &Item| {
            let item = items_of(source, tags::TOTAL_PIXEL_MATRIX_ORIGIN_SEQUENCE).first()?;
            let [x] = finite(item, tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM)?;
            let [y] = finite(item, tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM)?;
            Some([x, y])
        };
        let size = |key, tag| {
            let given = match &matrix {
                Some(matrix) => matrix.whole(key, u32::MAX)?,
                None => None,
            };
            given
                .or_else(|| number_of(source?, tag))
                .filter(|&n| n > 0)
                .ok_or_else(|| format!("totalPixelMatrix.{key} is missing"))
        };
        let given = |key| match &matrix {
            Some(matrix) => matrix.numbers::<2>(key),
            None => Ok(None),
        };
        let orientation = match &matrix {
            Some(matrix) => matrix.numbers::<6>("orientation")?,
            None => None,
        };
        let slide = SlideMatrix {
            columns: size("columns", tags::TOTAL_PIXEL_MATRIX_COLUMNS)?,
            rows: size("rows", tags::TOTAL_PIXEL_MATRIX_ROWS)?,
            origin: given("origin")?
                .or_else(|| origin_of(source?))
                .ok_or("totalPixelMatrix.origin is missing")?,
            orientation: orientation
                .or_else(|| finite(source?, tags::IMAGE_ORIENTATION_SLIDE))
                .ok_or("totalPixelMatrix.orientation is missing")?,
        };
        if normal_of(slide.orientation).is_none() {
            return Err("totalPixelMatrix.orientation isn't two directions at right angles".into());
        }
        if self.frame_of_reference.is_none() {
            return Err("frameOfReferenceUid is missing: a slide needs it".to_owned());
        }
        if self.spacing.is_none() {
            return Err("pixelSpacing is missing: a slide needs it".to_owned());
        }
        self.slide = Some(slide);
        Ok(())
    }

    /// The place of each plane when they are put in order along their normal (or by Z), from 1.
    fn ranks(&self) -> Vec<u32> {
        let normal = match self.planes.first() {
            Some(SegmentationPlane::Patient { orientation, .. }) => normal_of(*orientation),
            _ => None,
        };
        let height = |plane: &SegmentationPlane| match (plane, normal) {
            (SegmentationPlane::Patient { position, .. }, Some(normal)) => dot(*position, normal),
            (SegmentationPlane::Slide { z_offset }, _) => z_offset.unwrap_or(0.0),
            _ => 0.0,
        };
        let mut order: Vec<usize> = (0..self.planes.len()).collect();
        order.sort_by(|&a, &b| height(&self.planes[a]).total_cmp(&height(&self.planes[b])));
        let mut ranks = vec![0; order.len()];
        for (rank, at) in order.into_iter().enumerate() {
            ranks[at] = rank as u32 + 1;
        }
        ranks
    }
}

/// A frame to write.
struct NewFrame {
    segment: Option<u16>,
    plane: usize,
    column: u32,
    row: u32,
    source: Option<(u32, u32)>,
}

fn frames_of(
    spec: &Spec,
    kind: SegmentationKind,
    places: &Places,
    segments: &[u16],
    references: usize,
) -> SpecResult<Vec<NewFrame>> {
    let list = spec.part("frames")?.ok_or_else(|| spec.missing("frames"))?;
    let planes = list
        .indices("plane")?
        .ok_or_else(|| list.missing("plane"))?;
    let count = planes.len();
    let column = |key: &str| -> SpecResult<Option<Vec<i64>>> {
        let values = list.indices(key)?;
        match &values {
            Some(values) if values.len() != count => Err(format!(
                "{} has {} entries, frames.plane has {count}",
                list.name(key),
                values.len()
            )),
            _ => Ok(values),
        }
    };
    if count == 0 {
        return Err("a segmentation needs at least one frame".to_owned());
    }
    if u32::try_from(count).map_or(true, |n| n > i32::MAX as u32) {
        return Err(format!("{count} frames are too many"));
    }
    let of = |values: &Option<Vec<i64>>, at: usize| values.as_ref().map(|values| values[at]);
    let segment = column("segment")?;
    let (columns, rows) = (column("column")?, column("row")?);
    let (source, source_frame) = (column("source")?, column("sourceFrame")?);
    let slide = places.slide.as_ref();
    (0..count)
        .map(|at| {
            let plane = usize::try_from(planes[at])
                .ok()
                .filter(|&plane| plane < places.planes.len())
                .ok_or_else(|| format!("frames.plane[{at}] is no plane"))?;
            let segment = if kind == SegmentationKind::LabelMap {
                None
            } else {
                let number = of(&segment, at).ok_or_else(|| list.missing("segment"))?;
                let number = u16::try_from(number).ok().filter(|n| segments.contains(n));
                Some(number.ok_or_else(|| format!("frames.segment[{at}] is no segment"))?)
            };
            let tile = |values: &Option<Vec<i64>>, name: &str, size: u32| {
                let value = of(values, at).ok_or_else(|| list.missing(name))?;
                u32::try_from(value)
                    .ok()
                    .filter(|&value| value < size)
                    .ok_or_else(|| format!("frames.{name}[{at}] lies outside the slide"))
            };
            let (column, row) = match slide {
                Some(slide) => (
                    tile(&columns, "column", slide.columns)?,
                    tile(&rows, "row", slide.rows)?,
                ),
                None => (0, 0),
            };
            let own = match of(&source, at) {
                Some(-1) | None => None,
                Some(index) => {
                    let index = u32::try_from(index)
                        .ok()
                        .filter(|&index| (index as usize) < references)
                        .ok_or_else(|| format!("frames.source[{at}] is no reference"))?;
                    let frame = of(&source_frame, at).unwrap_or(0).max(0);
                    let frame = u32::try_from(frame)
                        .map_err(|_| format!("frames.sourceFrame[{at}] is no frame"))?;
                    Some((index, frame))
                }
            };
            Ok(NewFrame {
                segment,
                plane,
                column,
                row,
                source: own.or(places.of_plane[plane]),
            })
        })
        .collect()
}

/// `tile`: the frame is of a slide, whose own tiles lie elsewhere: only a given one is named.
fn derivation_item(reference: &ImageReference, frame: u32, whole: bool, tile: bool) -> Item {
    let mut source = reference_item(&reference.sop_class_uid, &reference.sop_instance_uid);
    // An image of one frame has no frame numbers.
    if frame > 0 || (reference.multi_frame == Some(true) && !tile) {
        put_str(
            &mut source,
            tags::REFERENCED_FRAME_NUMBER,
            VR::IS,
            &(u64::from(frame) + 1).to_string(),
        );
    }
    if whole {
        put_str(
            &mut source,
            tags::SPATIAL_LOCATIONS_PRESERVED,
            VR::CS,
            "YES",
        );
    }
    put_sequence(
        &mut source,
        tags::PURPOSE_OF_REFERENCE_CODE_SEQUENCE,
        vec![code_item(
            "121322",
            "DCM",
            "Source image for image processing operation",
        )],
    );
    let mut item = Item::new_empty();
    put_sequence(&mut item, tags::SOURCE_IMAGE_SEQUENCE, vec![source]);
    put_sequence(
        &mut item,
        tags::DERIVATION_CODE_SEQUENCE,
        vec![code_item("113076", "DCM", "Segmentation")],
    );
    item
}

fn put_ds(item: &mut Item, tag: Tag, values: &[f64]) {
    item.put(DataElement::new(tag, VR::DS, ds_value(values)));
}

fn put_functional_groups(
    object: &mut Item,
    kind: SegmentationKind,
    places: &Places,
    frames: &[NewFrame],
    references: &[ImageReference],
    organization: &str,
) {
    let mut shared = Item::new_empty();
    if let (Some(spacing), true) = (places.spacing, places.layout != SegmentationLayout::Image) {
        let mut measures = Item::new_empty();
        put_ds(&mut measures, tags::PIXEL_SPACING, &spacing);
        if let Some(thickness) = places.thickness {
            put_ds(&mut measures, tags::SLICE_THICKNESS, &[thickness]);
        }
        if let Some(between) = places.between {
            put_ds(&mut measures, tags::SPACING_BETWEEN_SLICES, &[between]);
        }
        put_sequence(&mut shared, tags::PIXEL_MEASURES_SEQUENCE, vec![measures]);
    }
    let orientation_item = |orientation: &[f64; 6]| {
        let mut item = Item::new_empty();
        put_ds(&mut item, tags::IMAGE_ORIENTATION_PATIENT, orientation);
        vec![item]
    };
    let orientations: Vec<&[f64; 6]> = places
        .planes
        .iter()
        .filter_map(|plane| match plane {
            SegmentationPlane::Patient { orientation, .. } => Some(orientation),
            _ => None,
        })
        .collect();
    let one_orientation = orientations.windows(2).all(|pair| pair[0] == pair[1]);
    if let (Some(orientation), true) = (orientations.first(), one_orientation) {
        put_sequence(
            &mut shared,
            tags::PLANE_ORIENTATION_SEQUENCE,
            orientation_item(orientation),
        );
    }

    let labels = kind == SegmentationKind::LabelMap;
    let ranks = places.ranks();
    let mut per_frame = Vec::with_capacity(frames.len());
    for frame in frames {
        let mut item = Item::new_empty();
        let mut content = Item::new_empty();
        let mut index = Vec::new();
        if let Some(number) = frame.segment {
            let mut identification = Item::new_empty();
            put_us(&mut identification, tags::REFERENCED_SEGMENT_NUMBER, number);
            put_sequence(
                &mut item,
                tags::SEGMENT_IDENTIFICATION_SEQUENCE,
                vec![identification],
            );
            index.push(u32::from(number));
        }
        match &places.planes[frame.plane] {
            SegmentationPlane::Patient {
                position,
                orientation,
            } => {
                let mut place = Item::new_empty();
                put_ds(&mut place, tags::IMAGE_POSITION_PATIENT, position);
                put_sequence(&mut item, tags::PLANE_POSITION_SEQUENCE, vec![place]);
                if !one_orientation {
                    put_sequence(
                        &mut item,
                        tags::PLANE_ORIENTATION_SEQUENCE,
                        orientation_item(orientation),
                    );
                }
                index.push(ranks[frame.plane]);
            }
            SegmentationPlane::Image { .. } => {
                let place = frame.plane as u32 + 1;
                put_str(&mut content, tags::STACK_ID, VR::SH, "1");
                put_ul(&mut content, tags::IN_STACK_POSITION_NUMBER, vec![place]);
                index.push(place);
            }
            SegmentationPlane::Slide { z_offset } => {
                if let (Some(slide), Some(spacing)) = (&places.slide, places.spacing) {
                    put_sequence(
                        &mut item,
                        tags::PLANE_POSITION_SLIDE_SEQUENCE,
                        vec![slide_place(slide, spacing, frame, z_offset.unwrap_or(0.0))],
                    );
                }
                index.extend([frame.column + 1, frame.row + 1, ranks[frame.plane]]);
            }
        }
        put_ul(&mut content, tags::DIMENSION_INDEX_VALUES, index);
        put_sequence(&mut item, tags::FRAME_CONTENT_SEQUENCE, vec![content]);
        if let Some((source, source_frame)) = frame.source {
            let whole = places.pixel_for_pixel[frame.plane]
                && places.of_plane[frame.plane].is_none_or(|own| own == (source, source_frame));
            put_sequence(
                &mut item,
                tags::DERIVATION_IMAGE_SEQUENCE,
                vec![derivation_item(
                    &references[source as usize],
                    source_frame,
                    whole,
                    places.layout == SegmentationLayout::Slide,
                )],
            );
        }
        per_frame.push(item);
    }
    put_sequence(
        object,
        tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
        vec![shared],
    );
    put_sequence(
        object,
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        per_frame,
    );

    // Multi-frame Dimension: what the values above count.
    let segment = (
        tags::REFERENCED_SEGMENT_NUMBER,
        tags::SEGMENT_IDENTIFICATION_SEQUENCE,
        "Segment",
    );
    let place = |pointer, label| (pointer, tags::PLANE_POSITION_SLIDE_SEQUENCE, label);
    let mut dimensions = if labels { Vec::new() } else { vec![segment] };
    match places.layout {
        SegmentationLayout::Planes => dimensions.push((
            tags::IMAGE_POSITION_PATIENT,
            tags::PLANE_POSITION_SEQUENCE,
            "Position",
        )),
        SegmentationLayout::Image => dimensions.push((
            tags::IN_STACK_POSITION_NUMBER,
            tags::FRAME_CONTENT_SEQUENCE,
            "Image",
        )),
        SegmentationLayout::Slide => dimensions.extend([
            place(tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX, "Column"),
            place(tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX, "Row"),
            place(tags::Z_OFFSET_IN_SLIDE_COORDINATE_SYSTEM, "Focal plane"),
        ]),
    }
    let mut item = Item::new_empty();
    put_str(
        &mut item,
        tags::DIMENSION_ORGANIZATION_UID,
        VR::UI,
        organization,
    );
    put_sequence(object, tags::DIMENSION_ORGANIZATION_SEQUENCE, vec![item]);
    let index = dimensions.into_iter().map(|(pointer, group, label)| {
        let mut item = Item::new_empty();
        put_str(
            &mut item,
            tags::DIMENSION_ORGANIZATION_UID,
            VR::UI,
            organization,
        );
        put_at(&mut item, tags::DIMENSION_INDEX_POINTER, pointer);
        put_at(&mut item, tags::FUNCTIONAL_GROUP_POINTER, group);
        put_str(&mut item, tags::DIMENSION_DESCRIPTION_LABEL, VR::LO, label);
        item
    });
    put_sequence(object, tags::DIMENSION_INDEX_SEQUENCE, index.collect());
}

/// Plane Position (Slide) of a tile (C.8.12.6.1): its first pixel in the matrix and on the glass.
fn slide_place(slide: &SlideMatrix, spacing: [f64; 2], frame: &NewFrame, z: f64) -> Item {
    let (along_row, along_column) = halves(slide.orientation);
    let across = f64::from(frame.column) * spacing[1];
    let down = f64::from(frame.row) * spacing[0];
    let offset =
        |axis: usize| slide.origin[axis] + across * along_row[axis] + down * along_column[axis];
    let mut place = Item::new_empty();
    for (tag, value) in [
        (
            tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
            frame.column,
        ),
        (tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX, frame.row),
    ] {
        // SL, from 1.
        let value = PrimitiveValue::I32(vec![value as i32 + 1].into());
        place.put(DataElement::new(tag, VR::SL, value));
    }
    for (tag, value) in [
        (tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM, offset(0)),
        (tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM, offset(1)),
        (tags::Z_OFFSET_IN_SLIDE_COORDINATE_SYSTEM, z),
    ] {
        put_ds(&mut place, tag, &[value]);
    }
    place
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
        let frames = frames_of(spec, kind, &places, &numbers, references.len())?;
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
        let across = self.places.layout == SegmentationLayout::Slide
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
        put_functional_groups(
            to,
            self.kind,
            &self.places,
            &self.frames,
            &self.references,
            &organization,
        );
        if let Some(slide) = &self.places.slide {
            put_slide(to, slide, sources.first());
        }
        if self.places.layout == SegmentationLayout::Image {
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

/// The total pixel matrix, and the specimen that the first source names.
fn put_slide(object: &mut Item, slide: &SlideMatrix, source: Option<&Item>) {
    put_str(
        object,
        tags::DIMENSION_ORGANIZATION_TYPE,
        VR::CS,
        "TILED_SPARSE",
    );
    put_ul(
        object,
        tags::TOTAL_PIXEL_MATRIX_COLUMNS,
        vec![slide.columns],
    );
    put_ul(object, tags::TOTAL_PIXEL_MATRIX_ROWS, vec![slide.rows]);
    put_ds(object, tags::IMAGE_ORIENTATION_SLIDE, &slide.orientation);
    let mut origin = Item::new_empty();
    let [x, y] = slide.origin;
    put_ds(&mut origin, tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM, &[x]);
    put_ds(&mut origin, tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM, &[y]);
    put_sequence(
        object,
        tags::TOTAL_PIXEL_MATRIX_ORIGIN_SEQUENCE,
        vec![origin],
    );
    if let Some(source) = source {
        copy_specimen(object, source);
    }
}

/// The Specimen module (C.7.6.22) of an image.
pub(in crate::dicom_io) fn copy_specimen(object: &mut Item, source: &Item) {
    for tag in [
        tags::CONTAINER_IDENTIFIER,
        tags::ISSUER_OF_THE_CONTAINER_IDENTIFIER_SEQUENCE,
        tags::ALTERNATE_CONTAINER_IDENTIFIER_SEQUENCE,
        tags::CONTAINER_TYPE_CODE_SEQUENCE,
        tags::CONTAINER_DESCRIPTION,
        tags::CONTAINER_COMPONENT_SEQUENCE,
        tags::SPECIMEN_DESCRIPTION_SEQUENCE,
    ] {
        if let Some(element) = source.get(tag) {
            object.put(element.clone());
        }
    }
}

/// Whether the images had been compressed with loss before the segmentation was made (C.7.6.1.1.5).
fn put_lossy(object: &mut Item, sources: &[Item]) {
    let lossy = sources
        .iter()
        .find(|source| text_of(source, tags::LOSSY_IMAGE_COMPRESSION).as_deref() == Some("01"));
    put_str(
        object,
        tags::LOSSY_IMAGE_COMPRESSION,
        VR::CS,
        if lossy.is_some() { "01" } else { "00" },
    );
    for (tag, vr) in [
        (tags::LOSSY_IMAGE_COMPRESSION_RATIO, VR::DS),
        (tags::LOSSY_IMAGE_COMPRESSION_METHOD, VR::CS),
    ] {
        if let Some(value) = lossy.and_then(|source| text_of(source, tag)) {
            put_str(object, tag, vr, &value);
        }
    }
}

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
/// that replace what was read, such as `seriesDescription`; the object gets UIDs of its own.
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
    spec["type"] = json!(kind.name());
    if kind == SegmentationKind::Fractional && segmentation.kind != SegmentationKind::Fractional {
        spec["maxFractionalValue"] = json!(1);
        spec["fractionalType"] = json!("OCCUPANCY");
    }
    spec["spatialLocationsPreserved"] =
        json!(items_of(header, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
            .iter()
            .flat_map(|frame| items_of(frame, tags::DERIVATION_IMAGE_SEQUENCE))
            .flat_map(|item| items_of(item, tags::SOURCE_IMAGE_SEQUENCE))
            .all(
                |item| text_of(item, tags::SPATIAL_LOCATIONS_PRESERVED).as_deref() == Some("YES")
            ));
    if let Some(changes) = changes.as_object() {
        for (key, value) in changes {
            spec[key.as_str()] = value.clone();
        }
    }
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
    let place = |frame: &SegmentationFrame| (frame.plane, frame.column, frame.row);
    let entry = |list: &mut Json, key: &str, value: i64| {
        if let Some(list) = list[key].as_array_mut() {
            list.push(json!(value));
        }
    };
    let slide = segmentation.layout == Some(SegmentationLayout::Slide);
    let mut frames = json!({ "segment": [], "plane": [], "source": [], "sourceFrame": [],
        "column": if slide { json!([]) } else { Json::Null }, "row": if slide { json!([]) } else { Json::Null } });
    let mut add = |segment: i64, frame: &SegmentationFrame| {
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
            at_place[to].1.push(at);
        }
        spec["frames"] = frames;
        spec["bytesPerPixel"] = json!(if wide { 2 } else { 1 });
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
    let numbers: Vec<u16> = segmentation
        .segments
        .iter()
        .map(|segment| segment.number)
        .filter(|&number| number != background)
        .collect();
    let mut wanted = Vec::new();
    for at in 0..segmentation.frames.len() {
        let mut present = vec![false; 1 << 16];
        for value in read(source, at)? {
            present[usize::from(value)] = true;
        }
        for (new, &number) in numbers.iter().enumerate() {
            if present[usize::from(number)] {
                wanted.push((new, at));
            }
        }
    }
    wanted.sort_unstable();
    for &(new, at) in &wanted {
        add(new as i64 + 1, &segmentation.frames[at]);
    }
    spec["frames"] = frames;
    let mut segments = Vec::new();
    for segment in spec["segments"].as_array().into_iter().flatten() {
        if segment["number"] != json!(background) {
            let mut segment = segment.clone();
            segment["number"] = json!(segments.len() + 1);
            segments.push(segment);
        }
    }
    spec["segments"] = Json::Array(segments);
    build_segmentation(&spec, &sources, env, |i| {
        let (new, at) = wanted[i];
        let frame = read(source, at).map_err(|e| e.to_string())?;
        Ok(frame
            .into_iter()
            .map(|value| u8::from(value == numbers[new]))
            .collect())
    })
}
