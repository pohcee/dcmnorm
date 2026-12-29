//! The keys of a C-FIND Identifier sorted out for an application that searches an index of its own: for each key which
//! type of matching it asks for (PS3.4 C.2.2.2) and its value taken apart, so that the application doesn't have to know
//! that `20261201-` is a range, `SMI*` a wildcard and `1.2\1.3` a list.

use dcmnorm_core::header::Header;
use dcmnorm_core::value::Value;
use dcmnorm_core::{Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{InMemDicomObject, InMemElement};

use super::find_matching::{
    combined_pairs, date_range, datetime_range, element_text, fill_time, has_empty_value_matching,
    is_calendar_date, is_control_key, pad_time, standalone_time_range, tag_keyword, time_range,
    trim_padding, EMPTY_VALUE_KEY,
};

/// The options of a C-FIND that the two sides agree on in association negotiation (SOP Class Extended Negotiation,
/// PS3.4 C.5.1.1). Without it none of them applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct FindNegotiation {
    /// Relational queries: keys of any level, without a unique key for each level above (C.4.1.2.2.1).
    pub relational: bool,
    /// A date range and a time range of the same thing are one range of date-times (C.2.2.2.5.4).
    pub combined_date_time: bool,
    /// Person names are matched by meaning (by sound, whatever the order of the parts, ...), not literally.
    pub fuzzy_names: bool,
    /// Times are in the Identifier's Timezone Offset From UTC (0008,0201).
    pub timezone: bool,
    /// Query/Retrieve View (0008,0053): instances as classic or as enhanced multi-frame ones.
    pub enhanced_multi_frame: bool,
    /// A key of two quotation marks (`""`) matches what has no value (C.2.2.2.7).
    pub empty_value: bool,
    /// Of a key with several values each must match (C.2.2.2.8).
    pub multiple_value: bool,
}

/// The options in the order of their bytes in the sub-item, with their camelCase and snake_case names.
const NEGOTIATION_NAMES: [(&str, &str); 7] = [
    ("relational", "relational"),
    ("combinedDateTime", "combined_date_time"),
    ("fuzzyNames", "fuzzy_names"),
    ("timezone", "timezone"),
    ("enhancedMultiFrame", "enhanced_multi_frame"),
    ("emptyValue", "empty_value"),
    ("multipleValue", "multiple_value"),
];

impl FindNegotiation {
    fn flags(self) -> [bool; 7] {
        [
            self.relational,
            self.combined_date_time,
            self.fuzzy_names,
            self.timezone,
            self.enhanced_multi_frame,
            self.empty_value,
            self.multiple_value,
        ]
    }

    fn flag_mut(&mut self, index: usize) -> &mut bool {
        match index {
            0 => &mut self.relational,
            1 => &mut self.combined_date_time,
            2 => &mut self.fuzzy_names,
            3 => &mut self.timezone,
            4 => &mut self.enhanced_multi_frame,
            5 => &mut self.empty_value,
            _ => &mut self.multiple_value,
        }
    }

    /// The Service-class-application-information of the sub-item (Table C.5-1).
    pub fn to_bytes(self) -> [u8; 7] {
        self.flags().map(u8::from)
    }

    /// Reads what [`Self::to_bytes`] writes; a missing byte is `false`, one too many is ignored.
    pub fn from_bytes(bytes: &[u8]) -> Self {
        let mut negotiation = Self::default();
        for (index, byte) in bytes.iter().take(NEGOTIATION_NAMES.len()).enumerate() {
            *negotiation.flag_mut(index) = *byte == 1;
        }
        negotiation
    }

    /// From the options' names, as the bindings and `dcmtalk` take them: `combinedDateTime`, `combined_date_time` or
    /// `combined-date-time`.
    pub fn from_names<S: AsRef<str>>(names: &[S]) -> Result<Self, String> {
        let mut negotiation = Self::default();
        for name in names {
            let name = name.as_ref().replace('-', "_");
            let index = NEGOTIATION_NAMES
                .iter()
                .position(|(camel, snake)| name == *camel || name == *snake)
                .ok_or_else(|| {
                    let known = NEGOTIATION_NAMES.map(|(camel, _)| camel).join(", ");
                    format!("unknown C-FIND negotiation option {name:?} (expected {known})")
                })?;
            *negotiation.flag_mut(index) = true;
        }
        Ok(negotiation)
    }

    /// The names of the options that are set, in camelCase (`snake_case`: in snake_case).
    pub fn names(self, snake_case: bool) -> Vec<&'static str> {
        NEGOTIATION_NAMES
            .iter()
            .zip(self.flags())
            .filter(|(_, set)| *set)
            .map(|((camel, snake), _)| if snake_case { *snake } else { *camel })
            .collect()
    }

    /// An object with every option, `true` or `false`.
    pub fn to_json(self, snake_case: bool) -> serde_json::Value {
        NEGOTIATION_NAMES
            .iter()
            .zip(self.flags())
            .map(|((camel, snake), set)| {
                let name = if snake_case { *snake } else { *camel };
                (name.to_owned(), serde_json::Value::Bool(set))
            })
            .collect::<serde_json::Map<_, _>>()
            .into()
    }
}

/// The type of matching a key asks for (PS3.4 C.2.2.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum FindKeyMatch {
    /// No value, or only `*`: matches everything. The requestor wants the attribute back.
    Universal,
    /// One value. Of a DA, TM or DT key it means a span of time, see [`FindKey::from`].
    Single,
    /// A text value with `*` (any characters, also none) or `?` (one character).
    Wildcard,
    /// A DA, TM or DT range: `A-B`, `A-` or `-B`.
    Range,
    /// Several values, any of which may match: a UID list, or a list of another kind, which the standard leaves
    /// undefined and archives read this way. A value of a text list may have wildcards.
    List,
    /// Several values, each of which must match: multiple value matching was negotiated.
    All,
    /// A sequence with matching keys in its item: one item of the entity's sequence must match them all.
    Sequence,
    /// Matches what has no value: empty value matching was negotiated.
    Empty,
    /// The value isn't valid for the key ([`FindKey::problem`] says why), such as a range that ends before it starts.
    /// A search that leaves the key out finds more than was asked for.
    Invalid,
}

impl FindKeyMatch {
    /// The name in the bindings: `universal`, `single`, `wildcard`, ...
    pub fn name(self) -> &'static str {
        match self {
            Self::Universal => "universal",
            Self::Single => "single",
            Self::Wildcard => "wildcard",
            Self::Range => "range",
            Self::List => "list",
            Self::All => "all",
            Self::Sequence => "sequence",
            Self::Empty => "empty",
            Self::Invalid => "invalid",
        }
    }
}

/// One key of a C-FIND Identifier, see [`find_keys`].
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct FindKey {
    /// The DICOM keyword, `(gggg,eeee)` for a private or unknown tag.
    pub keyword: String,
    pub tag: Tag,
    pub vr: VR,
    pub matching: FindKeyMatch,
    /// The value as it was sent, without padding. Empty for a universal key and a sequence.
    pub value: String,
    /// The values of a [`List`](FindKeyMatch::List) or [`All`](FindKeyMatch::All) key; the one value of a single or
    /// wildcard key. Empty for the others.
    pub values: Vec<String>,
    /// The first moment that a DA, TM or DT key covers, in full: `YYYYMMDD`, `HHMMSS.FFFFFF` or
    /// `YYYYMMDDHHMMSS.FFFFFF`. A single value has both ends too: the time `1130` is from `113000.000000` to
    /// `113059.999999`. `None` for an open end, and other keys.
    pub from: Option<String>,
    /// The last moment that a DA, TM or DT key covers, inclusive.
    pub to: Option<String>,
    /// The keys in the item of a sequence, also of a universal one.
    pub keys: Vec<FindKey>,
    /// What is wrong with an [`Invalid`](FindKeyMatch::Invalid) key. Has no patient data but the value itself.
    pub problem: Option<String>,
}

/// Every key of a C-FIND Identifier with the type of matching it asks for, by tag. `negotiated` is what the two sides
/// agreed on for the association. Not among the keys: Query/Retrieve Level, Specific Character Set and Timezone Offset
/// From UTC, which say how to read the others, and an empty Retrieve AE Title, which the SCP fills in.
pub fn find_keys(identifier: &InMemDicomObject, negotiated: &FindNegotiation) -> Vec<FindKey> {
    let combined = combined_pairs(identifier, negotiated.combined_date_time);
    identifier
        .iter()
        .filter(|element| !is_context_key(element))
        .map(|element| {
            // An overnight time range is valid together with its date range only.
            let half_of_combined = combined
                .iter()
                .any(|(_, time_tag, ..)| *time_tag == element.tag());
            find_key(element, negotiated, half_of_combined)
        })
        .collect()
}

/// Whether the attribute is no key for the application: it says how to read the Identifier, or is a Retrieve AE Title
/// to be filled in, which the SCP does itself.
pub(super) fn is_context_key(element: &InMemElement) -> bool {
    let tag = element.tag();
    is_control_key(tag)
        || tag == tags::TIMEZONE_OFFSET_FROM_UTC
        || (tag == tags::RETRIEVE_AE_TITLE
            && key_value(element).is_some_and(|value| value.is_empty() || value == "*"))
}

fn find_key(
    element: &InMemElement,
    negotiated: &FindNegotiation,
    half_of_combined: bool,
) -> FindKey {
    let vr = element.vr();
    let mut key = FindKey {
        keyword: tag_keyword(element.tag()),
        tag: element.tag(),
        vr,
        matching: FindKeyMatch::Universal,
        value: String::new(),
        values: Vec::new(),
        from: None,
        to: None,
        keys: Vec::new(),
        problem: None,
    };
    if vr == VR::SQ || matches!(element.value(), Value::Sequence(_)) {
        if let Some(item) = element.items().and_then(|items| items.first()) {
            key.keys = find_keys(item, negotiated);
        }
        if key
            .keys
            .iter()
            .any(|inner| inner.matching != FindKeyMatch::Universal)
        {
            key.matching = FindKeyMatch::Sequence;
        }
        return key;
    }
    let Some(value) = key_value(element) else {
        key.matching = FindKeyMatch::Invalid;
        key.problem = Some(format!("a value of VR {vr} can't be matched as text"));
        return key;
    };
    if value.is_empty() || value == "*" {
        return key;
    }
    key.value = value;
    if negotiated.empty_value && key.value == EMPTY_VALUE_KEY && has_empty_value_matching(vr) {
        key.matching = FindKeyMatch::Empty;
        return key;
    }
    if matches!(vr, VR::DA | VR::TM | VR::DT) {
        match moments(vr, &key.value, half_of_combined) {
            Ok((from, to)) => {
                key.from = from;
                key.to = to;
                key.matching = if key.value.contains('-') {
                    FindKeyMatch::Range
                } else {
                    key.values = vec![key.value.clone()];
                    FindKeyMatch::Single
                };
            }
            Err(problem) => {
                key.matching = FindKeyMatch::Invalid;
                key.problem = Some(problem);
            }
        }
        return key;
    }
    // A person name is one value, whatever is in it. So is text that can't have several.
    let one_value = matches!(vr, VR::ST | VR::LT | VR::UT | VR::UR)
        || (vr == VR::PN && !negotiated.multiple_value);
    key.values = if one_value {
        vec![key.value.clone()]
    } else {
        key.value
            .split('\\')
            .map(|value| trim_padding(value).to_owned())
            .collect()
    };
    key.matching = if key.values.len() > 1 {
        if negotiated.multiple_value && vr != VR::UI {
            FindKeyMatch::All
        } else {
            FindKeyMatch::List
        }
    } else if vr != VR::UI && key.value.contains(['*', '?']) {
        FindKeyMatch::Wildcard
    } else {
        FindKeyMatch::Single
    };
    key
}

/// The value of a key as text, trimmed. An attribute of unknown VR (a private one in Implicit VR) is text if it reads as
/// such; `None` when there is a value that is no text.
pub(super) fn key_value(element: &InMemElement) -> Option<String> {
    if let Some(text) = element_text(element) {
        return Some(text);
    }
    let bytes = element.to_bytes().ok()?;
    if bytes.is_empty() {
        return Some(String::new());
    }
    if element.vr() != VR::UN {
        return None;
    }
    let text = trim_padding(std::str::from_utf8(&bytes).ok()?);
    (!text.chars().any(char::is_control)).then(|| text.to_owned())
}

/// The first and last moment a DA, TM or DT key covers, filled out.
fn moments(
    vr: VR,
    value: &str,
    half_of_combined: bool,
) -> Result<(Option<String>, Option<String>), String> {
    let range = match vr {
        VR::DA => date_range(value)?,
        VR::TM if half_of_combined => time_range(value)?,
        VR::TM => standalone_time_range(value)?,
        _ => datetime_range(value)?,
    };
    Ok(match vr {
        VR::DA => (range.low, range.high),
        VR::TM => (
            range.low.map(|low| pad_time(&low)),
            range.high.map(|high| fill_time(&high)),
        ),
        _ => (
            range.low.map(|low| first_moment(&low)),
            range.high.map(|high| last_moment(&high)),
        ),
    })
}

/// The start of what a DT value (`YYYY[MM[DD[HH[MM[SS[.F...]]]]]]`) covers.
fn first_moment(value: &str) -> String {
    let mut date = value.get(..8).unwrap_or(value).to_owned();
    while date.len() < 8 {
        date.push_str("01");
    }
    format!("{date}{}", pad_time(value.get(8..).unwrap_or_default()))
}

/// The end of what a DT value covers.
fn last_moment(value: &str) -> String {
    let mut date = value.get(..8).unwrap_or(value).to_owned();
    if date.len() == 4 {
        date.push_str("12");
    }
    if date.len() == 6 {
        let last = (28..=31)
            .rev()
            .map(|day| format!("{date}{day}"))
            .find(|date| is_calendar_date(date));
        date = last.unwrap_or(date);
    }
    let time = match value.get(8..) {
        Some(time) if !time.is_empty() => fill_time(time),
        _ => "235959.999999".to_owned(),
    };
    format!("{date}{time}")
}

/// Keys as a JSON array for a binding's callback, each `{"keyword","tag","vr","match"}` with those of `value`, `values`,
/// `from`, `to`, `keys` and `problem` that it has. `tag` is eight hex digits, as in DICOM JSON.
pub fn find_keys_value(keys: &[FindKey]) -> serde_json::Value {
    keys.iter()
        .map(|key| {
            let mut object = serde_json::Map::new();
            let mut put = |name: &str, value: serde_json::Value| {
                object.insert(name.to_owned(), value);
            };
            put("keyword", key.keyword.as_str().into());
            put(
                "tag",
                format!("{:04X}{:04X}", key.tag.group(), key.tag.element()).into(),
            );
            put("vr", key.vr.to_string().into());
            put("match", key.matching.name().into());
            if !key.value.is_empty() {
                put("value", key.value.as_str().into());
            }
            if !key.values.is_empty() {
                put("values", key.values.clone().into());
            }
            for (name, text) in [
                ("from", &key.from),
                ("to", &key.to),
                ("problem", &key.problem),
            ] {
                if let Some(text) = text {
                    put(name, text.as_str().into());
                }
            }
            if !key.keys.is_empty() {
                put("keys", find_keys_value(&key.keys));
            }
            serde_json::Value::Object(object)
        })
        .collect::<Vec<_>>()
        .into()
}

/// [`find_keys`] of an Identifier in standard DICOM JSON (PS3.18 F.2), as a JSON array ([`find_keys_value`]). For
/// language bindings, whose dataset C-FIND handlers get the Identifier this way.
pub fn find_keys_json(
    identifier_json: &str,
    negotiated: &FindNegotiation,
) -> Result<String, String> {
    let identifier = super::find_matching::dataset_from_standard_json(identifier_json)
        .map_err(|message| format!("identifier is not valid DICOM JSON: {message}"))?;
    Ok(find_keys_value(&find_keys(&identifier, negotiated)).to_string())
}

#[cfg(test)]
mod tests {
    use super::super::find_matching::identifier_from_query_keys;
    use super::*;
    use FindKeyMatch::*;

    fn keys_of(keys: &[&str], negotiated: FindNegotiation) -> Vec<FindKey> {
        let keys: Vec<String> = keys.iter().map(|key| (*key).to_owned()).collect();
        find_keys(&identifier_from_query_keys(&keys).unwrap(), &negotiated)
    }

    fn key_of(key: &str) -> FindKey {
        let mut keys = keys_of(&[key], FindNegotiation::default());
        assert_eq!(keys.len(), 1, "{key}");
        keys.remove(0)
    }

    #[test]
    fn each_type_of_matching_is_told_apart() {
        for (key, matching, values) in [
            ("StudyDescription", Universal, &[][..]),
            ("PatientName=*", Universal, &[]),
            ("AccessionNumber=A123", Single, &["A123"]),
            ("AccessionNumber=A-123", Single, &["A-123"]),
            ("PatientName=SMI*", Wildcard, &["SMI*"]),
            ("StudyID=A?", Wildcard, &["A?"]),
            ("StudyInstanceUID=1.2", Single, &["1.2"]),
            ("StudyInstanceUID=1.2\\1.3", List, &["1.2", "1.3"]),
            ("ModalitiesInStudy=CT\\PT", List, &["CT", "PT"]),
            ("SeriesNumber=3", Single, &["3"]),
            // Two quotation marks are nothing special until it is negotiated.
            ("AccessionNumber=\"\"", Single, &["\"\""]),
        ] {
            let found = key_of(key);
            assert_eq!(found.matching, matching, "{key}");
            assert_eq!(found.values, values, "{key}");
            assert_eq!((found.from, found.to, found.problem), (None, None, None));
        }
    }

    #[test]
    fn dates_and_times_have_both_ends_in_full() {
        for (key, matching, from, to) in [
            ("StudyDate=20261201", Single, "20261201", "20261201"),
            ("StudyDate=2026.12.01", Single, "20261201", "20261201"),
            ("StudyDate=20261201-20261203", Range, "20261201", "20261203"),
            ("StudyDate=20261201-", Range, "20261201", ""),
            ("StudyDate=-20261203", Range, "", "20261203"),
            ("StudyTime=1130", Single, "113000.000000", "113059.999999"),
            ("StudyTime=10-11", Range, "100000.000000", "115959.999999"),
            ("StudyTime=-113000.5", Range, "", "113000.599999"),
            (
                "StudyUpdateDateTime=2026",
                Single,
                "20260101000000.000000",
                "20261231235959.999999",
            ),
            (
                "StudyUpdateDateTime=202402-202402",
                Range,
                "20240201000000.000000",
                "20240229235959.999999",
            ),
            (
                "StudyUpdateDateTime=2026120109-",
                Range,
                "20261201090000.000000",
                "",
            ),
        ] {
            let found = key_of(key);
            assert_eq!(found.matching, matching, "{key}");
            assert_eq!(found.from.unwrap_or_default(), from, "{key}");
            assert_eq!(found.to.unwrap_or_default(), to, "{key}");
        }
    }

    #[test]
    fn a_key_with_a_bad_value_is_kept_and_says_why() {
        for key in [
            "StudyDate=2026-12-01",
            "StudyDate=20261232",
            "StudyDate=20261203-20261201",
            "StudyDate=-",
            "StudyTime=2200-0600",
            "StudyTime=25",
        ] {
            // Not through identifier_from_query_keys, which is free to refuse such a value.
            let (keyword, value) = key.split_once('=').unwrap();
            let element = dcmnorm_core::DataElement::new(
                if keyword == "StudyDate" {
                    dcmnorm_dictionary::tags::STUDY_DATE
                } else {
                    dcmnorm_dictionary::tags::STUDY_TIME
                },
                if keyword == "StudyDate" {
                    VR::DA
                } else {
                    VR::TM
                },
                dcmnorm_core::dicom_value!(Str, value),
            );
            let identifier = InMemDicomObject::from_element_iter([element]);
            let found = find_keys(&identifier, &FindNegotiation::default());
            assert_eq!(found[0].matching, Invalid, "{key}");
            assert_eq!(found[0].value, value);
            assert!(found[0].problem.is_some());
        }
    }

    #[test]
    fn what_was_negotiated_changes_what_a_key_means() {
        let negotiated =
            FindNegotiation::from_names(&["combinedDateTime", "empty_value", "multipleValue"])
                .unwrap();
        let keys = keys_of(
            &[
                "StudyDate=20261201-20261202",
                "StudyTime=2200-0600",
                "AccessionNumber=\"\"",
                "ModalitiesInStudy=CT\\PT",
                "StudyInstanceUID=1.2\\1.3",
            ],
            negotiated,
        );
        let matching: Vec<_> = keys
            .iter()
            .map(|key| (key.keyword.as_str(), key.matching))
            .collect();
        assert_eq!(
            matching,
            [
                ("StudyDate", Range),
                ("StudyTime", Range),
                ("AccessionNumber", Empty),
                ("ModalitiesInStudy", All),
                ("StudyInstanceUID", List),
            ]
        );
    }

    #[test]
    fn a_sequence_has_the_keys_of_its_item() {
        let keys = keys_of(
            &[
                "ProcedureCodeSequence>CodeValue=X1*",
                "ProcedureCodeSequence>CodeMeaning",
                "ReferencedStudySequence>ReferencedSOPInstanceUID",
            ],
            FindNegotiation::default(),
        );
        assert_eq!(keys[0].keyword, "ProcedureCodeSequence");
        assert_eq!(keys[0].matching, Sequence);
        assert_eq!(keys[0].keys[0].matching, Wildcard);
        assert_eq!(keys[0].keys[1].matching, Universal);
        assert_eq!(keys[1].matching, Universal);
        assert_eq!(keys[1].keys[0].keyword, "ReferencedSOPInstanceUID");
    }

    #[test]
    fn private_and_unknown_keys_are_not_left_out() {
        let element = |element, vr, bytes: &[u8]| {
            dcmnorm_core::DataElement::new(
                Tag(0x0009, element),
                vr,
                dcmnorm_core::PrimitiveValue::from(bytes.to_vec()),
            )
        };
        let identifier = InMemDicomObject::from_element_iter([
            element(0x1001, VR::UN, b"WARD 3 "),
            element(0x1002, VR::UN, &[0, 1, 2]),
            element(0x1003, VR::OB, &[]),
        ]);
        let keys = find_keys(&identifier, &FindNegotiation::default());
        assert_eq!(keys[0].keyword, "(0009,1001)");
        assert_eq!(
            (keys[0].matching, keys[0].value.as_str()),
            (Single, "WARD 3")
        );
        assert_eq!(keys[1].matching, Invalid);
        assert_eq!(keys[2].matching, Universal);
    }

    #[test]
    fn what_says_how_to_read_the_identifier_is_no_key() {
        let keys = keys_of(
            &[
                "QueryRetrieveLevel=STUDY",
                "SpecificCharacterSet=ISO_IR 192",
                "TimezoneOffsetFromUTC=-0600",
                "RetrieveAETitle",
                "PatientID=1",
            ],
            FindNegotiation::default(),
        );
        assert_eq!(keys.len(), 1);
        assert_eq!(key_of("RetrieveAETitle=PACS").matching, Single);
    }

    #[test]
    fn negotiation_bytes_are_in_the_order_of_the_standard() {
        let negotiation = FindNegotiation {
            combined_date_time: true,
            multiple_value: true,
            ..Default::default()
        };
        assert_eq!(negotiation.to_bytes(), [0, 1, 0, 0, 0, 0, 1]);
        assert_eq!(
            FindNegotiation::from_bytes(&[0, 1, 0, 0, 0, 0, 1, 1]),
            negotiation
        );
        assert_eq!(
            FindNegotiation::from_bytes(&[0, 1]).names(true),
            ["combined_date_time"]
        );
        assert!(FindNegotiation::from_names(&["fuzzy"]).is_err());
    }

    #[test]
    fn keys_as_json_have_only_what_they_need() {
        let identifier = r#"{"00080020":{"vr":"DA","Value":["20261201-"]},"00081030":{"vr":"LO"}}"#;
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(
                &find_keys_json(identifier, &FindNegotiation::default()).unwrap()
            )
            .unwrap(),
            serde_json::json!([
                {"keyword":"StudyDate","tag":"00080020","vr":"DA","match":"range","value":"20261201-","from":"20261201"},
                {"keyword":"StudyDescription","tag":"00081030","vr":"LO","match":"universal"}
            ])
        );
    }
}
