//! Parametric Map Storage (`...30`, PS3.3 A.75): frames whose pixels are measured or computed values.
//!
//! [`read_parametric_map`] reads a file's header, never its pixels: where the frames lie (see
//! [`super::placed_frames`]) and which maps are in it. One object can hold several: of several
//! quantities, of moments or b-values that lie in one place, or one quantity in two units. Each is a
//! [`MapInfo`], and [`ParametricMap::decode_frame`] gives a frame's values of one of them.
//!
//! The values come from the Real World Value Mapping alone. A pixel without one (padding, NaN, infinity,
//! or a stored value that no mapping is for) is NaN.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::io::{Read, Seek};
use std::ops::Deref;

use dcmnorm_core::{PrimitiveValue, Tag};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::DefaultDicomObject;
use serde_json::{json, Value as Json};

use super::frame_decoder::FrameDecoder;
use super::placed_frames::*;
use super::render::{read_palette_channel, resolve_default_window};
use super::spatial_registration::{code_json, floats_of, items_of, text_of, Item};
use super::types::ReadError;

pub const PARAMETRIC_MAP_SOP_CLASS_UID: &str = uids::PARAMETRIC_MAP_STORAGE;

const EXPLICIT_VR_BIG_ENDIAN: &str = "1.2.840.10008.1.2.2";

/// The names of a quantity in a Quantity Definition: SNOMED CT, and its older code.
const QUANTITY_CODES: [&str; 2] = ["246205007", "G-C1C6"];

/// Whether [`read_parametric_map`] reads objects of this SOP class.
pub fn is_parametric_map_sop_class(uid: &str) -> bool {
    uid == PARAMETRIC_MAP_SOP_CLASS_UID
}

#[derive(Debug)]
pub enum ParametricMapError {
    /// Another SOP class: its UID.
    NotAParametricMap(String),
    /// The object can't be a parametric map as it is.
    Invalid(String),
    /// Reading the source failed.
    Read(ReadError),
    /// There is no such frame: the frame asked for, and how many there are.
    NoSuchFrame { frame: usize, frames: usize },
    /// There is no such map: the one asked for, and how many there are.
    NoSuchMap { map: usize, maps: usize },
    /// Frame `frame` can't be read or decoded.
    Frame { frame: usize, reason: String },
    /// The frames can't be put together as the volume asked for.
    Volume(String),
}

impl fmt::Display for ParametricMapError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotAParametricMap(sop_class) => write!(
                f,
                "not a parametric map (SOP Class UID {sop_class:?}; expected {PARAMETRIC_MAP_SOP_CLASS_UID})"
            ),
            Self::Invalid(message) => write!(f, "invalid parametric map: {message}"),
            Self::Read(error) => write!(f, "failed to read the parametric map: {error}"),
            Self::NoSuchFrame { frame, frames } => {
                write!(f, "there is no frame {frame}: the parametric map has {frames}, from 0")
            }
            Self::NoSuchMap { map, maps } => {
                write!(f, "there is no map {map}: the object has {maps}, from 0")
            }
            Self::Frame { frame, reason } => write!(f, "frame {frame}: {reason}"),
            Self::Volume(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for ParametricMapError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Read(error) => Some(error),
            _ => None,
        }
    }
}

impl From<FrameError> for ParametricMapError {
    fn from(error: FrameError) -> Self {
        match error {
            FrameError::NoSuchFrame { frame, frames } => Self::NoSuchFrame { frame, frames },
            FrameError::Frame { frame, reason } => Self::Frame { frame, reason },
            FrameError::Read(error) => Self::Read(error),
        }
    }
}

/// How the values are stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoredPixels {
    /// Pixel Data, whole numbers of up to 16 bits.
    Integer,
    /// Float Pixel Data, 32 bits.
    Float,
    /// Double Float Pixel Data, 64 bits.
    Double,
}

impl StoredPixels {
    pub fn name(self) -> &'static str {
        match self {
            Self::Integer => "integer",
            Self::Float => "float",
            Self::Double => "double",
        }
    }
}

/// One map of the object. The JSON members are codes as `{codeValue, codingSchemeDesignator,
/// codeMeaning}`, or null.
#[derive(Clone, Debug, PartialEq)]
pub struct MapInfo {
    /// What it is a map of: the quantity's name, else the mapping's explanation or label.
    pub name: Option<String>,
    /// LUT Label.
    pub label: Option<String>,
    /// LUT Explanation.
    pub explanation: Option<String>,
    pub quantity: Json,
    /// `None`: the file has no real world values, and these are the stored ones.
    pub unit: Option<Json>,
    /// What tells it from the other maps in the same place, as the file says it: `[name, value]`.
    pub distinction: Vec<[String; 2]>,
    /// Its values come from a table, not from a slope and an intercept.
    pub is_table: bool,
    /// The values that the file wants its colours, or else its window, to span.
    pub range: Option<[f64; 2]>,
    /// The object's frames that are of this map, in ascending order.
    pub frames: Vec<u32>,
    measure: Option<u32>,
}

/// An item of the Real World Value Mapping Sequence.
#[derive(Clone, Debug, PartialEq)]
struct Mapping {
    measure: u32,
    /// The stored values that it is for.
    first: f64,
    last: f64,
    curve: Curve,
}

#[derive(Clone, Debug, PartialEq)]
enum Curve {
    Linear {
        slope: f64,
        intercept: f64,
    },
    /// A value for each whole number from `first` on.
    Table(Vec<f64>),
}

impl Mapping {
    fn apply(&self, stored: f64) -> Option<f64> {
        if !(stored >= self.first && stored <= self.last) {
            return None;
        }
        let value = match &self.curve {
            Curve::Linear { slope, intercept } => stored * slope + intercept,
            Curve::Table(values) => *values.get((stored - self.first) as usize)?,
        };
        value.is_finite().then_some(value)
    }

    /// `apply`, of a value that needn't be one that is stored: the nearest that is mapped.
    fn nearest(&self, stored: f64) -> Option<f64> {
        let stored = match self.curve {
            Curve::Linear { .. } => stored,
            Curve::Table(_) => stored.round(),
        };
        // `first` isn't above `last`: mapping_of has seen to it.
        self.apply(stored.clamp(self.first, self.last))
    }

    /// So that a mapping that every frame repeats is kept once.
    fn key(&self) -> (u32, [u64; 2], Vec<u64>) {
        let curve = match &self.curve {
            Curve::Linear { slope, intercept } => vec![slope.to_bits(), intercept.to_bits()],
            Curve::Table(values) => {
                // The length tells a table of two values from a line.
                let mut bits = vec![values.len() as u64, u64::MAX, 0];
                bits.extend(values.iter().map(|v| v.to_bits()));
                bits
            }
        };
        (
            self.measure,
            [self.first, self.last].map(f64::to_bits),
            curve,
        )
    }
}

/// What a mapping's values are: the same for all mappings that give parts of one map.
#[derive(Clone, Debug, PartialEq)]
struct Measure {
    label: Option<String>,
    explanation: Option<String>,
    quantity: Json,
    unit: Json,
}

/// A parametric map's description, and what is needed to read its frames. Where they lie, and what else
/// it shares with a segmentation, is in [`PlacedFrames`]: its members are read as this one's own.
#[derive(Clone, Debug)]
pub struct ParametricMap {
    pub stored: StoredPixels,
    /// At least one.
    pub maps: Vec<MapInfo>,
    /// Derived Pixel Contrast and the like: the values of Image Type.
    pub image_type: Vec<String>,
    pub content_qualification: Option<String>,
    /// The file's own colours, from the lowest value of a map's range to the highest.
    pub palette: Option<Vec<[u8; 3]>>,
    /// The name of a standard palette that the file asks for, as "HOT_IRON".
    pub palette_name: Option<&'static str>,
    pub placed: PlacedFrames,
    mappings: Vec<Mapping>,
    /// Lists of `mappings`, and which one each frame has.
    mapping_sets: Vec<Vec<u32>>,
    set_of_frame: Vec<u32>,
    /// Stored values from the first to the second are no values.
    padding: Option<[f64; 2]>,
}

impl Deref for ParametricMap {
    type Target = PlacedFrames;

    fn deref(&self) -> &PlacedFrames {
        &self.placed
    }
}

/// Reads the description of the parametric map in `source` (a Part 10 file, from its start). Pixels
/// aren't read, except where the whole file is deflated: that is inflated and kept.
pub fn read_parametric_map<R: Read + Seek + ?Sized>(
    source: &mut R,
) -> Result<ParametricMap, ParametricMapError> {
    match open(source, true) {
        Ok((object, frames)) => describe(&object, frames),
        Err(OpenError::Read(error)) => Err(ParametricMapError::Read(error)),
        Err(OpenError::Invalid(message)) => Err(ParametricMapError::Invalid(message)),
        Err(OpenError::NoPixels(Some(sop_class))) if !is_parametric_map_sop_class(&sop_class) => {
            Err(ParametricMapError::NotAParametricMap(sop_class))
        }
        Err(OpenError::NoPixels(_)) => {
            Err(ParametricMapError::Invalid("it has no pixels".to_owned()))
        }
    }
}

fn describe(
    object: &DefaultDicomObject,
    mut placed: PlacedFrames,
) -> Result<ParametricMap, ParametricMapError> {
    if !is_parametric_map_sop_class(&placed.sop_class_uid) {
        return Err(ParametricMapError::NotAParametricMap(placed.sop_class_uid));
    }
    let facts = &placed.facts;
    let stored = match (placed.floats, facts.bits_allocated) {
        (true, 32) => StoredPixels::Float,
        (true, _) => StoredPixels::Double,
        (false, 8 | 16) => StoredPixels::Integer,
        (false, bits) => {
            return Err(ParametricMapError::Invalid(format!(
                "its Pixel Data has {bits} bits for a pixel"
            )))
        }
    };
    if facts.samples_per_pixel != 1 {
        return Err(ParametricMapError::Invalid(format!(
            "it has {} samples for a pixel",
            facts.samples_per_pixel
        )));
    }
    if facts.rows == 0 || facts.columns == 0 {
        return Err(ParametricMapError::Invalid(
            "its frames have no pixels".to_owned(),
        ));
    }

    let groups = Groups::new(object);
    let problem = placed.check_groups(&groups).err();
    let placing = Placing {
        segments: None,
        can_be_a_picture: true,
        always_in_a_frame: true,
    };
    placed.place(object, &groups, placing, problem);

    let mut read = Mappings::default();
    let set_of_frame: Vec<u32> = (0..placed.frames.len())
        .map(|at| read.of_frame(&groups, at, stored, &placed))
        .collect();
    let Mappings {
        measures,
        mappings,
        sets: mapping_sets,
        problems,
        ..
    } = read;
    placed.warnings.extend(problems);
    let factor = |at| {
        let item = groups.get(at, tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE)?;
        let number = |tag, usual| number_of::<f64>(item, tag).unwrap_or(usual);
        Some((
            number(tags::RESCALE_SLOPE, 1.0),
            number(tags::RESCALE_INTERCEPT, 0.0),
        ))
    };
    if (0..placed.frames.len()).any(|at| factor(at).is_some_and(|both| both != (1.0, 0.0))) {
        placed.warnings.push(
            "it has a rescale slope or intercept beside its real world values, which is against the standard: it isn't applied"
                .to_owned(),
        );
    }

    let palette = palette_of(object);
    let mut map = ParametricMap {
        stored,
        maps: Vec::new(),
        image_type: text_of(object, tags::IMAGE_TYPE)
            .map(|text| text.split('\\').map(|v| v.trim().to_owned()).collect())
            .unwrap_or_default(),
        content_qualification: text_of(object, tags::CONTENT_QUALIFICATION),
        palette,
        palette_name: text_of(object, tags::PALETTE_COLOR_LOOKUP_TABLE_UID)
            .and_then(|uid| standard_palette(&uid)),
        padding: padding_of(object, stored, &placed),
        placed,
        mappings,
        mapping_sets,
        set_of_frame,
    };
    map.tell_maps_apart(object, &groups, &measures);
    map.read_ranges(object, &groups);
    Ok(map)
}

/// PS3.6 table A-1, the well-known palettes.
fn standard_palette(uid: &str) -> Option<&'static str> {
    Some(match uid.strip_prefix("1.2.840.10008.1.5.")? {
        "1" => "HOT_IRON",
        "2" => "PET",
        "3" => "HOT_METAL_BLUE",
        "4" => "PET_20_STEP",
        "5" => "SPRING",
        "6" => "SUMMER",
        "7" => "FALL",
        "8" => "WINTER",
        _ => return None,
    })
}

/// The palette's colours, at most 256 of them.
fn palette_of(object: &DefaultDicomObject) -> Option<Vec<[u8; 3]>> {
    let channel = |descriptor, data| {
        read_palette_channel(object, descriptor, data)
            .ok()
            .map(|channel| channel.values)
    };
    let channels = [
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
    ];
    let entries = channels.iter().map(Vec::len).min()?;
    let colors = entries.min(256);
    if colors < 2 {
        return None;
    }
    let at = |color: usize| (color * (entries - 1) + (colors - 1) / 2) / (colors - 1);
    Some(
        (0..colors)
            .map(|color| [0, 1, 2].map(|c| channels[c][at(color)]))
            .collect(),
    )
}

/// The stored values that stand for no value.
fn padding_of(
    object: &DefaultDicomObject,
    stored: StoredPixels,
    placed: &PlacedFrames,
) -> Option<[f64; 2]> {
    let (value, limit) = match stored {
        StoredPixels::Integer => (tags::PIXEL_PADDING_VALUE, tags::PIXEL_PADDING_RANGE_LIMIT),
        StoredPixels::Float => (
            tags::FLOAT_PIXEL_PADDING_VALUE,
            tags::FLOAT_PIXEL_PADDING_RANGE_LIMIT,
        ),
        StoredPixels::Double => (
            tags::DOUBLE_FLOAT_PIXEL_PADDING_VALUE,
            tags::DOUBLE_FLOAT_PIXEL_PADDING_RANGE_LIMIT,
        ),
    };
    let number = |tag| {
        let value = floats_of(object, tag)?.first().copied()?;
        Some(stored_number(value, stored, placed))
    };
    let value = number(value)?;
    let limit = number(limit).unwrap_or(value);
    // NaN as the padding value needs no range: NaN is never a value.
    (!value.is_nan() && !limit.is_nan()).then(|| [value.min(limit), value.max(limit)])
}

/// A number of the header as the pixels would have it: with the sign that they have, which an
/// implicit VR doesn't tell, or as near to it as 32 bits come.
fn stored_number(value: f64, stored: StoredPixels, placed: &PlacedFrames) -> f64 {
    match stored {
        StoredPixels::Double => value,
        StoredPixels::Float => f64::from(value as f32),
        StoredPixels::Integer => {
            let signed = placed.facts.pixel_representation == 1;
            if signed && value > 32767.0 {
                value - 65536.0
            } else if !signed && value < 0.0 {
                value + 65536.0
            } else {
                value
            }
        }
    }
}

type MappingKey = (u32, [u64; 2], Vec<u64>);

/// The mappings of all frames, each kept once.
#[derive(Default)]
struct Mappings {
    measures: Vec<Measure>,
    known_measures: HashMap<String, u32>,
    mappings: Vec<Mapping>,
    known: HashMap<MappingKey, u32>,
    sets: Vec<Vec<u32>>,
    known_sets: HashMap<Vec<u32>, u32>,
    /// The set of the frames that have none of their own.
    shared: Option<u32>,
    problems: Vec<String>,
}

impl Mappings {
    /// The set of frame `at`.
    fn of_frame(
        &mut self,
        groups: &Groups<'_>,
        at: usize,
        stored: StoredPixels,
        placed: &PlacedFrames,
    ) -> u32 {
        let own = groups.per_frame.get(at).map_or(&[][..], |item| {
            items_of(item, tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE)
        });
        if !own.is_empty() {
            return self.set(own, stored, placed);
        }
        if let Some(shared) = self.shared {
            return shared;
        }
        let items = groups.shared.map_or(&[][..], |item| {
            items_of(item, tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE)
        });
        let set = self.set(items, stored, placed);
        self.shared = Some(set);
        set
    }

    fn set(&mut self, items: &[Item], stored: StoredPixels, placed: &PlacedFrames) -> u32 {
        let mut set = Vec::new();
        for item in items {
            let measure = Measure {
                label: text_of(item, tags::LUT_LABEL),
                explanation: text_of(item, tags::LUT_EXPLANATION),
                quantity: quantity_of(item),
                unit: code_json(items_of(item, tags::MEASUREMENT_UNITS_CODE_SEQUENCE).first()),
            };
            let new = self.measures.len() as u32;
            let measure_at = *self
                .known_measures
                .entry(format!("{measure:?}"))
                .or_insert(new);
            if measure_at == new {
                self.measures.push(measure);
            }
            match mapping_of(item, measure_at, stored, placed) {
                Ok(mapping) => {
                    let new = self.mappings.len() as u32;
                    let at = *self.known.entry(mapping.key()).or_insert(new);
                    if at == new {
                        self.mappings.push(mapping);
                    }
                    set.push(at);
                }
                // A few different ones.
                Err(problem) if !self.problems.contains(&problem) => self.problems.push(problem),
                Err(_) => {}
            }
        }
        if let Some(&known) = self.known_sets.get(&set) {
            return known;
        }
        self.sets.push(set.clone());
        let at = self.sets.len() as u32 - 1;
        self.known_sets.insert(set, at);
        at
    }
}

fn quantity_of(item: &Item) -> Json {
    let definitions = items_of(item, tags::QUANTITY_DEFINITION_SEQUENCE);
    let is_quantity = |definition: &&Item| {
        items_of(definition, tags::CONCEPT_NAME_CODE_SEQUENCE)
            .first()
            .and_then(|name| text_of(name, tags::CODE_VALUE))
            .is_some_and(|code| QUANTITY_CODES.contains(&code.as_str()))
    };
    let found = definitions.iter().find(is_quantity).or(definitions.first());
    code_json(found.and_then(|item| items_of(item, tags::CONCEPT_CODE_SEQUENCE).first()))
}

fn mapping_of(
    item: &Item,
    measure: u32,
    stored: StoredPixels,
    placed: &PlacedFrames,
) -> Result<Mapping, String> {
    let number = |tag| {
        let value = floats_of(item, tag)?.first().copied()?;
        (!value.is_nan()).then_some(value)
    };
    let ends = [
        (
            tags::REAL_WORLD_VALUE_FIRST_VALUE_MAPPED,
            tags::DOUBLE_FLOAT_REAL_WORLD_VALUE_FIRST_VALUE_MAPPED,
        ),
        (
            tags::REAL_WORLD_VALUE_LAST_VALUE_MAPPED,
            tags::DOUBLE_FLOAT_REAL_WORLD_VALUE_LAST_VALUE_MAPPED,
        ),
    ]
    .map(|(short, long)| {
        let found = if stored == StoredPixels::Integer {
            number(short).or_else(|| number(long))
        } else {
            number(long).or_else(|| number(short))
        };
        found.map(|value| stored_number(value, stored, placed))
    });
    let table = floats_of(item, tags::REAL_WORLD_VALUE_LUT_DATA);
    let (curve, first, last) = if let Some(values) = table {
        let first =
            ends[0].ok_or("a real world value table doesn't say with which value it begins")?;
        if stored != StoredPixels::Integer {
            return Err(
                "a real world value table can't be for floating point pixels: ignored".to_owned(),
            );
        }
        let last = first + values.len() as f64 - 1.0;
        let last = ends[1].map_or(last, |said| said.min(last));
        (Curve::Table(values), first, last)
    } else {
        let slope = number(tags::REAL_WORLD_VALUE_SLOPE);
        let intercept = number(tags::REAL_WORLD_VALUE_INTERCEPT);
        if slope.is_none() && intercept.is_none() {
            return Err(
                "a real world value mapping has neither a slope nor a table: ignored".to_owned(),
            );
        }
        let curve = Curve::Linear {
            slope: slope.unwrap_or(1.0),
            intercept: intercept.unwrap_or(0.0),
        };
        (
            curve,
            ends[0].unwrap_or(f64::NEG_INFINITY),
            ends[1].unwrap_or(f64::INFINITY),
        )
    };
    if first > last {
        return Err(
            "the first value of a real world value mapping is above its last: ignored".to_owned(),
        );
    }
    Ok(Mapping {
        measure,
        first,
        last,
        curve,
    })
}

/// Whether a dimension says where a frame lies, not what it is of.
fn is_place(pointer: Tag, group: Option<Tag>) -> bool {
    [Some(pointer), group].into_iter().flatten().any(|tag| {
        [
            tags::PLANE_POSITION_SEQUENCE,
            tags::PLANE_ORIENTATION_SEQUENCE,
            tags::PLANE_POSITION_SLIDE_SEQUENCE,
            tags::IMAGE_POSITION_PATIENT,
            tags::IMAGE_ORIENTATION_PATIENT,
            tags::STACK_ID,
            tags::IN_STACK_POSITION_NUMBER,
            tags::DERIVATION_IMAGE_SEQUENCE,
        ]
        .contains(&tag)
    })
}

fn tag_in(item: &Item, tag: Tag) -> Option<Tag> {
    match item.get(tag)?.value().primitive()? {
        PrimitiveValue::Tags(values) => values.first().copied(),
        _ => None,
    }
}

/// What a dimension's element says of a frame.
fn dimension_text(
    groups: &Groups<'_>,
    at: usize,
    pointer: Tag,
    group: Option<Tag>,
) -> Option<String> {
    let holder = groups.get(at, group?)?;
    text_of(holder, pointer).or_else(|| {
        let code = items_of(holder, pointer).first()?;
        text_of(code, tags::CODE_MEANING)
    })
}

impl ParametricMap {
    /// Frames that lie in one place belong to several maps, and so do the mappings of several measures
    /// that a frame has.
    fn tell_maps_apart(
        &mut self,
        object: &DefaultDicomObject,
        groups: &Groups<'_>,
        measures: &[Measure],
    ) {
        let place = |frame: &PlacedFrame| (frame.plane, frame.column, frame.row);
        let repeats = |layers: &[u32]| {
            let mut seen = HashSet::new();
            let mut frames = self.placed.frames.iter().zip(layers);
            !frames.all(|(frame, layer)| seen.insert((place(frame), *layer)))
        };
        let mut layers = vec![0u32; self.placed.frames.len()];
        let mut distinctions = vec![Vec::new()];
        if self.placed.layout.is_some() && repeats(&layers) {
            let dimensions: Vec<_> = items_of(object, tags::DIMENSION_INDEX_SEQUENCE)
                .iter()
                .enumerate()
                .filter_map(|(at, item)| {
                    let pointer = tag_in(item, tags::DIMENSION_INDEX_POINTER)?;
                    let group = tag_in(item, tags::FUNCTIONAL_GROUP_POINTER);
                    let name = text_of(item, tags::DIMENSION_DESCRIPTION_LABEL);
                    (!is_place(pointer, group)).then_some((at, pointer, group, name))
                })
                .collect();
            // The indices of the frame's dimensions that aren't its place, then its mappings.
            let mut found: BTreeMap<(Vec<u32>, u32), Vec<usize>> = BTreeMap::new();
            for at in 0..layers.len() {
                let indices: Vec<u32> = groups
                    .get(at, tags::FRAME_CONTENT_SEQUENCE)
                    .and_then(|item| text_of(item, tags::DIMENSION_INDEX_VALUES))
                    .map(|text| {
                        let numbers = text.split('\\').map(|n| n.trim().parse().unwrap_or(0));
                        numbers.collect()
                    })
                    .unwrap_or_default();
                let of_frame = |&(place, ..): &(usize, _, _, _)| indices.get(place).copied();
                let own = dimensions
                    .iter()
                    .map(|d| of_frame(d).unwrap_or(0))
                    .collect();
                let set = &self.mapping_sets[self.set_of_frame[at] as usize];
                // The slope may well be another one in every frame of a map.
                let measure = set
                    .first()
                    .map_or(0, |&mapping| self.mappings[mapping as usize].measure);
                found.entry((own, measure)).or_default().push(at);
            }
            distinctions.clear();
            // The dimensions in which the maps differ.
            let first = found.keys().next().map(|(indices, _)| indices.clone());
            let first = first.unwrap_or_default();
            let differs: Vec<bool> = (0..dimensions.len())
                .map(|d| found.keys().any(|(indices, _)| indices[d] != first[d]))
                .collect();
            for (layer, ((indices, _), frames)) in found.iter().enumerate() {
                for &at in frames {
                    layers[at] = layer as u32;
                }
                let words = dimensions.iter().zip(indices).enumerate();
                // What the mapping says is the map's own name, label and unit.
                let of_mapping = Some(tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE);
                let words = words.filter(|(d, _)| differs[*d] && dimensions[*d].2 != of_mapping);
                let words = words.map(|(_, ((_, pointer, group, name), index))| {
                    let name = name.clone().unwrap_or_else(|| pointer.to_string());
                    let value = dimension_text(groups, frames[0], *pointer, *group);
                    [name, value.unwrap_or_else(|| index.to_string())]
                });
                distinctions.push(words.collect());
            }
            if repeats(&layers) {
                // The file doesn't tell them apart: the first frames of all places are taken together,
                // then the second ones.
                let mut times: HashMap<_, u32> = HashMap::new();
                for (frame, layer) in self.placed.frames.iter().zip(&mut layers) {
                    let time = times.entry(place(frame)).or_default();
                    *layer = *time;
                    *time += 1;
                }
                let count = layers.iter().max().map_or(0, |&last| last as usize + 1);
                distinctions = (1..=count)
                    .map(|n| vec![[String::new(), n.to_string()]])
                    .collect();
                self.placed.warnings.push(
                    "several frames lie in one place, and the file doesn't say what tells them apart: they are taken in their order"
                        .to_owned(),
                );
            }
        }

        // For each layer its measures, in the order in which the frames name them.
        let mut order: Vec<Vec<u32>> = vec![Vec::new(); distinctions.len()];
        let mut frames: HashMap<(u32, Option<u32>), Vec<u32>> = HashMap::new();
        for (at, &layer) in layers.iter().enumerate() {
            let set = &self.mapping_sets[self.set_of_frame[at] as usize];
            for &mapping in set {
                let measure = self.mappings[mapping as usize].measure;
                let list = frames.entry((layer, Some(measure))).or_insert_with(|| {
                    order[layer as usize].push(measure);
                    Vec::new()
                });
                // One frame can have several mappings of a measure.
                if list.last() != Some(&(at as u32)) {
                    list.push(at as u32);
                }
            }
            if set.is_empty() {
                frames.entry((layer, None)).or_default().push(at as u32);
            }
        }
        for (layer, (measures_of, distinction)) in order.into_iter().zip(distinctions).enumerate() {
            for measure in measures_of.into_iter().map(Some).chain([None]) {
                let Some(frames) = frames.remove(&(layer as u32, measure)) else {
                    continue;
                };
                let of = measure.map(|measure| &measures[measure as usize]);
                let meaning = |code: &Json| code["codeMeaning"].as_str().map(str::to_owned);
                self.maps.push(MapInfo {
                    name: of.and_then(|m| {
                        meaning(&m.quantity)
                            .or_else(|| m.explanation.clone())
                            .or_else(|| m.label.clone())
                    }),
                    label: of.and_then(|m| m.label.clone()),
                    explanation: of.and_then(|m| m.explanation.clone()),
                    quantity: of.map_or(Json::Null, |m| m.quantity.clone()),
                    unit: of.map(|m| m.unit.clone()),
                    distinction: distinction.clone(),
                    is_table: measure.is_some_and(|measure| {
                        let of_measure = |m: &&Mapping| m.measure == measure;
                        let mut its = self.mappings.iter().filter(of_measure);
                        its.any(|m| matches!(m.curve, Curve::Table(_)))
                    }),
                    range: None,
                    frames,
                    measure,
                });
            }
        }
        if self.maps.iter().any(|map| map.measure.is_none()) {
            self.placed.warnings.push(
                "frames without a real world value mapping: their stored values are shown, without a unit"
                    .to_owned(),
            );
        }
    }

    /// The mappings of a frame that give the values of `measure`.
    fn mappings_for(&self, frame: usize, measure: u32) -> impl Iterator<Item = &Mapping> {
        self.mapping_sets[self.set_of_frame[frame] as usize]
            .iter()
            .map(|&at| &self.mappings[at as usize])
            .filter(move |mapping| mapping.measure == measure)
    }

    /// What the file says of the colours, or else of the window: both of stored values.
    fn read_ranges(&mut self, object: &DefaultDicomObject, groups: &Groups<'_>) {
        for map in 0..self.maps.len() {
            let mut range: Option<[f64; 2]> = None;
            for &frame in &self.maps[map].frames {
                let at = frame as usize;
                let colors = groups
                    .get(at, tags::STORED_VALUE_COLOR_RANGE_SEQUENCE)
                    .or_else(|| items_of(object, tags::STORED_VALUE_COLOR_RANGE_SEQUENCE).first())
                    .and_then(|item| {
                        let [low] = finite(item, tags::MINIMUM_STORED_VALUE_MAPPED)?;
                        let [high] = finite(item, tags::MAXIMUM_STORED_VALUE_MAPPED)?;
                        Some([low, high])
                    });
                let window = || {
                    let (center, width) = resolve_default_window(object, at);
                    let (center, width) = (center?, width?);
                    let ends = [center - width / 2.0, center + width / 2.0];
                    ends.iter().all(|v| v.is_finite()).then_some(ends)
                };
                let Some(ends) = colors.or_else(window) else {
                    continue;
                };
                let mut see = |[a, b]: [f64; 2]| {
                    let (low, high) = (a.min(b), a.max(b));
                    range = Some(range.map_or([low, high], |[l, h]| [l.min(low), h.max(high)]));
                };
                let Some(measure) = self.maps[map].measure else {
                    see(ends);
                    continue;
                };
                // One mapping can be for the low values and another for the high ones.
                for mapping in self.mappings_for(at, measure) {
                    let is_in = ends[0] <= mapping.last && ends[1] >= mapping.first;
                    let real = ends.map(|end| mapping.nearest(end).filter(|_| is_in));
                    if let [Some(low), Some(high)] = real {
                        see([low, high]);
                    }
                }
            }
            self.maps[map].range = range.filter(|[low, high]| low < high);
        }
    }

    fn map(&self, map: usize) -> Result<&MapInfo, ParametricMapError> {
        let maps = self.maps.len();
        self.maps
            .get(map)
            .ok_or(ParametricMapError::NoSuchMap { map, maps })
    }

    /// The bytes of the source to read for [`Self::decode_frame`]: `(offset, length)`. `None` when nothing
    /// has to be read, because the file was deflated as a whole and is held in here: `decode_frame` then
    /// ignores the bytes that it is given.
    pub fn frame_range(&self, frame: usize) -> Result<Option<(u64, u64)>, ParametricMapError> {
        let span = self.span_of(frame)?;
        Ok((!self.is_inflated()).then_some(span))
    }

    /// The values of frame `frame` in map `map`, row by row, from the bytes of its
    /// [`Self::frame_range`]. NaN where there is no value, infinity where a value doesn't fit in 32 bits.
    pub fn decode_frame(
        &self,
        map: usize,
        frame: usize,
        bytes: &[u8],
    ) -> Result<Vec<f32>, ParametricMapError> {
        self.decode(map, frame, bytes, |value| value as f32)
    }

    /// [`Self::decode_frame`] with all digits.
    pub fn decode_frame_f64(
        &self,
        map: usize,
        frame: usize,
        bytes: &[u8],
    ) -> Result<Vec<f64>, ParametricMapError> {
        self.decode(map, frame, bytes, |value| value)
    }

    fn decode<T>(
        &self,
        map: usize,
        frame: usize,
        bytes: &[u8],
        as_out: impl Fn(f64) -> T,
    ) -> Result<Vec<T>, ParametricMapError> {
        let info = self.map(map)?;
        let measure = info.measure;
        let bytes = self.bytes_of(frame, self.span_of(frame)?, bytes)?;
        // They are in their order. The mappings alone don't tell: another moment has the same ones.
        if info.frames.binary_search(&(frame as u32)).is_err() {
            return Err(ParametricMapError::Frame {
                frame,
                reason: format!("it isn't of map {map}"),
            });
        }
        let mappings: Vec<&Mapping> = match measure {
            Some(measure) => self.mappings_for(frame, measure).collect(),
            None => Vec::new(),
        };
        let real = |stored: f64| {
            let missing = !stored.is_finite()
                || self
                    .padding
                    .is_some_and(|[low, high]| stored >= low && stored <= high);
            let value = if missing {
                None
            } else if measure.is_none() {
                Some(stored)
            } else {
                mappings.iter().find_map(|mapping| mapping.apply(stored))
            };
            as_out(value.unwrap_or(f64::NAN))
        };
        let big_endian = self.facts.transfer_syntax_uid == EXPLICIT_VR_BIG_ENDIAN;
        Ok(match self.stored {
            StoredPixels::Float => {
                let values = bytes.as_chunks::<4>().0.iter();
                let value = |&b: &[u8; 4]| {
                    if big_endian {
                        f32::from_be_bytes(b)
                    } else {
                        f32::from_le_bytes(b)
                    }
                };
                values.map(|b| real(f64::from(value(b)))).collect()
            }
            StoredPixels::Double => {
                let values = bytes.as_chunks::<8>().0.iter();
                let value = |&b: &[u8; 8]| {
                    if big_endian {
                        f64::from_be_bytes(b)
                    } else {
                        f64::from_le_bytes(b)
                    }
                };
                values.map(|b| real(value(b))).collect()
            }
            StoredPixels::Integer => {
                let fail =
                    |error: super::frame_decoder::FrameDecodeError| ParametricMapError::Frame {
                        frame,
                        reason: error.to_string(),
                    };
                let limit = FrameDecoder::MAX_NATIVE_FRAME_BYTES;
                let mut decoder =
                    FrameDecoder::with_max_frame_bytes(&self.facts, limit).map_err(fail)?;
                let mut samples = vec![0; decoder.frame_bytes()];
                decoder.decode_into(bytes, &mut samples).map_err(fail)?;
                let signed = self.facts.pixel_representation == 1;
                let values = samples.as_chunks::<2>().0.iter();
                let value = |&b: &[u8; 2]| {
                    if signed {
                        f64::from(i16::from_le_bytes(b))
                    } else {
                        f64::from(u16::from_le_bytes(b))
                    }
                };
                values.map(|b| real(value(b))).collect()
            }
        })
    }

    /// Reads and decodes frame `frame` of `source`, the one that the map was read from. A value that
    /// doesn't fit in 32 bits is refused: as infinity it would pass for no value when it is written again.
    pub fn read_frame<R: Read + Seek + ?Sized>(
        &self,
        source: &mut R,
        map: usize,
        frame: usize,
    ) -> Result<Vec<f32>, ParametricMapError> {
        self.map(map)?;
        let bytes = match self.frame_range(frame)? {
            Some(span) => read_span(source, frame, span)?,
            None => Vec::new(),
        };
        let too_large = std::cell::Cell::new(None);
        let values = self.decode(map, frame, &bytes, |value| {
            let short = value as f32;
            if short.is_infinite() {
                too_large.set(Some(value));
            }
            short
        })?;
        match too_large.get() {
            None => Ok(values),
            Some(value) => Err(ParametricMapError::Frame {
                frame,
                reason: format!("its value {value:e} doesn't fit in 32 bits"),
            }),
        }
    }

    /// Several frames as [`Self::read_frame`] gives them, one after the other in the order asked for.
    pub fn read_frames<R: Read + Seek + ?Sized>(
        &self,
        source: &mut R,
        map: usize,
        frames: &[usize],
    ) -> Result<Vec<f32>, ParametricMapError> {
        let mut values = Vec::new();
        for &frame in frames {
            values.append(&mut self.read_frame(source, map, frame)?);
        }
        Ok(values)
    }

    /// The description as JSON (`docs/cli.md`, "Describe a parametric map").
    pub fn to_json(&self) -> Json {
        let maps = self.maps.iter().map(|map| {
            json!({
                "name": map.name,
                "label": map.label,
                "explanation": map.explanation,
                "quantity": map.quantity,
                "unit": map.unit,
                "distinction": map.distinction.iter()
                    .map(|[name, value]| json!({ "name": name, "value": value }))
                    .collect::<Vec<_>>(),
                "isTable": map.is_table,
                "range": map.range,
                "frames": map.frames,
            })
        });
        let palette = self.palette.as_ref().map(|colors| {
            let hex = |&color: &[u8; 3]| super::derived_object::hex_color(color);
            colors.iter().map(hex).collect::<Vec<_>>()
        });
        let mut description = self.placed.to_json();
        for (name, value) in [
            ("stored", json!(self.stored.name())),
            ("maps", maps.collect()),
            ("imageType", json!(self.image_type)),
            ("contentQualification", json!(self.content_qualification)),
            ("palette", json!(palette)),
            ("paletteName", json!(self.palette_name)),
        ] {
            description[name] = value;
        }
        description
    }
}
