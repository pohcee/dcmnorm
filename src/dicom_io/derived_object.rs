//! What the objects that are made here about existing images have in common (segmentations, structure
//! sets, slide annotations): reading their description, and the modules that every one of them has.
//!
//! A description (`spec`) is a JSON object in the words that the readers use, so that what was read can
//! be written again. The images it is about (`sources`) are data sets with or without pixels; the patient
//! and the study are copied from the first one.

use dcmnorm_core::header::Header;
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, FileMetaTableBuilder};
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::fmt;

use super::flat_json::read_flat_json_value;
use super::spatial_registration::{
    code_item, copy_patient_and_study, is_valid_uid, items_of, put_patient_and_study, put_sequence,
    put_str, put_type2, sop_class_of, text_of, Item, RegistrationBuildEnv,
};
use super::standard_json::read_standard_json_value;
use super::types::ReadError;

/// The date (`YYYYMMDD`), the time (`HHMMSS`) and the maker of UIDs for what a description leaves out.
pub type ObjectBuildEnv<'a> = RegistrationBuildEnv<'a>;

/// Why an object made of points (a structure set, annotations, surfaces, a CAD report's marks) can't be read or written.
#[derive(Debug)]
pub enum PointObjectError {
    /// Another SOP class.
    WrongClass { found: String, wanted: &'static str },
    /// The file, the description or the points can't be used as they are.
    Invalid(String),
    /// Reading the file failed.
    Read(ReadError),
}

impl fmt::Display for PointObjectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::WrongClass { found, wanted } => {
                write!(f, "not {wanted} (SOP Class UID {found:?})")
            }
            Self::Invalid(message) => f.write_str(message),
            Self::Read(error) => write!(f, "failed to read the object: {error}"),
        }
    }
}

impl std::error::Error for PointObjectError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Read(error) => Some(error),
            _ => None,
        }
    }
}

impl From<String> for PointObjectError {
    fn from(message: String) -> Self {
        Self::Invalid(message)
    }
}

/// Refuses an object of another class than `class`; `wanted` names it with its article.
pub(super) fn check_class(
    object: &DefaultDicomObject,
    classes: &[&str],
    wanted: &'static str,
) -> Result<(), PointObjectError> {
    let found = sop_class_of(object);
    if classes.contains(&found.as_str()) {
        return Ok(());
    }
    Err(PointObjectError::WrongClass { found, wanted })
}

/// What the description of every object begins with.
pub(super) fn identity_json(object: &DefaultDicomObject) -> Json {
    let text = |tag| text_of(object, tag);
    json!({
        "sopClassUid": sop_class_of(object),
        "sopInstanceUid": text(tags::SOP_INSTANCE_UID),
        "seriesInstanceUid": text(tags::SERIES_INSTANCE_UID),
        "studyInstanceUid": text(tags::STUDY_INSTANCE_UID),
        "transferSyntaxUid": object.meta().transfer_syntax().trim_end_matches('\0'),
        "patientId": text(tags::PATIENT_ID),
        "seriesDescription": text(tags::SERIES_DESCRIPTION),
        "manufacturer": text(tags::MANUFACTURER),
    })
}

pub(super) fn hex_color([r, g, b]: [u8; 3]) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

/// The images that an object names, each once, as its description has them.
#[derive(Default)]
pub(super) struct References {
    pub list: Vec<Json>,
    known: HashMap<String, usize>,
}

impl References {
    /// The number of the image that `item` names.
    pub fn add(&mut self, item: &Item, series: Option<&str>) -> Option<usize> {
        let sop = text_of(item, tags::REFERENCED_SOP_INSTANCE_UID)?;
        if let Some(&at) = self.known.get(&sop) {
            return Some(at);
        }
        self.known.insert(sop.clone(), self.list.len());
        self.list.push(json!({
            "sopClassUid": text_of(item, tags::REFERENCED_SOP_CLASS_UID),
            "sopInstanceUid": sop,
            "seriesInstanceUid": series,
        }));
        Some(self.list.len() - 1)
    }

    /// The series of the images, from the Common Instance Reference, or from a study of the evidence of a
    /// structured report.
    pub fn find_series(&mut self, object: &Item) {
        let others = items_of(
            object,
            tags::STUDIES_CONTAINING_OTHER_REFERENCED_INSTANCES_SEQUENCE,
        );
        let series = std::iter::once(object)
            .chain(others)
            .flat_map(|study| items_of(study, tags::REFERENCED_SERIES_SEQUENCE));
        for series in series {
            let uid = text_of(series, tags::SERIES_INSTANCE_UID);
            let instances = [
                tags::REFERENCED_INSTANCE_SEQUENCE,
                tags::REFERENCED_SOP_SEQUENCE,
            ];
            for instance in instances.iter().flat_map(|&tag| items_of(series, tag)) {
                let sop = text_of(instance, tags::REFERENCED_SOP_INSTANCE_UID);
                if let Some(&at) = sop.and_then(|sop| self.known.get(&sop)) {
                    self.list[at]["seriesInstanceUid"] = json!(uid);
                }
            }
        }
    }
}

impl References {
    /// The study of the images that `study`, an item of the evidence of a structured report, has.
    pub fn find_study(&mut self, study: &Item) {
        let Some(uid) = text_of(study, tags::STUDY_INSTANCE_UID) else {
            return;
        };
        for series in items_of(study, tags::REFERENCED_SERIES_SEQUENCE) {
            for instance in items_of(series, tags::REFERENCED_SOP_SEQUENCE) {
                let sop = text_of(instance, tags::REFERENCED_SOP_INSTANCE_UID);
                if let Some(&at) = sop.and_then(|sop| self.known.get(&sop)) {
                    self.list[at]["studyInstanceUid"] = json!(uid);
                }
            }
        }
    }
}

/// `offsets` cut `total` values into parts: they begin at 0, never fall and end at `total`. Returns how
/// many parts there are.
pub(super) fn check_offsets(offsets: &[u32], total: usize, of: &str) -> SpecResult<usize> {
    let Some((&last, _)) = offsets.split_last() else {
        return if total == 0 {
            Ok(0)
        } else {
            Err("offsets is empty".to_owned())
        };
    };
    if offsets[0] != 0 || last as usize != total || offsets.windows(2).any(|w| w[0] > w[1]) {
        return Err(format!(
            "offsets must begin with 0, never fall, and end with the number of {of}, {total}"
        ));
    }
    Ok(offsets.len() - 1)
}

/// Why a description can't be written.
pub(super) type SpecResult<T> = Result<T, String>;

/// A JSON object, and where in the description it is.
pub(super) struct Spec<'a> {
    pub json: &'a Json,
    at: String,
}

impl<'a> Spec<'a> {
    pub fn new(json: &'a Json) -> SpecResult<Self> {
        if !json.is_object() {
            return Err("the description must be a JSON object".to_owned());
        }
        Ok(Spec {
            json,
            at: String::new(),
        })
    }

    pub fn name(&self, key: &str) -> String {
        format!("{}{key}", self.at)
    }

    fn wrong(&self, key: &str, wanted: &str) -> String {
        format!("{} must be {wanted}", self.name(key))
    }

    pub fn missing(&self, key: &str) -> String {
        format!("{} is missing", self.name(key))
    }

    /// `None` for null too.
    pub fn get(&self, key: &str) -> Option<&'a Json> {
        self.json.get(key).filter(|value| !value.is_null())
    }

    /// `None` for an empty text too.
    pub fn text(&self, key: &str) -> SpecResult<Option<&'a str>> {
        let Some(value) = self.get(key) else {
            return Ok(None);
        };
        let text = value.as_str().ok_or_else(|| self.wrong(key, "a text"))?;
        Ok(Some(text.trim()).filter(|text| !text.is_empty()))
    }

    /// A text of at most `most` characters, none of them a backslash or a control character.
    pub fn line(&self, key: &str, most: usize) -> SpecResult<Option<&'a str>> {
        let text = self.text(key)?;
        if let Some(text) = text {
            if text.chars().count() > most || text.contains(|c: char| c == '\\' || c.is_control()) {
                return Err(self.wrong(
                    key,
                    &format!("one line of at most {most} characters without a backslash"),
                ));
            }
        }
        Ok(text)
    }

    pub fn uid(&self, key: &str) -> SpecResult<Option<&'a str>> {
        let uid = self.text(key)?;
        match uid {
            Some(uid) if !is_valid_uid(uid) => Err(self.wrong(key, "a valid UID")),
            _ => Ok(uid),
        }
    }

    pub fn whole(&self, key: &str, most: u32) -> SpecResult<Option<u32>> {
        let Some(value) = self.get(key) else {
            return Ok(None);
        };
        value
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|&n| n <= most)
            .map(Some)
            .ok_or_else(|| self.wrong(key, &format!("a whole number from 0 to {most}")))
    }

    pub fn number(&self, key: &str) -> SpecResult<Option<f64>> {
        let Some(value) = self.get(key) else {
            return Ok(None);
        };
        value
            .as_f64()
            .map(Some)
            .ok_or_else(|| self.wrong(key, "a number"))
    }

    pub fn numbers<const N: usize>(&self, key: &str) -> SpecResult<Option<[f64; N]>> {
        let Some(value) = self.get(key) else {
            return Ok(None);
        };
        let list = value.as_array().map(Vec::as_slice).unwrap_or(&[]);
        let numbers: Option<Vec<f64>> = list.iter().map(Json::as_f64).collect();
        numbers
            .and_then(|numbers| <[f64; N]>::try_from(numbers).ok())
            .map(Some)
            .ok_or_else(|| self.wrong(key, &format!("{N} numbers")))
    }

    /// Whole numbers, -1 for none.
    pub fn indices(&self, key: &str) -> SpecResult<Option<Vec<i64>>> {
        let Some(value) = self.get(key) else {
            return Ok(None);
        };
        value
            .as_array()
            .and_then(|list| list.iter().map(Json::as_i64).collect::<Option<Vec<i64>>>())
            .map(Some)
            .ok_or_else(|| self.wrong(key, "a list of whole numbers"))
    }

    pub fn part(&self, key: &str) -> SpecResult<Option<Spec<'a>>> {
        let Some(json) = self.get(key) else {
            return Ok(None);
        };
        if !json.is_object() {
            return Err(self.wrong(key, "an object"));
        }
        Ok(Some(Spec {
            json,
            at: format!("{}{key}.", self.at),
        }))
    }

    /// The objects of a list; none when it is missing.
    pub fn parts(&self, key: &str) -> SpecResult<Vec<Spec<'a>>> {
        let Some(value) = self.get(key) else {
            return Ok(Vec::new());
        };
        let list = value.as_array().ok_or_else(|| self.wrong(key, "a list"))?;
        list.iter()
            .enumerate()
            .map(|(i, json)| {
                if !json.is_object() {
                    return Err(self.wrong(&format!("{key}[{i}]"), "an object"));
                }
                Ok(Spec {
                    json,
                    at: format!("{}{key}[{i}].", self.at),
                })
            })
            .collect()
    }

    /// A code, `{codeValue, codingSchemeDesignator, codeMeaning}`.
    pub fn code(&self, key: &str) -> SpecResult<Option<Item>> {
        let Some(code) = self.part(key)? else {
            return Ok(None);
        };
        let value = code.line("codeValue", 1024)?;
        let scheme = code.line("codingSchemeDesignator", 16)?;
        let meaning = code.line("codeMeaning", 64)?;
        // The reader gives a code of a file that left it empty as three nulls.
        if value.is_none() && scheme.is_none() && meaning.is_none() {
            return Ok(None);
        }
        let value = value.ok_or_else(|| code.missing("codeValue"))?;
        let scheme = scheme.ok_or_else(|| code.missing("codingSchemeDesignator"))?;
        let meaning = meaning.ok_or_else(|| code.missing("codeMeaning"))?;
        let mut item = code_item(value, scheme, meaning);
        if value.chars().count() > 16 {
            item.remove_element(tags::CODE_VALUE);
            put_str(&mut item, tags::LONG_CODE_VALUE, VR::UC, value);
        }
        Ok(Some(item))
    }
}

/// An image that an object names.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct ImageReference {
    pub sop_class_uid: String,
    pub sop_instance_uid: String,
    pub series_instance_uid: Option<String>,
    /// `None`: not known here.
    pub study_instance_uid: Option<String>,
    /// Whether it has several frames; `None`: not known here.
    pub multi_frame: Option<bool>,
}

/// The images that `spec.references` lists, completed by the sources; without a list, the sources.
pub(super) fn references_of(spec: &Spec, sources: &[Item]) -> SpecResult<Vec<ImageReference>> {
    let of_source = |source: &Item| {
        Some(ImageReference {
            sop_class_uid: text_of(source, tags::SOP_CLASS_UID)?,
            sop_instance_uid: text_of(source, tags::SOP_INSTANCE_UID)?,
            series_instance_uid: text_of(source, tags::SERIES_INSTANCE_UID),
            study_instance_uid: text_of(source, tags::STUDY_INSTANCE_UID),
            multi_frame: Some(
                text_of(source, tags::NUMBER_OF_FRAMES).is_some_and(|n| n.parse() != Ok(1)),
            ),
        })
    };
    if spec.get("references").is_none() {
        return sources
            .iter()
            .enumerate()
            .map(|(i, source)| {
                of_source(source)
                    .ok_or_else(|| format!("source {i} has no SOP class and instance UID"))
            })
            .collect();
    }
    let known: std::collections::HashMap<String, ImageReference> = sources
        .iter()
        .filter_map(of_source)
        .map(|reference| (reference.sop_instance_uid.clone(), reference))
        .collect();
    let mut references = Vec::new();
    for item in spec.parts("references")? {
        let sop = item
            .uid("sopInstanceUid")?
            .ok_or_else(|| item.missing("sopInstanceUid"))?;
        let source = known.get(sop);
        // The image itself knows better, where it is at hand.
        let uid = |key: &str, own: Option<&String>| match (item.uid(key)?, own) {
            (Some(given), Some(own)) if given != own => Err(format!(
                "{} is {given}, but the image {sop} has {own}",
                item.name(key)
            )),
            (given, own) => Ok(given.map(str::to_owned).or_else(|| own.cloned())),
        };
        references.push(ImageReference {
            sop_class_uid: uid("sopClassUid", source.map(|source| &source.sop_class_uid))?
                .ok_or_else(|| item.missing("sopClassUid"))?,
            sop_instance_uid: sop.to_owned(),
            series_instance_uid: uid(
                "seriesInstanceUid",
                source.and_then(|source| source.series_instance_uid.as_ref()),
            )?,
            study_instance_uid: uid(
                "studyInstanceUid",
                source.and_then(|source| source.study_instance_uid.as_ref()),
            )?,
            multi_frame: source.and_then(|source| source.multi_frame),
        });
    }
    Ok(references)
}

pub(super) fn reference_item(sop_class: &str, sop_instance: &str) -> Item {
    let mut item = Item::new_empty();
    put_str(&mut item, tags::REFERENCED_SOP_CLASS_UID, VR::UI, sop_class);
    put_str(
        &mut item,
        tags::REFERENCED_SOP_INSTANCE_UID,
        VR::UI,
        sop_instance,
    );
    item
}

/// Common Instance Reference (C.12.2). An image whose series isn't known can't be in it.
pub(super) fn put_instance_references(
    object: &mut Item,
    references: &[ImageReference],
    own_study: &str,
) {
    // Study, then series, then its instances, each in the order in which they come.
    type Series<'a> = Vec<(&'a str, Vec<Item>)>;
    let mut studies: Vec<(&str, Series)> = Vec::new();
    for reference in references {
        let Some(series) = &reference.series_instance_uid else {
            continue;
        };
        let study = reference.study_instance_uid.as_deref().unwrap_or(own_study);
        let at = studies.iter().position(|(uid, _)| *uid == study);
        let at = at.unwrap_or_else(|| {
            studies.push((study, Vec::new()));
            studies.len() - 1
        });
        let all = &mut studies[at].1;
        let item = reference_item(&reference.sop_class_uid, &reference.sop_instance_uid);
        match all.iter_mut().find(|(uid, _)| uid == series) {
            Some((_, instances)) => instances.push(item),
            None => all.push((series, vec![item])),
        }
    }
    let series_items = |all: Vec<(&str, Vec<Item>)>| {
        all.into_iter()
            .map(|(uid, instances)| {
                let mut item = Item::new_empty();
                put_str(&mut item, tags::SERIES_INSTANCE_UID, VR::UI, uid);
                put_sequence(&mut item, tags::REFERENCED_INSTANCE_SEQUENCE, instances);
                item
            })
            .collect::<Vec<_>>()
    };
    let mut others = Vec::new();
    for (uid, all) in studies {
        if uid == own_study {
            put_sequence(object, tags::REFERENCED_SERIES_SEQUENCE, series_items(all));
            continue;
        }
        let mut item = Item::new_empty();
        put_str(&mut item, tags::STUDY_INSTANCE_UID, VR::UI, uid);
        put_sequence(
            &mut item,
            tags::REFERENCED_SERIES_SEQUENCE,
            series_items(all),
        );
        others.push(item);
    }
    if !others.is_empty() {
        put_sequence(
            object,
            tags::STUDIES_CONTAINING_OTHER_REFERENCED_INSTANCES_SEQUENCE,
            others,
        );
    }
}

/// A UID made from another: the same one every time.
pub(super) fn derived_uid(uid: &str, purpose: &str) -> String {
    // FNV-1a of 128 bits.
    let mut hash: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    for byte in uid.bytes().chain([0]).chain(purpose.bytes()) {
        hash = (hash ^ u128::from(byte)).wrapping_mul(0x0000_0000_0100_0000_0000_0000_0000_013b);
    }
    format!("2.25.{hash}")
}

/// What is the same in every object of a kind.
pub(super) struct ObjectKind {
    pub sop_class_uid: &'static str,
    pub modality: &'static str,
    pub series_number: u32,
    pub series_description: &'static str,
}

/// The parts that a description and its sources give every object.
pub(super) struct NewObject {
    pub object: DefaultDicomObject,
    pub study_instance_uid: String,
    pub sop_instance_uid: String,
    pub date: String,
    pub time: String,
    /// `spec.attributes`, for [`NewObject::finish`].
    attributes: Option<DefaultDicomObject>,
}

fn is_date(text: &str) -> bool {
    text.len() == 8
        && text.bytes().all(|b| b.is_ascii_digit())
        && dcmnorm_core::chrono::NaiveDate::parse_from_str(text, "%Y%m%d").is_ok()
}

fn is_time(text: &str) -> bool {
    let (clock, fraction) = text.split_once('.').unwrap_or((text, "0"));
    let two = |at: usize| clock.get(at..at + 2).and_then(|t| t.parse::<u32>().ok());
    let digits = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit());
    clock.len() == 6
        && digits(clock)
        && digits(fraction)
        && fraction.len() <= 6
        && two(0).is_some_and(|h| h < 24)
        && two(2).is_some_and(|m| m < 60)
        && two(4).is_some_and(|s| s <= 60)
}

impl NewObject {
    /// SOP Common, Patient, General Study, General Series and Enhanced General Equipment.
    pub fn begin(
        spec: &Spec,
        sources: &[Item],
        env: &ObjectBuildEnv,
        kind: &ObjectKind,
    ) -> SpecResult<NewObject> {
        let attributes = match spec.get("attributes") {
            Some(json) => Some(
                read_standard_json_value(json, None)
                    .map_err(|e| format!("attributes isn't DICOM JSON: {e}"))?,
            ),
            None => None,
        };
        let uid = |key: &str| match (spec.uid(key)?, env.new_uid) {
            (Some(uid), _) => Ok(uid.to_owned()),
            (None, Some(new_uid)) => Ok(new_uid()),
            (None, None) => Err(spec.missing(key)),
        };
        let sop_instance_uid = uid("sopInstanceUid")?;
        let series_instance_uid = uid("seriesInstanceUid")?;
        let of_first = |tag| sources.first().and_then(|source| text_of(source, tag));
        let source_study = of_first(tags::STUDY_INSTANCE_UID);
        let study_instance_uid = spec
            .uid("studyInstanceUid")?
            .map(str::to_owned)
            .or_else(|| text_of(attributes.as_ref()?, tags::STUDY_INSTANCE_UID))
            .or_else(|| source_study.clone())
            .ok_or("no study: neither studyInstanceUid nor a source image gives it")?;
        if source_study.is_some_and(|source| source != study_instance_uid) {
            return Err(format!(
                "the source images are of another study than {study_instance_uid}"
            ));
        }
        // An object is of one patient, and of one study: what was made of another's images isn't filed here.
        for (at, source) in sources.iter().enumerate().skip(1) {
            for (tag, what) in [
                (tags::PATIENT_ID, "patient"),
                (tags::STUDY_INSTANCE_UID, "study"),
            ] {
                let (own, first) = (text_of(source, tag), of_first(tag));
                if own.is_some() && first.is_some() && own != first {
                    return Err(format!(
                        "source image {} is of another {what} than the first",
                        at + 1
                    ));
                }
            }
        }
        let date = spec.text("contentDate")?.unwrap_or(&env.date).to_owned();
        let time = spec.text("contentTime")?.unwrap_or(&env.time).to_owned();
        if !is_date(&date) {
            return Err(format!("contentDate {date:?} isn't a date, YYYYMMDD"));
        }
        if !is_time(&time) {
            return Err(format!("contentTime {time:?} isn't a time, HHMMSS"));
        }

        let meta = FileMetaTableBuilder::new()
            .information_version([0, 1])
            .media_storage_sop_class_uid(kind.sop_class_uid)
            .media_storage_sop_instance_uid(sop_instance_uid.clone())
            .transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .build()
            .map_err(|error| error.to_string())?;
        let mut object = DefaultDicomObject::new_empty_with_meta(meta);
        let to = &mut object;
        put_str(to, tags::SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192");
        put_str(to, tags::SOP_CLASS_UID, VR::UI, kind.sop_class_uid);
        put_str(to, tags::SOP_INSTANCE_UID, VR::UI, &sop_instance_uid);
        put_str(to, tags::INSTANCE_CREATION_DATE, VR::DA, &date);
        put_str(to, tags::INSTANCE_CREATION_TIME, VR::TM, &time);
        if let Some(source) = sources.first() {
            copy_patient_and_study(to, source);
        }
        put_patient_and_study(to, spec.json);
        put_str(to, tags::STUDY_INSTANCE_UID, VR::UI, &study_instance_uid);

        put_str(to, tags::MODALITY, VR::CS, kind.modality);
        put_str(to, tags::SERIES_INSTANCE_UID, VR::UI, &series_instance_uid);
        let number =
            |key, default| Ok::<_, String>(spec.whole(key, 2_147_483_647)?.unwrap_or(default));
        let series_number = number("seriesNumber", kind.series_number)?;
        put_str(to, tags::SERIES_NUMBER, VR::IS, &series_number.to_string());
        let instance_number = number("instanceNumber", 1)?;
        put_str(
            to,
            tags::INSTANCE_NUMBER,
            VR::IS,
            &instance_number.to_string(),
        );
        put_str(to, tags::SERIES_DATE, VR::DA, &date);
        put_str(to, tags::SERIES_TIME, VR::TM, &time);
        let description = spec
            .line("seriesDescription", 64)?
            .unwrap_or(kind.series_description);
        put_str(to, tags::SERIES_DESCRIPTION, VR::LO, description);

        for (key, tag, default) in [
            ("manufacturer", tags::MANUFACTURER, "dcmnorm"),
            (
                "manufacturerModelName",
                tags::MANUFACTURER_MODEL_NAME,
                "dcmnorm",
            ),
            ("deviceSerialNumber", tags::DEVICE_SERIAL_NUMBER, "1"),
            (
                "softwareVersions",
                tags::SOFTWARE_VERSIONS,
                concat!("dcmnorm ", env!("CARGO_PKG_VERSION")),
            ),
        ] {
            put_str(to, tag, VR::LO, spec.line(key, 64)?.unwrap_or(default));
        }
        Ok(NewObject {
            object,
            study_instance_uid,
            sop_instance_uid,
            date,
            time,
            attributes,
        })
    }

    /// The Content Identification macro, with the date and the time of the content.
    pub fn put_content(&mut self, spec: &Spec, default_label: &str) -> SpecResult<()> {
        let label = spec.text("contentLabel")?.unwrap_or(default_label);
        let allowed =
            |b: u8| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_' || b == b' ';
        if label.len() > 16 || !label.bytes().all(allowed) {
            return Err(format!(
                "contentLabel {label:?} must be 1 to 16 characters of A-Z, 0-9, space and underscore"
            ));
        }
        let to = &mut self.object;
        put_str(to, tags::CONTENT_LABEL, VR::CS, label);
        let description = spec.line("contentDescription", 64)?;
        put_type2(to, tags::CONTENT_DESCRIPTION, VR::LO, description);
        put_type2(
            to,
            tags::CONTENT_CREATOR_NAME,
            VR::PN,
            spec.line("contentCreator", 324)?,
        );
        put_str(to, tags::CONTENT_DATE, VR::DA, &self.date);
        put_str(to, tags::CONTENT_TIME, VR::TM, &self.time);
        Ok(())
    }

    pub fn put_frame_of_reference(&mut self, uid: &str, indicator: Option<&str>) {
        let to = &mut self.object;
        put_str(to, tags::FRAME_OF_REFERENCE_UID, VR::UI, uid);
        put_type2(to, tags::POSITION_REFERENCE_INDICATOR, VR::LO, indicator);
    }

    /// Adds `spec.attributes`, which win over what is there. They can't change what identifies the
    /// object, nor what `own` lists: that has to agree with the rest.
    pub fn finish(mut self, own: &[Tag]) -> SpecResult<DefaultDicomObject> {
        let Some(attributes) = self.attributes.take() else {
            return Ok(self.object);
        };
        // The patient, when the images or the description say who that is. Of the name, how it is written
        // in letters counts: it may have another script beside.
        const PATIENT: [Tag; 2] = [tags::PATIENT_ID, tags::PATIENT_NAME];
        let letters = |text: &str| {
            let name = text.split('=').next().unwrap_or("");
            name.trim().trim_end_matches('^').to_owned()
        };
        const IDENTITY: [Tag; 5] = [
            tags::SOP_CLASS_UID,
            tags::SOP_INSTANCE_UID,
            tags::STUDY_INSTANCE_UID,
            tags::SERIES_INSTANCE_UID,
            tags::MODALITY,
        ];
        // The Common Instance Reference, of the images that were checked.
        const REFERENCES: [Tag; 2] = [
            tags::REFERENCED_SERIES_SEQUENCE,
            tags::STUDIES_CONTAINING_OTHER_REFERENCED_INSTANCES_SEQUENCE,
        ];
        for element in attributes.iter() {
            let tag = element.tag();
            if own.contains(&tag) || REFERENCES.contains(&tag) {
                return Err(format!("attributes can't hold {tag}: it is made here"));
            }
            if tag == tags::SPECIFIC_CHARACTER_SET {
                continue; // always UTF-8
            }
            if IDENTITY.contains(&tag) {
                let wanted = text_of(&self.object, tag);
                let given = element
                    .to_str()
                    .map(|t| t.trim_end_matches('\0').trim().to_owned());
                if given.ok() != wanted {
                    return Err(format!(
                        "attributes have another {tag} than the description"
                    ));
                }
                continue;
            }
            if PATIENT.contains(&tag) {
                let given = element.to_str().unwrap_or_default().to_string();
                let same = match text_of(&self.object, tag) {
                    None => true,
                    Some(wanted) if tag == tags::PATIENT_NAME => {
                        letters(&given) == letters(&wanted)
                    }
                    Some(wanted) => given.trim_matches(['\0', ' ']) == wanted,
                };
                if !same {
                    return Err(format!(
                        "attributes have another {tag} than the source images: a correction goes into the description's patient"
                    ));
                }
            }
            self.object.put(element.clone());
        }
        Ok(self.object)
    }
}

/// A source image's header from JSON: DICOM JSON (PS3.18 F.2), or the flat JSON with keywords that
/// `readJson` gives. Members of the flat one that are no attributes are left out, and so are values
/// that are elsewhere (`BulkDataURI`).
pub fn source_header_from_json(json: &Json) -> Result<Item, String> {
    let json = &without_bulk_data(json);
    let Json::Object(entries) = json else {
        return Err("a source image must be a JSON object".to_owned());
    };
    let is_tag = |key: &String| key.len() == 8 && key.bytes().all(|b| b.is_ascii_hexdigit());
    let has_vr = |value: &Json| value.get("vr").is_some();
    let read = if entries
        .iter()
        .all(|(key, value)| is_tag(key) && has_vr(value))
    {
        read_standard_json_value(json, None)
    } else {
        let known =
            |key: &String| super::dataset_api::tag_for_keyword(key).is_some() || is_tag(key);
        let entries = entries
            .iter()
            .filter(|(key, value)| known(key) && !value.is_null())
            .map(|(key, value)| (key.clone(), flat_member(key, value)))
            .collect();
        read_flat_json_value(&Json::Object(entries), None)
    };
    read.map(|object| object.into_inner())
        .map_err(|e| format!("a source image's header can't be read: {e}"))
}

/// Without the values that are elsewhere (`BulkDataURI`), such as the pixels: no header is.
fn without_bulk_data(value: &Json) -> Json {
    let elsewhere = |value: &Json| value.get("BulkDataURI").is_some();
    match value {
        Json::Object(members) => members
            .iter()
            .filter(|(_, value)| !elsewhere(value))
            .map(|(key, value)| (key.clone(), without_bulk_data(value)))
            .collect(),
        Json::Array(items) => items.iter().map(without_bulk_data).collect(),
        other => other.clone(),
    }
}

/// The value of an attribute; without any it is null, or a sequence without items.
fn flat_member(key: &str, value: &Json) -> Json {
    let is_empty = value.is_null() || value.as_array().is_some_and(Vec::is_empty);
    if !is_empty {
        return joined(value);
    }
    let tag = super::dataset_api::tag_for_keyword(key);
    if tag.is_some_and(|tag| super::dictionary_vr(tag) == Some(VR::SQ)) {
        json!([])
    } else {
        Json::Null
    }
}

/// Several values as one text, which is how the flat JSON has them; a page may have made a list of it.
fn joined(value: &Json) -> Json {
    match value {
        Json::Array(list) if !list.iter().any(Json::is_object) => {
            let text = |value: &Json| match value {
                Json::String(text) => text.clone(),
                Json::Null => String::new(),
                other => other.to_string(),
            };
            list.iter().map(text).collect::<Vec<_>>().join("\\").into()
        }
        Json::Array(items) => items.iter().map(joined).collect(),
        Json::Object(members) => Json::Object(
            members
                .iter()
                .map(|(key, value)| (key.clone(), flat_member(key, value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

pub(super) fn put_us(item: &mut Item, tag: Tag, value: u16) {
    let value = PrimitiveValue::U16(vec![value].into());
    item.put(DataElement::new(tag, VR::US, value));
}

pub(super) fn put_ul(item: &mut Item, tag: Tag, values: Vec<u32>) {
    let value = PrimitiveValue::U32(values.into());
    item.put(DataElement::new(tag, VR::UL, value));
}

pub(super) fn put_at(item: &mut Item, tag: Tag, value: Tag) {
    let value = PrimitiveValue::Tags(vec![value].into());
    item.put(DataElement::new(tag, VR::AT, value));
}

#[cfg(not(target_arch = "wasm32"))]
/// The header of an image file, without its pixels, as a source image for [`crate::dicom_io::build_segmentation`] and its like.
pub fn read_source_header(
    path: impl AsRef<std::path::Path>,
) -> Result<Item, crate::dicom_io::ReadError> {
    use crate::dicom_io::{index_frames, IndexFramesOptions, ReadError};
    use dcmnorm_object::{OpenFileOptions, ReadPreamble};
    use std::{fs::File, io::BufReader};

    let path = path.as_ref();
    let open = || {
        File::open(path)
            .map(BufReader::new)
            .map_err(|source| ReadError::Io {
                source,
                context: "opening an image",
            })
    };
    let options = IndexFramesOptions::default();
    let from_header = index_frames(&mut open()?, &options).ok().and_then(|index| {
        OpenFileOptions::new()
            .read_preamble(ReadPreamble::Always)
            .from_reader(index.header.as_slice())
            .ok()
    });
    let mut object = match from_header {
        Some(object) => object,
        // Deflated, ...: up to the pixels. Without File Meta Information, ...: the whole file.
        None => match OpenFileOptions::new()
            .read_until(tags::PIXEL_DATA)
            .open_file(path)
        {
            Ok(object) => object,
            Err(_) => crate::dicom_io::read_dicom_file(path)?,
        },
    };
    object.remove_element(tags::PIXEL_DATA);
    Ok(object.into_inner())
}

/// A new object that was written: its bytes, or none when it went to a file.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Debug)]
pub struct WrittenObject {
    pub sop_instance_uid: String,
    pub series_instance_uid: String,
    pub data: Option<Vec<u8>>,
}

/// Writes a new object to the file `output`, or to bytes without one.
#[cfg(not(target_arch = "wasm32"))]
pub fn write_new_object(
    mut object: DefaultDicomObject,
    output: Option<&std::path::Path>,
) -> Result<WrittenObject, crate::dicom_io::WriteError> {
    let text = |tag| text_of(&object, tag).unwrap_or_default();
    let (sop_instance_uid, series_instance_uid) = (
        text(tags::SOP_INSTANCE_UID),
        text(tags::SERIES_INSTANCE_UID),
    );
    let data = match output {
        Some(path) => {
            crate::dicom_io::write_dicom_file(&mut object, path)?;
            None
        }
        None => Some(crate::dicom_io::write_dicom_bytes(&mut object)?),
    };
    Ok(WrittenObject {
        sop_instance_uid,
        series_instance_uid,
        data,
    })
}
