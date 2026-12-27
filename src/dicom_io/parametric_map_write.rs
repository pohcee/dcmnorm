//! Writing a parametric map: [`build_parametric_map`] makes the object that [`read_parametric_map`] would
//! describe with the same words, of real values.
//!
//! The values are stored as they are, in 32 or 64 bits, with a mapping of slope 1 for each map that says
//! its quantity and its unit. The description (`spec`) has the members of [`ParametricMap::to_json`];
//! "Write a parametric map" in `docs/cli.md` lists them. Where the frames lie is written as in a
//! segmentation ([`super::placed_frames_write`]).

use std::collections::{HashMap, HashSet};

use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;
use serde_json::Value as Json;

use super::derived_object::{
    derived_uid, put_instance_references, put_us, references_of, ImageReference, NewObject,
    ObjectBuildEnv, ObjectKind, Spec, SpecResult,
};
use super::parametric_map::{ParametricMapError, StoredPixels, PARAMETRIC_MAP_SOP_CLASS_UID};
use super::placed_frames::{number_of, FrameLayout};
use super::placed_frames_write::*;
use super::spatial_registration::{code_item, put_sequence, put_str, put_type2, text_of, Item};

/// A map to write.
struct NewMap {
    label: String,
    explanation: String,
    quantity: Option<Item>,
    unit: Item,
    /// What its colours span; `None`: from its lowest to its highest value.
    range: Option<[f64; 2]>,
}

/// `text` as far as it goes into an element of `most` characters.
fn cut(text: &str, most: usize) -> String {
    let clean = text
        .chars()
        .map(|c| if c == '\\' || c.is_control() { ' ' } else { c });
    clean.take(most).collect::<String>().trim().to_owned()
}

/// The labels of the maps so far.
#[derive(Default)]
struct Labels {
    used: HashSet<String>,
    /// The last number that was put behind a label.
    last: HashMap<String, usize>,
}

impl Labels {
    /// `label`, with a number behind it when it is there already.
    fn unused(&mut self, label: String) -> String {
        if self.used.insert(label.clone()) {
            return label;
        }
        let last = self.last.entry(label.clone()).or_insert(1);
        loop {
            *last += 1;
            let new = format!("{} {last}", cut(&label, 15 - last.to_string().len()));
            if self.used.insert(new.clone()) {
                return new;
            }
        }
    }
}

/// The ends of a window that shows all of `low` to `high`, which its centre and its width can say: also
/// of a single value, and of the largest that there are.
fn window_of([low, high]: [f64; 2]) -> [f64; 2] {
    // Short of the largest number, which a decimal string would round up to infinity.
    const MOST: f64 = 1.7e308;
    let (low, high) = (low.clamp(-MOST, MOST), high.clamp(-MOST, MOST));
    let largest = low.abs().max(high.abs());
    // Also a width that is a number still, and none any more once it is written.
    if high - low > MOST {
        return [low / 4.0, high / 4.0];
    }
    if high - low > 1e-9 * largest {
        return [low, high];
    }
    // A decimal string has about nine digits of such a number.
    let half = (1e-6 * largest).max(0.5);
    let middle = low + (high - low) / 2.0;
    [middle - half, middle + half]
}

/// The member `maps`, and which map each of `count` frames is of, from 1.
fn maps_of(spec: &Spec, count: usize) -> SpecResult<(Vec<NewMap>, Vec<u16>)> {
    let parts = spec.parts("maps")?;
    if parts.is_empty() {
        return Err("maps is missing or empty".to_owned());
    }
    if parts.len() > usize::from(u16::MAX) {
        return Err(format!("{} maps are too many", parts.len()));
    }
    let mut maps: Vec<NewMap> = Vec::new();
    let mut labels = Labels::default();
    let mut of_frame = vec![0u16; count];
    for (at, map) in parts.iter().enumerate() {
        let number = at as u16 + 1;
        match map.indices("frames")? {
            Some(frames) => {
                for frame in frames {
                    let place = usize::try_from(frame)
                        .ok()
                        .and_then(|f| of_frame.get_mut(f));
                    let place = place.ok_or_else(|| {
                        format!("{} has {frame}, which is no frame", map.name("frames"))
                    })?;
                    if *place != 0 {
                        return Err(format!(
                            "{} has frame {frame}, which is there twice: a frame is of one map",
                            map.name("frames")
                        ));
                    }
                    *place = number;
                }
            }
            None if parts.len() == 1 => of_frame.fill(1),
            None => return Err(map.missing("frames")),
        }

        let quantity = map.code("quantity")?;
        let meaning = quantity
            .as_ref()
            .and_then(|q| text_of(q, tags::CODE_MEANING));
        let name = map.text("name")?.map(str::to_owned).or(meaning);
        let distinction = map.parts("distinction")?;
        let distinction = distinction
            .iter()
            .map(|part| {
                let words = [part.text("name")?, part.text("value")?];
                Ok(words.into_iter().flatten().collect::<Vec<_>>().join(" "))
            })
            .collect::<SpecResult<Vec<_>>>()?
            .join(", ");
        let name = name.as_deref().unwrap_or("Map");
        let explanation = match map.line("explanation", 64)? {
            Some(given) => given.to_owned(),
            None if distinction.is_empty() => cut(name, 64),
            None => cut(&format!("{name} ({distinction})"), 64),
        };
        let given = map.line("label", 16)?;
        let label = match given {
            // Of several maps of one quantity the file may have said it otherwise.
            Some(given) if distinction.is_empty() || !labels.used.contains(given) => {
                given.to_owned()
            }
            _ if !distinction.is_empty() => cut(&distinction, 16),
            _ => cut(name, 16),
        };
        let range = map.numbers::<2>("range")?;
        if range.is_some_and(|[low, high]| !(low < high && (high - low).is_finite())) {
            return Err(format!(
                "{} must be a lower and a higher number",
                map.name("range")
            ));
        }
        maps.push(NewMap {
            label: labels.unused(label),
            explanation,
            quantity,
            unit: map
                .code("unit")?
                .unwrap_or_else(|| code_item("1", "UCUM", "no units")),
            range,
        });
    }
    if let Some(frame) = of_frame.iter().position(|&map| map == 0) {
        return Err(format!(
            "frame {frame} is of no map: maps[].frames has to name it"
        ));
    }
    let mut has_frame = vec![false; maps.len()];
    for &map in &of_frame {
        has_frame[usize::from(map) - 1] = true;
    }
    if let Some(empty) = has_frame.iter().position(|has| !has) {
        return Err(format!("maps[{empty}].frames is empty"));
    }
    Ok((maps, of_frame))
}

/// The lowest and the highest value.
type Extent = Option<[f64; 2]>;

impl NewMap {
    /// Real World Value Mapping (C.7.6.16.2.11) and Frame VOI LUT (C.7.6.16.2.10).
    fn put(&self, item: &mut Item, extent: Extent) {
        let mut mapping = Item::new_empty();
        put_str(
            &mut mapping,
            tags::LUT_EXPLANATION,
            VR::LO,
            &self.explanation,
        );
        put_sequence(
            &mut mapping,
            tags::MEASUREMENT_UNITS_CODE_SEQUENCE,
            vec![self.unit.clone()],
        );
        put_str(&mut mapping, tags::LUT_LABEL, VR::SH, &self.label);
        let extent = extent.unwrap_or([0.0, 0.0]);
        // A window has a width.
        let [low, high] = self.range.unwrap_or_else(|| window_of(extent));
        // The mapping is for all that the window shows, too.
        let (first, last) = (low.min(extent[0]), high.max(extent[1]));
        for (tag, value) in [
            (tags::DOUBLE_FLOAT_REAL_WORLD_VALUE_LAST_VALUE_MAPPED, last),
            (
                tags::DOUBLE_FLOAT_REAL_WORLD_VALUE_FIRST_VALUE_MAPPED,
                first,
            ),
            (tags::REAL_WORLD_VALUE_INTERCEPT, 0.0),
            (tags::REAL_WORLD_VALUE_SLOPE, 1.0),
        ] {
            let value = PrimitiveValue::F64(vec![value].into());
            mapping.put(DataElement::new(tag, VR::FD, value));
        }
        if let Some(quantity) = &self.quantity {
            let mut definition = Item::new_empty();
            put_str(&mut definition, tags::VALUE_TYPE, VR::CS, "CODE");
            put_sequence(
                &mut definition,
                tags::CONCEPT_NAME_CODE_SEQUENCE,
                vec![code_item("246205007", "SCT", "Quantity")],
            );
            put_sequence(
                &mut definition,
                tags::CONCEPT_CODE_SEQUENCE,
                vec![quantity.clone()],
            );
            put_sequence(
                &mut mapping,
                tags::QUANTITY_DEFINITION_SEQUENCE,
                vec![definition],
            );
        }
        put_sequence(item, tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE, vec![mapping]);

        let mut window = Item::new_empty();
        put_ds(
            &mut window,
            tags::WINDOW_CENTER,
            &[low + (high - low) / 2.0],
        );
        put_ds(&mut window, tags::WINDOW_WIDTH, &[high - low]);
        put_sequence(item, tags::FRAME_VOILUT_SEQUENCE, vec![window]);
    }
}

/// Makes a parametric map of `spec`, whose words are those of [`super::ParametricMap::to_json`]. `sources`
/// are the headers of the images that it is of; without them, `spec` has to say everything. `values(i)`
/// gives the real values of frame `i`, row by row: NaN where there is none.
pub fn build_parametric_map(
    spec: &Json,
    sources: &[Item],
    env: &ObjectBuildEnv,
    mut values: impl FnMut(usize) -> Result<Vec<f64>, String>,
) -> Result<DefaultDicomObject, ParametricMapError> {
    let invalid = ParametricMapError::Invalid;
    let spec = &Spec::new(spec).map_err(invalid)?;
    let plan = Plan::of(spec, sources).map_err(invalid)?;
    let mut pixels = Pixels::new(plan.stored, plan.maps.len());
    for (frame, new) in plan.frames.iter().enumerate() {
        let fail = |reason| ParametricMapError::Frame { frame, reason };
        let values = values(frame).map_err(fail)?;
        let wanted = usize::from(plan.rows) * usize::from(plan.columns);
        if values.len() != wanted {
            return Err(fail(format!(
                "it has {} values, a frame takes {wanted}",
                values.len()
            )));
        }
        let map = usize::from(new.layer.unwrap_or(1)) - 1;
        pixels.add(map, &values).map_err(fail)?;
    }
    plan.finish(spec, sources, env, pixels).map_err(invalid)
}

/// The values as they are stored.
struct Pixels {
    values: PixelValues,
    extents: Vec<Extent>,
}

enum PixelValues {
    Float(Vec<f32>),
    Double(Vec<f64>),
}

impl Pixels {
    fn new(stored: StoredPixels, maps: usize) -> Self {
        Pixels {
            values: if stored == StoredPixels::Double {
                PixelValues::Double(Vec::new())
            } else {
                PixelValues::Float(Vec::new())
            },
            extents: vec![None; maps],
        }
    }

    fn add(&mut self, map: usize, values: &[f64]) -> Result<(), String> {
        let extent = &mut self.extents[map];
        let mut see = |value: f64| {
            *extent = Some(extent.map_or([value; 2], |[a, b]| [a.min(value), b.max(value)]));
        };
        if let Some(value) = values.iter().find(|value| value.is_infinite()) {
            return Err(format!(
                "{value} is no value: give NaN where there is none. Of a map of 64 bits, decodeFrameF64 gives the numbers that 32 bits have no room for"
            ));
        }
        match &mut self.values {
            PixelValues::Float(all) => {
                for &value in values {
                    let short = value as f32;
                    if value.is_finite() && !short.is_finite() {
                        return Err(format!(
                            "{value:e} doesn't fit in 32 bits: say \"stored\": \"double\""
                        ));
                    }
                    if short.is_finite() {
                        see(f64::from(short));
                    }
                    all.push(short);
                }
            }
            PixelValues::Double(all) => {
                for &value in values {
                    if value.is_finite() {
                        see(value);
                    }
                    all.push(value);
                }
            }
        }
        Ok(())
    }
}

/// A description that has been checked, before any value is read.
struct Plan {
    stored: StoredPixels,
    rows: u16,
    columns: u16,
    maps: Vec<NewMap>,
    references: Vec<ImageReference>,
    places: Places,
    frames: Vec<NewFrame>,
}

impl Plan {
    fn of(spec: &Spec, sources: &[Item]) -> SpecResult<Self> {
        let stored = match spec.text("stored")? {
            // Of what was read as whole numbers the values are given, not the numbers.
            None | Some("float" | "integer") => StoredPixels::Float,
            Some("double") => StoredPixels::Double,
            Some(other) => {
                return Err(format!("stored {other:?} must be float or double"));
            }
        };
        let size = |key: &str, tag| {
            spec.whole(key, 65535)?
                .or_else(|| number_of(sources.first()?, tag))
                .filter(|&n| n > 0 && n <= 65535)
                .map(|n| n as u16)
                .ok_or_else(|| spec.missing(key))
        };
        let (rows, columns) = (size("rows", tags::ROWS)?, size("columns", tags::COLUMNS)?);
        let references = references_of(spec, sources)?;
        let places = Places::of(spec, sources, &references)?;
        let mut maps = Vec::new();
        let frames = frames_of(spec, &places, references.len(), |_, count| {
            let (found, of_frame) = maps_of(spec, count)?;
            maps = found;
            Ok(of_frame.into_iter().map(Some).collect())
        })?;
        let bytes = if stored == StoredPixels::Double { 8 } else { 4 };
        let total = u64::from(rows) * u64::from(columns) * frames.len() as u64 * bytes;
        if total > u64::from(u32::MAX - 1) {
            return Err("its values don't fit in one object (4 GiB)".to_owned());
        }
        Ok(Plan {
            stored,
            rows,
            columns,
            maps,
            references,
            places,
            frames,
        })
    }

    fn finish(
        self,
        spec: &Spec,
        sources: &[Item],
        env: &ObjectBuildEnv,
        pixels: Pixels,
    ) -> SpecResult<DefaultDicomObject> {
        const IMAGE_TYPE: &str = "DERIVED\\PRIMARY\\VOLUME\\QUANTITY";
        let mut new = NewObject::begin(
            spec,
            sources,
            env,
            &ObjectKind {
                sop_class_uid: PARAMETRIC_MAP_SOP_CLASS_UID,
                modality: "OT",
                series_number: 9920,
                series_description: "Parametric maps",
            },
        )?;
        new.put_content(spec, "PARAMETRIC_MAP")?;
        let qualification = match spec.text("contentQualification")? {
            None => "RESEARCH",
            Some(given @ ("PRODUCT" | "RESEARCH" | "SERVICE")) => given,
            Some(other) => {
                return Err(format!(
                    "contentQualification {other:?} must be PRODUCT, RESEARCH or SERVICE"
                ));
            }
        };
        let organization = derived_uid(&new.sop_instance_uid, "dimension organization");
        // An image without a place in the patient has no frame of reference, but every map has to have one:
        // it is one of its own then.
        let own_frame = derived_uid(&new.sop_instance_uid, "frame of reference");
        let given = self.places.frame_of_reference.as_deref();
        let indicator = sources
            .first()
            .filter(|_| given.is_some())
            .and_then(|source| text_of(source, tags::POSITION_REFERENCE_INDICATOR));
        new.put_frame_of_reference(given.unwrap_or(&own_frame), indicator.as_deref());

        let own_study = new.study_instance_uid.clone();
        let to: &mut Item = &mut new.object;
        put_str(to, tags::IMAGE_TYPE, VR::CS, IMAGE_TYPE);
        put_instance_references(to, &self.references, &own_study);

        put_sequence(to, tags::ACQUISITION_CONTEXT_SEQUENCE, Vec::new());

        let mut shared = Item::new_empty();
        let mut kind = Item::new_empty();
        put_str(&mut kind, tags::FRAME_TYPE, VR::CS, IMAGE_TYPE);
        put_sequence(
            &mut shared,
            tags::PARAMETRIC_MAP_FRAME_TYPE_SEQUENCE,
            vec![kind],
        );
        let mut same = Item::new_empty();
        put_ds(&mut same, tags::RESCALE_INTERCEPT, &[0.0]);
        put_ds(&mut same, tags::RESCALE_SLOPE, &[1.0]);
        put_str(&mut same, tags::RESCALE_TYPE, VR::LO, "US");
        put_sequence(
            &mut shared,
            tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE,
            vec![same],
        );
        let several = self.maps.len() > 1;
        if !several {
            self.maps[0].put(&mut shared, pixels.extents[0]);
        }
        let put_map = |item: &mut Item, number: u16| {
            if several {
                let at = usize::from(number) - 1;
                self.maps[at].put(item, pixels.extents[at]);
            }
        };
        let layers = Layers {
            dimension: several.then_some((
                tags::LUT_LABEL,
                tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE,
                "Map",
            )),
            put: &put_map,
            shared,
            derivation: ("112187", "Unspecified method of calculation"),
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

        let bits = match &pixels.values {
            PixelValues::Float(_) => 32,
            PixelValues::Double(_) => 64,
        };
        for (tag, value) in [
            (tags::SAMPLES_PER_PIXEL, 1),
            (tags::ROWS, self.rows),
            (tags::COLUMNS, self.columns),
            (tags::BITS_ALLOCATED, bits),
        ] {
            put_us(to, tag, value);
        }
        for (tag, vr, value) in [
            (tags::PHOTOMETRIC_INTERPRETATION, VR::CS, "MONOCHROME2"),
            (tags::PRESENTATION_LUT_SHAPE, VR::CS, "IDENTITY"),
            (tags::PIXEL_PRESENTATION, VR::CS, "MONOCHROME"),
            (tags::CONTENT_QUALIFICATION, VR::CS, qualification),
            (tags::BURNED_IN_ANNOTATION, VR::CS, "NO"),
            (tags::RECOGNIZABLE_VISUAL_FEATURES, VR::CS, "NO"),
        ] {
            put_str(to, tag, vr, value);
        }
        put_str(
            to,
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            &self.frames.len().to_string(),
        );
        put_lossy(to, sources);
        to.put(match pixels.values {
            PixelValues::Float(values) => DataElement::new(
                tags::FLOAT_PIXEL_DATA,
                VR::OF,
                PrimitiveValue::F32(values.into()),
            ),
            PixelValues::Double(values) => DataElement::new(
                tags::DOUBLE_FLOAT_PIXEL_DATA,
                VR::OD,
                PrimitiveValue::F64(values.into()),
            ),
        });
        new.finish(&OWN_ATTRIBUTES)
    }
}

/// What `spec.attributes` can't set, because it has to agree with the values and with each other.
const OWN_ATTRIBUTES: [Tag; 14] = [
    tags::PIXEL_DATA,
    tags::FLOAT_PIXEL_DATA,
    tags::DOUBLE_FLOAT_PIXEL_DATA,
    tags::ROWS,
    tags::COLUMNS,
    tags::NUMBER_OF_FRAMES,
    tags::BITS_ALLOCATED,
    tags::SAMPLES_PER_PIXEL,
    tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
    tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
    tags::DIMENSION_ORGANIZATION_SEQUENCE,
    tags::DIMENSION_INDEX_SEQUENCE,
    tags::FRAME_OF_REFERENCE_UID,
    tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE,
];

/// [`build_parametric_map`] of the frames' values one after the other, `total` of them: `value(i)` is one.
pub fn build_parametric_map_of_values(
    spec: &Json,
    sources: &[Item],
    env: &ObjectBuildEnv,
    total: usize,
    value: impl Fn(usize) -> f64,
) -> Result<DefaultDicomObject, ParametricMapError> {
    let length = values_per_frame(spec, total)?;
    build_parametric_map(spec, sources, env, |at| {
        Ok((at * length..(at + 1) * length).map(&value).collect())
    })
}

/// How many values each frame has in `total` values of all frames that the description has.
pub fn values_per_frame(spec: &Json, total: usize) -> Result<usize, ParametricMapError> {
    let planes = spec.pointer("/frames/plane").and_then(Json::as_array);
    let count = planes.map_or(0, Vec::len);
    // Without frames, building it says what is missing.
    if count > 0 && !total.is_multiple_of(count) {
        return Err(ParametricMapError::Invalid(format!(
            "the data has {total} values, which {count} frames can't share evenly"
        )));
    }
    Ok(total / count.max(1))
}
