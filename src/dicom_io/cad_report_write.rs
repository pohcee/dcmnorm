//! Writing a Mammography CAD SR: [`build_cad_report`] makes the object that [`super::read_cad_report`] would
//! describe with the same words. "CAD reports" in `docs/cli.md` lists them.
//!
//! The tree is that of PS3.16 TID 4000. An individual impression is written for each finding. The image library
//! has every image, and every frame that a finding is on; marks refer to it by its place in the tree.

use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;
use serde_json::Value as Json;

use super::cad_report::{
    dcm, Words, INTENTS, MAMMOGRAPHY_CAD_SR_SOP_CLASS_UID, RELATIONS, SCOPES, STATUSES,
};
use super::derived_object::{
    put_ul, reference_item, references_of, ImageReference, NewObject, ObjectBuildEnv, ObjectKind,
    PointObjectError, Spec, SpecResult,
};
use super::spatial_registration::{
    code_item, floats_of, items_of, put_sequence, put_str, text_of, Item,
};

const DCM: &str = "DCM";
const UCUM: &str = "UCUM";
const HAS_PROPERTIES: &str = "HAS PROPERTIES";
const CONTAINS: &str = "CONTAINS";
const INFERRED_FROM: &str = "INFERRED FROM";
const SELECTED_FROM: &str = "SELECTED FROM";
const CONCEPT_MOD: &str = "HAS CONCEPT MOD";
const ACQUISITION: &str = "HAS ACQ CONTEXT";
const OBSERVATION: &str = "HAS OBS CONTEXT";

/// Findings that the template has rules of their own for: by their code, and by the one that older
/// objects have (SRT).
const BREAST_COMPOSITION: [&str; 2] = ["129715009", "F-01710"];
const CLUSTER: [&str; 2] = ["129769006", "F-01775"];
const INDIVIDUAL_CALCIFICATION: [&str; 2] = ["129770007", "F-01776"];
const NIPPLE: [&str; 2] = ["24142002", "T-04100"];
const SELECTED_REGION: &str = "111099";
const BREAST_GEOMETRY: &str = "111100";
const IMAGE_QUALITY: &str = "111101";
const NON_LESION: &str = "111102";
const BREAST_OUTLINE: &str = "111007";
/// Properties that change what they are a property of.
const MODIFIERS: [&str; 3] = ["272741003", "G-C171", "121401"];
const CALCULATION_DESCRIPTION: &str = "112034";
/// A change over time has to name the two values that it is between, which a description can't.
const DIFFERENCE: &str = "111049";

// ---------------------------------------------------------------------------------------------
// Content items
// ---------------------------------------------------------------------------------------------

fn named(code: &str, meaning: &str) -> Item {
    code_item(code, DCM, meaning)
}

fn content(relation: &str, value_type: &str, name: Option<Item>) -> Item {
    let mut item = Item::new_empty();
    if !relation.is_empty() {
        put_str(&mut item, tags::RELATIONSHIP_TYPE, VR::CS, relation);
    }
    put_str(&mut item, tags::VALUE_TYPE, VR::CS, value_type);
    if let Some(name) = name {
        put_sequence(&mut item, tags::CONCEPT_NAME_CODE_SEQUENCE, vec![name]);
    }
    item
}

fn with(mut item: Item, children: Vec<Item>) -> Item {
    if !children.is_empty() {
        put_sequence(&mut item, tags::CONTENT_SEQUENCE, children);
    }
    item
}

fn container(relation: &str, name: Item, children: Vec<Item>) -> Item {
    let mut item = content(relation, "CONTAINER", Some(name));
    put_str(&mut item, tags::CONTINUITY_OF_CONTENT, VR::CS, "SEPARATE");
    with(item, children)
}

fn coded(relation: &str, name: Item, value: Item) -> Item {
    let mut item = content(relation, "CODE", Some(name));
    put_sequence(&mut item, tags::CONCEPT_CODE_SEQUENCE, vec![value]);
    item
}

fn written(relation: &str, name: Item, text: &str) -> Item {
    let mut item = content(relation, "TEXT", Some(name));
    put_str(&mut item, tags::TEXT_VALUE, VR::UT, text);
    item
}

fn dated(relation: &str, name: Item, date: &str) -> Item {
    let mut item = content(relation, "DATE", Some(name));
    put_str(&mut item, tags::DATE, VR::DA, date);
    item
}

fn measured(relation: &str, name: Item, value: f64, unit: Item) -> Item {
    let mut item = content(relation, "NUM", Some(name));
    let mut measured = Item::new_empty();
    put_sequence(
        &mut measured,
        tags::MEASUREMENT_UNITS_CODE_SEQUENCE,
        vec![unit],
    );
    measured.put(DataElement::new(
        tags::NUMERIC_VALUE,
        VR::DS,
        super::spatial_registration::ds_value(&[value]),
    ));
    put_sequence(&mut item, tags::MEASURED_VALUE_SEQUENCE, vec![measured]);
    item
}

/// An item that stands for the image library's entry `entry`. The template writes such a relation with "R-" before it,
/// which isn't part of the value.
fn library_entry(relation: &str, entry: usize) -> Item {
    let mut item = Item::new_empty();
    put_str(&mut item, tags::RELATIONSHIP_TYPE, VR::CS, relation);
    // The library is the second item of the report.
    put_ul(
        &mut item,
        tags::REFERENCED_CONTENT_ITEM_IDENTIFIER,
        vec![1, 2, entry as u32 + 1],
    );
    item
}

fn percent() -> Item {
    code_item("%", UCUM, "%")
}

/// The code of the word that `spec` has as `key`.
fn word(spec: &Spec, key: &str, words: Words) -> SpecResult<Option<Item>> {
    let Some(given) = spec.text(key)? else {
        return Ok(None);
    };
    let found = words.iter().find(|(word, _, _)| *word == given);
    let (_, code, meaning) = found.ok_or_else(|| {
        let all: Vec<_> = words.iter().map(|(word, _, _)| *word).collect();
        format!("{} must be one of {}", spec.name(key), all.join(", "))
    })?;
    Ok(Some(named(code, meaning)))
}

fn status(word: &str) -> Item {
    let (_, code, meaning) = STATUSES
        .iter()
        .find(|(known, _, _)| *known == word)
        .expect("a status of the list");
    named(code, meaning)
}

fn code_value(code: &Item) -> String {
    text_of(code, tags::CODE_VALUE)
        .or_else(|| text_of(code, tags::LONG_CODE_VALUE))
        .unwrap_or_default()
}

/// A day as DICOM writes it, YYYYMMDD.
fn day<'a>(spec: &Spec<'a>, key: &str) -> SpecResult<Option<&'a str>> {
    let Some(text) = spec.text(key)? else {
        return Ok(None);
    };
    let is_day = text.len() == 8
        && text.bytes().all(|b| b.is_ascii_digit())
        && ("01"..="12").contains(&&text[4..6])
        && ("01"..="31").contains(&&text[6..]);
    if !is_day {
        return Err(format!("{} must be a date, YYYYMMDD", spec.name(key)));
    }
    Ok(Some(text))
}

/// Several lines of text.
fn long_text<'a>(spec: &Spec<'a>, key: &str) -> SpecResult<Option<&'a str>> {
    let text = spec.text(key)?;
    let odd = |c: char| c.is_control() && !matches!(c, '\n' | '\r' | '\t');
    if text.is_some_and(|text| text.contains(odd)) {
        return Err(format!("{} has a control character", spec.name(key)));
    }
    Ok(text)
}

/// A number from 0 to 100.
fn share(spec: &Spec, key: &str) -> SpecResult<Option<f64>> {
    let number = spec.number(key)?;
    if number.is_some_and(|n| !(0.0..=100.0).contains(&n)) {
        return Err(format!("{} must be from 0 to 100", spec.name(key)));
    }
    Ok(number)
}

// ---------------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------------

/// An image, with its header when it is at hand.
struct Image<'a> {
    reference: ImageReference,
    source: Option<&'a Item>,
    /// `HAS ACQ CONTEXT`: what the library says of it.
    facts: Vec<Item>,
}

fn copied_code(item: Option<&Item>) -> Option<Item> {
    let item = item?;
    let value = code_value(item);
    let scheme = text_of(item, tags::CODING_SCHEME_DESIGNATOR)?;
    let meaning = text_of(item, tags::CODE_MEANING)?;
    if value.is_empty() {
        return None;
    }
    let mut code = code_item(&value, &scheme, &meaning);
    if value.chars().count() > 16 {
        code.remove_element(tags::CODE_VALUE);
        put_str(&mut code, tags::LONG_CODE_VALUE, VR::UC, &value);
    }
    Some(code)
}

fn side(letter: &str) -> Option<Item> {
    let (value, meaning) = match letter {
        "L" => ("80248007", "Left breast"),
        "R" => ("73056007", "Right breast"),
        "B" => ("63762007", "Both breasts"),
        _ => return None,
    };
    Some(code_item(value, "SCT", meaning))
}

/// What the library says of an image: from its header, else from the description.
fn facts_of(spec: Option<&Spec>, source: Option<&Item>) -> SpecResult<Vec<Item>> {
    let mut facts = Vec::new();
    let own = |tag| source.and_then(|source| text_of(source, tag));
    let given_code = |key: &str| match spec {
        Some(spec) => spec.code(key),
        None => Ok(None),
    };
    let laterality = own(tags::IMAGE_LATERALITY).and_then(|letter| side(&letter));
    if let Some(side) = laterality.or(given_code("laterality")?) {
        let name = named(dcm::IMAGE_LATERALITY, "Image Laterality");
        facts.push(coded(ACQUISITION, name, side));
    }

    let view = source.and_then(|source| items_of(source, tags::VIEW_CODE_SEQUENCE).first());
    let mut modifiers = Vec::new();
    let view = match copied_code(view) {
        Some(code) => {
            let own = view.map_or(&[][..], |view| {
                items_of(view, tags::VIEW_MODIFIER_CODE_SEQUENCE)
            });
            modifiers.extend(own.iter().filter_map(|item| copied_code(Some(item))));
            Some(code)
        }
        None => {
            let all = spec
                .and_then(|spec| spec.get("viewModifiers"))
                .and_then(Json::as_array);
            for one in all.into_iter().flatten() {
                let holder = serde_json::json!({ "viewModifiers": one });
                modifiers.extend(Spec::new(&holder)?.code("viewModifiers")?);
            }
            given_code("view")?
        }
    };
    if let Some(view) = view {
        let name = || named(dcm::IMAGE_VIEW_MODIFIER, "Image View Modifier");
        let modifiers = modifiers
            .into_iter()
            .map(|code| coded(CONCEPT_MOD, name(), code));
        let item = coded(ACQUISITION, named(dcm::IMAGE_VIEW, "Image View"), view);
        facts.push(with(item, modifiers.collect()));
    }

    let orientation = own(tags::PATIENT_ORIENTATION).and_then(|text| {
        let (row, column) = text.split_once('\\')?;
        Some([row.trim().to_owned(), column.trim().to_owned()])
    });
    let orientation = orientation.or_else(|| {
        let list = spec?.get("patientOrientation")?.as_array()?;
        let [row, column] = list.as_slice() else {
            return None;
        };
        Some([row.as_str()?.to_owned(), column.as_str()?.to_owned()])
    });
    if let Some([row, column]) = orientation.filter(|both| both.iter().all(|t| !t.is_empty())) {
        for (code, meaning, text) in [
            (dcm::ORIENTATION_ROW, "Patient Orientation Row", row),
            (
                dcm::ORIENTATION_COLUMN,
                "Patient Orientation Column",
                column,
            ),
        ] {
            facts.push(written(ACQUISITION, named(code, meaning), &text));
        }
    }

    for (key, code, meaning, from, is_date) in [
        (
            "studyDate",
            dcm::STUDY_DATE,
            "Study Date",
            tags::STUDY_DATE,
            true,
        ),
        (
            "studyTime",
            dcm::STUDY_TIME,
            "Study Time",
            tags::STUDY_TIME,
            false,
        ),
        (
            "contentDate",
            dcm::CONTENT_DATE,
            "Content Date",
            tags::CONTENT_DATE,
            true,
        ),
        (
            "contentTime",
            dcm::CONTENT_TIME,
            "Content Time",
            tags::CONTENT_TIME,
            false,
        ),
    ] {
        let given = match spec {
            Some(spec) => spec.line(key, 16)?.map(str::to_owned),
            None => None,
        };
        let Some(text) = own(from).or(given) else {
            continue;
        };
        let (value_type, tag, vr) = if is_date {
            ("DATE", tags::DATE, VR::DA)
        } else {
            ("TIME", tags::TIME, VR::TM)
        };
        let mut item = content(ACQUISITION, value_type, Some(named(code, meaning)));
        put_str(&mut item, tag, vr, &text);
        facts.push(item);
    }

    let spacing = source.and_then(|source| {
        floats_of(source, tags::IMAGER_PIXEL_SPACING)
            .or_else(|| floats_of(source, tags::PIXEL_SPACING))
            .and_then(|both| <[f64; 2]>::try_from(both).ok())
    });
    let given = match spec {
        Some(spec) => spec.numbers::<2>("pixelSpacing")?,
        None => None,
    };
    if let Some([down, across]) = spacing
        .or(given)
        .filter(|both| both.iter().all(|&n| n.is_finite() && n > 0.0))
    {
        let mm = || code_item("mm", UCUM, "mm");
        for (code, meaning, value) in [
            (dcm::HORIZONTAL_SPACING, "Horizontal Pixel Spacing", across),
            (dcm::VERTICAL_SPACING, "Vertical Pixel Spacing", down),
        ] {
            facts.push(measured(ACQUISITION, named(code, meaning), value, mm()));
        }
    }
    Ok(facts)
}

struct Writer<'a> {
    images: Vec<Image<'a>>,
    /// The entries of the image library: an image, and one of its frames.
    library: Vec<(usize, Option<u32>)>,
    algorithm: Option<Spec<'a>>,
    /// The detections by the code of their finding, with their maximum operating point.
    operating_points: Vec<(String, u32)>,
}

impl<'a> Writer<'a> {
    /// The library's entry of a frame of an image.
    fn entry(&mut self, image: usize, frame: Option<u32>) -> usize {
        let wanted = (image, frame);
        let found = self.library.iter().position(|entry| *entry == wanted);
        found.unwrap_or_else(|| {
            self.library.push(wanted);
            self.library.len() - 1
        })
    }

    /// The member `key`, a number of an image.
    fn image_at(&self, spec: &Spec, key: &str) -> SpecResult<Option<usize>> {
        let Some(at) = spec.whole(key, u32::MAX)? else {
            return Ok(None);
        };
        let at = at as usize;
        if at >= self.images.len() {
            return Err(format!("{} is {at}, which is no image", spec.name(key)));
        }
        Ok(Some(at))
    }

    fn library_items(&self) -> Vec<Item> {
        let entries = self.library.iter().map(|&(at, frame)| {
            let image = &self.images[at];
            let mut reference = reference_item(
                &image.reference.sop_class_uid,
                &image.reference.sop_instance_uid,
            );
            if let Some(frame) = frame {
                let number = (u64::from(frame) + 1).to_string();
                put_str(
                    &mut reference,
                    tags::REFERENCED_FRAME_NUMBER,
                    VR::IS,
                    &number,
                );
            }
            let mut item = content(CONTAINS, "IMAGE", None);
            put_sequence(&mut item, tags::REFERENCED_SOP_SEQUENCE, vec![reference]);
            with(item, image.facts.clone())
        });
        entries.collect()
    }

    /// The algorithm that `spec` names, else that of the whole description.
    fn algorithm(&self, spec: &Spec) -> SpecResult<Vec<Item>> {
        let own = spec.part("algorithm")?;
        let algorithm = own
            .as_ref()
            .or(self.algorithm.as_ref())
            .ok_or_else(|| spec.missing("algorithm"))?;
        let required = |key: &str| {
            algorithm
                .line(key, 1024)?
                .ok_or_else(|| algorithm.missing(key))
        };
        let text = |code, meaning, text: &str| written(HAS_PROPERTIES, named(code, meaning), text);
        let mut items = vec![
            text(dcm::ALGORITHM_NAME, "Algorithm Name", required("name")?),
            text(
                dcm::ALGORITHM_VERSION,
                "Algorithm Version",
                required("version")?,
            ),
        ];
        if let Some(maker) = algorithm.line("manufacturer", 1024)? {
            let meaning = "Algorithm Manufacturer";
            items.push(text(dcm::ALGORITHM_MANUFACTURER, meaning, maker));
        }
        if let Some(list) = algorithm.get("parameters") {
            let wrong = || format!("{} must be a list of texts", algorithm.name("parameters"));
            for one in list.as_array().ok_or_else(wrong)? {
                let parameter = one.as_str().map(str::trim).ok_or_else(wrong)?;
                if parameter.is_empty() || parameter.contains(char::is_control) {
                    return Err(wrong());
                }
                items.push(text(
                    dcm::ALGORITHM_PARAMETERS,
                    "Algorithm Parameters",
                    parameter,
                ));
            }
        }
        Ok(items)
    }

    /// The member `properties`, each an item with `relation` to what it is of.
    fn properties(&self, spec: &Spec, relation: &str) -> SpecResult<Vec<Item>> {
        let mut items = Vec::new();
        for property in spec.parts("properties")? {
            let name = property
                .code("name")?
                .ok_or_else(|| property.missing("name"))?;
            let code = code_value(&name);
            if code == DIFFERENCE {
                return Err(format!(
                    "{} is a change between two values, which can't be written",
                    property.name("name")
                ));
            }
            let relation = if MODIFIERS.contains(&code.as_str()) {
                CONCEPT_MOD
            } else if code == CALCULATION_DESCRIPTION {
                INFERRED_FROM
            } else {
                relation
            };
            let value = (
                property.code("code")?,
                property.number("number")?,
                long_text(&property, "text")?,
                day(&property, "date")?,
            );
            let item = match value {
                (Some(value), None, None, None) => coded(relation, name, value),
                (None, Some(number), None, None) => {
                    let unit = property
                        .code("unit")?
                        .ok_or_else(|| property.missing("unit"))?;
                    measured(relation, name, number, unit)
                }
                (None, None, Some(text), None) => written(relation, name, text),
                (None, None, None, Some(date)) => dated(relation, name, date),
                _ => {
                    return Err(format!(
                        "{} must have one of code, number, text and date",
                        property.name("")
                    ))
                }
            };
            items.push(with(item, self.properties(&property, HAS_PROPERTIES)?));
        }
        Ok(items)
    }

    fn impression(&self, spec: &Spec, relation: &str) -> SpecResult<Vec<Item>> {
        let Some(impression) = spec.part("impression")? else {
            return Ok(Vec::new());
        };
        let mut items = self.properties(&impression, relation)?;
        if items.is_empty() {
            return Err(impression.missing("properties"));
        }
        for mut item in self.algorithm(&impression)? {
            put_str(&mut item, tags::RELATIONSHIP_TYPE, VR::CS, relation);
            items.push(item);
        }
        Ok(items)
    }

    /// The points of a mark, which have to be on the image.
    fn points(&self, spec: &Spec, image: usize, key: &str) -> SpecResult<Vec<f64>> {
        let wrong = || format!("{} must be a list of points, [column, row]", spec.name(key));
        let list = spec.get(key).and_then(Json::as_array).ok_or_else(wrong)?;
        let mut numbers = Vec::with_capacity(2 * list.len());
        for point in list {
            let [x, y] = point.as_array().ok_or_else(wrong)?.as_slice() else {
                return Err(wrong());
            };
            for number in [x, y] {
                numbers.push(number.as_f64().ok_or_else(wrong)?);
            }
        }
        if numbers.is_empty() {
            return Err(wrong());
        }
        self.check_place(&numbers, image, &spec.name(key))?;
        Ok(numbers)
    }

    fn check_place(&self, numbers: &[f64], image: usize, name: &str) -> SpecResult<()> {
        // The report has them in single precision.
        if numbers.iter().any(|&n| !(n as f32).is_finite()) {
            return Err(format!("{name} has a number that is too large"));
        }
        let source = self.images[image].source;
        let size = |tag| -> Option<f64> { text_of(source?, tag)?.parse().ok() };
        let (columns, rows) = (size(tags::COLUMNS), size(tags::ROWS));
        for xy in numbers.chunks(2) {
            let out = |n: f64, size: Option<f64>| n < 0.0 || size.is_some_and(|size| n > size);
            if out(xy[0], columns) || out(xy[1], rows) {
                return Err(format!(
                    "{name} has the point {}, {}, which isn't on image {image}",
                    xy[0], xy[1]
                ));
            }
        }
        Ok(())
    }

    fn mark(&mut self, name: Item, kind: &str, numbers: &[f64], place: usize) -> Item {
        let mut item = content(HAS_PROPERTIES, "SCOORD", Some(name));
        let numbers: Vec<f32> = numbers.iter().map(|&n| n as f32).collect();
        item.put(DataElement::new(
            tags::GRAPHIC_DATA,
            VR::FL,
            PrimitiveValue::F32(numbers.into()),
        ));
        put_str(&mut item, tags::GRAPHIC_TYPE, VR::CS, kind);
        with(item, vec![library_entry(SELECTED_FROM, place)])
    }

    /// An outline or another shape: its type and its points.
    fn shape(&self, spec: &Spec, image: usize) -> SpecResult<(&'static str, Vec<f64>)> {
        const TYPES: [(&str, usize, usize); 5] = [
            ("POINT", 1, 1),
            ("MULTIPOINT", 1, usize::MAX),
            ("POLYLINE", 2, usize::MAX),
            ("CIRCLE", 2, 2),
            ("ELLIPSE", 4, 4),
        ];
        let kind = spec.text("type")?.unwrap_or("POLYLINE");
        let found = TYPES.iter().find(|(name, _, _)| *name == kind);
        let &(kind, least, most) = found.ok_or_else(|| {
            format!(
                "{} must be POINT, MULTIPOINT, POLYLINE, CIRCLE or ELLIPSE",
                spec.name("type")
            )
        })?;
        let numbers = self.points(spec, image, "points")?;
        if !(least..=most).contains(&(numbers.len() / 2)) {
            return Err(format!(
                "{} are {}, which a {kind} can't have",
                spec.name("points"),
                numbers.len() / 2
            ));
        }
        Ok((kind, numbers))
    }

    /// Where the finding is.
    fn marks(&mut self, spec: &Spec, code: &str, composite: bool) -> SpecResult<Vec<Item>> {
        let without_place = composite || BREAST_COMPOSITION.contains(&code);
        let center = spec.numbers::<2>("center")?;
        let outline = spec.part("outline")?;
        let shapes = spec.parts("shapes")?;
        let Some(image) = self.image_at(spec, "image")? else {
            if !without_place || center.is_some() || outline.is_some() || !shapes.is_empty() {
                return Err(spec.missing("image"));
            }
            return Ok(Vec::new());
        };
        let frame = spec.whole("frame", i32::MAX as u32 - 1)?;
        if let Some(frame) = frame {
            let frames = |source| text_of(source, tags::NUMBER_OF_FRAMES)?.parse::<u32>().ok();
            let known = self.images[image].source.map(|s| frames(s).unwrap_or(1));
            if known.is_some_and(|count| frame >= count) {
                return Err(format!(
                    "{} is {frame}, which image {image} doesn't have",
                    spec.name("frame")
                ));
            }
        }
        let place = self.entry(image, frame);
        let mut items = Vec::new();
        if let Some(center) = center {
            self.check_place(&center, image, &spec.name("center"))?;
            let name = named(dcm::CENTER, "Center");
            items.push(self.mark(name, "POINT", &center, place));
        } else if outline.is_some() {
            return Err(spec.missing("center"));
        }
        if let Some(outline) = outline {
            let (kind, numbers) = self.shape(&outline, image)?;
            items.push(self.mark(named(dcm::OUTLINE, "Outline"), kind, &numbers, place));
        }
        let mut has_breast_outline = false;
        for shape in shapes {
            let name = shape.code("name")?.ok_or_else(|| shape.missing("name"))?;
            has_breast_outline |= code_value(&name) == BREAST_OUTLINE;
            let (kind, numbers) = self.shape(&shape, image)?;
            items.push(self.mark(name, kind, &numbers, place));
        }
        if code == BREAST_GEOMETRY && !has_breast_outline {
            return Err(format!(
                "{} has to have a shape named {BREAST_OUTLINE} DCM: a breast geometry is the outline of the breast",
                spec.name("shapes")
            ));
        }
        if code == IMAGE_QUALITY && items.is_empty() {
            items.push(library_entry(INFERRED_FROM, place));
        }
        if without_place && items.is_empty() {
            return Err(format!(
                "{} is there without a center or a shape: a report can't say alone which image such a finding is of",
                spec.name("image")
            ));
        }
        let needs_center = !without_place && code != BREAST_GEOMETRY && code != IMAGE_QUALITY;
        if needs_center && center.is_none() {
            return Err(spec.missing("center"));
        }
        Ok(items)
    }

    fn intent(&self, spec: &Spec, code: &str) -> SpecResult<Item> {
        let intent =
            word(spec, "intent", INTENTS)?.unwrap_or_else(|| named(INTENTS[0].1, INTENTS[0].2));
        let optional = code_value(&intent) == INTENTS[1].1;
        let item = coded(
            CONCEPT_MOD,
            named(dcm::RENDERING_INTENT, "Rendering Intent"),
            intent,
        );
        let Some(point) = spec.whole("operatingPoint", u32::MAX)? else {
            return Ok(item);
        };
        let name = spec.name("operatingPoint");
        if !optional {
            return Err(format!("{name} is only for the intent optional"));
        }
        let own = self.operating_points.iter().filter(|(of, _)| of == code);
        let most = own.map(|(_, most)| *most).max().ok_or_else(|| {
            format!("{name}: no detection of this finding has a maximumOperatingPoint")
        })?;
        if point < 1 || point > most {
            return Err(format!("{name} must be from 1 to {most}"));
        }
        let unit = code_item(&format!("{{1:{most}}}"), UCUM, &format!("range: 1:{most}"));
        let point = measured(
            HAS_PROPERTIES,
            named(dcm::OPERATING_POINT, "CAD Operating Point"),
            f64::from(point),
            unit,
        );
        Ok(with(item, vec![point]))
    }

    fn finding(&mut self, spec: &Spec, relation: &str) -> SpecResult<Item> {
        let composite = match spec.text("kind")? {
            Some("composite") => true,
            Some("single") | None => false,
            Some(_) => return Err(format!("{} must be single or composite", spec.name("kind"))),
        };
        let value = spec
            .code("finding")?
            .ok_or_else(|| spec.missing("finding"))?;
        let code = code_value(&value);
        let code = code.as_str();
        let mut items = vec![self.intent(spec, code)?];

        if let Some(text) = spec.line("trackingId", 1024)? {
            let name = named(dcm::TRACKING_IDENTIFIER, "Tracking Identifier");
            items.push(written(OBSERVATION, name, text));
        }
        if let Some(uid) = spec.uid("trackingUid")? {
            let name = named(dcm::TRACKING_UID, "Tracking Unique Identifier");
            let mut item = content(OBSERVATION, "UIDREF", Some(name));
            put_str(&mut item, tags::UID, VR::UI, uid);
            items.push(item);
        }
        if composite {
            for (key, words, name, meaning) in [
                ("relation", RELATIONS, dcm::COMPOSITE_TYPE, "Composite type"),
                ("scope", SCOPES, dcm::SCOPE, "Scope of Feature"),
            ] {
                let value = word(spec, key, words)?.ok_or_else(|| spec.missing(key))?;
                items.push(coded(HAS_PROPERTIES, named(name, meaning), value));
            }
        } else {
            for key in ["relation", "scope"] {
                if spec.get(key).is_some() {
                    return Err(format!(
                        "{} is only for a composite finding",
                        spec.name(key)
                    ));
                }
            }
        }
        items.extend(self.algorithm(spec)?);
        let (certainty, meaning) = if composite {
            (dcm::CERTAINTY_OF_FEATURE, "Certainty of Feature")
        } else {
            (dcm::CERTAINTY_OF_FINDING, "Certainty of Finding")
        };
        if let Some(n) = share(spec, "certainty")? {
            let name = named(certainty, meaning);
            items.push(measured(HAS_PROPERTIES, name, n, percent()));
        }
        if let Some(n) = share(spec, "probabilityOfCancer")? {
            let no_lesion = [SELECTED_REGION, BREAST_GEOMETRY, IMAGE_QUALITY, NON_LESION]
                .contains(&code)
                || BREAST_COMPOSITION.contains(&code)
                || NIPPLE.contains(&code);
            if no_lesion {
                return Err(format!(
                    "{}: such a finding has none",
                    spec.name("probabilityOfCancer")
                ));
            }
            let name = named(dcm::PROBABILITY_OF_CANCER, "Probability of cancer");
            items.push(measured(HAS_PROPERTIES, name, n, percent()));
        }
        items.extend(self.marks(spec, code, composite)?);
        let properties = self.properties(spec, HAS_PROPERTIES)?;
        let must_say = [SELECTED_REGION, IMAGE_QUALITY, NON_LESION].contains(&code)
            || BREAST_COMPOSITION.contains(&code);
        if !composite && must_say && properties.is_empty() {
            return Err(format!(
                "{}: a finding of this code has to say what it is",
                spec.missing("properties")
            ));
        }
        items.extend(properties);

        let parts = spec.parts("parts")?;
        if composite && parts.len() < 2 {
            return Err(format!(
                "{} must be two or more: a composite finding is made of others",
                spec.name("parts")
            ));
        }
        if !composite && !parts.is_empty() && !CLUSTER.contains(&code) {
            return Err(format!(
                "{} is only for a composite finding or a calcification cluster",
                spec.name("parts")
            ));
        }
        for part in &parts {
            if !composite {
                let own = part.code("finding")?.map(|code| code_value(&code));
                let is_single = part.text("kind")? != Some("composite");
                if !is_single
                    || !own.is_some_and(|own| INDIVIDUAL_CALCIFICATION.contains(&own.as_str()))
                {
                    return Err(format!(
                        "{} must be an individual calcification: it is in a cluster",
                        part.name("finding")
                    ));
                }
            }
            items.push(self.finding(part, INFERRED_FROM)?);
        }
        let (name, meaning) = if composite {
            (dcm::COMPOSITE_FEATURE, "Composite Feature")
        } else {
            (dcm::SINGLE_IMAGE_FINDING, "Single Image Finding")
        };
        Ok(with(coded(relation, named(name, meaning), value), items))
    }

    /// The items of the detections or of the analyses, those that succeeded and those that failed.
    /// Notes the images in `seen`.
    fn performed(
        &mut self,
        all: &[Spec],
        kind: &Performed,
        seen: &mut [bool],
    ) -> SpecResult<[Vec<Item>; 2]> {
        let mut items = [Vec::new(), Vec::new()];
        for one in all {
            let value = one.code(kind.key)?.ok_or_else(|| one.missing(kind.key))?;
            let mut below = self.algorithm(one)?;
            let images: Vec<usize> = match one.indices("images")? {
                None => (0..self.images.len()).collect(),
                Some(list) => list
                    .into_iter()
                    .map(|at| {
                        usize::try_from(at)
                            .ok()
                            .filter(|&at| at < self.images.len())
                            .ok_or_else(|| {
                                format!("{} has {at}, which is no image", one.name("images"))
                            })
                    })
                    .collect::<SpecResult<_>>()?,
            };
            if images.is_empty() {
                return Err(format!("{} is empty", one.name("images")));
            }
            for at in images {
                seen[at] = true;
                let entry = self.entry(at, None);
                below.push(library_entry(HAS_PROPERTIES, entry));
            }
            let most = one.whole("maximumOperatingPoint", i32::MAX as u32)?;
            let best = one.whole("recommendedOperatingPoint", i32::MAX as u32)?;
            if let Some(most) = most {
                let unit = code_item("[arb'U]", UCUM, "arbitrary unit");
                let name = named(dcm::MAXIMUM_OPERATING_POINT, "Maximum CAD Operating Point");
                below.push(measured(HAS_PROPERTIES, name, f64::from(most), unit));
                self.operating_points.push((code_value(&value), most));
            }
            if let Some(best) = best {
                let name = one.name("recommendedOperatingPoint");
                let most = most
                    .filter(|&most| best <= most)
                    .ok_or_else(|| format!("{name} must be from 0 to maximumOperatingPoint"))?;
                let unit = code_item(&format!("{{0:{most}}}"), UCUM, &format!("range: 0:{most}"));
                let name = named(
                    dcm::RECOMMENDED_OPERATING_POINT,
                    "Recommended CAD Operating Point",
                );
                below.push(measured(HAS_PROPERTIES, name, f64::from(best), unit));
            }
            let succeeded = match one.get("succeeded") {
                None => true,
                Some(value) => value
                    .as_bool()
                    .ok_or_else(|| format!("{} must be true or false", one.name("succeeded")))?,
            };
            let item = coded(CONTAINS, named(kind.performed.0, kind.performed.1), value);
            items[usize::from(!succeeded)].push(with(item, below));
        }
        Ok(items)
    }
}

struct Performed {
    /// The member that says what was looked for.
    key: &'static str,
    performed: (&'static str, &'static str),
    summary: (&'static str, &'static str),
    succeeded: (&'static str, &'static str),
    failed: (&'static str, &'static str),
}

const DETECTIONS: Performed = Performed {
    key: "finding",
    performed: (dcm::DETECTION_PERFORMED, "Detection Performed"),
    summary: (dcm::SUMMARY_OF_DETECTIONS, "Summary of Detections"),
    succeeded: (dcm::SUCCESSFUL_DETECTIONS, "Successful Detections"),
    failed: (dcm::FAILED_DETECTIONS, "Failed Detections"),
};
const ANALYSES: Performed = Performed {
    key: "analysis",
    performed: (dcm::ANALYSIS_PERFORMED, "Analysis Performed"),
    summary: (dcm::SUMMARY_OF_ANALYSES, "Summary of Analyses"),
    succeeded: (dcm::SUCCESSFUL_ANALYSES, "Successful Analyses"),
    failed: (dcm::FAILED_ANALYSES, "Failed Analyses"),
};

impl Performed {
    fn summary(&self, [succeeded, failed]: [Vec<Item>; 2]) -> Item {
        let word = match (succeeded.is_empty(), failed.is_empty()) {
            (true, true) => "not-attempted",
            (false, true) => "succeeded",
            (true, false) => "failed",
            (false, false) => "partially-succeeded",
        };
        let mut parts = Vec::new();
        for ((code, meaning), items) in [(self.succeeded, succeeded), (self.failed, failed)] {
            if !items.is_empty() {
                parts.push(container(INFERRED_FROM, named(code, meaning), items));
            }
        }
        let (code, meaning) = self.summary;
        with(coded(CONTAINS, named(code, meaning), status(word)), parts)
    }
}

/// Current Requested Procedure Evidence Sequence: every image, by study and series.
fn evidence(images: &[Image], own_study: &str) -> SpecResult<Vec<Item>> {
    type Series = Vec<(String, Vec<Item>)>;
    let mut studies: Vec<(String, Series)> = Vec::new();
    for (at, image) in images.iter().enumerate() {
        let of = &image.reference;
        let series = of.series_instance_uid.clone().ok_or_else(|| {
            format!("references[{at}].seriesInstanceUid is missing, and the image isn't there")
        })?;
        let study = of
            .study_instance_uid
            .clone()
            .unwrap_or_else(|| own_study.to_owned());
        let place = studies.iter().position(|(uid, _)| *uid == study);
        let place = place.unwrap_or_else(|| {
            studies.push((study, Vec::new()));
            studies.len() - 1
        });
        let all = &mut studies[place].1;
        let item = reference_item(&of.sop_class_uid, &of.sop_instance_uid);
        match all.iter_mut().find(|(uid, _)| *uid == series) {
            Some((_, instances)) => instances.push(item),
            None => all.push((series, vec![item])),
        }
    }
    let items = studies.into_iter().map(|(study, all)| {
        let series = all.into_iter().map(|(uid, instances)| {
            let mut item = Item::new_empty();
            put_str(&mut item, tags::SERIES_INSTANCE_UID, VR::UI, &uid);
            put_sequence(&mut item, tags::REFERENCED_SOP_SEQUENCE, instances);
            item
        });
        let mut item = Item::new_empty();
        put_str(&mut item, tags::STUDY_INSTANCE_UID, VR::UI, &study);
        put_sequence(
            &mut item,
            tags::REFERENCED_SERIES_SEQUENCE,
            series.collect(),
        );
        item
    });
    Ok(items.collect())
}

fn images_of<'a>(spec: &Spec, sources: &'a [Item]) -> SpecResult<Vec<Image<'a>>> {
    let given = spec.parts("references")?;
    let mut images = Vec::new();
    for (at, reference) in references_of(spec, sources)?.into_iter().enumerate() {
        let source = sources.iter().find(|source| {
            text_of(source, tags::SOP_INSTANCE_UID).as_ref() == Some(&reference.sop_instance_uid)
        });
        if images
            .iter()
            .any(|image: &Image| image.reference.sop_instance_uid == reference.sop_instance_uid)
        {
            return Err(format!("image {at} is there twice"));
        }
        images.push(Image {
            facts: facts_of(given.get(at), source)?,
            reference,
            source,
        });
    }
    if images.is_empty() {
        return Err("there are no images: neither references nor a source image".to_owned());
    }
    Ok(images)
}

/// The description of another report has its patient: that must not come over the one of the images.
fn check_patient(spec: &Spec, sources: &[Item]) -> SpecResult<()> {
    let Some(patient) = spec.part("patient")? else {
        return Ok(());
    };
    let Some(given) = patient.text("patientId")? else {
        return Ok(());
    };
    let own = sources
        .iter()
        .find_map(|source| text_of(source, tags::PATIENT_ID).filter(|own| own.trim() != given));
    own.map_or(Ok(()), |own| {
        Err(format!(
            "{} is {given}, but the images are of the patient {own}",
            patient.name("patientId")
        ))
    })
}

/// Makes a Mammography CAD SR of `spec` (docs/cli.md, "CAD reports"). `sources` are the headers of the images
/// that it is of: they give the patient, the study, and what the report says of each image.
pub fn build_cad_report(
    spec: &Json,
    sources: &[Item],
    env: &ObjectBuildEnv,
) -> Result<DefaultDicomObject, PointObjectError> {
    Ok(build(spec, sources, env)?)
}

fn build(json: &Json, sources: &[Item], env: &ObjectBuildEnv) -> SpecResult<DefaultDicomObject> {
    let spec = &Spec::new(json)?;
    check_patient(spec, sources)?;
    let images = images_of(spec, sources)?;
    let mut writer = Writer {
        library: (0..images.len()).map(|at| (at, None)).collect(),
        images,
        algorithm: spec.part("algorithm")?,
        operating_points: Vec::new(),
    };

    let mut seen = vec![false; writer.images.len()];
    let detections = writer.performed(&spec.parts("detections")?, &DETECTIONS, &mut seen)?;
    let analyses = writer.performed(&spec.parts("analyses")?, &ANALYSES, &mut seen)?;
    if detections.iter().chain(&analyses).all(Vec::is_empty) {
        return Err(
            "detections is missing: it says what was looked for and on which images, also where nothing was found"
                .to_owned(),
        );
    }
    if let Some(at) = seen.iter().position(|seen| !seen) {
        return Err(format!(
            "image {at} is in no detection and no analysis: say what it was used for, or leave it out"
        ));
    }

    let found = spec.parts("findings")?;
    let all_failed = detections[0].is_empty() && analyses[0].is_empty();
    let any_failed = !detections[1].is_empty() || !analyses[1].is_empty();
    let (summary, meaning) = match (found.is_empty(), all_failed, any_failed) {
        (true, true, _) => ("111245", "No algorithms succeeded; without findings"),
        (false, true, _) => {
            return Err("there are findings, but no detection and no analysis succeeded".to_owned())
        }
        (true, _, false) => ("111241", "All algorithms succeeded; without findings"),
        (false, _, false) => ("111242", "All algorithms succeeded; with findings"),
        (true, _, true) => ("111243", "Not all algorithms succeeded; without findings"),
        (false, _, true) => ("111244", "Not all algorithms succeeded; with findings"),
    };
    let mut below = writer.impression(spec, HAS_PROPERTIES)?;
    for finding in &found {
        let code = finding.code("finding")?.map(|code| code_value(&code));
        let mut intent = writer.intent(finding, &code.unwrap_or_default())?;
        intent.remove_element(tags::CONTENT_SEQUENCE); // the operating point is the finding's
        if let Some(own) = word(finding, "impressionIntent", INTENTS)? {
            put_sequence(&mut intent, tags::CONCEPT_CODE_SEQUENCE, vec![own]);
        }
        let mut items = vec![intent];
        items.extend(writer.impression(finding, CONTAINS)?);
        items.push(writer.finding(finding, CONTAINS)?);
        below.push(container(
            INFERRED_FROM,
            named(
                dcm::INDIVIDUAL_IMPRESSION,
                "Individual Impression/Recommendation",
            ),
            items,
        ));
    }
    let overall = with(
        coded(
            CONTAINS,
            named(dcm::SUMMARY, "CAD Processing and Findings Summary"),
            named(summary, meaning),
        ),
        below,
    );

    let mut new = NewObject::begin(
        spec,
        sources,
        env,
        &ObjectKind {
            sop_class_uid: MAMMOGRAPHY_CAD_SR_SOP_CLASS_UID,
            modality: "SR",
            series_number: 9917,
            series_description: "Mammography CAD",
        },
    )?;
    let evidence = evidence(&writer.images, &new.study_instance_uid)?;
    let to = &mut new.object;
    put_str(to, tags::CONTENT_DATE, VR::DA, &new.date);
    put_str(to, tags::CONTENT_TIME, VR::TM, &new.time);
    // SR Document Series and SR Document General. No person has checked it.
    put_sequence(
        to,
        tags::REFERENCED_PERFORMED_PROCEDURE_STEP_SEQUENCE,
        Vec::new(),
    );
    put_sequence(to, tags::PERFORMED_PROCEDURE_CODE_SEQUENCE, Vec::new());
    put_sequence(
        to,
        tags::CURRENT_REQUESTED_PROCEDURE_EVIDENCE_SEQUENCE,
        evidence,
    );
    put_str(to, tags::COMPLETION_FLAG, VR::CS, "COMPLETE");
    put_str(to, tags::VERIFICATION_FLAG, VR::CS, "UNVERIFIED");

    // SR Document Content.
    let language = coded(
        CONCEPT_MOD,
        named("121049", "Language of Content Item and Descendants"),
        code_item("en", "RFC5646", "English"),
    );
    let library = container(
        CONTAINS,
        named(dcm::IMAGE_LIBRARY, "Image Library"),
        writer.library_items(),
    );
    let root = container(
        "",
        named(dcm::REPORT, "Mammography CAD Report"),
        // The place of the library is in what refers to it: see library_entry.
        vec![
            language,
            library,
            overall,
            DETECTIONS.summary(detections),
            ANALYSES.summary(analyses),
        ],
    );
    let mut template = Item::new_empty();
    put_str(&mut template, tags::MAPPING_RESOURCE, VR::CS, "DCMR");
    put_str(&mut template, tags::TEMPLATE_IDENTIFIER, VR::CS, "4000");
    put_sequence(to, tags::CONTENT_TEMPLATE_SEQUENCE, vec![template]);
    for element in root.iter() {
        to.put(element.clone());
    }
    const OWN: [Tag; 10] = [
        tags::CONTENT_SEQUENCE,
        tags::CONTENT_TEMPLATE_SEQUENCE,
        tags::CONCEPT_NAME_CODE_SEQUENCE,
        tags::VALUE_TYPE,
        tags::CONTINUITY_OF_CONTENT,
        tags::COMPLETION_FLAG,
        tags::VERIFICATION_FLAG,
        tags::CURRENT_REQUESTED_PROCEDURE_EVIDENCE_SEQUENCE,
        tags::CONTENT_DATE,
        tags::CONTENT_TIME,
    ];
    new.finish(&OWN)
}
