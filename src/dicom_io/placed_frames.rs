//! Frames that lie on images: what a segmentation and a parametric map have in common.
//!
//! [`open`] reads a file's header and finds its frames without reading them, and
//! [`PlacedFrames::place`] works out where each of them lies: in planes of the patient, on the frames of
//! an image, or as tiles of a slide ([`FrameLayout`]). What the pixels mean is up to the two callers,
//! which reach these members as their own.
//!
//! Rows, columns, tiles and frames count from 0 here.

use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Seek, SeekFrom};

use dcmnorm_core::Tag;
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, OpenFileOptions, ReadPreamble};
use serde_json::{json, Value as Json};

use super::frame_index::{index_frames, IndexFramesOptions, PixelFacts};
use super::io::{read_dicom_bytes, transcode_dcmnorm_object_owned, write_dicom_bytes};
use super::spatial_registration::{floats_of, items_of, sop_class_of, text_of, Item};
use super::types::ReadError;
#[cfg(not(target_arch = "wasm32"))]
use super::volume_export::VolumeGeometry;

/// How many source images are kept of those that a file names once for all frames, for each of them: with
/// very many frames only the first two of each.
const MAX_SHARED_SOURCES: usize = 1 << 24;

/// How the frames are tied to the images.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameLayout {
    /// Planes in the patient, in one Frame of Reference. They needn't be those of the images.
    Planes,
    /// Pixel for pixel on a frame of an image that has no such geometry (an X-ray, a cine).
    Image,
    /// Tiles of a total pixel matrix. In a `TILED_FULL` object their order alone says where they lie.
    Slide,
}

impl FrameLayout {
    pub fn name(self) -> &'static str {
        match self {
            Self::Planes => "planes",
            Self::Image => "image",
            Self::Slide => "slide",
        }
    }
}

/// An image that the object names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NamedImage {
    pub sop_class_uid: Option<String>,
    pub sop_instance_uid: String,
    pub series_instance_uid: Option<String>,
}

/// What several frames can have in common: the place they lie in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FramePlane {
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
pub struct PlacedFrame {
    /// Of a segmentation whose frames are of one segment each: its number.
    pub segment: Option<u16>,
    /// In `planes`; `None` without a layout.
    pub plane: Option<u32>,
    /// `Slide`: the frame's first pixel in the total pixel matrix.
    pub column: u32,
    pub row: u32,
    /// The images that the frame was made from: in `references`, and which frame of it.
    pub sources: Vec<(u32, u32)>,
}

/// The frames of an object, where they lie, and what is needed to read them.
#[derive(Clone, Debug)]
pub struct PlacedFrames {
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
    pub references: Vec<NamedImage>,
    pub layout: Option<FrameLayout>,
    /// Why there is no layout.
    pub problem: Option<String>,
    /// `Planes`: sorted along the normal when all are parallel, else as they come.
    pub planes: Vec<FramePlane>,
    pub frames: Vec<PlacedFrame>,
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
    pub(super) facts: PixelFacts,
    /// The frames hold floating point numbers.
    pub(super) floats: bool,
    /// Where the frames' value begins.
    pub(super) value_offset: u64,
    spans: Option<Vec<(u64, u64)>>,
    /// How many frames lie where others name their images, and don't say which image they are of.
    pub(super) of_no_moment: usize,
    /// Of a file that is deflated as a whole, inflated: the offsets are in here.
    inflated: Option<Vec<u8>>,
}

/// How [`PlacedFrames::place`] takes the frames.
#[derive(Clone, Copy, Debug)]
pub(super) struct Placing<'a> {
    /// The numbers of the segments, when every frame is of one of them.
    pub segments: Option<&'a [u16]>,
    /// One frame that is much smaller than the matrix that the file names can be a small picture of the
    /// slide, not a tile of it.
    pub can_be_a_picture: bool,
    /// Every object of the kind has a frame of reference, also where the frames have no positions in it.
    pub always_in_a_frame: bool,
}

/// Why a source gives no frames.
pub(super) enum OpenError {
    Read(ReadError),
    /// It has no pixels; its SOP class, if it can be read.
    NoPixels(Option<String>),
    Invalid(String),
}

/// Why a frame can't be read.
pub(super) enum FrameError {
    NoSuchFrame { frame: usize, frames: usize },
    Frame { frame: usize, reason: String },
    Read(ReadError),
}

/// The first item of the functional group `macro_tag`: the frame's own, else the shared one.
pub(super) struct Groups<'a> {
    pub(super) shared: Option<&'a Item>,
    pub(super) per_frame: &'a [Item],
}

impl<'a> Groups<'a> {
    pub(super) fn new(object: &'a Item) -> Self {
        Groups {
            shared: items_of(object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE).first(),
            per_frame: items_of(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE),
        }
    }

    pub(super) fn get(&self, frame: usize, macro_tag: Tag) -> Option<&'a Item> {
        [self.per_frame.get(frame), self.shared]
            .into_iter()
            .flatten()
            .find_map(|item| items_of(item, macro_tag).first())
    }
}

pub(super) fn number_of<T: std::str::FromStr>(item: &Item, tag: Tag) -> Option<T> {
    text_of(item, tag)?.split('\\').next()?.trim().parse().ok()
}

pub(super) fn finite<const N: usize>(item: &Item, tag: Tag) -> Option<[f64; N]> {
    let values: [f64; N] = floats_of(item, tag)?.try_into().ok()?;
    values.iter().all(|v| v.is_finite()).then_some(values)
}

pub(super) fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

pub(super) fn halves(orientation: [f64; 6]) -> ([f64; 3], [f64; 3]) {
    let [a, b, c, d, e, f] = orientation;
    ([a, b, c], [d, e, f])
}

/// The normal of a plane, or `None` when its two directions aren't of length 1 and at right angles.
pub(super) fn normal_of(orientation: [f64; 6]) -> Option<[f64; 3]> {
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

/// The object in `source` (a Part 10 file, from its start) without its pixels, and its frames, which
/// [`PlacedFrames::place`] has yet to place. Pixels aren't read, except where the whole file is
/// deflated: that is inflated and kept. With `float_pixels` they may be floating point numbers.
pub(super) fn open<R: Read + Seek + ?Sized>(
    source: &mut R,
    float_pixels: bool,
) -> Result<(DefaultDicomObject, PlacedFrames), OpenError> {
    let options = IndexFramesOptions {
        float_pixels,
        ..Default::default()
    };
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
    .map_err(OpenError::Read)?;
    let Some(facts) = index.pixel else {
        return Err(OpenError::NoPixels(sop_class_in(
            source,
            inflated.as_deref(),
        )));
    };
    let object = OpenFileOptions::new()
        .read_preamble(ReadPreamble::Always)
        .from_reader(index.header.as_slice())
        .map_err(OpenError::Read)?;
    let mut warnings = Vec::new();
    if !index.complete {
        warnings.push("the file ends before its last frame does".to_owned());
    }
    let frames = PlacedFrames {
        sop_class_uid: sop_class_of(&object),
        sop_instance_uid: text_of(&object, tags::SOP_INSTANCE_UID),
        series_instance_uid: text_of(&object, tags::SERIES_INSTANCE_UID),
        study_instance_uid: text_of(&object, tags::STUDY_INSTANCE_UID),
        frame_of_reference_uid: text_of(&object, tags::FRAME_OF_REFERENCE_UID),
        patient_id: text_of(&object, tags::PATIENT_ID),
        content_label: text_of(&object, tags::CONTENT_LABEL),
        content_description: text_of(&object, tags::CONTENT_DESCRIPTION),
        content_creator: text_of(&object, tags::CONTENT_CREATOR_NAME),
        content_date: text_of(&object, tags::CONTENT_DATE),
        content_time: text_of(&object, tags::CONTENT_TIME),
        series_description: text_of(&object, tags::SERIES_DESCRIPTION),
        manufacturer: text_of(&object, tags::MANUFACTURER),
        rows: facts.rows,
        columns: facts.columns,
        references: Vec::new(),
        layout: None,
        problem: None,
        planes: Vec::new(),
        frames: vec![PlacedFrame::default(); facts.number_of_frames as usize],
        pixel_spacing: None,
        slice_thickness: None,
        spacing_between_slices: None,
        total_pixel_matrix: None,
        total_pixel_matrix_origin: None,
        slide_orientation: None,
        warnings,
        facts,
        floats: index.floats,
        value_offset: index.value_offset,
        spans: index.spans,
        of_no_moment: 0,
        inflated,
    };
    Ok((object, frames))
}

/// The Part 10 bytes of a deflated `source` as Explicit VR Little Endian.
fn inflate<R: Read + Seek + ?Sized>(source: &mut R) -> Result<Vec<u8>, OpenError> {
    let io = |source, context| OpenError::Read(ReadError::Io { source, context });
    let mut bytes = Vec::new();
    source
        .seek(SeekFrom::Start(0))
        .map_err(|e| io(e, "seeking to the source's start"))?;
    source
        .read_to_end(&mut bytes)
        .map_err(|e| io(e, "reading a deflated file"))?;
    let object = read_dicom_bytes(&bytes).map_err(OpenError::Read)?;
    let mut object = transcode_dcmnorm_object_owned(object, uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .map_err(|e| OpenError::Invalid(e.to_string()))?;
    write_dicom_bytes(&mut object).map_err(|e| OpenError::Invalid(e.to_string()))
}

/// The SOP class of an object without pixels: it may well be something else altogether.
fn sop_class_in<R: Read + Seek + ?Sized>(
    source: &mut R,
    inflated: Option<&[u8]>,
) -> Option<String> {
    let read = match inflated {
        Some(bytes) => read_dicom_bytes(bytes),
        None => {
            let mut bytes = Vec::new();
            let _ = source.seek(SeekFrom::Start(0));
            let _ = source.read_to_end(&mut bytes);
            read_dicom_bytes(&bytes)
        }
    };
    read.ok().map(|object| sop_class_of(&object))
}

/// `length` bytes of `source` from `offset` on: those of frame `frame`.
pub(super) fn read_span<R: Read + Seek + ?Sized>(
    source: &mut R,
    frame: usize,
    (offset, length): (u64, u64),
) -> Result<Vec<u8>, FrameError> {
    let mut bytes = Vec::new();
    let read = source
        .seek(SeekFrom::Start(offset))
        .and_then(|_| source.take(length).read_to_end(&mut bytes));
    match read {
        Ok(read) if read as u64 == length => Ok(bytes),
        Ok(_) => Err(FrameError::Frame {
            frame,
            reason: "the file ends inside it".to_owned(),
        }),
        Err(source) => Err(FrameError::Read(ReadError::Io {
            source,
            context: "reading a frame",
        })),
    }
}

/// Positions and directions as whole numbers (a thousandth of a millimetre, a hundred-thousandth),
/// so that the frames of one plane are found with a map.
fn plane_key(position: [f64; 3], orientation: [f64; 6]) -> ([i64; 3], [i64; 6]) {
    (
        position.map(|v| (v * 1e3).round() as i64),
        orientation.map(|v| (v * 1e5).round() as i64),
    )
}

impl PlacedFrames {
    /// Where the frames lie, and what images they name. A caller that knows a reason why that can't be
    /// told gives it as `problem`.
    pub(super) fn place(
        &mut self,
        object: &DefaultDicomObject,
        groups: &Groups<'_>,
        placing: Placing<'_>,
        problem: Option<String>,
    ) {
        self.read_references(object, groups);
        let laid_out = match problem {
            Some(problem) => Err(problem),
            None => self.lay_out(object, groups, placing),
        };
        match laid_out {
            Ok(layout) => self.layout = Some(layout),
            Err(problem) => {
                self.problem = Some(problem);
                self.planes.clear();
                for frame in &mut self.frames {
                    (frame.plane, frame.column, frame.row) = (None, 0, 0);
                }
            }
        }
    }

    /// Why the functional groups can't be told apart, if they can't.
    pub(super) fn check_groups(&self, groups: &Groups<'_>) -> Result<(), String> {
        let (frames, items) = (self.frames.len(), groups.per_frame.len());
        if items != 0 && items != frames {
            return Err(format!("it has {frames} frames, but describes {items}"));
        }
        Ok(())
    }

    /// The images named by the object and by each of its frames.
    fn read_references(&mut self, object: &DefaultDicomObject, groups: &Groups<'_>) {
        let mut known: HashMap<String, u32> = HashMap::new();
        let mut add = |list: &mut Vec<NamedImage>, item: &Item, series: Option<&str>| {
            let sop_instance_uid = text_of(item, tags::REFERENCED_SOP_INSTANCE_UID)?;
            Some(*known.entry(sop_instance_uid.clone()).or_insert_with(|| {
                list.push(NamedImage {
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

    fn require_segments(&self, placing: Placing<'_>) -> Result<(), String> {
        match self.frames.iter().position(|f| f.segment.is_none()) {
            Some(at) if placing.segments.is_some() => {
                Err(format!("frame {at} doesn't say which segment it is of"))
            }
            _ => Ok(()),
        }
    }

    fn lay_out(
        &mut self,
        object: &DefaultDicomObject,
        groups: &Groups<'_>,
        placing: Placing<'_>,
    ) -> Result<FrameLayout, String> {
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
                placing,
            )?;
            return Ok(FrameLayout::Slide);
        }
        let planes = count(tags::PLANE_POSITION_SEQUENCE);
        self.require_segments(placing)?;
        if planes {
            self.lay_out_planes(groups)?;
            return Ok(FrameLayout::Planes);
        }
        self.lay_out_images(placing)?;
        Ok(FrameLayout::Image)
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
            .map(|&at| FramePlane::Patient {
                position: found[at].0,
                orientation: found[at].1,
            })
            .collect();
        Ok(())
    }

    /// Gives each source image a plane of its own where one plane holds several: the moments of a 4D
    /// scan, which lie in one place. That is so when two frames of one segment name different images, or
    /// only one of them names any, or two frames different images of one series; images of two series can
    /// well share their segments.
    /// Frames that name no image stay together, on a plane that is of none.
    pub(super) fn split_moments(&mut self) {
        if self.layout != Some(FrameLayout::Planes) {
            return;
        }
        let first = |frame: &PlacedFrame| frame.sources.first().copied();
        let series = |(image, _): (u32, u32)| {
            let named = &self.references[image as usize];
            named.series_instance_uid.as_deref()
        };
        let is_moment = |a: (u32, u32), b: (u32, u32)| {
            a != b && (a.0 == b.0 || (series(a).is_some() && series(a) == series(b)))
        };
        // The images of each plane, in the order of the frames.
        let mut images: Vec<Vec<Option<(u32, u32)>>> = vec![Vec::new(); self.planes.len()];
        let mut of_segment = HashMap::new(); // (plane, segment) -> the image of its first frame, if it names one
        let mut known: HashSet<(u32, Option<(u32, u32)>)> = HashSet::new();
        let mut one_of: HashMap<(u32, Option<&str>), (u32, u32)> = HashMap::new();
        let mut several = vec![false; self.planes.len()];
        for frame in &self.frames {
            let Some(plane) = frame.plane else { continue };
            let image = first(frame);
            if known.insert((plane, image)) {
                images[plane as usize].push(image);
            }
            // One that names no image isn't of that which the segment's other frame names.
            let other = *of_segment.entry((plane, frame.segment)).or_insert(image);
            if other != image {
                several[plane as usize] = true;
            }
            let Some(image) = image else { continue };
            let same_series = *one_of.entry((plane, series(image))).or_insert(image);
            if is_moment(same_series, image) {
                several[plane as usize] = true;
            }
        }
        if !several.contains(&true) {
            return;
        }
        let mut planes = Vec::with_capacity(self.planes.len());
        let mut places: HashMap<(u32, Option<(u32, u32)>), u32> = HashMap::new();
        let mut kept = vec![0; self.planes.len()];
        for (at, plane) in self.planes.iter().enumerate() {
            kept[at] = planes.len() as u32;
            if !several[at] {
                planes.push(*plane);
                continue;
            }
            for image in &images[at] {
                places.insert((at as u32, *image), planes.len() as u32);
                planes.push(*plane);
            }
        }
        let mut unnamed = 0;
        for frame in &mut self.frames {
            let Some(plane) = frame.plane else { continue };
            let image = frame.sources.first().copied();
            if several[plane as usize] && image.is_none() {
                unnamed += 1;
            }
            frame.plane = places
                .get(&(plane, image))
                .copied()
                .or(Some(kept[plane as usize]));
        }
        self.planes = planes;
        self.of_no_moment = unnamed;
        if unnamed > 0 {
            self.warnings.push(format!(
                "{unnamed} frames lie where others name their images, and don't say which image they are of"
            ));
        }
    }

    fn lay_out_images(&mut self, placing: Placing) -> Result<(), String> {
        if self.frame_of_reference_uid.is_some() && !placing.always_in_a_frame {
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
                self.planes.push(FramePlane::Image {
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
        placing: Placing<'_>,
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
        let is_picture = placing.can_be_a_picture && self.is_picture(groups, [columns, rows]);
        if let Some(where_it_lies) = is_picture
            .then(|| self.picture_lies([columns, rows]))
            .flatten()
        {
            self.total_pixel_matrix = Some([self.columns, self.rows].map(u32::from));
            self.planes = vec![FramePlane::Slide { z_offset: None }];
            self.frames[0].plane = Some(0);
            self.warnings.push(format!(
                "its one frame of {} x {} pixels can't fill the {columns} x {rows} that it names: {where_it_lies}",
                self.columns, self.rows
            ));
            return Ok(());
        }
        if full {
            return self.lay_out_tiled_full(object, [columns, rows], placing);
        }
        self.require_segments(placing)?;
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
                self.planes.push(FramePlane::Slide { z_offset });
                self.planes.len() as u32 - 1
            }));
        }
        Ok(())
    }

    /// Whether the only frame doesn't lie elsewhere than at the matrix's corner, and is smaller than it.
    fn is_picture(&self, groups: &Groups<'_>, [columns, rows]: [u32; 2]) -> bool {
        let place = groups.get(0, tags::PLANE_POSITION_SLIDE_SEQUENCE);
        let is_first = |tag| {
            place
                .and_then(|item| number_of::<i64>(item, tag))
                .unwrap_or(1)
                == 1
        };
        self.frames.len() == 1
            && columns > u32::from(self.columns)
            && rows > u32::from(self.rows)
            && is_first(tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX)
            && is_first(tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX)
    }

    /// Where such a frame lies. Its writer named the matrix of the slide's pixels, not of its own; the
    /// spacing of its pixels says how far it reaches (published heat maps end up to a twentieth short of
    /// the slide's edge, and fit the tissue only so). Without it the proportions have to be the slide's.
    fn picture_lies(&self, matrix: [u32; 2]) -> Option<&'static str> {
        if self.pixel_spacing.is_some()
            && self.total_pixel_matrix_origin.is_some()
            && self.slide_orientation.is_some()
        {
            return Some("it lies where its origin and its pixel spacing say");
        }
        let frame = [self.columns, self.rows].map(f64::from);
        let [across, down] = [0, 1].map(|at| f64::from(matrix[at]) / frame[at]);
        // A side of the frame is rounded to whole pixels, up or down.
        let allowed = 0.01 + 1.0 / frame[0].min(frame[1]);
        ((across / down - 1.0).abs() <= allowed).then_some("taken as lying over the whole slide")
    }

    /// C.7.6.17.3: tiles along a row, then the rows, the focal planes, the optical paths and the
    /// segments by their number.
    fn lay_out_tiled_full(
        &mut self,
        object: &DefaultDicomObject,
        [columns, rows]: [u32; 2],
        placing: Placing<'_>,
    ) -> Result<(), String> {
        let count = |tag| number_of::<u64>(object, tag).unwrap_or(1).max(1);
        if count(tags::NUMBER_OF_OPTICAL_PATHS) > 1 {
            return Err("its tiles are of several optical paths".to_owned());
        }
        let focal_planes = count(tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES);
        let mut numbers = placing.segments.unwrap_or_default().to_vec();
        numbers.sort_unstable();
        let each_of_a_segment = placing.segments.is_some();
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
        self.planes = vec![FramePlane::Slide { z_offset: None }; focal_planes as usize];
        Ok(())
    }

    /// The file's own.
    pub fn transfer_syntax_uid(&self) -> &str {
        if self.inflated.is_some() {
            return uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN;
        }
        &self.facts.transfer_syntax_uid
    }

    pub(super) fn pixels(&self) -> usize {
        usize::from(self.rows) * usize::from(self.columns)
    }

    pub(super) fn is_inflated(&self) -> bool {
        self.inflated.is_some()
    }

    pub(super) fn check_frame(&self, frame: usize) -> Result<(), FrameError> {
        let frames = self.frames.len();
        if frame >= frames {
            return Err(FrameError::NoSuchFrame { frame, frames });
        }
        Ok(())
    }

    /// What an object that is made from this one can't say otherwise in its description.
    pub(super) fn known_geometry(&self) -> Json {
        let mut told = self.to_json();
        let mut known = json!({});
        for key in [
            "layout",
            "rows",
            "columns",
            "pixelSpacing",
            "spacingBetweenSlices",
            "frameOfReferenceUid",
            "totalPixelMatrix",
        ] {
            known[key] = told[key].take();
        }
        known
    }

    /// The SOP Instance UIDs of its `references`.
    pub(super) fn images(&self) -> Vec<Option<String>> {
        let uid = |image: &NamedImage| Some(image.sop_instance_uid.clone());
        self.references.iter().map(uid).collect()
    }

    /// The bytes that hold frame `frame`: `(offset, length)`.
    pub(super) fn span_of(&self, frame: usize) -> Result<(u64, u64), FrameError> {
        self.check_frame(frame)?;
        let fail = |reason: &str| FrameError::Frame {
            frame,
            reason: reason.to_owned(),
        };
        self.spans
            .as_ref()
            .ok_or_else(|| fail("where the frames are in the file can't be told"))?
            .get(frame)
            .copied()
            .ok_or_else(|| fail("the file ends before it"))
    }

    /// The bytes of frame `frame` that `(offset, length)` holds: `given`, or of a deflated file those in
    /// here.
    pub(super) fn bytes_of<'a>(
        &'a self,
        frame: usize,
        (offset, length): (u64, u64),
        given: &'a [u8],
    ) -> Result<&'a [u8], FrameError> {
        let fail = |reason: String| FrameError::Frame { frame, reason };
        let bytes = match &self.inflated {
            Some(all) => usize::try_from(offset)
                .ok()
                .zip(usize::try_from(length).ok())
                .and_then(|(start, length)| all.get(start..start.checked_add(length)?))
                .ok_or_else(|| fail("the file ends inside it".to_owned()))?,
            None => given,
        };
        if bytes.len() as u64 != length {
            return Err(fail(format!(
                "{} bytes were given, it takes {length}",
                bytes.len()
            )));
        }
        Ok(bytes)
    }

    /// The members that both descriptions have.
    pub(super) fn to_json(&self) -> Json {
        let planes = self.planes.iter().map(|plane| match plane {
            FramePlane::Patient {
                position,
                orientation,
            } => json!({ "position": position, "orientation": orientation }),
            FramePlane::Image { source, frame } => {
                json!({ "source": source, "sourceFrame": frame })
            }
            FramePlane::Slide { z_offset } => json!({ "zOffset": z_offset }),
        });
        let references = self.references.iter().map(|reference| {
            json!({
                "sopClassUid": reference.sop_class_uid,
                "sopInstanceUid": reference.sop_instance_uid,
                "seriesInstanceUid": reference.series_instance_uid,
            })
        });
        let each =
            |of: &dyn Fn(&PlacedFrame) -> i64| -> Vec<i64> { self.frames.iter().map(of).collect() };
        let slide = self.layout == Some(FrameLayout::Slide);
        let first = |f: &PlacedFrame| f.sources.first().copied();
        json!({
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
            "layout": self.layout.map(FrameLayout::name),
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

#[cfg(not(target_arch = "wasm32"))]
impl PlacedFrames {
    /// The volume's geometry, the slice of each plane, and how many slices there are.
    pub(super) fn volume_geometry(&self) -> Result<(VolumeGeometry, Vec<u32>, u32), String> {
        let refuse = |message: &str| Err(message.to_owned());
        let planes: Option<Vec<_>> = self
            .planes
            .iter()
            .map(|plane| match *plane {
                FramePlane::Patient {
                    position,
                    orientation,
                } => Some((position, orientation, normal_of(orientation)?)),
                _ => None,
            })
            .collect();
        let (Some(planes), Some([row_spacing_mm, col_spacing_mm])) = (planes, self.pixel_spacing)
        else {
            return refuse(
                "only frames with positions in the patient make a volume; these lie on an image or a slide",
            );
        };
        let Some(&(origin, orientation, normal)) = planes.first() else {
            return refuse("it has no frames");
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
        if gaps().any(|gap| gap < 1e-3) {
            return refuse(
                "several of its images lie in one place, as the moments of a 4D scan do: they are no one volume",
            );
        }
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
            // Slices as thick as they are far apart, of which the empty ones are left out: when the file
            // doesn't say the step, only the thickness tells that they are missing.
            let thin = |thickness: &f64| {
                let near = |(step, _): (f64, _)| (step / thickness - 1.0).abs() < 0.05;
                self.spacing_between_slices.is_none()
                    && *thickness < 0.95 * smallest
                    && fit(*thickness).is_some_and(near)
            };
            let thickness = self.slice_thickness.filter(thin);
            let stated = self.spacing_between_slices.or(thickness);
            match stated
                .into_iter()
                .chain([smallest])
                .filter(|&step| step > 0.0)
                .find_map(fit)
            {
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
