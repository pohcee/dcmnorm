//! Writing frames that lie on images: the counterpart of [`super::placed_frames`], for the writers of
//! segmentations and of parametric maps. The description's `layout`, `planes`, `references` and `frames`
//! become the functional groups, the dimensions and the matrix of a slide; what a frame is *of* (a
//! segment, a map) is the caller's [`Layers`].

use std::collections::HashMap;

use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use serde_json::{json, Value as Json};

use super::derived_object::{put_at, put_ul, reference_item, ImageReference, Spec, SpecResult};
use super::placed_frames::*;
use super::spatial_registration::{
    code_item, ds_value, items_of, put_sequence, put_str, text_of, Item,
};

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

/// The most frames that all images of an object are taken to have. A header alone is no proof of them.
const MAX_SOURCE_FRAMES: u64 = 1 << 20;

/// How many frames each of the images has.
pub(super) fn frame_counts(sources: &[Item]) -> SpecResult<Vec<u32>> {
    let count = |source| number_of::<u32>(source, tags::NUMBER_OF_FRAMES).unwrap_or(1);
    let counts: Vec<u32> = sources.iter().map(|source| count(source).max(1)).collect();
    let all: u64 = counts.iter().map(|&count| u64::from(count)).sum();
    if all > MAX_SOURCE_FRAMES {
        return Err(format!(
            "the images say that they have {all} frames, and at most {MAX_SOURCE_FRAMES} are taken"
        ));
    }
    Ok(counts)
}

/// Puts the members of `changes` in a description, except those that `known` has: what the pixels are
/// known to lie on. They may say the same, but nothing else.
pub(super) fn put_changes(spec: &mut Json, changes: &Json, known: &Json) -> SpecResult<()> {
    for (key, value) in changes.as_object().into_iter().flatten() {
        match known.get(key).filter(|known| !known.is_null()) {
            None => spec[key.as_str()] = value.clone(),
            Some(known) if value.is_null() || says_the_same(value, known) => {}
            Some(known) => {
                return Err(format!(
                    "{key} is {value}, but what the pixels lie on has {known}"
                ));
            }
        }
    }
    Ok(())
}

/// Whether two values of a description are equal, numbers to a thousandth of them.
fn says_the_same(a: &Json, b: &Json) -> bool {
    match (a, b) {
        (Json::Number(a), Json::Number(b)) => a.as_f64().zip(b.as_f64()).is_some_and(|(a, b)| {
            // Those of a direction or of a place can be 0 but for rounding.
            (a - b).abs() <= (1e-3 * a.abs().max(b.abs()).min(1.0)).max(1e-9)
        }),
        (Json::String(a), Json::String(b)) => a.trim() == b.trim(),
        (Json::Array(a), Json::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| says_the_same(a, b))
        }
        (Json::Object(a), Json::Object(b)) => a
            .iter()
            .all(|(key, a)| b.get(key).is_some_and(|b| says_the_same(a, b))),
        _ => a == b,
    }
}

/// What the images say of where the pixels of an object lie that has one plane for each of their frames.
pub(super) fn geometry_of(sources: &[Item], layout: FrameLayout) -> Json {
    let in_patient = layout == FrameLayout::Planes;
    let first = sources.first();
    let number = |tag| number_of::<u32>(first?, tag);
    let of_frame = first.map(|source| SourceGeometry::of(source, 0));
    json!({
        "layout": layout.name(),
        "rows": number(tags::ROWS),
        "columns": number(tags::COLUMNS),
        "pixelSpacing": of_frame.and_then(|geometry| geometry.spacing),
        "spacingBetweenSlices": in_patient.then(|| step_of(sources)).flatten(),
        "frameOfReferenceUid": first.and_then(|source| text_of(source, tags::FRAME_OF_REFERENCE_UID)),
    })
}

/// Lets a description, in which images are named by their place among `images` (SOP Instance UIDs), name
/// them by their place in its own `references`, if it has them. The lists in `kept` do that already.
pub(super) fn name_by_references(
    spec: &mut Json,
    images: &[Option<String>],
    kept: &[&str],
) -> SpecResult<()> {
    let Some(references) = spec.get("references").and_then(Json::as_array) else {
        return Ok(());
    };
    let mut at_uid = HashMap::new();
    for (at, reference) in references.iter().enumerate() {
        if let Some(uid) = reference.get("sopInstanceUid").and_then(Json::as_str) {
            at_uid.entry(uid.trim().to_owned()).or_insert(at);
        }
    }
    let rename = |source: &mut Json| -> SpecResult<()> {
        // -1 and nothing: of no image.
        let Some(at) = source.as_u64() else {
            return Ok(());
        };
        let uid = images.get(at as usize).and_then(Option::as_deref);
        let uid = uid.map(str::trim);
        let found = uid.and_then(|uid| at_uid.get(uid));
        *source = Json::from(*found.ok_or_else(|| {
            let uid = uid.unwrap_or("without a SOP Instance UID");
            format!("references lacks the image {uid}, on which a frame lies")
        })?);
        Ok(())
    };
    if !kept.contains(&"planes") {
        let planes = spec.get_mut("planes").and_then(Json::as_array_mut);
        let mut of_planes = planes.into_iter().flatten();
        of_planes.try_for_each(|plane| plane.get_mut("source").map_or(Ok(()), rename))?;
    }
    for list in ["frames", "contours"] {
        if !kept.contains(&list) {
            let sources = spec.pointer_mut(&format!("/{list}/source"));
            let sources = sources.and_then(Json::as_array_mut);
            sources.into_iter().flatten().try_for_each(rename)?;
        }
    }
    Ok(())
}

/// [`name_by_references`], of the headers of the images.
pub(super) fn name_sources_by_references(spec: &mut Json, sources: &[Item]) -> SpecResult<()> {
    let uid = |source| text_of(source, tags::SOP_INSTANCE_UID);
    name_by_references(spec, &sources.iter().map(uid).collect::<Vec<_>>(), &[])
}

/// The step between the planes of all sources, when they are parallel and evenly spaced.
fn step_of(sources: &[Item]) -> Option<f64> {
    let mut heights = Vec::new();
    let mut normal = None;
    // The step needn't be said: with more frames than are taken it isn't.
    let counts = frame_counts(sources).ok()?;
    for (source, frames) in sources.iter().zip(counts) {
        for frame in 0..frames as usize {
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

/// Where the planes lie, checked and completed.
pub(super) struct Places {
    pub layout: FrameLayout,
    planes: Vec<FramePlane>,
    /// The source and its frame that each plane is of, if it is known.
    of_plane: Vec<Option<(u32, u32)>>,
    /// Whether its pixels are those of that frame, one for one.
    pixel_for_pixel: Vec<bool>,
    spacing: Option<[f64; 2]>,
    thickness: Option<f64>,
    between: Option<f64>,
    pub frame_of_reference: Option<String>,
    /// `Slide`.
    pub slide: Option<SlideMatrix>,
}

pub(super) struct SlideMatrix {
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
    pub fn of(spec: &Spec, sources: &[Item], references: &[ImageReference]) -> SpecResult<Self> {
        let of_reference: Vec<Option<&Item>> = {
            let mut by_uid = HashMap::new();
            for source in sources {
                by_uid.insert(text_of(source, tags::SOP_INSTANCE_UID), source);
            }
            let find = |r: &ImageReference| by_uid.get(&Some(r.sop_instance_uid.clone())).copied();
            references.iter().map(find).collect()
        };
        let layout = match spec.text("layout")? {
            Some("planes") => FrameLayout::Planes,
            Some("image") => FrameLayout::Image,
            Some("slide") => FrameLayout::Slide,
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
            // Where the images lie counts more than what the first says of it.
            between: spec
                .number("spacingBetweenSlices")?
                .or_else(|| step_of(sources).filter(|_| layout == FrameLayout::Planes))
                .or(first.between),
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
        // The first that a plane has its place from: the header, and the spacing of that frame.
        let mut placed_by: Option<(&Item, Option<[f64; 2]>)> = None;
        for plane in spec.parts("planes")? {
            let source = index_of(&plane, "source", count, "references")?;
            // The images of a slide are its level.
            let level = layout == FrameLayout::Slide && !sources.is_empty() && count > 0;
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
                FrameLayout::Planes => {
                    let position = plane.numbers("position")?;
                    let orientation = plane.numbers("orientation")?;
                    if let (None, Some(header), Some(geometry)) = (position, header, &geometry) {
                        let first = *placed_by.get_or_insert((header, geometry.spacing));
                        places
                            .check_plane_of(header, geometry, first)
                            .map_err(|why| format!("{}: the image {why}", plane.name("source")))?;
                    }
                    FramePlane::Patient {
                        position: position
                            .or_else(|| geometry.as_ref()?.position)
                            .ok_or_else(|| plane.missing("position"))?,
                        orientation: orientation
                            .or_else(|| geometry.as_ref()?.orientation)
                            .ok_or_else(|| plane.missing("orientation"))?,
                    }
                }
                FrameLayout::Image => FramePlane::Image {
                    source: source.ok_or_else(|| plane.missing("source"))?,
                    frame,
                },
                FrameLayout::Slide => FramePlane::Slide {
                    z_offset: plane.number("zOffset")?,
                },
            });
            let coincides = || {
                let (header, geometry) = (header?, geometry.as_ref()?);
                let own = [tags::ROWS, tags::COLUMNS].map(|tag| number_of::<u32>(header, tag));
                Some(own == size && places.coincides(places.planes.last()?, geometry))
            };
            let coincides =
                layout == FrameLayout::Image || same_pixels.or_else(coincides).unwrap_or(false);
            places.pixel_for_pixel.push(coincides);
        }
        if places.planes.is_empty() {
            return Err("planes is missing or empty".to_owned());
        }
        match layout {
            FrameLayout::Planes => places.check_planes()?,
            FrameLayout::Image => places.check_images(spec, &of_reference)?,
            FrameLayout::Slide => places.check_slide(spec, sources)?,
        }
        Ok(places)
    }

    /// Whether an image that a plane takes its position from has the size and the spacing of the first
    /// such image, and is in the Frame of Reference of all planes.
    fn check_plane_of(
        &self,
        header: &Item,
        geometry: &SourceGeometry,
        (first, spacing): (&Item, Option<[f64; 2]>),
    ) -> SpecResult<()> {
        let differs = |tag| {
            let [own, wanted] = [header, first].map(|header| number_of::<u32>(header, tag));
            own.is_some() && wanted.is_some() && own != wanted
        };
        if differs(tags::ROWS) || differs(tags::COLUMNS) {
            return Err("has another size than the first".to_owned());
        }
        if let (Some(own), Some(wanted)) = (geometry.spacing, spacing) {
            if own
                .iter()
                .zip(wanted)
                .any(|(a, b)| (a - b).abs() > 1e-4 * b)
            {
                return Err("has another Pixel Spacing than the first".to_owned());
            }
        }
        let frame = text_of(header, tags::FRAME_OF_REFERENCE_UID);
        if frame.is_some() && self.frame_of_reference.is_some() && frame != self.frame_of_reference
        {
            return Err("is in another Frame of Reference than the frames".to_owned());
        }
        Ok(())
    }

    /// Whether a plane lies where a source's frame does, to a hundredth of a pixel.
    fn coincides(&self, plane: &FramePlane, source: &SourceGeometry) -> bool {
        let FramePlane::Patient {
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

    fn check_planes(&self) -> SpecResult<()> {
        if self.frame_of_reference.is_none() {
            return Err("frameOfReferenceUid is missing: planes in the patient need it".to_owned());
        }
        if self.spacing.is_none() {
            return Err("pixelSpacing is missing: planes in the patient need it".to_owned());
        }
        for (at, plane) in self.planes.iter().enumerate() {
            let FramePlane::Patient { orientation, .. } = plane else {
                continue;
            };
            if normal_of(*orientation).is_none() {
                return Err(format!(
                    "planes[{at}].orientation isn't two directions at right angles"
                ));
            }
        }
        Ok(())
    }

    /// PS3.3 A.51.5.1: pixel for pixel, so the images have the same size and nothing says where the
    /// patient is.
    fn check_images(&mut self, spec: &Spec, of_reference: &[Option<&Item>]) -> SpecResult<()> {
        let (rows, columns) = (spec.whole("rows", 65535)?, spec.whole("columns", 65535)?);
        for (at, plane) in self.planes.iter().enumerate() {
            let FramePlane::Image { source, .. } = plane else {
                continue;
            };
            let Some(header) = of_reference[*source as usize] else {
                continue;
            };
            let size = |tag| number_of::<u32>(header, tag);
            let differs = |given: Option<u32>, tag| given.is_some_and(|n| size(tag) != Some(n));
            if differs(rows, tags::ROWS) || differs(columns, tags::COLUMNS) {
                return Err(format!(
                    "planes[{at}]: the image has another size than the frames"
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
            Some(FramePlane::Patient { orientation, .. }) => normal_of(*orientation),
            _ => None,
        };
        let height = |plane: &FramePlane| match (plane, normal) {
            (FramePlane::Patient { position, .. }, Some(normal)) => dot(*position, normal),
            (FramePlane::Slide { z_offset }, _) => z_offset.unwrap_or(0.0),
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
pub(super) struct NewFrame {
    /// The segment or map that it is of; `None` in a label map, whose frames are of all.
    pub layer: Option<u16>,
    pub plane: usize,
    pub column: u32,
    pub row: u32,
    source: Option<(u32, u32)>,
}

/// The description's `frames`. `layers(list, count)` says for each of them what it is of.
pub(super) fn frames_of(
    spec: &Spec,
    places: &Places,
    references: usize,
    layers: impl FnOnce(&Spec, usize) -> SpecResult<Vec<Option<u16>>>,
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
        return Err("frames.plane is empty: at least one frame is needed".to_owned());
    }
    if u32::try_from(count).map_or(true, |n| n > i32::MAX as u32) {
        return Err(format!("{count} frames are too many"));
    }
    let of = |values: &Option<Vec<i64>>, at: usize| values.as_ref().map(|values| values[at]);
    let layers = layers(&list, count)?;
    let (columns, rows) = (column("column")?, column("row")?);
    let (source, source_frame) = (column("source")?, column("sourceFrame")?);
    let slide = places.slide.as_ref();
    (0..count)
        .map(|at| {
            let plane = usize::try_from(planes[at])
                .ok()
                .filter(|&plane| plane < places.planes.len())
                .ok_or_else(|| format!("frames.plane[{at}] is no plane"))?;
            let tile = |values: &Option<Vec<i64>>, name: &str, size: u32| {
                let value = of(values, at).ok_or_else(|| list.missing(name))?;
                u32::try_from(value)
                    .ok()
                    // SL, from 1.
                    .filter(|&value| value < size && value < i32::MAX as u32)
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
                layer: layers[at],
                plane,
                column,
                row,
                source: own.or(places.of_plane[plane]),
            })
        })
        .collect()
}

/// `tile`: the frame is of a slide, whose own tiles lie elsewhere: only a given one is named.
fn derivation_item(
    reference: &ImageReference,
    frame: u32,
    whole: bool,
    tile: bool,
    derivation: (&str, &str),
) -> Item {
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
        vec![code_item(derivation.0, "DCM", derivation.1)],
    );
    item
}

pub(super) fn put_ds(item: &mut Item, tag: Tag, values: &[f64]) {
    item.put(DataElement::new(tag, VR::DS, ds_value(values)));
}

/// What the frames are of.
pub(super) struct Layers<'a> {
    /// The attribute that counts the layers, the functional group it is in, and a name for it. `None`:
    /// all frames are of one, or each is of all.
    pub dimension: Option<(Tag, Tag, &'static str)>,
    /// Puts into a frame's item what it says of its layer.
    pub put: &'a dyn Fn(&mut Item, u16),
    /// What all frames have in common beside their place.
    pub shared: Item,
    /// How the frames came from their source images: a code of DCM and its meaning.
    pub derivation: (&'static str, &'static str),
}

pub(super) fn put_functional_groups(
    object: &mut Item,
    layers: Layers,
    places: &Places,
    frames: &[NewFrame],
    references: &[ImageReference],
    organization: &str,
) {
    let Layers {
        dimension,
        put,
        mut shared,
        derivation,
    } = layers;
    if let (Some(spacing), true) = (places.spacing, places.layout != FrameLayout::Image) {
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
            FramePlane::Patient { orientation, .. } => Some(orientation),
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

    let ranks = places.ranks();
    let mut per_frame = Vec::with_capacity(frames.len());
    for frame in frames {
        let mut item = Item::new_empty();
        let mut content = Item::new_empty();
        let mut index = Vec::new();
        if let Some(layer) = frame.layer {
            put(&mut item, layer);
            if dimension.is_some() {
                index.push(u32::from(layer));
            }
        }
        match &places.planes[frame.plane] {
            FramePlane::Patient {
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
            FramePlane::Image { .. } => {
                let place = frame.plane as u32 + 1;
                put_str(&mut content, tags::STACK_ID, VR::SH, "1");
                put_ul(&mut content, tags::IN_STACK_POSITION_NUMBER, vec![place]);
                index.push(place);
            }
            FramePlane::Slide { z_offset } => {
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
                    places.layout == FrameLayout::Slide,
                    derivation,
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
    let place = |pointer, label| (pointer, tags::PLANE_POSITION_SLIDE_SEQUENCE, label);
    let mut dimensions = Vec::from_iter(dimension);
    match places.layout {
        FrameLayout::Planes => dimensions.push((
            tags::IMAGE_POSITION_PATIENT,
            tags::PLANE_POSITION_SEQUENCE,
            "Position",
        )),
        FrameLayout::Image => dimensions.push((
            tags::IN_STACK_POSITION_NUMBER,
            tags::FRAME_CONTENT_SEQUENCE,
            "Image",
        )),
        FrameLayout::Slide => dimensions.extend([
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
        // SL, from 1: frames_of has seen to it that it fits.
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

/// The total pixel matrix, and the specimen that the first source names.
pub(super) fn put_slide(object: &mut Item, slide: &SlideMatrix, source: Option<&Item>) {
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
pub(super) fn copy_specimen(object: &mut Item, source: &Item) {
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

/// Whether the images had been compressed with loss before the object was made (C.7.6.1.1.5).
pub(super) fn put_lossy(object: &mut Item, sources: &[Item]) {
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
