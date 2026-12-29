//! Reading a Mammography CAD SR (1.2.840.10008.5.1.4.1.1.88.50, PS3.16 TID 4000): what an algorithm marked on
//! mammograms, and what it looked for. "CAD reports" in `docs/cli.md` says what the description has;
//! [`super::build_cad_report`] writes an object from the same words.

use dcmnorm_core::Tag;
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;
use serde_json::{json, Map, Value as Json};

use super::derived_object::{check_class, identity_json, PointObjectError, References};
use super::spatial_registration::{code_json, floats_of, items_of, text_of, Item};

pub const MAMMOGRAPHY_CAD_SR_SOP_CLASS_UID: &str = "1.2.840.10008.5.1.4.1.1.88.50";

/// Codes of the scheme DCM that name a content item, or are its value.
pub(super) mod dcm {
    pub const ALGORITHM_NAME: &str = "111001";
    pub const ALGORITHM_PARAMETERS: &str = "111002";
    pub const ALGORITHM_VERSION: &str = "111003";
    pub const ANALYSIS_PERFORMED: &str = "111004";
    pub const CENTER: &str = "111010";
    pub const CERTAINTY_OF_FEATURE: &str = "111011";
    pub const CERTAINTY_OF_FINDING: &str = "111012";
    pub const COMPOSITE_FEATURE: &str = "111015";
    pub const COMPOSITE_TYPE: &str = "111016";
    pub const SUMMARY: &str = "111017";
    pub const CONTENT_DATE: &str = "111018";
    pub const CONTENT_TIME: &str = "111019";
    pub const DETECTION_PERFORMED: &str = "111022";
    pub const FAILED_ANALYSES: &str = "111024";
    pub const FAILED_DETECTIONS: &str = "111025";
    pub const HORIZONTAL_SPACING: &str = "111026";
    pub const IMAGE_LATERALITY: &str = "111027";
    pub const IMAGE_LIBRARY: &str = "111028";
    pub const IMAGE_VIEW: &str = "111031";
    pub const IMAGE_VIEW_MODIFIER: &str = "111032";
    pub const INDIVIDUAL_IMPRESSION: &str = "111034";
    pub const REPORT: &str = "111036";
    pub const OUTLINE: &str = "111041";
    pub const ORIENTATION_COLUMN: &str = "111043";
    pub const ORIENTATION_ROW: &str = "111044";
    pub const PROBABILITY_OF_CANCER: &str = "111047";
    pub const RENDERING_INTENT: &str = "111056";
    pub const SCOPE: &str = "111057";
    pub const SINGLE_IMAGE_FINDING: &str = "111059";
    pub const STUDY_DATE: &str = "111060";
    pub const STUDY_TIME: &str = "111061";
    pub const SUCCESSFUL_ANALYSES: &str = "111062";
    pub const SUCCESSFUL_DETECTIONS: &str = "111063";
    pub const SUMMARY_OF_DETECTIONS: &str = "111064";
    pub const SUMMARY_OF_ANALYSES: &str = "111065";
    pub const VERTICAL_SPACING: &str = "111066";
    pub const OPERATING_POINT: &str = "111071";
    pub const MAXIMUM_OPERATING_POINT: &str = "111072";
    pub const RECOMMENDED_OPERATING_POINT: &str = "111092";
    pub const TRACKING_IDENTIFIER: &str = "112039";
    pub const TRACKING_UID: &str = "112040";
    pub const SERIES_UID: &str = "112002";
    pub const ALGORITHM_MANUFACTURER: &str = "122405";
}

/// What the description calls a value of a closed list of the standard: `(word, code, meaning)`.
pub(super) type Words = &'static [(&'static str, &'static str, &'static str)];

pub(super) const INTENTS: Words = &[
    (
        "required",
        "111150",
        "Presentation Required: Rendering device is expected to present",
    ),
    (
        "optional",
        "111151",
        "Presentation Optional: Rendering device may present",
    ),
    (
        "not-for-presentation",
        "111152",
        "Not for Presentation: Rendering device expected not to present",
    ),
];
pub(super) const RELATIONS: Words = &[
    (
        "temporal",
        "111153",
        "Target Content Items are related temporally",
    ),
    (
        "spatial",
        "111154",
        "Target Content Items are related spatially",
    ),
    (
        "contralateral",
        "111155",
        "Target Content Items are related contra-laterally",
    ),
];
pub(super) const SCOPES: Words = &[
    ("only-image", "111156", "Feature detected on the only image"),
    (
        "one-of-several",
        "111157",
        "Feature detected on only one of the images",
    ),
    (
        "several-images",
        "111158",
        "Feature detected on multiple images",
    ),
    (
        "several-modalities",
        "111159",
        "Feature detected on images from multiple modalities",
    ),
];
pub(super) const STATUSES: Words = &[
    ("succeeded", "111222", "Succeeded"),
    ("partially-succeeded", "111223", "Partially Succeeded"),
    ("failed", "111224", "Failed"),
    ("not-attempted", "111225", "Not Attempted"),
];

fn word_of(words: Words, code: Option<String>) -> Json {
    let code = code.unwrap_or_default();
    let found = words.iter().find(|(_, value, _)| *value == code);
    found.map_or(Json::Null, |(word, _, _)| json!(word))
}

/// The code value of what a content item is called.
///
/// Empty for one of another scheme than DCM: a vendor's code can have the same value and mean something else.
fn name_of(item: &Item) -> String {
    let scheme = items_of(item, tags::CONCEPT_NAME_CODE_SEQUENCE)
        .first()
        .and_then(|code| text_of(code, tags::CODING_SCHEME_DESIGNATOR));
    if scheme.is_some_and(|scheme| scheme != "DCM") {
        return String::new();
    }
    value_in(item, tags::CONCEPT_NAME_CODE_SEQUENCE).unwrap_or_default()
}

/// The code value that a CODE item has.
fn code_of(item: &Item) -> Option<String> {
    value_in(item, tags::CONCEPT_CODE_SEQUENCE)
}

fn value_in(item: &Item, sequence: Tag) -> Option<String> {
    let code = items_of(item, sequence).first()?;
    text_of(code, tags::CODE_VALUE).or_else(|| text_of(code, tags::LONG_CODE_VALUE))
}

fn children(item: &Item) -> &[Item] {
    items_of(item, tags::CONTENT_SEQUENCE)
}

fn child<'a>(item: &'a Item, name: &str) -> Option<&'a Item> {
    children(item).iter().find(|child| name_of(child) == name)
}

fn value_type(item: &Item) -> String {
    text_of(item, tags::VALUE_TYPE).unwrap_or_default()
}

fn number_of(item: &Item) -> Option<f64> {
    let measured = items_of(item, tags::MEASURED_VALUE_SEQUENCE).first()?;
    text_of(measured, tags::NUMERIC_VALUE)?
        .parse()
        .ok()
        .filter(|n: &f64| n.is_finite())
}

/// A number that is a whole one, such as an operating point.
fn whole_of(item: &Item) -> Option<u32> {
    let number = number_of(item).filter(|n| n.fract() == 0.0);
    number
        .filter(|&n| (0.0..=f64::from(u32::MAX)).contains(&n))
        .map(|n| n as u32)
}

fn unit_of(item: &Item) -> Option<&Item> {
    let measured = items_of(item, tags::MEASURED_VALUE_SEQUENCE).first()?;
    items_of(measured, tags::MEASUREMENT_UNITS_CODE_SEQUENCE).first()
}

/// Members that aren't null.
#[derive(Default)]
struct Members(Map<String, Json>);

impl Members {
    fn put(&mut self, key: &str, value: impl Into<Json>) {
        let value = value.into();
        if !value.is_null() {
            self.0.insert(key.to_owned(), value);
        }
    }

    /// Nothing for an empty list.
    fn put_list(&mut self, key: &str, list: Vec<Json>) {
        if !list.is_empty() {
            self.0.insert(key.to_owned(), list.into());
        }
    }
}

struct Reader<'a> {
    root: &'a Item,
    images: References,
    warnings: Vec<String>,
}

impl<'a> Reader<'a> {
    fn warn(&mut self, text: String) {
        if !self.warnings.contains(&text) {
            self.warnings.push(text);
        }
    }

    /// The item that `item` stands for, when it names one by its place in the tree.
    fn target<'b>(&self, item: &'b Item) -> Option<&'b Item>
    where
        'a: 'b,
    {
        let Some(path) = item.get(tags::REFERENCED_CONTENT_ITEM_IDENTIFIER) else {
            return Some(item);
        };
        let path = path.to_multi_int::<u32>().ok()?;
        let (first, rest) = path.split_first()?;
        if *first != 1 {
            return None;
        }
        rest.iter().try_fold(self.root, |at, number| {
            children(at).get(usize::try_from(*number).ok()?.checked_sub(1)?)
        })
    }

    /// The image that an IMAGE item is of, or stands for: its number, and its frame from 0.
    fn image(&mut self, item: &Item) -> Option<(usize, Option<u32>)> {
        let target = self.target(item)?;
        if value_type(target) != "IMAGE" {
            return None;
        }
        let reference = items_of(target, tags::REFERENCED_SOP_SEQUENCE).first()?;
        let frames = floats_of(reference, tags::REFERENCED_FRAME_NUMBER).unwrap_or_default();
        let at = self.images.add(reference, None)?;
        if frames.len() > 1 {
            self.warn("a mark is of several frames: only the first is given".to_owned());
        }
        let frame = frames.first().filter(|&&frame| frame >= 1.0);
        Some((at, frame.map(|&frame| frame as u32 - 1)))
    }

    /// The image library: what it says of each image.
    fn library(&mut self) {
        let Some(library) = child(self.root, dcm::IMAGE_LIBRARY) else {
            self.warn("there is no image library".to_owned());
            return;
        };
        for entry in children(library) {
            let Some((at, _)) = self.image(entry) else {
                continue;
            };
            let mut facts = Members::default();
            let code = |name| {
                let item = child(entry, name)?;
                items_of(item, tags::CONCEPT_CODE_SEQUENCE).first()
            };
            facts.put("laterality", code_json(code(dcm::IMAGE_LATERALITY)));
            if let Some(view) = child(entry, dcm::IMAGE_VIEW) {
                facts.put("view", code_json(code(dcm::IMAGE_VIEW)));
                let modifiers = children(view)
                    .iter()
                    .filter(|item| name_of(item) == dcm::IMAGE_VIEW_MODIFIER)
                    .map(|item| code_json(items_of(item, tags::CONCEPT_CODE_SEQUENCE).first()));
                facts.put_list("viewModifiers", modifiers.collect());
            }
            let text = |name, tag| child(entry, name).and_then(|item| text_of(item, tag));
            let along = |name| text(name, tags::TEXT_VALUE);
            if let (Some(row), Some(column)) =
                (along(dcm::ORIENTATION_ROW), along(dcm::ORIENTATION_COLUMN))
            {
                facts.put("patientOrientation", json!([row, column]));
            }
            for (key, name, tag) in [
                ("studyDate", dcm::STUDY_DATE, tags::DATE),
                ("studyTime", dcm::STUDY_TIME, tags::TIME),
                ("contentDate", dcm::CONTENT_DATE, tags::DATE),
                ("contentTime", dcm::CONTENT_TIME, tags::TIME),
            ] {
                facts.put(key, text(name, tag));
            }
            let spacing = |name| {
                let item = child(entry, name)?;
                let unit = unit_of(item).and_then(|unit| text_of(unit, tags::CODE_VALUE));
                let factor = match unit.as_deref() {
                    Some("um") => 1e-3,
                    Some("mm") => 1.0,
                    _ => return None,
                };
                number_of(item).map(|n| n * factor)
            };
            if let (Some(down), Some(across)) = (
                spacing(dcm::VERTICAL_SPACING),
                spacing(dcm::HORIZONTAL_SPACING),
            ) {
                facts.put("pixelSpacing", json!([down, across]));
            }
            if let Some(image) = self.images.list[at].as_object_mut() {
                for (key, value) in facts.0 {
                    image.entry(key).or_insert(value);
                }
            }
        }
    }

    fn algorithm(&self, item: &Item) -> Json {
        let texts = |name: &str| {
            children(item)
                .iter()
                .filter(|child| name_of(child) == name)
                .filter_map(|child| text_of(child, tags::TEXT_VALUE))
                .collect::<Vec<_>>()
        };
        let first = |name| texts(name).into_iter().next();
        let mut members = Members::default();
        members.put("name", first(dcm::ALGORITHM_NAME));
        members.put("version", first(dcm::ALGORITHM_VERSION));
        members.put("manufacturer", first(dcm::ALGORITHM_MANUFACTURER));
        let parameters = texts(dcm::ALGORITHM_PARAMETERS);
        members.put_list(
            "parameters",
            parameters.into_iter().map(Json::from).collect(),
        );
        if members.0.is_empty() {
            return Json::Null;
        }
        members.0.into()
    }

    /// Coded, measured and written values under `item`, but for those that `own` names.
    fn properties(&mut self, item: &Item, own: &[&str]) -> Vec<Json> {
        const ALGORITHM: [&str; 4] = [
            dcm::ALGORITHM_NAME,
            dcm::ALGORITHM_VERSION,
            dcm::ALGORITHM_MANUFACTURER,
            dcm::ALGORITHM_PARAMETERS,
        ];
        let mut list = Vec::new();
        for child in children(item) {
            let name = name_of(child);
            if own.contains(&name.as_str()) || ALGORITHM.contains(&name.as_str()) {
                continue;
            }
            let mut property = Members::default();
            property.put(
                "name",
                code_json(items_of(child, tags::CONCEPT_NAME_CODE_SEQUENCE).first()),
            );
            let text = |tag| text_of(child, tag);
            match value_type(child).as_str() {
                "CODE" => property.put(
                    "code",
                    code_json(items_of(child, tags::CONCEPT_CODE_SEQUENCE).first()),
                ),
                "NUM" => {
                    property.put("number", number_of(child));
                    property.put("unit", code_json(unit_of(child)));
                }
                "TEXT" => property.put("text", text(tags::TEXT_VALUE)),
                "DATE" => property.put("date", text(tags::DATE)),
                "SCOORD" | "IMAGE" => {
                    if value_type(item) == "NUM" {
                        self.warn("where a value was measured isn't given".to_owned());
                    }
                    continue;
                }
                "" => continue, // stands for another item
                other => {
                    self.warn(format!("a property that is a {other} isn't given"));
                    continue;
                }
            }
            let below = self.properties(child, &[]);
            property.put_list("properties", below);
            list.push(property.0.into());
        }
        list
    }

    fn impression(&mut self, item: &Item) -> Json {
        let own = [
            dcm::INDIVIDUAL_IMPRESSION,
            dcm::RENDERING_INTENT,
            dcm::COMPOSITE_FEATURE,
            dcm::SINGLE_IMAGE_FINDING,
        ];
        let properties = self.properties(item, &own);
        if properties.is_empty() {
            return Json::Null;
        }
        let mut impression = Members::default();
        impression.put("algorithm", self.algorithm(item));
        impression.put_list("properties", properties);
        impression.0.into()
    }

    /// The findings right under `item`.
    fn findings(&mut self, item: &Item, impression: &Json) -> Vec<Json> {
        let mut list = Vec::new();
        for child in children(item) {
            let name = name_of(child);
            if name == dcm::COMPOSITE_FEATURE || name == dcm::SINGLE_IMAGE_FINDING {
                let mut finding = self.finding(child, name == dcm::COMPOSITE_FEATURE);
                finding.put("impression", impression.clone());
                list.push(finding.0.into());
            }
        }
        list
    }

    fn finding(&mut self, item: &Item, composite: bool) -> Members {
        let mut finding = Members::default();
        finding.put("kind", if composite { "composite" } else { "single" });
        finding.put(
            "finding",
            code_json(items_of(item, tags::CONCEPT_CODE_SEQUENCE).first()),
        );
        let intent = child(item, dcm::RENDERING_INTENT);
        finding.put("intent", word_of(INTENTS, intent.and_then(code_of)));
        let point = intent.and_then(|intent| child(intent, dcm::OPERATING_POINT));
        finding.put("operatingPoint", point.and_then(whole_of));
        let text = |name, tag| child(item, name).and_then(|item| text_of(item, tag));
        finding.put(
            "trackingId",
            text(dcm::TRACKING_IDENTIFIER, tags::TEXT_VALUE),
        );
        finding.put("trackingUid", text(dcm::TRACKING_UID, tags::UID));
        finding.put("algorithm", self.algorithm(item));
        let number = |name| child(item, name).and_then(number_of);
        let certainty = if composite {
            dcm::CERTAINTY_OF_FEATURE
        } else {
            dcm::CERTAINTY_OF_FINDING
        };
        finding.put("certainty", number(certainty));
        finding.put("probabilityOfCancer", number(dcm::PROBABILITY_OF_CANCER));
        let value = |name| child(item, name).and_then(code_of);
        finding.put("relation", word_of(RELATIONS, value(dcm::COMPOSITE_TYPE)));
        finding.put("scope", word_of(SCOPES, value(dcm::SCOPE)));
        self.marks(item, &mut finding);

        let own = [
            dcm::RENDERING_INTENT,
            dcm::TRACKING_IDENTIFIER,
            dcm::TRACKING_UID,
            certainty,
            dcm::PROBABILITY_OF_CANCER,
            dcm::COMPOSITE_TYPE,
            dcm::SCOPE,
            dcm::COMPOSITE_FEATURE,
            dcm::SINGLE_IMAGE_FINDING,
        ];
        let properties = self.properties(item, &own);
        finding.put_list("properties", properties);
        let parts = self.findings(item, &Json::Null);
        finding.put_list("parts", parts);
        finding
    }

    /// Where the finding is: its image, its centre, its outline and its other shapes.
    fn marks(&mut self, item: &Item, finding: &mut Members) {
        let mut place = None;
        let mut shapes = Vec::new();
        for child in children(item) {
            let kind = value_type(self.target(child).unwrap_or(child));
            if kind == "IMAGE" {
                place = place.or_else(|| self.image(child));
                continue;
            }
            if kind != "SCOORD" {
                continue;
            }
            let Some(of) = children(child).iter().find_map(|item| self.image(item)) else {
                self.warn("a mark without its image isn't given".to_owned());
                continue;
            };
            if *place.get_or_insert(of) != of {
                self.warn("a mark on another image than its finding's isn't given".to_owned());
                continue;
            }
            let numbers = floats_of(child, tags::GRAPHIC_DATA).unwrap_or_default();
            if numbers.is_empty()
                || !numbers.len().is_multiple_of(2)
                || numbers.iter().any(|n| !n.is_finite())
            {
                self.warn("a mark without its points isn't given".to_owned());
                continue;
            }
            let points: Vec<_> = numbers.chunks(2).map(|xy| json!([xy[0], xy[1]])).collect();
            let name = name_of(child);
            if name == dcm::CENTER {
                finding.put("center", points[0].clone());
                continue;
            }
            let mut shape = json!({
                "type": text_of(child, tags::GRAPHIC_TYPE).unwrap_or_default(),
                "points": points,
            });
            if name == dcm::OUTLINE {
                finding.put("outline", shape);
                continue;
            }
            shape["name"] = code_json(items_of(child, tags::CONCEPT_NAME_CODE_SEQUENCE).first());
            shapes.push(shape);
        }
        if let Some((image, frame)) = place {
            finding.put("image", image);
            finding.put("frame", frame);
        }
        finding.put_list("shapes", shapes);
    }

    /// The detections or the analyses: what each was, whether it succeeded, and on which images.
    fn performed(&mut self, summary: &str, containers: [(&str, bool); 2], name: &str) -> Vec<Json> {
        let root = self.root;
        let Some(summary) = child(root, summary) else {
            return Vec::new();
        };
        let mut list = Vec::new();
        for (container, succeeded) in containers {
            let all = children(summary)
                .iter()
                .filter(|item| name_of(item) == container)
                .flat_map(children)
                .filter(|item| name_of(item) == name);
            for item in all {
                let mut one = Members::default();
                let key = if name == dcm::DETECTION_PERFORMED {
                    "finding"
                } else {
                    "analysis"
                };
                one.put(
                    key,
                    code_json(items_of(item, tags::CONCEPT_CODE_SEQUENCE).first()),
                );
                one.put("succeeded", succeeded);
                one.put("algorithm", self.algorithm(item));
                let number = |name| child(item, name).and_then(whole_of);
                one.put(
                    "maximumOperatingPoint",
                    number(dcm::MAXIMUM_OPERATING_POINT),
                );
                one.put(
                    "recommendedOperatingPoint",
                    number(dcm::RECOMMENDED_OPERATING_POINT),
                );
                let mut images: Vec<usize> = Vec::new();
                for child in children(item) {
                    let mut found: Vec<usize> = Vec::new();
                    if name_of(child) == dcm::SERIES_UID {
                        let uid = text_of(child, tags::UID).map(Json::from);
                        let list = self.images.list.iter().enumerate();
                        found = list
                            .filter(|(_, image)| Some(&image["seriesInstanceUid"]) == uid.as_ref())
                            .map(|(at, _)| at)
                            .collect();
                    } else if value_type(child) == "SCOORD" {
                        self.warn(
                            "a region that a detection or an analysis was confined to isn't given"
                                .to_owned(),
                        );
                        found.extend(
                            children(child)
                                .iter()
                                .find_map(|item| self.image(item))
                                .map(|(at, _)| at),
                        );
                    } else if let Some((at, _)) = self.image(child) {
                        found.push(at);
                    }
                    images.extend(found);
                }
                let mut seen = std::collections::HashSet::new();
                images.retain(|&at| seen.insert(at));
                one.put("images", images);
                list.push(one.0.into());
            }
        }
        list
    }
}

/// Describes a Mammography CAD SR as JSON.
pub fn read_cad_report(object: &DefaultDicomObject) -> Result<Json, PointObjectError> {
    check_class(
        object,
        &[MAMMOGRAPHY_CAD_SR_SOP_CLASS_UID],
        "a Mammography CAD SR",
    )?;
    let root: &Item = object;
    let mut reader = Reader {
        root,
        images: References::default(),
        warnings: Vec::new(),
    };
    reader.library();
    let evidence = [
        tags::CURRENT_REQUESTED_PROCEDURE_EVIDENCE_SEQUENCE,
        tags::PERTINENT_OTHER_EVIDENCE_SEQUENCE,
    ];
    let find_series = |reader: &mut Reader| {
        for study in evidence.iter().flat_map(|&tag| items_of(root, tag)) {
            reader.images.find_series(study);
            reader.images.find_study(study);
        }
    };
    find_series(&mut reader);

    let mut findings = Vec::new();
    let mut impression = Json::Null;
    let mut summary = Json::Null;
    if let Some(overall) = child(root, dcm::SUMMARY) {
        summary = code_json(items_of(overall, tags::CONCEPT_CODE_SEQUENCE).first());
        impression = reader.impression(overall);
        for individual in children(overall)
            .iter()
            .filter(|item| name_of(item) == dcm::INDIVIDUAL_IMPRESSION)
        {
            let own = reader.impression(individual);
            let intent = child(individual, dcm::RENDERING_INTENT).and_then(code_of);
            let intent = word_of(INTENTS, intent);
            for mut finding in reader.findings(individual, &own) {
                // A display goes by both.
                if !intent.is_null() && finding.get("intent") != Some(&intent) {
                    finding["impressionIntent"] = intent.clone();
                }
                findings.push(finding);
            }
        }
    } else {
        reader.warn("there is no summary of the findings".to_owned());
    }
    let detections = reader.performed(
        dcm::SUMMARY_OF_DETECTIONS,
        [
            (dcm::SUCCESSFUL_DETECTIONS, true),
            (dcm::FAILED_DETECTIONS, false),
        ],
        dcm::DETECTION_PERFORMED,
    );
    let analyses = reader.performed(
        dcm::SUMMARY_OF_ANALYSES,
        [
            (dcm::SUCCESSFUL_ANALYSES, true),
            (dcm::FAILED_ANALYSES, false),
        ],
        dcm::ANALYSIS_PERFORMED,
    );
    // Images that only a mark or a detection names.
    find_series(&mut reader);
    let status = |name| word_of(STATUSES, child(root, name).and_then(code_of));

    let mut description = identity_json(object);
    let texts = |all: &[(&str, Tag)]| {
        let mut members = Members::default();
        for &(key, tag) in all {
            members.put(key, text_of(root, tag));
        }
        Json::from(members.0)
    };
    description["patient"] = texts(&[
        ("patientName", tags::PATIENT_NAME),
        ("patientId", tags::PATIENT_ID),
        ("patientBirthDate", tags::PATIENT_BIRTH_DATE),
        ("patientSex", tags::PATIENT_SEX),
    ]);
    description["study"] = texts(&[
        ("studyDate", tags::STUDY_DATE),
        ("studyTime", tags::STUDY_TIME),
        ("accessionNumber", tags::ACCESSION_NUMBER),
        ("referringPhysicianName", tags::REFERRING_PHYSICIAN_NAME),
        ("studyId", tags::STUDY_ID),
        ("studyDescription", tags::STUDY_DESCRIPTION),
    ]);
    for (key, value) in [
        ("contentDate", json!(text_of(root, tags::CONTENT_DATE))),
        ("contentTime", json!(text_of(root, tags::CONTENT_TIME))),
        ("summary", summary),
        ("impression", impression),
        ("references", reader.images.list.into()),
        ("detectionStatus", status(dcm::SUMMARY_OF_DETECTIONS)),
        ("detections", detections.into()),
        ("analysisStatus", status(dcm::SUMMARY_OF_ANALYSES)),
        ("analyses", analyses.into()),
        ("findings", findings.into()),
        ("warnings", json!(reader.warnings)),
    ] {
        description[key] = value;
    }
    Ok(description)
}
