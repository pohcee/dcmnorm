//! C-FIND matching on the provider side: does a candidate data set match a C-FIND Identifier
//! (PS3.4 C.2.2.2), and the candidate reduced to the attributes the Identifier asked for
//! (PS3.4 C.2.2.1). Written for the Modality Worklist (PS3.4 K.6) but model-agnostic: the same
//! rules hold for Query/Retrieve and the other C-FIND information models.
//!
//! What is implemented, key by key (an Identifier element with a value; an empty element, or one
//! holding only `*`, is universal and matches everything, including a candidate without it):
//!
//! - **Single value** (C.2.2.2.1): exact, after trimming padding. Person names are compared
//!   case-insensitively by default ([`FindMatchOptions::case_insensitive_person_names`]); other
//!   text only when [`FindMatchOptions::case_insensitive_text`] is set. AE titles and UIDs are
//!   always case-sensitive.
//! - **List of UIDs** (C.2.2.2.2) and, for other single-valued text keys, a `\`-separated list
//!   meaning "any of", or "all of" with [`FindMatchOptions::multiple_value`] (C.2.2.2.8).
//! - **Empty value** (C.2.2.2.7), a key of `""`, only with [`FindMatchOptions::empty_value`].
//! - **Wildcard** (C.2.2.2.4): `*` (any run, including none) and `?` (one character) in every
//!   text VR except UI, DA, TM and DT; the whole value is matched (no component-wise PN matching).
//! - **Range** (C.2.2.2.5) for DA, TM and DT: `A-B`, `A-`, `-B` and a single value, inclusive;
//!   a TM range compares as far as the shorter value goes (`10-11` includes `1130`).
//!   A worklist's ScheduledProcedureStepStartDate/Time (and EndDate/Time) that are **both** ranges
//!   match as one date-time range (K.6.1.2.2). StudyDate/StudyTime and the like match separately,
//!   unless [`FindMatchOptions::combined_date_time`] says that combining was negotiated
//!   (C.2.2.2.5.4).
//! - **Sequence** (C.2.2.2.6): a sequence key with no items, or whose item has only universal
//!   keys, is universal; otherwise at least one item of the candidate's sequence must match every
//!   key of the Identifier's (first) item.
//! - A candidate attribute with several values (Modalities In Study `CT\PT`) matches when any of
//!   them does. A candidate without the attribute, or with it empty, never matches a non-universal
//!   key.
//!
//! The command group (0000), file meta (0002), SpecificCharacterSet and QueryRetrieveLevel are
//! never matching keys. An invalid range or date is an error ([`FindMatchError`], which an SCP
//! answers 0xA900 "Identifier does not match SOP Class").

use std::borrow::Cow;
use std::fmt;

use dcmnorm_core::dictionary::{DataDictionary, DataDictionaryEntry};
use dcmnorm_core::header::Header;
use dcmnorm_core::value::Value;
use dcmnorm_core::{DataElement, Tag, VR};
use dcmnorm_dictionary::{tags, StandardDataDictionary};
use dcmnorm_object::{InMemDicomObject, InMemElement};

use super::types::{
    DicomJsonFormat, DicomJsonKeyStyle, DicomJsonReadOptions, DicomJsonWriteOptions,
};

/// How strict [`identifier_matches`] is where the standard leaves the choice to the SCP.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FindMatchOptions {
    /// Compare PN values (and wildcards on them) case-insensitively. PS3.4 C.2.2.2.1 permits it
    /// and most archives do it; default `true`.
    pub case_insensitive_person_names: bool,
    /// Compare other text (LO, SH, CS, LT, ST, UC, UT, ...) case-insensitively. AE and UI stay
    /// case-sensitive. Default `false` (the standard's literal matching).
    pub case_insensitive_text: bool,
    /// Match a date range and a time range of the same thing (StudyDate/StudyTime, ...) as one range of
    /// date-times: `20261201-20261203` with `1000-1800` is from the 1st at 10:00 to the 3rd at 18:00.
    /// The standard has it only where it was negotiated (PS3.4 C.2.2.2.5.4); otherwise the two match
    /// separately, 10:00 to 18:00 on each of the three days. Default `false`. A worklist's
    /// ScheduledProcedureStepStartDate/Time are combined either way (K.6.1.2.2).
    pub combined_date_time: bool,
    /// Empty Value Matching (C.2.2.2.7) was negotiated: a key of exactly two quotation marks matches
    /// what has no value. Default `false`.
    pub empty_value: bool,
    /// Multiple Value Matching (C.2.2.2.8) was negotiated: of a key with several values (`CT\PT`), not
    /// a UID list, each must match. Default `false`: any of them.
    pub multiple_value: bool,
    /// A candidate that has no value for a key matches it, whatever is asked for: how C.2.2.1.2 has it
    /// for Required keys, the value being unknown. Default `false`: it never matches.
    pub match_missing_values: bool,
}

impl Default for FindMatchOptions {
    fn default() -> Self {
        Self {
            case_insensitive_person_names: true,
            case_insensitive_text: false,
            combined_date_time: false,
            empty_value: false,
            multiple_value: false,
            match_missing_values: false,
        }
    }
}

/// A matching key whose value is not valid for its VR (a malformed date range, ...).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindMatchError {
    /// The key, as a path of keywords (`ScheduledProcedureStepSequence>ScheduledProcedureStepStartDate`).
    pub key: String,
    pub message: String,
}

impl fmt::Display for FindMatchError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "invalid value for {}: {}",
            self.key, self.message
        )
    }
}

impl std::error::Error for FindMatchError {}

/// DA/TM pairs that combine into one date-time range when both keys are ranges and combined matching was negotiated
/// (C.2.2.2.5.4).
const DATE_TIME_PAIRS: &[(Tag, Tag)] = &[
    (tags::STUDY_DATE, tags::STUDY_TIME),
    (tags::SERIES_DATE, tags::SERIES_TIME),
    (tags::ACQUISITION_DATE, tags::ACQUISITION_TIME),
    (tags::CONTENT_DATE, tags::CONTENT_TIME),
    (
        tags::PERFORMED_PROCEDURE_STEP_START_DATE,
        tags::PERFORMED_PROCEDURE_STEP_START_TIME,
    ),
];

/// The pairs of the Modality Worklist, which always combine (K.6.1.2.2).
const WORKLIST_DATE_TIME_PAIRS: &[(Tag, Tag)] = &[
    (
        tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
        tags::SCHEDULED_PROCEDURE_STEP_START_TIME,
    ),
    (
        tags::SCHEDULED_PROCEDURE_STEP_END_DATE,
        tags::SCHEDULED_PROCEDURE_STEP_END_TIME,
    ),
];

/// The pairs of `query` that are matched as one date-time range: both keys are ranges, and combining applies to them.
pub(super) fn combined_pairs(
    query: &InMemDicomObject,
    combined_date_time: bool,
) -> Vec<(Tag, Tag, String, String)> {
    WORKLIST_DATE_TIME_PAIRS
        .iter()
        .chain(DATE_TIME_PAIRS.iter().filter(|_| combined_date_time))
        .filter_map(|(date_tag, time_tag)| {
            let date = key_text(query, *date_tag).filter(|value| value.contains('-'))?;
            let time = key_text(query, *time_tag).filter(|value| value.contains('-'))?;
            Some((*date_tag, *time_tag, date, time))
        })
        .collect()
}

/// A key that asks for what has no value (C.2.2.2.7).
pub(super) const EMPTY_VALUE_KEY: &str = "\"\"";

pub(super) fn has_empty_value_matching(vr: VR) -> bool {
    matches!(
        vr,
        VR::AE
            | VR::CS
            | VR::DA
            | VR::DT
            | VR::LO
            | VR::LT
            | VR::PN
            | VR::SH
            | VR::ST
            | VR::TM
            | VR::UC
            | VR::UR
            | VR::UT
    )
}

/// Whether `tag` in an Identifier is never a matching key nor a return key that is pruned.
pub(super) fn is_control_key(tag: Tag) -> bool {
    tag.group() == 0x0000
        || tag.group() == 0x0002
        || tag == tags::SPECIFIC_CHARACTER_SET
        || tag == tags::QUERY_RETRIEVE_LEVEL
        || tag.element() == 0x0000 // group lengths
}

/// The keyword of `tag` (`(gggg,eeee)` for private or unknown tags).
pub fn tag_keyword(tag: Tag) -> String {
    StandardDataDictionary
        .by_tag(tag)
        .map(|entry| entry.alias().to_owned())
        .unwrap_or_else(|| format!("({:04X},{:04X})", tag.group(), tag.element()))
}

/// Every key in `identifier` as a keyword path, sequence attributes as
/// `ScheduledProcedureStepSequence>Modality` (the sequence itself listed first). For logs:
/// names only, never values. Control keys (command/meta groups, SpecificCharacterSet,
/// QueryRetrieveLevel) are left out.
pub fn find_query_key_paths(identifier: &InMemDicomObject) -> Vec<String> {
    let mut paths = Vec::new();
    collect_key_paths(identifier, "", &mut paths);
    paths
}

fn collect_key_paths(object: &InMemDicomObject, prefix: &str, paths: &mut Vec<String>) {
    for element in object.iter() {
        let tag = element.tag();
        if is_control_key(tag) {
            continue;
        }
        let path = format!("{prefix}{}", tag_keyword(tag));
        paths.push(path.clone());
        if let Some(item) = element.items().and_then(|items| items.first()) {
            collect_key_paths(item, &format!("{path}>"), paths);
        }
    }
}

/// Whether `candidate` matches every matching key of `identifier` (see the module docs).
pub fn identifier_matches(
    identifier: &InMemDicomObject,
    candidate: &InMemDicomObject,
    options: &FindMatchOptions,
) -> Result<bool, FindMatchError> {
    validate_object(identifier, options, "")?;
    object_matches(identifier, candidate, options, "")
}

/// Checks every non-universal DA, TM and DT key of `identifier`, sequence items included, and
/// every combined date-time range, without looking at a candidate: a malformed Identifier is an
/// error even when no candidate has the attribute (or there are no candidates at all).
fn validate_object(
    query: &InMemDicomObject,
    options: &FindMatchOptions,
    prefix: &str,
) -> Result<(), FindMatchError> {
    let combined = combined_pairs(query, options.combined_date_time);
    for element in query.iter() {
        let tag = element.tag();
        if is_control_key(tag) {
            continue;
        }
        let key = || format!("{prefix}{}", tag_keyword(tag));
        if element.vr() == VR::SQ || matches!(element.value(), Value::Sequence(_)) {
            if let Some(item) = element.items().and_then(|items| items.first()) {
                validate_object(item, options, &format!("{}>", key()))?;
            }
            continue;
        }
        let Some(value) = element_text(element) else {
            continue;
        };
        if value.is_empty() || value == "*" {
            continue;
        }
        if options.empty_value && value == EMPTY_VALUE_KEY && has_empty_value_matching(element.vr())
        {
            continue;
        }
        let half_of_combined_range = combined.iter().any(|(_, time_tag, ..)| *time_tag == tag);
        let checked = match element.vr() {
            VR::DA => date_range(&value).map(drop),
            VR::TM if half_of_combined_range => time_range(&value).map(drop),
            VR::TM => standalone_time_range(&value).map(drop),
            VR::DT => datetime_range(&value).map(drop),
            _ => Ok(()),
        };
        checked.map_err(|message| FindMatchError {
            key: key(),
            message,
        })?;
    }
    for (date_tag, time_tag, date_value, time_value) in &combined {
        combined_range_for(date_value, time_value, *date_tag, *time_tag, prefix)?;
    }
    Ok(())
}

/// [`combined_date_time_range`], each parse error reported against its own key (a bad TM names
/// the time key) and a reversed range against the date key.
fn combined_range_for(
    date_value: &str,
    time_value: &str,
    date_tag: Tag,
    time_tag: Tag,
    prefix: &str,
) -> Result<TextRange, FindMatchError> {
    let error_for = |tag: Tag| {
        move |message| FindMatchError {
            key: format!("{prefix}{}", tag_keyword(tag)),
            message,
        }
    };
    let dates = date_range(date_value).map_err(error_for(date_tag))?;
    let times = time_range(time_value).map_err(error_for(time_tag))?;
    combined_date_time_range(dates, times).map_err(error_for(date_tag))
}

fn object_matches(
    query: &InMemDicomObject,
    candidate: &InMemDicomObject,
    options: &FindMatchOptions,
    prefix: &str,
) -> Result<bool, FindMatchError> {
    // Combined date-time ranges first; their two keys are then skipped below.
    let mut combined: Vec<Tag> = Vec::new();
    for (date_tag, time_tag, date_value, time_value) in
        &combined_pairs(query, options.combined_date_time)
    {
        combined.push(*date_tag);
        combined.push(*time_tag);
        let range = combined_range_for(date_value, time_value, *date_tag, *time_tag, prefix)?;
        // Both halves of the candidate's date-time are needed: an absent or empty TM is not
        // midnight (an empty attribute never matches a non-universal key, unless
        // `match_missing_values`), and a malformed one is no point in time at all.
        if options.match_missing_values
            && [*date_tag, *time_tag]
                .iter()
                .any(|tag| candidate_text(candidate, *tag).is_none_or(|text| text.is_empty()))
        {
            continue;
        }
        let candidate_date = candidate_text(candidate, *date_tag)
            .map(|value| normalize_date(&value))
            .filter(|value| is_calendar_date(value));
        let candidate_time = candidate_text(candidate, *time_tag)
            .map(|value| normalize_time(&value))
            .filter(|value| is_candidate_time(value));
        let (Some(candidate_date), Some(candidate_time)) = (candidate_date, candidate_time) else {
            return Ok(false);
        };
        let point = format!("{candidate_date}{}", pad_time(&candidate_time));
        if !range.contains(&point) {
            return Ok(false);
        }
    }

    for element in query.iter() {
        let tag = element.tag();
        if is_control_key(tag) || combined.contains(&tag) {
            continue;
        }
        let key = || format!("{prefix}{}", tag_keyword(tag));
        if element.vr() == VR::SQ || matches!(element.value(), Value::Sequence(_)) {
            if !sequence_matches(element, candidate.get(tag), options, &key())? {
                return Ok(false);
            }
            continue;
        }
        let Some(value) = element_text(element) else {
            continue; // binary values are not matching keys
        };
        if value.is_empty() || value == "*" {
            continue; // universal
        }
        let vr = element.vr();
        let candidate_values = candidate
            .get(tag)
            .and_then(element_text)
            .filter(|text| !text.is_empty());
        if options.empty_value && value == EMPTY_VALUE_KEY && has_empty_value_matching(vr) {
            if candidate_values.is_some() {
                return Ok(false);
            }
            continue;
        }
        let Some(candidate_values) = candidate_values else {
            if options.match_missing_values {
                continue;
            }
            return Ok(false);
        };
        if !value_matches(vr, &value, &candidate_values, options).map_err(|message| {
            FindMatchError {
                key: key(),
                message,
            }
        })? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn sequence_matches(
    query_element: &InMemElement,
    candidate_element: Option<&InMemElement>,
    options: &FindMatchOptions,
    key: &str,
) -> Result<bool, FindMatchError> {
    let Some(query_item) = query_element.items().and_then(|items| items.first()) else {
        return Ok(true); // no items: universal
    };
    if is_universal_object(query_item) {
        return Ok(true);
    }
    let Some(items) = candidate_element.and_then(|element| element.items()) else {
        return Ok(false);
    };
    let prefix = format!("{key}>");
    for item in items {
        if object_matches(query_item, item, options, &prefix)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether every key of `object` (recursively) is universal.
fn is_universal_object(object: &InMemDicomObject) -> bool {
    object.iter().all(|element| {
        if is_control_key(element.tag()) {
            return true;
        }
        match element.value() {
            Value::Sequence(sequence) => sequence.items().first().is_none_or(is_universal_object),
            _ => element_text(element).is_none_or(|text| text.is_empty() || text == "*"),
        }
    })
}

pub(super) fn element_text(element: &InMemElement) -> Option<String> {
    match element.value() {
        Value::Primitive(_) => {}
        _ => return None,
    }
    if matches!(
        element.vr(),
        VR::OB | VR::OD | VR::OF | VR::OL | VR::OV | VR::OW | VR::UN
    ) {
        return None;
    }
    element
        .to_str()
        .ok()
        .map(|text| trim_padding(&text).to_owned())
}

fn key_text(object: &InMemDicomObject, tag: Tag) -> Option<String> {
    object
        .get(tag)
        .and_then(element_text)
        .filter(|text| !text.is_empty() && text != "*")
}

fn candidate_text(object: &InMemDicomObject, tag: Tag) -> Option<String> {
    object.get(tag).and_then(element_text)
}

pub(super) fn trim_padding(text: &str) -> &str {
    text.trim_matches(|c: char| c == ' ' || c == '\0')
}

fn value_matches(
    vr: VR,
    key: &str,
    candidate: &str,
    options: &FindMatchOptions,
) -> Result<bool, String> {
    let candidates: Vec<&str> = candidate.split('\\').map(trim_padding).collect();
    match vr {
        VR::DA => {
            let range = date_range(key)?;
            Ok(candidates.iter().any(|value| {
                let value = normalize_date(value);
                is_calendar_date(&value) && range.contains(&value)
            }))
        }
        VR::TM => {
            let range = standalone_time_range(key)?;
            Ok(candidates.iter().any(|value| {
                let value = normalize_time(value);
                is_candidate_time(&value) && range.contains_time(&value)
            }))
        }
        VR::DT => {
            let range = datetime_range(key)?;
            Ok(candidates.iter().any(|value| {
                let value = normalize_datetime(value);
                is_valid_datetime(&value) && range.contains_time(&value)
            }))
        }
        VR::UI => {
            let wanted: Vec<&str> = key.split('\\').map(trim_padding).collect();
            Ok(candidates.iter().any(|value| wanted.contains(value)))
        }
        _ => {
            let fold = match vr {
                VR::PN => options.case_insensitive_person_names,
                VR::AE => false,
                _ => options.case_insensitive_text,
            };
            // PN components may legitimately contain no '\', but a PN key is one name: no list, unless multiple value
            // matching was negotiated.
            let alternatives: Vec<&str> = if vr == VR::PN && !options.multiple_value {
                vec![key]
            } else {
                key.split('\\').map(trim_padding).collect()
            };
            let all = options.multiple_value && alternatives.len() > 1;
            for alternative in &alternatives {
                let mut found = false;
                for value in &candidates {
                    if text_matches(alternative, value, fold)? {
                        found = true;
                        break;
                    }
                }
                if found != all {
                    return Ok(found);
                }
            }
            Ok(all)
        }
    }
}

fn fold_text(text: &str, fold: bool) -> Cow<'_, str> {
    if fold {
        Cow::Owned(text.to_lowercase())
    } else {
        Cow::Borrowed(text)
    }
}

fn text_matches(pattern: &str, value: &str, fold: bool) -> Result<bool, String> {
    let pattern = fold_text(pattern, fold);
    let value = fold_text(value, fold);
    if pattern.contains(['*', '?']) {
        wildcard_matches(&pattern, &value)
    } else {
        Ok(pattern == value)
    }
}

/// The most character comparisons one wildcard match may take. The matcher below is
/// O(pattern x value) in the worst case (a `*` followed by a long literal run that keeps failing
/// late); this caps that at a few milliseconds of work, far above any realistic key, and makes a
/// pathological key an error (the query is refused) rather than a silent non-match.
const WILDCARD_STEP_BUDGET: usize = 4_000_000;

/// `*` = any run of characters (including none), `?` = exactly one character. A `*` in the
/// pattern is always a wildcard, also where the value has a literal `*` at that position.
fn wildcard_matches(pattern: &str, value: &str) -> Result<bool, String> {
    let pattern: Vec<char> = pattern.chars().collect();
    let value: Vec<char> = value.chars().collect();
    let (mut p, mut v) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None;
    let mut steps = 0usize;
    while v < value.len() {
        steps += 1;
        if steps > WILDCARD_STEP_BUDGET {
            return Err(format!(
                "wildcard key is too costly to match (more than {WILDCARD_STEP_BUDGET} steps)"
            ));
        }
        if p < pattern.len() && pattern[p] == '*' {
            star = Some((p, v));
            p += 1;
        } else if p < pattern.len() && (pattern[p] == '?' || pattern[p] == value[v]) {
            p += 1;
            v += 1;
        } else if let Some((star_p, star_v)) = star {
            p = star_p + 1;
            v = star_v + 1;
            star = Some((star_p, star_v + 1));
        } else {
            return Ok(false);
        }
    }
    while p < pattern.len() && pattern[p] == '*' {
        p += 1;
    }
    Ok(p == pattern.len())
}

// --- dates and times --------------------------------------------------------------------------

/// `YYYYMMDD` (also accepts the retired `YYYY.MM.DD`).
fn normalize_date(value: &str) -> String {
    value.replace('.', "")
}

/// `HHMMSS.FFFFFF` digits without separators (retired `HH:MM:SS` accepted), as long as given.
fn normalize_time(value: &str) -> String {
    value.replace(':', "")
}

/// A DT value without its UTC offset (`YYYYMMDDHHMMSS.FFFFFF`), as long as given.
fn normalize_datetime(value: &str) -> String {
    let end = value.find(['+', '-']).unwrap_or(value.len());
    value[..end].to_owned()
}

/// Pads a (normalized) time to `HHMMSS.FFFFFF` so it can be concatenated to a date.
pub(super) fn pad_time(time: &str) -> String {
    let mut padded = time.to_owned();
    let template = "000000.000000";
    if padded.len() < template.len() {
        if padded.len() < 6 {
            padded.push_str(&template[padded.len()..6]);
        }
        if padded.len() == 6 {
            padded.push('.');
        }
        padded.push_str(&template[padded.len()..]);
    }
    padded
}

/// Fills a (normalized) time out to the latest `HHMMSS.FFFFFF` it covers (`11` -> `115959.999999`).
pub(super) fn fill_time(time: &str) -> String {
    let template = "995959.999999";
    let mut filled = time.to_owned();
    if filled.len() < 6 {
        filled.push_str(&template[filled.len()..6]);
    }
    if filled.len() == 6 {
        filled.push('.');
    }
    if filled.len() < template.len() {
        filled.push_str(&template[filled.len()..]);
    }
    filled
}

fn check_digits(value: &str, what: &str, lengths: &[usize]) -> Result<(), String> {
    let digits_only = value
        .chars()
        .filter(|c| *c != '.')
        .all(|c| c.is_ascii_digit());
    if !digits_only || !lengths.contains(&value.split('.').next().unwrap_or("").len()) {
        return Err(format!("{value:?} is not a valid {what}"));
    }
    Ok(())
}

/// Whether `date` (normalized `YYYYMMDD`) is a real calendar date.
pub(super) fn is_calendar_date(date: &str) -> bool {
    if date.len() != 8 || !date.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let (Ok(year), Ok(month), Ok(day)) = (
        date[..4].parse::<u32>(),
        date[4..6].parse::<u32>(),
        date[6..].parse::<u32>(),
    ) else {
        return false;
    };
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day)
}

/// A candidate TM value that can be compared (`HH`, `HHMM` or `HHMMSS`, optionally `.F...`).
fn is_candidate_time(time: &str) -> bool {
    check_digits(time, "time", &[2, 4, 6]).is_ok() && is_clock_time(time)
}

/// Whether a (normalized, digit-checked) `HH[MM[SS[.F...]]]` names a time of day: hours to 23, minutes to 59,
/// seconds to 60 (a leap second).
fn is_clock_time(time: &str) -> bool {
    let digits = time.split('.').next().unwrap_or("");
    let part = |at: usize| {
        digits
            .get(at..at + 2)
            .map(|p| p.parse::<u32>().unwrap_or(u32::MAX))
    };
    part(0).is_none_or(|hours| hours <= 23)
        && part(2).is_none_or(|minutes| minutes <= 59)
        && part(4).is_none_or(|seconds| seconds <= 60)
}

/// Whether a (normalized, offset removed) `YYYY[MM[DD[HH[MM[SS[.F...]]]]]]` DT value is digit-only and names a
/// real point in time, as far as it goes.
fn is_valid_datetime(value: &str) -> bool {
    if check_digits(value, "date-time", &[4, 6, 8, 10, 12, 14]).is_err() {
        return false;
    }
    let digits = value.split('.').next().unwrap_or("");
    if digits.len() >= 6 {
        let month = digits[4..6].parse::<u32>().unwrap_or(0);
        if !(1..=12).contains(&month) {
            return false;
        }
    }
    if digits.len() >= 8 && !is_calendar_date(&digits[..8]) {
        return false;
    }
    digits.len() <= 8 || is_clock_time(&value[8..])
}

/// A reversed standalone range (end before start), compared on the shorter side's length like
/// [`TextRange::contains_time`], so `10-1015` is not reversed and `1000-0900` is.
fn is_reversed(range: &TextRange) -> bool {
    match (&range.low, &range.high) {
        (Some(low), Some(high)) => {
            let n = low.len().min(high.len());
            low.as_bytes()[..n] > high.as_bytes()[..n]
        }
        _ => false,
    }
}

/// An inclusive range on comparable strings; `None` bounds are open.
#[derive(Debug)]
pub(super) struct TextRange {
    pub(super) low: Option<String>,
    pub(super) high: Option<String>,
}

impl TextRange {
    fn contains(&self, value: &str) -> bool {
        self.low.as_deref().is_none_or(|low| value >= low)
            && self.high.as_deref().is_none_or(|high| value <= high)
    }

    /// Like [`Self::contains`], comparing only as many characters as the shorter side has, so a
    /// bound of `10` covers `1000`-`1059...` and a value of `10` is within `0930-1015`.
    fn contains_time(&self, value: &str) -> bool {
        // Bytes, not `str` slices: a cut inside a multibyte character must not panic.
        let prefix_cmp = |a: &str, b: &str| {
            let n = a.len().min(b.len());
            a.as_bytes()[..n].cmp(&b.as_bytes()[..n])
        };
        self.low
            .as_deref()
            .is_none_or(|low| prefix_cmp(value, low) != std::cmp::Ordering::Less)
            && self
                .high
                .as_deref()
                .is_none_or(|high| prefix_cmp(value, high) != std::cmp::Ordering::Greater)
    }
}

fn split_range(key: &str) -> Result<(Option<&str>, Option<&str>), String> {
    match key.split_once('-') {
        None => Ok((Some(key), Some(key))),
        Some((low, high)) => {
            if high.contains('-') {
                return Err(format!("{key:?} is not a valid range"));
            }
            let low = trim_padding(low);
            let high = trim_padding(high);
            if low.is_empty() && high.is_empty() {
                return Err(format!("{key:?} is not a valid range"));
            }
            Ok((
                (!low.is_empty()).then_some(low),
                (!high.is_empty()).then_some(high),
            ))
        }
    }
}

pub(super) fn date_range(key: &str) -> Result<TextRange, String> {
    let (low, high) = split_range(key)?;
    let bound = |value: Option<&str>| -> Result<Option<String>, String> {
        value
            .map(|value| {
                let value = normalize_date(value);
                check_digits(&value, "date (YYYYMMDD)", &[8])?;
                if !is_calendar_date(&value) {
                    return Err(format!("{value:?} is not a valid calendar date"));
                }
                Ok(value)
            })
            .transpose()
    };
    let range = TextRange {
        low: bound(low)?,
        high: bound(high)?,
    };
    if let (Some(low), Some(high)) = (&range.low, &range.high) {
        if low > high {
            return Err(format!("{key:?} is a reversed range (end before start)"));
        }
    }
    Ok(range)
}

pub(super) fn time_range(key: &str) -> Result<TextRange, String> {
    let (low, high) = split_range(key)?;
    let bound = |value: Option<&str>| -> Result<Option<String>, String> {
        value
            .map(|value| {
                let value = normalize_time(value);
                check_digits(&value, "time (HHMMSS.FFFFFF)", &[2, 4, 6])?;
                if !is_clock_time(&value) {
                    return Err(format!("{value:?} is not a valid time of day"));
                }
                Ok(value)
            })
            .transpose()
    };
    Ok(TextRange {
        low: bound(low)?,
        high: bound(high)?,
    })
}

/// [`time_range`] for a TM key that is not half of a combined date-time range: its own bounds must be in order.
/// (In a combined range only the full timestamps are ordered, so an overnight `2200-0600` stays valid there.)
pub(super) fn standalone_time_range(key: &str) -> Result<TextRange, String> {
    let range = time_range(key)?;
    if is_reversed(&range) {
        return Err(format!("{key:?} is a reversed range (end before start)"));
    }
    Ok(range)
}

const DT_OFFSET_UNSUPPORTED: &str =
    "UTC offsets are not supported in date-time keys; give the date-time without one";

pub(super) fn datetime_range(key: &str) -> Result<TextRange, String> {
    // A DT range is split on the '-' between two values, so a `-ZZXX` offset can't be told apart from a range's
    // end: offsets are refused in keys, never dropped or read as a bound (they are ignored on candidates).
    if key.contains('+') {
        return Err(format!("{key:?}: {DT_OFFSET_UNSUPPORTED}"));
    }
    let (low, high) = split_range(key)?;
    let bound = |value: Option<&str>| -> Result<Option<String>, String> {
        value
            .map(|value| {
                check_digits(value, "date-time", &[4, 6, 8, 10, 12, 14])?;
                if !is_valid_datetime(value) {
                    return Err(format!("{value:?} is not a valid date-time"));
                }
                Ok(value.to_owned())
            })
            .transpose()
    };
    let range = TextRange {
        low: bound(low)?,
        high: bound(high)?,
    };
    if is_reversed(&range) {
        // `20261114090000-0500` reads as a range ending in the year 0500.
        let looks_like_offset = matches!((&range.low, &range.high), (Some(low), Some(high)) if high.len() == 4 && low.len() > 4);
        return Err(if looks_like_offset {
            format!("{key:?}: {DT_OFFSET_UNSUPPORTED}")
        } else {
            format!("{key:?} is a reversed range (end before start)")
        });
    }
    Ok(range)
}

/// C.2.2.2.5.4: `D1-D2` with `T1-T2` is the range from D1T1 to D2T2 (an open end stays open; a
/// missing time is the start of the day for the low bound and the end of the day for the high one).
/// The order is checked on the full timestamps, so an overnight range (`D-D+1` with `2200-0600`)
/// is valid and `D-D` with `1000-0900` is not.
fn combined_date_time_range(dates: TextRange, times: TextRange) -> Result<TextRange, String> {
    let low = dates.low.map(|date| {
        format!(
            "{date}{}",
            pad_time(times.low.as_deref().unwrap_or("000000"))
        )
    });
    let high = dates.high.map(|date| {
        let time = times.high.as_deref().unwrap_or("235959.999999");
        format!("{date}{}", fill_time(time))
    });
    if let (Some(low), Some(high)) = (&low, &high) {
        if low > high {
            return Err("the combined date-time range ends before it starts".to_owned());
        }
    }
    Ok(TextRange { low, high })
}

// --- pruning ----------------------------------------------------------------------------------

/// `candidate` reduced to the attributes `identifier` lists (PS3.4 C.2.2.1.1): each requested
/// attribute with the candidate's value, or empty when the candidate has none (so a type 2 return
/// key comes back present and empty); a requested sequence with the candidate's items each
/// reduced to the Identifier item's keys (all of an item when the Identifier's sequence has no
/// items); the candidate's SpecificCharacterSet when it has one, and QueryRetrieveLevel echoed
/// when asked. Attributes the Identifier did not ask for are dropped.
pub fn prune_to_requested_keys(
    identifier: &InMemDicomObject,
    candidate: &InMemDicomObject,
) -> InMemDicomObject {
    let mut out = InMemDicomObject::new_empty();
    if let Some(charset) = candidate.get(tags::SPECIFIC_CHARACTER_SET) {
        out.put(charset.clone());
    }
    for element in identifier.iter() {
        let tag = element.tag();
        if tag == tags::QUERY_RETRIEVE_LEVEL {
            out.put(element.clone());
            continue;
        }
        if is_control_key(tag) {
            continue;
        }
        let is_sequence = element.vr() == VR::SQ || matches!(element.value(), Value::Sequence(_));
        match candidate.get(tag) {
            Some(found) if is_sequence => {
                let query_item = element.items().and_then(|items| items.first());
                match (query_item, found.items()) {
                    (Some(query_item), Some(items)) => {
                        let pruned: Vec<InMemDicomObject> = items
                            .iter()
                            .map(|item| prune_to_requested_keys(query_item, item))
                            .collect();
                        out.put(DataElement::new(
                            tag,
                            VR::SQ,
                            dcmnorm_core::value::DataSetSequence::from(pruned),
                        ));
                    }
                    _ => out.put(found.clone()),
                }
            }
            Some(found) => out.put(found.clone()),
            None => out.put(DataElement::empty(
                tag,
                if is_sequence { VR::SQ } else { element.vr() },
            )),
        }
    }
    out
}

/// The candidates that match `identifier`, each reduced with [`prune_to_requested_keys`], in
/// their original order. The Identifier is validated once, before any candidate is looked at
/// (`validate_object`).
///
/// When the Identifier has a ScheduledProcedureStepSequence key (a Modality Worklist query), a
/// candidate with several Scheduled Procedure Steps is matched step by step: each matching step
/// is its own response, carrying that one step, since PS3.4 K.6 allows exactly one item in a
/// worklist response's ScheduledProcedureStepSequence. A candidate with no Scheduled Procedure Step answers no
/// such query.
pub fn find_matches(
    identifier: &InMemDicomObject,
    candidates: &[InMemDicomObject],
    options: &FindMatchOptions,
) -> Result<Vec<InMemDicomObject>, FindMatchError> {
    validate_object(identifier, options, "")?;
    let split_steps = identifier
        .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
        .is_some();
    let mut matches = Vec::new();
    for candidate in candidates {
        let candidate_steps = candidate
            .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
            .and_then(|element| element.items());
        // A worklist response carries the one step it is for, so a record with no step answers nothing (a
        // universal step key would otherwise pass it with an empty sequence).
        if split_steps && candidate_steps.is_none_or(|items| items.is_empty()) {
            continue;
        }
        let steps = candidate_steps.filter(|items| split_steps && items.len() > 1);
        let Some(steps) = steps else {
            if object_matches(identifier, candidate, options, "")? {
                matches.push(prune_to_requested_keys(identifier, candidate));
            }
            continue;
        };
        for step in steps {
            let mut one_step = candidate.clone();
            one_step.put(DataElement::new(
                tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE,
                VR::SQ,
                dcmnorm_core::value::DataSetSequence::from(vec![step.clone()]),
            ));
            if object_matches(identifier, &one_step, options, "")? {
                matches.push(prune_to_requested_keys(identifier, &one_step));
            }
        }
    }
    Ok(matches)
}

/// Why [`find_matches_json`] failed: unreadable JSON, or an invalid key value.
#[derive(Debug)]
pub enum FindMatchJsonError {
    /// The Identifier or candidate at this index (`None` = the Identifier) is not DICOM JSON.
    InvalidJson {
        index: Option<usize>,
        message: String,
    },
    InvalidKey(FindMatchError),
}

impl fmt::Display for FindMatchJsonError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJson {
                index: None,
                message,
            } => {
                write!(formatter, "identifier is not valid DICOM JSON: {message}")
            }
            Self::InvalidJson {
                index: Some(index),
                message,
            } => write!(
                formatter,
                "candidate {index} is not valid DICOM JSON: {message}"
            ),
            Self::InvalidKey(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for FindMatchJsonError {}

/// Reads a data set (no file meta) from standard (PS3.18 F.2) DICOM JSON. Binary values must be
/// `InlineBinary`: a `BulkDataURI` (at any depth, sequence items included) is refused, because
/// the JSON reader would resolve a `file://` URI by reading that file - Identifiers and
/// candidates may come from outside the process and must never reach the local filesystem.
pub fn dataset_from_standard_json(json: &str) -> Result<InMemDicomObject, String> {
    fn has_bulk_data_uri(value: &serde_json::Value) -> bool {
        match value {
            serde_json::Value::Object(object) => {
                object.contains_key("BulkDataURI") || object.values().any(has_bulk_data_uri)
            }
            serde_json::Value::Array(items) => items.iter().any(has_bulk_data_uri),
            _ => false,
        }
    }
    let parsed = super::json::parse_json(json).map_err(|e| e.to_string())?;
    if has_bulk_data_uri(&parsed) {
        return Err(
            "BulkDataURI is not accepted here; give binary values as InlineBinary".to_owned(),
        );
    }
    super::json::read_dicom_json_with_options(
        json,
        DicomJsonReadOptions {
            format: DicomJsonFormat::Standard,
            ..DicomJsonReadOptions::default()
        },
    )
    .map(|object| object.into_inner())
    .map_err(|error| error.to_string())
}

/// Writes a data set as standard (PS3.18 F.2) DICOM JSON with hex keys.
pub fn dataset_to_standard_json(dataset: &InMemDicomObject) -> Result<String, String> {
    let json = super::json::write_dataset_as_dicom_json_with_options(
        dataset.clone(),
        dcmnorm_dictionary::uids::EXPLICIT_VR_LITTLE_ENDIAN,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            key_style: DicomJsonKeyStyle::Hex,
            omit_keyword_vm: true,
            ..Default::default()
        },
    )
    .map_err(|error| error.to_string())?;
    // The writer works on a file object; a C-FIND dataset has no file meta group.
    let mut value = super::json::parse_json(&json).map_err(|e| e.to_string())?;
    if let Some(object) = value.as_object_mut() {
        object.retain(|key, _| !key.starts_with("0002"));
    }
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

/// [`find_matches`] over standard DICOM JSON (PS3.18 F.2, as `readJson({format: "standard"})`
/// writes it): the Identifier and each candidate in, each pruned match out (hex keys). Empty
/// attributes in the Identifier (`{"vr": "PN"}`) are its return keys. For language bindings.
pub fn find_matches_json(
    identifier_json: &str,
    candidates_json: &[String],
    options: &FindMatchOptions,
) -> Result<Vec<String>, FindMatchJsonError> {
    let identifier = dataset_from_standard_json(identifier_json).map_err(|message| {
        FindMatchJsonError::InvalidJson {
            index: None,
            message,
        }
    })?;
    let candidates = candidates_json
        .iter()
        .enumerate()
        .map(|(index, json)| {
            dataset_from_standard_json(json).map_err(|message| FindMatchJsonError::InvalidJson {
                index: Some(index),
                message,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    find_matches(&identifier, &candidates, options)
        .map_err(FindMatchJsonError::InvalidKey)?
        .iter()
        .map(|dataset| {
            dataset_to_standard_json(dataset).map_err(|message| FindMatchJsonError::InvalidJson {
                index: None,
                message,
            })
        })
        .collect()
}

/// The value of a query key of VR `vr` given as text: empty for a return key, else read by VR as
/// `--set` does (`Rows=512` is the US 512, not the text "512"), so a VR with no text form (OB, OW,
/// ..., SQ) takes no matching value. The error does not name the key.
pub(super) fn query_value(vr: VR, text: &str) -> Result<dcmnorm_core::PrimitiveValue, String> {
    if text.is_empty() {
        return Ok(dcmnorm_core::PrimitiveValue::Empty);
    }
    super::dicom_edit::text_to_primitive(vr, text)
}

/// Builds a C-FIND Identifier from `KEY[=VALUE]` query keys, the way `findscu -k` takes them: a bare
/// `KEY` (or `KEY=`) is a return key, `KEY=VALUE` a matching key. A key may reach into a sequence,
/// written `ScheduledProcedureStepSequence>Modality` or dcmtk's `(0040,0100)[0].(0008,0060)` (only
/// item 0); keys into the same sequence share its one item, and a bare sequence key asks for the whole
/// sequence. Keys are DICOM keywords or tags (`(0008,0060)`, `00080060`, `0008,0060`). When a value
/// is not ASCII and no `SpecificCharacterSet` key is given, `SpecificCharacterSet` is set to
/// `ISO_IR 192` (UTF-8) so the Identifier can be encoded.
pub fn identifier_from_query_keys(keys: &[String]) -> Result<InMemDicomObject, String> {
    enum Node {
        Leaf(String),
        Sequence(std::collections::BTreeMap<Tag, Node>),
    }

    fn parse_path(key: &str) -> Result<Vec<Tag>, String> {
        let normalized = key.trim().replace("].", "]>");
        normalized
            .split('>')
            .map(|segment| {
                let segment = segment.trim();
                let segment = match segment.find('[') {
                    Some(open) => {
                        let index = segment[open..].trim_start_matches('[').trim_end_matches(']');
                        if index.trim() != "0" {
                            return Err(format!(
                                "query key '{key}': only item [0] of a sequence can be queried"
                            ));
                        }
                        &segment[..open]
                    }
                    None => segment,
                };
                StandardDataDictionary.parse_tag(segment).ok_or_else(|| {
                    format!(
                        "query key '{key}': '{segment}' is not a DICOM keyword or tag like (0008,0060)"
                    )
                })
            })
            .collect()
    }

    fn insert(
        tree: &mut std::collections::BTreeMap<Tag, Node>,
        path: &[Tag],
        value: &str,
        key: &str,
    ) -> Result<(), String> {
        let (tag, rest) = path.split_first().expect("a path has at least one tag");
        if rest.is_empty() {
            if !value.is_empty() && vr_of(*tag) == Some(VR::SQ) {
                return Err(format!("query key '{key}': a sequence takes no value"));
            }
            if vr_of(*tag) == Some(VR::SQ) {
                tree.entry(*tag)
                    .or_insert_with(|| Node::Sequence(Default::default()));
            } else {
                tree.insert(*tag, Node::Leaf(value.to_owned()));
            }
            return Ok(());
        }
        if vr_of(*tag) != Some(VR::SQ) {
            return Err(format!(
                "query key '{key}': {} is not a sequence",
                tag_keyword(*tag)
            ));
        }
        match tree
            .entry(*tag)
            .or_insert_with(|| Node::Sequence(Default::default()))
        {
            Node::Sequence(children) => insert(children, rest, value, key),
            Node::Leaf(_) => unreachable!("a sequence tag is never a leaf"),
        }
    }

    fn vr_of(tag: Tag) -> Option<VR> {
        StandardDataDictionary
            .by_tag(tag)
            .map(|entry| entry.vr().relaxed())
    }

    fn build(tree: std::collections::BTreeMap<Tag, Node>) -> Result<InMemDicomObject, String> {
        let mut object = InMemDicomObject::new_empty();
        for (tag, node) in tree {
            match node {
                Node::Leaf(value) => {
                    let vr = vr_of(tag).unwrap_or(VR::UN);
                    let primitive = query_value(vr, &value)
                        .map_err(|problem| format!("query key {}: {problem}", tag_keyword(tag)))?;
                    object.put(DataElement::new(tag, vr, Value::Primitive(primitive)));
                }
                Node::Sequence(children) => {
                    let items = if children.is_empty() {
                        Vec::new()
                    } else {
                        vec![build(children)?]
                    };
                    object.put(DataElement::new(
                        tag,
                        VR::SQ,
                        dcmnorm_core::value::DataSetSequence::from(items),
                    ));
                }
            }
        }
        Ok(object)
    }

    let mut tree = std::collections::BTreeMap::new();
    let mut non_ascii = false;
    for raw in keys {
        let (key, value) = raw.split_once('=').unwrap_or((raw.as_str(), ""));
        let path = parse_path(key)?;
        non_ascii |= !value.is_ascii();
        insert(&mut tree, &path, value, key)?;
    }
    let mut identifier = build(tree)?;
    // Without SpecificCharacterSet the default repertoire is ASCII and a non-ASCII value (a CJK
    // PatientName) could not be encoded; declare UTF-8 unless the caller chose a character set.
    if non_ascii && identifier.get(tags::SPECIFIC_CHARACTER_SET).is_none() {
        identifier.put_str(tags::SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192");
    }
    Ok(identifier)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sps(items: Vec<InMemDicomObject>) -> InMemElement {
        DataElement::new(
            tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE,
            VR::SQ,
            dcmnorm_core::value::DataSetSequence::from(items),
        )
    }

    fn worklist_item(
        name: &str,
        patient_id: &str,
        modality: &str,
        station: &str,
        date: &str,
        time: &str,
    ) -> InMemDicomObject {
        let mut step = InMemDicomObject::new_empty();
        step.put_str(tags::MODALITY, VR::CS, modality);
        step.put_str(tags::SCHEDULED_STATION_AE_TITLE, VR::AE, station);
        step.put_str(tags::SCHEDULED_PROCEDURE_STEP_START_DATE, VR::DA, date);
        step.put_str(tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, time);
        step.put_str(tags::SCHEDULED_PROCEDURE_STEP_ID, VR::SH, "SPS1");
        let mut item = InMemDicomObject::new_empty();
        item.put_str(tags::SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192");
        item.put_str(tags::PATIENT_NAME, VR::PN, name);
        item.put_str(tags::PATIENT_ID, VR::LO, patient_id);
        item.put_str(tags::ACCESSION_NUMBER, VR::SH, "ACC1");
        item.put_str(tags::STUDY_INSTANCE_UID, VR::UI, "1.2.3.4");
        item.put(sps(vec![step]));
        item
    }

    fn query(keys: &[(Tag, VR, &str)], step_keys: Option<&[(Tag, VR, &str)]>) -> InMemDicomObject {
        let mut identifier = InMemDicomObject::new_empty();
        for (tag, vr, value) in keys {
            identifier.put_str(*tag, *vr, *value);
        }
        if let Some(step_keys) = step_keys {
            let mut step = InMemDicomObject::new_empty();
            for (tag, vr, value) in step_keys {
                step.put_str(*tag, *vr, *value);
            }
            identifier.put(sps(vec![step]));
        }
        identifier
    }

    fn matches(identifier: &InMemDicomObject, candidate: &InMemDicomObject) -> bool {
        identifier_matches(identifier, candidate, &FindMatchOptions::default()).unwrap()
    }

    fn ct() -> InMemDicomObject {
        worklist_item("DOE^JANE", "P1", "CT", "CT1", "20261114", "093000")
    }

    #[test]
    fn universal_keys_match_everything() {
        let identifier = query(
            &[
                (tags::PATIENT_NAME, VR::PN, ""),
                (tags::PATIENT_ID, VR::LO, "*"),
                (tags::REQUESTED_PROCEDURE_ID, VR::SH, ""),
            ],
            Some(&[
                (tags::MODALITY, VR::CS, ""),
                (tags::SCHEDULED_STATION_AE_TITLE, VR::AE, ""),
            ]),
        );
        assert!(matches(&identifier, &ct()));
        // An empty sequence (no items) is universal too.
        let mut identifier = InMemDicomObject::new_empty();
        identifier.put(sps(vec![]));
        assert!(matches(&identifier, &InMemDicomObject::new_empty()));
    }

    #[test]
    fn single_value_wildcard_and_case() {
        let name = |value| query(&[(tags::PATIENT_NAME, VR::PN, value)], None);
        assert!(matches(&name("DOE^JANE"), &ct()));
        assert!(
            matches(&name("doe^jane"), &ct()),
            "PN is case-insensitive by default"
        );
        assert!(matches(&name("DOE*"), &ct()));
        assert!(matches(&name("D?E^*"), &ct()));
        assert!(!matches(&name("SMITH*"), &ct()));
        assert!(!matches(&name("DOE"), &ct()), "no component-wise matching");
        let strict = FindMatchOptions {
            case_insensitive_person_names: false,
            ..Default::default()
        };
        assert!(!identifier_matches(&name("doe^jane"), &ct(), &strict).unwrap());

        let id = |value| query(&[(tags::PATIENT_ID, VR::LO, value)], None);
        assert!(matches(&id("P1"), &ct()));
        assert!(!matches(&id("p1"), &ct()), "LO is literal by default");
        let fold = FindMatchOptions {
            case_insensitive_text: true,
            ..Default::default()
        };
        assert!(identifier_matches(&id("p1"), &ct(), &fold).unwrap());
        assert!(matches(&id("P2\\P1"), &ct()), "a list means any of");
        // A candidate without the attribute never matches a non-universal key.
        let mut bare = ct();
        bare.remove_element(tags::PATIENT_ID);
        assert!(!matches(&id("P1"), &bare));
        assert!(matches(&id(""), &bare));
    }

    #[test]
    fn sequence_keys_are_anded_and_ae_is_case_sensitive() {
        let step = |keys: &[(Tag, VR, &str)]| query(&[], Some(keys));
        assert!(matches(&step(&[(tags::MODALITY, VR::CS, "CT")]), &ct()));
        assert!(!matches(&step(&[(tags::MODALITY, VR::CS, "MR")]), &ct()));
        assert!(matches(&step(&[(tags::MODALITY, VR::CS, "MR\\CT")]), &ct()));
        assert!(matches(
            &step(&[
                (tags::MODALITY, VR::CS, "CT"),
                (tags::SCHEDULED_STATION_AE_TITLE, VR::AE, "CT1")
            ]),
            &ct()
        ));
        assert!(!matches(
            &step(&[
                (tags::MODALITY, VR::CS, "CT"),
                (tags::SCHEDULED_STATION_AE_TITLE, VR::AE, "CT2")
            ]),
            &ct()
        ));
        let fold = FindMatchOptions {
            case_insensitive_text: true,
            ..Default::default()
        };
        assert!(!identifier_matches(
            &step(&[(tags::SCHEDULED_STATION_AE_TITLE, VR::AE, "ct1")]),
            &ct(),
            &fold
        )
        .unwrap());
        // The candidate has no SPS sequence at all.
        let mut bare = ct();
        bare.remove_element(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE);
        assert!(!matches(&step(&[(tags::MODALITY, VR::CS, "CT")]), &bare));
        // Any one of several candidate items may match.
        let mut two = ct();
        let mut mr = InMemDicomObject::new_empty();
        mr.put_str(tags::MODALITY, VR::CS, "MR");
        let first = two
            .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()[0]
            .clone();
        two.put(sps(vec![mr, first]));
        assert!(matches(&step(&[(tags::MODALITY, VR::CS, "CT")]), &two));
    }

    #[test]
    fn date_and_time_ranges() {
        let date = |value| {
            query(
                &[],
                Some(&[(tags::SCHEDULED_PROCEDURE_STEP_START_DATE, VR::DA, value)]),
            )
        };
        assert!(matches(&date("20261114"), &ct()));
        assert!(matches(&date("20261101-20261130"), &ct()));
        assert!(matches(&date("20261114-"), &ct()));
        assert!(matches(&date("-20261114"), &ct()));
        assert!(!matches(&date("20261115-"), &ct()));
        assert!(!matches(&date("-20261113"), &ct()));
        assert!(matches(&date("2026.11.14"), &ct()));
        for bad in ["2026-11-14", "202611", "x-y", "-"] {
            let error =
                identifier_matches(&date(bad), &ct(), &FindMatchOptions::default()).unwrap_err();
            assert_eq!(
                error.key, "ScheduledProcedureStepSequence>ScheduledProcedureStepStartDate",
                "{bad}"
            );
        }

        let time = |value| {
            query(
                &[],
                Some(&[(tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, value)]),
            )
        };
        assert!(matches(&time("09-10"), &ct()));
        assert!(matches(&time("0930"), &ct()));
        assert!(matches(&time("093000-"), &ct()));
        assert!(!matches(&time("10-"), &ct()));
        assert!(!matches(&time("-0929"), &ct()));

        // Both ranges: one date-time range. 20261114 0930 is after 20261113 2200 and before 20261114 1000.
        let both = |d, t| {
            query(
                &[],
                Some(&[
                    (tags::SCHEDULED_PROCEDURE_STEP_START_DATE, VR::DA, d),
                    (tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, t),
                ]),
            )
        };
        assert!(matches(&both("20261113-20261114", "2200-1000"), &ct()));
        // Matched separately, 0930 would fail 2200-2300; as one range it is inside.
        assert!(matches(&both("20261113-20261114", "2200-2300"), &ct()));
        assert!(!matches(&both("20261113-20261114", "2200-0900"), &ct()));
        assert!(matches(&both("20261114-", "0900-"), &ct()));
        assert!(!matches(&both("20261114-", "0931-"), &ct()));
        // Only the date is a range: matched independently.
        assert!(matches(&both("20261114-", "0930"), &ct()));
        // A candidate without the date never matches a date key.
        let mut undated = ct();
        undated.put(sps(vec![InMemDicomObject::new_empty()]));
        assert!(!matches(&date("20261114"), &undated));
        assert!(!matches(&both("20261113-20261114", "2200-1000"), &undated));
    }

    #[test]
    fn uid_lists() {
        let uid = |value| query(&[(tags::STUDY_INSTANCE_UID, VR::UI, value)], None);
        assert!(matches(&uid("1.2.3.4"), &ct()));
        assert!(matches(&uid("9.9\\1.2.3.4"), &ct()));
        assert!(!matches(&uid("1.2.3"), &ct()));
        assert!(!matches(&uid("1.2.3.*"), &ct()), "no wildcards on UIDs");
    }

    #[test]
    fn pruning_returns_only_requested_keys() {
        let identifier = query(
            &[
                (tags::PATIENT_NAME, VR::PN, ""),
                (tags::PATIENT_SEX, VR::CS, ""),
            ],
            Some(&[
                (tags::MODALITY, VR::CS, "CT"),
                (tags::SCHEDULED_STATION_NAME, VR::SH, ""),
            ]),
        );
        let pruned = prune_to_requested_keys(&identifier, &ct());
        let keys: Vec<Tag> = pruned.iter().map(|e| e.tag()).collect();
        assert_eq!(
            keys,
            vec![
                tags::SPECIFIC_CHARACTER_SET,
                tags::PATIENT_NAME,
                tags::PATIENT_SEX,
                tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE
            ]
        );
        assert_eq!(
            pruned.get(tags::PATIENT_NAME).unwrap().to_str().unwrap(),
            "DOE^JANE"
        );
        // Asked for, not in the item: present and empty (type 2).
        assert_eq!(pruned.get(tags::PATIENT_SEX).unwrap().vr(), VR::CS);
        assert_eq!(pruned.get(tags::PATIENT_SEX).unwrap().to_str().unwrap(), "");
        let step = &pruned
            .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()[0];
        let step_keys: Vec<Tag> = step.iter().map(|e| e.tag()).collect();
        assert_eq!(
            step_keys,
            vec![tags::MODALITY, tags::SCHEDULED_STATION_NAME]
        );

        // A sequence asked for with no items comes back whole.
        let mut whole = InMemDicomObject::new_empty();
        whole.put(sps(vec![]));
        let pruned = prune_to_requested_keys(&whole, &ct());
        let step = &pruned
            .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()[0];
        assert_eq!(step.len(), 5);
    }

    #[test]
    fn key_paths_for_logs() {
        let identifier = query(
            &[
                (tags::SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192"),
                (tags::PATIENT_NAME, VR::PN, "DOE*"),
            ],
            Some(&[(tags::MODALITY, VR::CS, "CT")]),
        );
        assert_eq!(
            find_query_key_paths(&identifier),
            vec![
                "PatientName",
                "ScheduledProcedureStepSequence",
                "ScheduledProcedureStepSequence>Modality"
            ]
        );
    }

    #[test]
    fn json_round_trip_with_return_keys() {
        let identifier = r#"{
            "00100010": {"vr": "PN"},
            "00100020": {"vr": "LO", "Value": ["P1"]},
            "00400100": {"vr": "SQ", "Value": [{
                "00080060": {"vr": "CS", "Value": ["CT"]},
                "00400002": {"vr": "DA", "Value": ["20261114-20261115"]},
                "00400001": {"vr": "AE"}
            }]}
        }"#;
        let candidate = dataset_to_standard_json(&ct()).unwrap();
        let other = dataset_to_standard_json(&worklist_item(
            "ROE^RICHARD",
            "P2",
            "MR",
            "MR1",
            "20261114",
            "100000",
        ))
        .unwrap();
        let out = find_matches_json(
            identifier,
            &[candidate, other],
            &FindMatchOptions::default(),
        )
        .unwrap();
        assert_eq!(out.len(), 1);
        let value: serde_json::Value = serde_json::from_str(&out[0]).unwrap();
        assert_eq!(value["00100010"]["Value"][0]["Alphabetic"], "DOE^JANE");
        assert_eq!(value["00400100"]["Value"][0]["00400001"]["Value"][0], "CT1");
        // Plain PS3.18 JSON: no file meta group, no Keyword/VM members.
        let object = value.as_object().unwrap();
        assert!(object.keys().all(|key| !key.starts_with("0002")), "{value}");
        assert!(value["00100010"].get("Keyword").is_none(), "{value}");
        assert!(
            value.get("00080050").is_none(),
            "AccessionNumber was not asked for"
        );

        let bad = r#"{"00400100": {"vr": "SQ", "Value": [{"00400002": {"vr": "DA", "Value": ["nope"]}}]}}"#;
        assert!(matches!(
            find_matches_json(
                bad,
                &[dataset_to_standard_json(&ct()).unwrap()],
                &FindMatchOptions::default()
            ),
            Err(FindMatchJsonError::InvalidKey(_))
        ));
    }

    #[test]
    fn a_star_in_the_pattern_is_always_a_wildcard() {
        assert!(wildcard_matches("*A", "BA").unwrap());
        assert!(wildcard_matches("*A", "*BA").unwrap());
        assert!(wildcard_matches("*", "*").unwrap());
        assert!(!wildcard_matches("*A", "*AB").unwrap());
    }

    #[test]
    fn a_pathological_wildcard_is_refused_not_silently_unmatched() {
        // `*` + a long literal that fails only at its last character, against a long value: the
        // matcher would restart the literal at every position.
        let value = "a".repeat(4096);
        let pattern = format!("*{}b", "a".repeat(2048));
        let error = wildcard_matches(&pattern, &value).unwrap_err();
        assert!(error.contains("too costly"), "{error}");
        // Through the matcher it is an error on the key, so an SCP refuses the query.
        let mut candidate = ct();
        candidate.put_str(tags::PATIENT_ID, VR::LO, &value);
        let identifier = query(&[(tags::PATIENT_ID, VR::LO, &pattern)], None);
        let error =
            identifier_matches(&identifier, &candidate, &FindMatchOptions::default()).unwrap_err();
        assert_eq!(error.key, "PatientID");
        // Ordinary wildcards stay cheap.
        assert!(wildcard_matches("*aab", &format!("{}b", "a".repeat(4096))).unwrap());
    }

    #[test]
    fn a_combined_date_time_range_needs_the_candidate_time() {
        let both = query(
            &[],
            Some(&[
                (
                    tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
                    VR::DA,
                    "20261114-20261115",
                ),
                (
                    tags::SCHEDULED_PROCEDURE_STEP_START_TIME,
                    VR::TM,
                    "0900-1700",
                ),
            ]),
        );
        let on_15th = |time: Option<&str>| {
            let mut step = InMemDicomObject::new_empty();
            step.put_str(
                tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
                VR::DA,
                "20261115",
            );
            if let Some(time) = time {
                step.put_str(tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, time);
            }
            let mut item = ct();
            item.put(sps(vec![step]));
            item
        };
        assert!(
            matches(&both, &on_15th(Some("000000"))),
            "a real midnight is inside"
        );
        assert!(
            !matches(&both, &on_15th(None)),
            "an absent TM is not midnight"
        );
        assert!(
            !matches(&both, &on_15th(Some(""))),
            "an empty TM is not midnight"
        );
        assert!(
            !matches(&both, &on_15th(Some("ab"))),
            "a malformed TM is no time"
        );
    }

    #[test]
    fn a_non_ascii_candidate_time_does_not_panic() {
        let time = |value| {
            query(
                &[],
                Some(&[(tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, value)]),
            )
        };
        let mut step = InMemDicomObject::new_empty();
        // The cut after 4 bytes would fall inside the 'é'.
        step.put_str(tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, "093é00");
        let mut candidate = ct();
        candidate.put(sps(vec![step]));
        assert!(!matches(&time("0930-1000"), &candidate));
        assert!(!matches(&time("09-10"), &candidate));
        let mut step = InMemDicomObject::new_empty();
        step.put_str(
            tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
            VR::DA,
            "2026é114",
        );
        let mut candidate = ct();
        candidate.put(sps(vec![step]));
        let date = query(
            &[],
            Some(&[(
                tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
                VR::DA,
                "20261101-20261130",
            )]),
        );
        assert!(!matches(&date, &candidate));
    }

    #[test]
    fn impossible_dates_and_reversed_ranges_are_errors() {
        let date = |value| {
            query(
                &[],
                Some(&[(tags::SCHEDULED_PROCEDURE_STEP_START_DATE, VR::DA, value)]),
            )
        };
        for bad in [
            "20260230",
            "20261301",
            "20261100",
            "20261115-20261114",
            "20250229",
        ] {
            let error =
                identifier_matches(&date(bad), &ct(), &FindMatchOptions::default()).unwrap_err();
            assert_eq!(
                error.key, "ScheduledProcedureStepSequence>ScheduledProcedureStepStartDate",
                "{bad}"
            );
        }
        assert!(matches(&date("20240229-20261231"), &ct()), "leap day");

        let both = |d, t| {
            query(
                &[],
                Some(&[
                    (tags::SCHEDULED_PROCEDURE_STEP_START_DATE, VR::DA, d),
                    (tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, t),
                ]),
            )
        };
        // Same day, end time before start time: reversed once combined.
        let error = identifier_matches(
            &both("20261114-20261114", "1000-0900"),
            &ct(),
            &FindMatchOptions::default(),
        )
        .unwrap_err();
        assert_eq!(
            error.key,
            "ScheduledProcedureStepSequence>ScheduledProcedureStepStartDate"
        );
        // An overnight range stays valid.
        assert!(matches(&both("20261113-20261114", "2200-1000"), &ct()));
    }

    #[test]
    fn a_malformed_candidate_date_never_matches_a_range() {
        let from = query(
            &[],
            Some(&[(
                tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
                VR::DA,
                "20261101-",
            )]),
        );
        let on = |date| worklist_item("DOE^JANE", "P1", "CT", "CT1", date, "093000");
        assert!(matches(&from, &on("20261130")));
        assert!(!matches(&from, &on("20261131")), "no 31 November");
        assert!(!matches(&from, &on("2026113")), "too short");
    }

    #[test]
    fn invalid_times_and_date_times_are_errors_even_with_no_candidates() {
        let time = |value| {
            query(
                &[],
                Some(&[(tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, value)]),
            )
        };
        for bad in ["250000", "0960", "093061", "1000-0900", "24"] {
            let error = find_matches(&time(bad), &[], &FindMatchOptions::default()).unwrap_err();
            assert_eq!(
                error.key, "ScheduledProcedureStepSequence>ScheduledProcedureStepStartTime",
                "{bad}"
            );
        }
        for good in ["235960", "0900-1000", "10-1015", "-0900", "0930-"] {
            assert!(
                find_matches(&time(good), &[], &FindMatchOptions::default()).is_ok(),
                "{good}"
            );
        }
        // A candidate time that is no time of day never matches.
        let late = worklist_item("DOE^JANE", "P1", "CT", "CT1", "20261114", "250000");
        assert!(!matches(&time("0000-2359"), &late));

        let datetime = |value| query(&[(Tag(0x0040, 0xA120), VR::DT, value)], None);
        for bad in [
            "20260230",
            "202613",
            "20261114250000",
            "20261115-20261114",
            "20261114090000+0500",
            "20261114090000-0500",
        ] {
            let error =
                find_matches(&datetime(bad), &[], &FindMatchOptions::default()).unwrap_err();
            assert_eq!(error.key, "DateTime", "{bad}");
        }
        let offset = find_matches(
            &datetime("20261114090000-0500"),
            &[],
            &FindMatchOptions::default(),
        )
        .unwrap_err();
        assert!(offset.message.contains("UTC offsets"), "{}", offset.message);
        for good in [
            "2026",
            "20261114-20261115",
            "202611140900-",
            "-20261114093000.5",
        ] {
            assert!(
                find_matches(&datetime(good), &[], &FindMatchOptions::default()).is_ok(),
                "{good}"
            );
        }
    }

    #[test]
    fn a_worklist_record_with_no_scheduled_step_answers_no_worklist_query() {
        let identifier = query(
            &[(tags::PATIENT_ID, VR::LO, "")],
            Some(&[(tags::SCHEDULED_PROCEDURE_STEP_ID, VR::SH, "")]),
        );
        let mut empty_steps = ct();
        empty_steps.put(sps(vec![]));
        let mut no_steps = ct();
        no_steps.remove_element(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE);
        let found = find_matches(
            &identifier,
            &[empty_steps.clone(), no_steps, ct()],
            &FindMatchOptions::default(),
        )
        .unwrap();
        assert_eq!(found.len(), 1, "only the record with a step");
        let steps = found[0]
            .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
            .and_then(|element| element.items())
            .unwrap();
        assert_eq!(steps.len(), 1);
        // A query without the step sequence still finds the record.
        let by_patient = query(&[(tags::PATIENT_ID, VR::LO, "P1")], None);
        assert_eq!(
            find_matches(&by_patient, &[empty_steps], &FindMatchOptions::default())
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn a_bad_time_in_a_combined_range_names_the_time_key() {
        let both = query(
            &[],
            Some(&[
                (
                    tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
                    VR::DA,
                    "20261113-20261114",
                ),
                (tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, "09-nope"),
            ]),
        );
        let error = identifier_matches(&both, &ct(), &FindMatchOptions::default()).unwrap_err();
        assert_eq!(
            error.key,
            "ScheduledProcedureStepSequence>ScheduledProcedureStepStartTime"
        );
    }

    #[test]
    fn the_identifier_is_validated_before_any_candidate() {
        let bad = query(
            &[],
            Some(&[(
                tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
                VR::DA,
                "2026-11-14",
            )]),
        );
        // No candidates at all, and a candidate without the sequence: still an error.
        assert!(find_matches(&bad, &[], &FindMatchOptions::default()).is_err());
        let mut no_steps = ct();
        no_steps.remove_element(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE);
        assert!(identifier_matches(&bad, &no_steps, &FindMatchOptions::default()).is_err());
        assert!(find_matches(&bad, &[no_steps], &FindMatchOptions::default()).is_err());
        // A valid query against no candidates is a successful empty result.
        let good = query(
            &[],
            Some(&[(
                tags::SCHEDULED_PROCEDURE_STEP_START_DATE,
                VR::DA,
                "20261114",
            )]),
        );
        assert!(find_matches(&good, &[], &FindMatchOptions::default())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn each_worklist_response_carries_one_scheduled_procedure_step() {
        let step = |modality: &str, id: &str| {
            let mut step = InMemDicomObject::new_empty();
            step.put_str(tags::MODALITY, VR::CS, modality);
            step.put_str(tags::SCHEDULED_PROCEDURE_STEP_ID, VR::SH, id);
            step
        };
        let mut two_steps = ct();
        two_steps.put(sps(vec![
            step("CT", "S1"),
            step("MR", "S2"),
            step("CT", "S3"),
        ]));
        let step_ids = |found: &InMemDicomObject| -> Vec<String> {
            found
                .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
                .unwrap()
                .items()
                .unwrap()
                .iter()
                .map(|item| {
                    item.get(tags::SCHEDULED_PROCEDURE_STEP_ID)
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .trim()
                        .to_owned()
                })
                .collect()
        };
        let ct_query = query(
            &[(tags::PATIENT_NAME, VR::PN, "")],
            Some(&[
                (tags::MODALITY, VR::CS, "CT"),
                (tags::SCHEDULED_PROCEDURE_STEP_ID, VR::SH, ""),
            ]),
        );
        let found = find_matches(
            &ct_query,
            &[two_steps.clone()],
            &FindMatchOptions::default(),
        )
        .unwrap();
        let ids: Vec<Vec<String>> = found.iter().map(step_ids).collect();
        assert_eq!(ids, vec![vec!["S1".to_owned()], vec!["S3".to_owned()]]);

        let any_step = query(
            &[(tags::PATIENT_NAME, VR::PN, "")],
            Some(&[(tags::SCHEDULED_PROCEDURE_STEP_ID, VR::SH, "")]),
        );
        let found = find_matches(
            &any_step,
            &[two_steps.clone()],
            &FindMatchOptions::default(),
        )
        .unwrap();
        assert_eq!(found.len(), 3);
        assert!(found.iter().all(|found| step_ids(found).len() == 1));

        // Without a ScheduledProcedureStepSequence key nothing is split.
        let by_name = query(&[(tags::PATIENT_NAME, VR::PN, "DOE^JANE")], None);
        assert_eq!(
            find_matches(&by_name, &[two_steps], &FindMatchOptions::default())
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn a_bulk_data_uri_is_refused_in_find_json() {
        let path = std::env::temp_dir().join(format!("dcmnorm-cfind-{}.bin", std::process::id()));
        std::fs::write(&path, b"secret!!").unwrap();
        let uri = format!("file://{}", path.display());
        let top = format!(
            r#"{{"00100010":{{"vr":"PN"}},"00420011":{{"vr":"OB","BulkDataURI":"{uri}"}}}}"#
        );
        let nested = format!(
            r#"{{"00400100":{{"vr":"SQ","Value":[{{"00420011":{{"vr":"OB","BulkDataURI":"{uri}"}}}}]}}}}"#
        );
        for json in [&top, &nested] {
            let error = dataset_from_standard_json(json).unwrap_err();
            assert!(error.contains("BulkDataURI"), "{error}");
            assert!(find_matches_json(json, &[], &FindMatchOptions::default()).is_err());
            assert!(find_matches_json(
                "{}",
                std::slice::from_ref(json),
                &FindMatchOptions::default()
            )
            .is_err());
        }
        // InlineBinary is fine.
        let inline = r#"{"00420011":{"vr":"OB","InlineBinary":"AAE="}}"#;
        assert!(dataset_from_standard_json(inline).is_ok());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn non_ascii_query_keys_get_a_character_set() {
        let charset = |keys: &[&str]| {
            let keys: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
            let identifier = identifier_from_query_keys(&keys).unwrap();
            let mut encoded = Vec::new();
            identifier
                .write_dataset_with_ts(
                    &mut encoded,
                    dcmnorm_encoding::TransferSyntaxIndex::get(
                        &dcmnorm_transcode::TransferSyntaxRegistry,
                        dcmnorm_dictionary::uids::EXPLICIT_VR_LITTLE_ENDIAN,
                    )
                    .unwrap(),
                )
                .expect("the Identifier encodes");
            identifier
                .get(tags::SPECIFIC_CHARACTER_SET)
                .map(|element| element.to_str().unwrap().trim().to_owned())
        };
        assert_eq!(
            charset(&["PatientName=张^伟"]),
            Some("ISO_IR 192".to_owned())
        );
        assert_eq!(
            charset(&["ScheduledProcedureStepSequence>ScheduledPerformingPhysicianName=张*"]),
            Some("ISO_IR 192".to_owned())
        );
        assert_eq!(
            charset(&["PatientName=MÜLLER*", "SpecificCharacterSet=ISO_IR 100"]),
            Some("ISO_IR 100".to_owned()),
            "an explicit character set is kept"
        );
        assert_eq!(charset(&["PatientName=DOE*"]), None, "ASCII needs none");
    }

    #[test]
    fn binary_query_keys_are_built_in_their_vr() {
        let identifier = identifier_from_query_keys(&[
            "Rows=512".to_owned(),
            "Columns".to_owned(),
            "PatientWeight=70.5".to_owned(),
        ])
        .unwrap();
        let rows = identifier.get(tags::ROWS).unwrap();
        assert_eq!(rows.vr(), VR::US);
        assert_eq!(rows.uint16_slice().unwrap(), &[512]);
        let mut encoded = Vec::new();
        identifier
            .write_dataset_with_ts(
                &mut encoded,
                dcmnorm_encoding::TransferSyntaxIndex::get(
                    &dcmnorm_transcode::TransferSyntaxRegistry,
                    dcmnorm_dictionary::uids::EXPLICIT_VR_LITTLE_ENDIAN,
                )
                .unwrap(),
            )
            .unwrap();
        // (0028,0010) US, length 2, value 512 little-endian.
        let rows_bytes = [0x28, 0x00, 0x10, 0x00, b'U', b'S', 0x02, 0x00, 0x00, 0x02];
        assert!(encoded.windows(rows_bytes.len()).any(|w| w == rows_bytes));
        assert!(identifier
            .get(tags::COLUMNS)
            .unwrap()
            .value()
            .primitive()
            .is_some_and(|v| matches!(v, dcmnorm_core::PrimitiveValue::Empty)));
        // DS stays text.
        assert_eq!(
            identifier
                .get(tags::PATIENT_WEIGHT)
                .unwrap()
                .to_str()
                .unwrap(),
            "70.5"
        );
        for bad in ["Rows=lots", "Rows=70000", "PixelData=1"] {
            assert!(
                identifier_from_query_keys(&[bad.to_owned()]).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn identifier_from_query_keys_nests_both_path_syntaxes() {
        let keys: Vec<String> = [
            "PatientName",
            "PatientID=P1",
            "ScheduledProcedureStepSequence>Modality=CT",
            "(0040,0100)[0].(0040,0002)=20261114-",
            "ScheduledProcedureStepSequence>ScheduledProtocolCodeSequence",
        ]
        .iter()
        .map(|k| k.to_string())
        .collect();
        let identifier = identifier_from_query_keys(&keys).unwrap();
        assert!(identifier
            .get(tags::PATIENT_NAME)
            .unwrap()
            .to_str()
            .unwrap()
            .is_empty());
        assert_eq!(
            identifier.get(tags::PATIENT_ID).unwrap().to_str().unwrap(),
            "P1"
        );
        let steps = identifier
            .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
            .unwrap()
            .items()
            .unwrap();
        assert_eq!(steps.len(), 1);
        assert_eq!(
            steps[0].get(tags::MODALITY).unwrap().to_str().unwrap(),
            "CT"
        );
        assert_eq!(steps[0].get(tags::MODALITY).unwrap().vr(), VR::CS);
        assert_eq!(
            steps[0]
                .get(tags::SCHEDULED_PROCEDURE_STEP_START_DATE)
                .unwrap()
                .to_str()
                .unwrap(),
            "20261114-"
        );
        let protocol = steps[0]
            .get(tags::SCHEDULED_PROTOCOL_CODE_SEQUENCE)
            .unwrap();
        assert_eq!(protocol.items().unwrap().len(), 0);
        assert_eq!(
            find_query_key_paths(&identifier),
            find_query_key_paths(&identifier_from_query_keys(&keys).unwrap())
        );

        for bad in [
            "PatientName>Modality",
            "(0040,0100)[1].(0008,0060)",
            "NotAKeyword",
            "ScheduledProcedureStepSequence=CT",
        ] {
            assert!(
                identifier_from_query_keys(&[bad.to_owned()]).is_err(),
                "{bad}"
            );
        }
    }

    fn keys_match(keys: &[&str], candidate: &[&str], options: FindMatchOptions) -> bool {
        let object = |keys: &[&str]| {
            identifier_from_query_keys(&keys.iter().map(|k| (*k).to_owned()).collect::<Vec<_>>())
                .unwrap()
        };
        identifier_matches(&object(keys), &object(candidate), &options).unwrap()
    }

    #[test]
    fn study_date_and_time_ranges_match_separately_unless_combined() {
        let keys = ["StudyDate=20060705-20060707", "StudyTime=1000-1800"];
        let combined = FindMatchOptions {
            combined_date_time: true,
            ..Default::default()
        };
        // The standard's own example (C.2.2.2.5.4): 9:00 on the second of the three days.
        let early = ["StudyDate=20060706", "StudyTime=0900"];
        assert!(!keys_match(&keys, &early, FindMatchOptions::default()));
        assert!(keys_match(&keys, &early, combined));
        let within = ["StudyDate=20060706", "StudyTime=1100"];
        assert!(keys_match(&keys, &within, FindMatchOptions::default()));
        assert!(keys_match(&keys, &within, combined));
        // A worklist's are combined either way (K.6.1.2.2).
        let worklist = [
            "ScheduledProcedureStepStartDate=20060705-20060707",
            "ScheduledProcedureStepStartTime=1000-1800",
        ];
        let step = [
            "ScheduledProcedureStepStartDate=20060706",
            "ScheduledProcedureStepStartTime=0900",
        ];
        assert!(keys_match(&worklist, &step, FindMatchOptions::default()));
    }

    #[test]
    fn negotiated_empty_and_multiple_values() {
        let options = FindMatchOptions {
            empty_value: true,
            multiple_value: true,
            ..Default::default()
        };
        let default = FindMatchOptions::default();
        for (key, candidate, negotiated, otherwise) in [
            ("AccessionNumber=\"\"", "AccessionNumber", true, false),
            ("AccessionNumber=\"\"", "PatientID=1", true, false),
            ("AccessionNumber=\"\"", "AccessionNumber=A1", false, false),
            (
                "ModalitiesInStudy=CT\\PT",
                "ModalitiesInStudy=PT\\CT\\SR",
                true,
                true,
            ),
            (
                "ModalitiesInStudy=CT\\PT",
                "ModalitiesInStudy=CT",
                false,
                true,
            ),
            (
                "ModalitiesInStudy=CT\\PT",
                "ModalitiesInStudy=MR",
                false,
                false,
            ),
            // A UID list is any of them, whatever was negotiated.
            (
                "StudyInstanceUID=1.2\\1.3",
                "StudyInstanceUID=1.3",
                true,
                true,
            ),
        ] {
            assert_eq!(
                keys_match(&[key], &[candidate], options),
                negotiated,
                "{key} {candidate}"
            );
            assert_eq!(
                keys_match(&[key], &[candidate], default),
                otherwise,
                "{key} {candidate}"
            );
        }
    }

    #[test]
    fn a_missing_value_matches_only_when_asked_to() {
        let options = FindMatchOptions {
            match_missing_values: true,
            combined_date_time: true,
            ..Default::default()
        };
        let keys = [
            "AccessionNumber=A1",
            "StudyDate=20060705-20060707",
            "StudyTime=1000-1800",
        ];
        let unknown = ["AccessionNumber", "StudyDate=20060706"];
        assert!(keys_match(&keys, &unknown, options));
        assert!(!keys_match(&keys, &unknown, FindMatchOptions::default()));
        assert!(!keys_match(&keys, &["AccessionNumber=B2"], options));
    }
}
