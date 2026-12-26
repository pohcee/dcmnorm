use std::collections::HashMap;
use std::io::{self, ErrorKind};

use dcmnorm_core::dictionary::{DataDictionary, DataDictionaryEntry, VirtualVr};
use dcmnorm_core::header::Header;
use dcmnorm_core::value::{DataSetSequence, MAX_SEQUENCE_DEPTH};
use dcmnorm_core::{PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, StandardDataDictionary};
use dcmnorm_object::{DefaultDicomObject, FileMetaTable, InMemDicomObject, InMemElement};

/// Remove all private tags from a DICOM object in-place
pub fn remove_private_tags_inplace(obj: &mut DefaultDicomObject) {
    let tags_to_remove: Vec<_> = obj
        .iter()
        .filter_map(|el| {
            let tag = el.tag();
            if tag.group() % 2 != 0 {
                Some(tag)
            } else {
                None
            }
        })
        .collect();
    for tag in tags_to_remove {
        let _ = obj.remove_element(tag);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DicomPathSegment {
    Sequence { tag: Tag, index: Option<usize> },
    Leaf(Tag),
}

fn parse_single_tag_token(tok: &str, full_key: &str) -> Result<Tag, io::Error> {
    let clean = tok.trim();
    if let Some(tag) = StandardDataDictionary.parse_tag(clean) {
        return Ok(tag);
    }
    let hex_only: String = clean.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if hex_only.len() == 8 && (clean.len() == 8 || clean.starts_with('(')) {
        if let (Ok(g), Ok(e)) = (
            u16::from_str_radix(&hex_only[..4], 16),
            u16::from_str_radix(&hex_only[4..], 16),
        ) {
            return Ok(Tag(g, e));
        }
    }
    Err(io::Error::new(
        ErrorKind::InvalidInput,
        format!(
            "invalid DICOM tag/path '{full_key}' (unrecognized segment '{clean}'; use a DICOM keyword like PatientName, nested Seq.0.Leaf / Seq[0].Leaf, or tag like (0010,0010))"
        ),
    ))
}

/// Parses either a flat DICOM tag or a nested sequence selector such as
/// `ReferencedStudySequence.0.ReferencedSOPInstanceUID`,
/// `ReferencedStudySequence[0].ReferencedSOPInstanceUID`, or nested
/// `SeqA.0.SeqB[1].LeafTag`.
pub fn parse_tag_path(key: &str) -> Result<Vec<DicomPathSegment>, io::Error> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "DICOM attribute key/path cannot be empty",
        ));
    }
    if !trimmed.contains('.') && !trimmed.contains('[') {
        return Ok(vec![DicomPathSegment::Leaf(parse_single_tag_token(
            trimmed, trimmed,
        )?)]);
    }

    let raw_parts: Vec<&str> = trimmed.split('.').collect();
    if raw_parts.iter().any(|p| p.trim().is_empty()) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!("invalid DICOM path '{trimmed}': empty segment"),
        ));
    }

    let mut segments = Vec::new();
    let mut i = 0usize;
    while i < raw_parts.len() {
        let part = raw_parts[i].trim();
        let is_last = i + 1 == raw_parts.len();
        if let Some(open_idx) = part.find('[') {
            if !part.ends_with(']') || open_idx == 0 {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    format!("invalid bracket index in DICOM path '{trimmed}' at '{part}'"),
                ));
            }
            if is_last {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    format!("invalid DICOM path '{trimmed}': path cannot end with a sequence index '{part}'"),
                ));
            }
            let tag_str = &part[..open_idx];
            let idx_str = part[open_idx + 1..part.len() - 1].trim();
            let index = if idx_str == "*" {
                None
            } else {
                Some(idx_str.parse::<usize>().map_err(|_| {
                    io::Error::new(
                        ErrorKind::InvalidInput,
                        format!(
                            "invalid sequence item index '{idx_str}' in DICOM path '{trimmed}'"
                        ),
                    )
                })?)
            };
            let tag = parse_single_tag_token(tag_str, trimmed)?;
            segments.push(DicomPathSegment::Sequence { tag, index });
            i += 1;
        } else if !is_last {
            let tag = parse_single_tag_token(part, trimmed)?;
            let next_part = raw_parts[i + 1].trim();
            if next_part == "*" {
                if i + 2 >= raw_parts.len() {
                    return Err(io::Error::new(
                        ErrorKind::InvalidInput,
                        format!("invalid DICOM path '{trimmed}': wildcard cannot terminate path"),
                    ));
                }
                segments.push(DicomPathSegment::Sequence { tag, index: None });
                i += 2;
            } else if next_part.chars().all(|c| c.is_ascii_digit()) {
                if i + 2 >= raw_parts.len() {
                    return Err(io::Error::new(
                        ErrorKind::InvalidInput,
                        format!("invalid DICOM path '{trimmed}': path cannot end with numeric item index '{next_part}'"),
                    ));
                }
                let index = next_part.parse::<usize>().map_err(|_| {
                    io::Error::new(
                        ErrorKind::InvalidInput,
                        format!("invalid numeric sequence index '{next_part}' in '{trimmed}'"),
                    )
                })?;
                segments.push(DicomPathSegment::Sequence {
                    tag,
                    index: Some(index),
                });
                i += 2;
            } else {
                segments.push(DicomPathSegment::Sequence { tag, index: None });
                i += 1;
            }
        } else {
            let tag = parse_single_tag_token(part, trimmed)?;
            segments.push(DicomPathSegment::Leaf(tag));
            i += 1;
        }
    }

    if segments.len() > MAX_SEQUENCE_DEPTH + 1 {
        return Err(invalid_input(format!(
            "invalid DICOM path: at most {MAX_SEQUENCE_DEPTH} sequences can be inside each other"
        )));
    }
    if !matches!(segments.last(), Some(DicomPathSegment::Leaf(_))) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!("invalid DICOM path '{trimmed}': expected leaf attribute"),
        ));
    }
    Ok(segments)
}

fn remove_segments_in_dataset(
    ds: &mut dcmnorm_object::InMemDicomObject,
    segments: &[DicomPathSegment],
) -> bool {
    let Some((first, rest)) = segments.split_first() else {
        return false;
    };
    match first {
        DicomPathSegment::Leaf(tag) => ds.remove_element(*tag),
        DicomPathSegment::Sequence { tag, index } => {
            let Some(el) = ds.get_mut(*tag) else {
                return false;
            };
            let Some(items) = el.items_mut() else {
                return false;
            };
            let mut removed_any = false;
            match index {
                Some(idx) => {
                    if let Some(item) = items.get_mut(*idx) {
                        removed_any |= remove_segments_in_dataset(item, rest);
                    }
                }
                None => {
                    for item in items.iter_mut() {
                        removed_any |= remove_segments_in_dataset(item, rest);
                    }
                }
            }
            removed_any
        }
    }
}

/// Keyword and tag of an attribute, as error messages name it.
fn attribute_name(tag: Tag) -> String {
    match StandardDataDictionary.by_tag(tag) {
        Some(entry) => format!("{} {tag}", entry.alias()),
        None => tag.to_string(),
    }
}

/// The keyword of an attribute, or its tag when it has none: a step of a path in error messages.
fn path_step(tag: Tag) -> String {
    match StandardDataDictionary.by_tag(tag) {
        Some(entry) => entry.alias().to_owned(),
        None => tag.to_string(),
    }
}

fn invalid_input(message: String) -> io::Error {
    io::Error::new(ErrorKind::InvalidInput, message)
}

/// The value of an attribute of VR `vr` given as text, several values separated by backslashes:
/// numbers for the binary numeric VRs, tags (or keywords) for AT, the text itself for the text
/// VRs. Empty text is an empty value. The other VRs (OB, OW, ..., UN) have no text form (DICOM
/// JSON carries them as InlineBinary or BulkDataURI) and SQ holds items, so text is an error
/// there. The error says what is wrong with the value, not which attribute it was for.
pub(super) fn text_to_primitive(vr: VR, text: &str) -> Result<PrimitiveValue, String> {
    fn values<T>(
        vr: VR,
        text: &str,
        expected: &str,
        parse: impl Fn(&str) -> Option<T>,
    ) -> Result<Vec<T>, String> {
        text.split('\\')
            .map(|part| {
                parse(part.trim()).ok_or_else(|| {
                    let part_of = if part == text {
                        String::new()
                    } else {
                        format!(" in \"{text}\"")
                    };
                    format!("\"{part}\"{part_of} is not a valid {vr} value ({expected})")
                })
            })
            .collect()
    }
    macro_rules! integers {
        ($variant:ident, $type:ty) => {
            PrimitiveValue::$variant(
                values(
                    vr,
                    text,
                    &format!("a whole number from {} to {}", <$type>::MIN, <$type>::MAX),
                    |part| part.parse::<$type>().ok(),
                )?
                .into(),
            )
        };
    }
    // A number too large for the type parses as infinity, which only the words mean.
    macro_rules! floats {
        ($variant:ident, $type:ty) => {
            PrimitiveValue::$variant(
                values(
                    vr,
                    text,
                    &format!("a number from {:e} to {:e}", <$type>::MIN, <$type>::MAX),
                    |part| {
                        part.parse::<$type>().ok().filter(|number| {
                            !number.is_infinite() || !part.contains(|c: char| c.is_ascii_digit())
                        })
                    },
                )?
                .into(),
            )
        };
    }

    Ok(match vr {
        VR::SQ => return Err("a sequence cannot be given as text".to_owned()),
        VR::AE
        | VR::AS
        | VR::CS
        | VR::DA
        | VR::DS
        | VR::DT
        | VR::IS
        | VR::LO
        | VR::LT
        | VR::PN
        | VR::SH
        | VR::ST
        | VR::TM
        | VR::UC
        | VR::UI
        | VR::UR
        | VR::UT => PrimitiveValue::from(text),
        _ if text.is_empty() => PrimitiveValue::Empty,
        VR::US => integers!(U16, u16),
        VR::SS => integers!(I16, i16),
        VR::UL => integers!(U32, u32),
        VR::SL => integers!(I32, i32),
        VR::UV => integers!(U64, u64),
        VR::SV => integers!(I64, i64),
        VR::FL => floats!(F32, f32),
        VR::FD => floats!(F64, f64),
        VR::AT => PrimitiveValue::Tags(
            values(vr, text, "a tag like (0018,1063) or a keyword", |part| {
                StandardDataDictionary.parse_tag(part)
            })?
            .into(),
        ),
        VR::OB | VR::OD | VR::OF | VR::OL | VR::OV | VR::OW | VR::UN => {
            return Err(format!(
                "{vr} values cannot be given as text; DICOM JSON can carry them, as InlineBinary or BulkDataURI"
            ))
        }
    })
}

/// The element for a value given as text ([`text_to_primitive`]). Empty text also makes a sequence
/// with no items, as an attribute of Type 2 may have.
fn element_from_text(tag: Tag, vr: VR, text: &str) -> Result<InMemElement, String> {
    if vr == VR::SQ && text.is_empty() {
        return Ok(InMemElement::new(tag, vr, DataSetSequence::empty()));
    }
    Ok(InMemElement::new(tag, vr, text_to_primitive(vr, text)?))
}

/// Whether the pixel values of `dataset` are signed, when it says so.
fn signed_pixels(dataset: &InMemDicomObject) -> Option<bool> {
    dataset
        .get(tags::PIXEL_REPRESENTATION)
        .and_then(|element| element.to_int::<u16>().ok())
        .map(|representation| representation != 0)
}

/// The VR to write `tag` with in `dataset`, where no VR was asked for.
///
/// - The dictionary VR, where it is one VR.
/// - US or SS: the one the element has in `dataset`, else SS for signed pixels (`signed`: Pixel
///   Representation of the data set or, in an item without one, of the data set around it) and US
///   otherwise, as the reader does in implicit VR.
/// - US or OW (LUTData): the one the element has, else US, which has a text form (as flat JSON).
/// - OB or OW: the one the element has, else OW.
/// - A tag the dictionary does not know (private): the VR of the element. `None` when there is no
///   element or its VR is not known either (UN).
fn vr_in_dataset(dataset: &InMemDicomObject, tag: Tag, signed: bool) -> Option<VR> {
    let present = dataset.get(tag).map(|element| element.vr());
    let Some(entry) = StandardDataDictionary.by_tag(tag) else {
        return present.filter(|vr| *vr != VR::UN);
    };
    let present_in = |vrs: &[VR]| present.filter(|vr| vrs.contains(vr));
    Some(match entry.vr() {
        VirtualVr::Xs => {
            present_in(&[VR::US, VR::SS]).unwrap_or(if signed { VR::SS } else { VR::US })
        }
        VirtualVr::Lt => present_in(&[VR::US, VR::SS, VR::OW]).unwrap_or(VR::US),
        VirtualVr::Ox | VirtualVr::Px => present_in(&[VR::OB, VR::OW]).unwrap_or(VR::OW),
        virtual_vr => virtual_vr.relaxed(),
    })
}

/// An element to write: the sequence items that lead to its data set, and the element.
type PlannedElement = (Vec<(Tag, usize)>, InMemElement);

/// Finds the elements `segments` select in a data set and makes their new values, without writing
/// anything, so that an error leaves the object as it was.
struct SetPlan<'a> {
    key: &'a str,
    vr: Option<VR>,
    value: &'a str,
    elements: Vec<PlannedElement>,
    /// The first sequence that was not there, or had no items, where every item was asked for.
    unmatched: Option<String>,
    /// The first sequence item that was asked for by its index and was not there.
    missing_item: Option<String>,
}

impl SetPlan<'_> {
    fn not_there(&mut self, index: Option<usize>, problem: String) {
        let first = match index {
            Some(_) => &mut self.missing_item,
            None => &mut self.unmatched,
        };
        first.get_or_insert(problem);
    }

    fn add(
        &mut self,
        dataset: &InMemDicomObject,
        segments: &[DicomPathSegment],
        items: &[(Tag, usize)],
        signed: bool,
    ) -> Result<(), io::Error> {
        let signed = signed_pixels(dataset).unwrap_or(signed);
        let (tag, index, rest) = match segments {
            [DicomPathSegment::Leaf(tag)] => {
                let refused = |problem: String| {
                    let name = attribute_name(*tag);
                    let path = if items.is_empty() {
                        String::new()
                    } else {
                        format!(" in '{}'", self.key)
                    };
                    invalid_input(format!("cannot set {name}{path}: {problem}"))
                };
                let vr = self
                    .vr
                    .or_else(|| vr_in_dataset(dataset, *tag, signed))
                    .ok_or_else(|| {
                        refused("its VR is not known; use a standard DICOM attribute".to_owned())
                    })?;
                let element = element_from_text(*tag, vr, self.value).map_err(|mut problem| {
                    // the value would do if the element did not have its VR already
                    if vr == VR::US
                        && self.vr.is_none()
                        && StandardDataDictionary
                            .by_tag(*tag)
                            .is_some_and(|entry| entry.vr() == VirtualVr::Xs)
                        && dataset.get(*tag).is_some()
                        && text_to_primitive(VR::SS, self.value).is_ok()
                    {
                        problem.push_str(
                            "; the element is US in the file: to make it SS, remove it first, in an \
                             edit of its own, and set it with PixelRepresentation 1",
                        );
                    }
                    refused(problem)
                })?;
                self.elements.push((items.to_vec(), element));
                return Ok(());
            }
            [DicomPathSegment::Sequence { tag, index }, rest @ ..] => (*tag, *index, rest),
            _ => {
                return Err(invalid_input(format!("invalid DICOM path '{}'", self.key)));
            }
        };

        let step = items
            .iter()
            .map(|(tag, index)| format!("{}[{index}].", path_step(*tag)))
            .chain([path_step(tag)])
            .collect::<String>();
        let Some(element) = dataset.get(tag) else {
            let problem = format!("{step} is not in the data set");
            self.not_there(index, problem);
            return Ok(());
        };
        let found = match element.items() {
            Some(found) => found,
            None if element.vr() == VR::SQ => &[],
            None => {
                return Err(invalid_input(format!(
                    "cannot set '{}': {step} is not a sequence, its VR is {}",
                    self.key,
                    element.vr()
                )));
            }
        };
        let selected = match index {
            Some(index) => index..index.saturating_add(1),
            None => 0..found.len(),
        };
        let mut any = false;
        for (index, item) in found
            .iter()
            .enumerate()
            .skip(selected.start)
            .take(selected.len())
        {
            any = true;
            let mut items = items.to_vec();
            items.push((tag, index));
            self.add(item, rest, &items, signed)?;
        }
        if !any {
            let problem = match index {
                Some(index) => format!(
                    "{step}[{index}] does not exist, the sequence has {} item(s)",
                    found.len()
                ),
                None => format!("{step} has no items"),
            };
            self.not_there(index, problem);
        }
        Ok(())
    }
}

/// Sets what `segments` select in the data set of `object`, or nothing at all on an error. `vr`
/// is the VR to write, `None` for the one [`vr_in_dataset`] gives. Returns why nothing was set when
/// a path that asks for every item matches none; an item asked for by its index must be there.
fn set_segments(
    object: &mut DefaultDicomObject,
    key: &str,
    segments: &[DicomPathSegment],
    vr: Option<VR>,
    value: &str,
) -> Result<Option<String>, io::Error> {
    let mut plan = SetPlan {
        key,
        vr,
        value,
        elements: Vec::new(),
        unmatched: None,
        missing_item: None,
    };
    plan.add(object, segments, &[], false)?;
    if plan.elements.is_empty() {
        return match plan.missing_item {
            Some(missing) => Err(invalid_input(format!("cannot set '{key}': {missing}"))),
            None => Ok(plan.unmatched),
        };
    }
    for (items, element) in plan.elements {
        let mut dataset: &mut InMemDicomObject = object;
        for (tag, index) in items {
            dataset = dataset
                .get_mut(tag)
                .and_then(|element| element.items_mut())
                .and_then(|items| items.get_mut(index))
                .expect("the item was found when the edit was planned");
        }
        dataset.put(element);
    }
    Ok(None)
}

/// Removes a flat or nested sequence DICOM attribute (`PatientName`, `Seq.0.Tag`, `Seq[0].Tag`).
pub fn remove_attribute_path(
    object: &mut DefaultDicomObject,
    key: &str,
) -> Result<bool, io::Error> {
    let segments = parse_tag_path(key)?;
    if segments.len() == 1 {
        if let DicomPathSegment::Leaf(tag) = segments[0] {
            return Ok(remove_attribute(object, tag));
        }
    }
    let Some((first, rest)) = segments.split_first() else {
        return Ok(false);
    };
    let DicomPathSegment::Sequence { tag, index } = first else {
        return Ok(false);
    };
    let Some(el) = object.get_mut(*tag) else {
        return Ok(false);
    };
    let Some(items) = el.items_mut() else {
        return Ok(false);
    };
    let mut removed_any = false;
    match index {
        Some(idx) => {
            if let Some(item) = items.get_mut(*idx) {
                removed_any |= remove_segments_in_dataset(item, rest);
            }
        }
        None => {
            for item in items.iter_mut() {
                removed_any |= remove_segments_in_dataset(item, rest);
            }
        }
    }
    Ok(removed_any)
}

/// Sets a flat or nested sequence DICOM attribute (`PatientName`, `Seq.0.Tag`, `Seq[0].Tag`).
///
/// The value is read by VR as in [`set_attribute`]: `vr_override` when given, else the VR of the
/// dictionary or, where that depends on the data set, the one the element has or the one Pixel
/// Representation asks for. An item that is asked for by its index (`Seq[0].Tag`) and does not
/// exist is an error that names it. A path without an index (`Seq.Tag`, `Seq.*.Tag`) sets the
/// attribute in every item that has the rest of the path, which may be none. Returns whether
/// anything was set; on an error nothing was.
pub fn set_attribute_path(
    object: &mut DefaultDicomObject,
    key: &str,
    vr_override: Option<VR>,
    value: String,
) -> Result<bool, io::Error> {
    Ok(set_path(object, key, vr_override, &value)?.is_none())
}

/// [`set_attribute_path`], returning why nothing was set.
fn set_path(
    object: &mut DefaultDicomObject,
    key: &str,
    vr_override: Option<VR>,
    value: &str,
) -> Result<Option<String>, io::Error> {
    let segments = parse_tag_path(key)?;
    if let [DicomPathSegment::Leaf(tag)] = segments[..] {
        if tag.group() == 0x0002 {
            set_meta_attribute(object.meta_mut(), tag, value.to_owned())?;
            return Ok(None);
        }
    }
    set_segments(object, key.trim(), &segments, vr_override, value)
}

/// A path of [`set_attributes`] that asks for every item (`Seq.Tag`) and found none, so that
/// nothing was set for it. `Display` gives the sentence to warn with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnmatchedPath {
    pub path: String,
    /// The step that was not there.
    pub missing: String,
}

impl std::fmt::Display for UnmatchedPath {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "nothing was set for '{}': {}",
            self.path, self.missing
        )
    }
}

/// Applies `KEY=VALUE` assignments as `dcmnorm --set` does: KEY is a keyword, a tag or a nested
/// path ([`parse_tag_path`]), VALUE is read by VR ([`set_attribute`]).
///
/// In order, except that Pixel Representation is set first, since it decides the VR of others
/// ("US or SS"). Stops at the first error: that assignment has set nothing, the ones before it
/// have. Returns the paths without an index that matched no item, for a warning.
pub fn set_attributes<S: AsRef<str>>(
    object: &mut DefaultDicomObject,
    assignments: &[S],
) -> Result<Vec<UnmatchedPath>, io::Error> {
    let mut unmatched = Vec::new();
    let mut ordered: Vec<&str> = assignments.iter().map(AsRef::as_ref).collect();
    ordered.sort_by_key(|assignment| {
        let key = assignment.split('=').next().unwrap_or_default();
        !parse_tag_path(key).is_ok_and(|path| {
            path.last() == Some(&DicomPathSegment::Leaf(tags::PIXEL_REPRESENTATION))
        })
    });
    for assignment in ordered {
        match assignment.split_once('=') {
            Some((key, value)) if key.contains(['.', '[']) => {
                if let Some(missing) = set_path(object, key, None, value)? {
                    unmatched.push(UnmatchedPath {
                        path: key.trim().to_owned(),
                        missing,
                    });
                }
            }
            _ => {
                let (tag, vr, value) = parse_attribute_override(assignment)?;
                set_attribute(object, tag, vr, value)?;
            }
        }
    }
    Ok(unmatched)
}

/// [`set_attributes`] for a map of KEY to VALUE, in the order of the keys (a map has none of its
/// own, and which error comes first should not change from run to run).
pub fn set_attributes_from_map(
    object: &mut DefaultDicomObject,
    values: &HashMap<String, String>,
) -> Result<Vec<UnmatchedPath>, io::Error> {
    let mut assignments: Vec<String> = values
        .iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect();
    assignments.sort();
    set_attributes(object, &assignments)
}

/// Parses a DICOM keyword or tag expression (e.g. "PatientName" or
/// "(0010,0010)") for use with [`remove_attribute`].
pub fn parse_tag_key(key: &str) -> Result<Tag, io::Error> {
    let key = key.trim();
    if key.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--remove KEY cannot be empty",
        ));
    }

    StandardDataDictionary.parse_tag(key).ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "invalid --remove key '{key}'; use a DICOM keyword like PatientName or a tag expression like (0010,0010)"
            ),
        )
    })
}

/// Parses a `KEY=VALUE` assignment (e.g. "PatientName=DOE^JOHN") into the
/// tag, VR, and raw string value to apply with [`set_attribute`].
pub fn parse_attribute_override(assignment: &str) -> Result<(Tag, VR, String), io::Error> {
    let (raw_key, raw_value) = assignment.split_once('=').ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "invalid --set value '{assignment}'; expected KEY=VALUE, for example SOPClassUID=1.2.840.10008.5.1.4.1.1.2"
            ),
        )
    })?;

    let key = raw_key.trim();
    if key.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!("invalid --set value '{assignment}'; KEY cannot be empty"),
        ));
    }

    let tag = StandardDataDictionary.parse_tag(key).ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "invalid --set key '{key}'; use a DICOM keyword like SOPClassUID or a tag expression like (0008,0016)"
            ),
        )
    })?;

    let vr = StandardDataDictionary
        .by_tag(tag)
        .map(|entry| entry.vr().relaxed())
        .ok_or_else(|| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!(
                    "could not determine VR for --set key '{key}'; use a standard DICOM attribute"
                ),
            )
        })?;

    if vr == VR::SQ && !raw_value.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "--set can only empty a sequence attribute ({key}=); to change what is in it, set the attributes of its items, for example {key}[0].KEY=VALUE"
            ),
        ));
    }

    Ok((tag, vr, raw_value.to_owned()))
}

/// Sets (inserting or overwriting) a single non-sequence attribute.
///
/// `value` is text, read by VR: numbers for US, SS, UL, SL, UV, SV, FL and FD, tags or keywords
/// for AT, several values separated by backslashes; the text itself for the text VRs. Empty text
/// makes an empty element, for SQ a sequence with no items. A value that is not one of the VR, and
/// any text for a VR that has no text form (OB, OD, OF, OL, OV, OW, UN, SQ), is an error that names the attribute, the VR and
/// the value, and leaves the object as it was.
///
/// For an attribute whose VR depends on the data set ("US or SS", "OB or OW", "US or OW"), the VR
/// that [`parse_attribute_override`] gives (US, OW, OW) stands for "the right one": the one the
/// element has, else the one Pixel Representation asks for. Another VR is used as given.
///
/// File Meta Information (group 0002) elements live in the object's separate
/// meta table rather than its dataset, so they're routed to
/// [`set_meta_attribute`] instead of being written into the dataset.
pub fn set_attribute(
    object: &mut DefaultDicomObject,
    tag: Tag,
    vr: VR,
    value: String,
) -> Result<(), io::Error> {
    if tag.group() == 0x0002 {
        return set_meta_attribute(object.meta_mut(), tag, value);
    }
    let from_dataset = StandardDataDictionary
        .by_tag(tag)
        .is_some_and(|entry| entry.vr().exact().is_none() && entry.vr().relaxed() == vr);
    set_segments(
        object,
        &path_step(tag),
        &[DicomPathSegment::Leaf(tag)],
        (!from_dataset).then_some(vr),
        &value,
    )
    .map(|_| ())
}

/// Sets a single File Meta Information (group 0002) element directly on the
/// meta table. Covers the same elements `common::apply_meta_element` supports
/// when building a table from JSON, minus Transfer Syntax UID: changing the
/// on-disk meta transfer syntax here would desync it from the dataset's
/// actual pixel encoding, since this path never transcodes pixel data - use
/// the dedicated transcode operation for that instead.
fn set_meta_attribute(meta: &mut FileMetaTable, tag: Tag, value: String) -> Result<(), io::Error> {
    match tag {
        tags::MEDIA_STORAGE_SOP_CLASS_UID => meta.media_storage_sop_class_uid = value,
        tags::MEDIA_STORAGE_SOP_INSTANCE_UID => meta.media_storage_sop_instance_uid = value,
        tags::IMPLEMENTATION_CLASS_UID => meta.implementation_class_uid = value,
        tags::IMPLEMENTATION_VERSION_NAME => meta.implementation_version_name = Some(value),
        tags::SOURCE_APPLICATION_ENTITY_TITLE => meta.source_application_entity_title = Some(value),
        tags::SENDING_APPLICATION_ENTITY_TITLE => {
            meta.sending_application_entity_title = Some(value)
        }
        tags::RECEIVING_APPLICATION_ENTITY_TITLE => {
            meta.receiving_application_entity_title = Some(value)
        }
        tags::PRIVATE_INFORMATION_CREATOR_UID => meta.private_information_creator_uid = Some(value),
        _ => {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("tag {tag} is not a settable File Meta Information element"),
            ));
        }
    }
    Ok(())
}

/// Removes a single attribute; returns whether it was present.
///
/// File Meta Information (group 0002) elements live in the object's separate
/// meta table rather than its dataset, so they're routed to
/// [`remove_meta_attribute`] instead of `remove_element`, which is a no-op
/// for group-0002 tags (they were never in the dataset to begin with).
pub fn remove_attribute(object: &mut DefaultDicomObject, tag: Tag) -> bool {
    if tag.group() == 0x0002 {
        remove_meta_attribute(object.meta_mut(), tag)
    } else {
        object.remove_element(tag)
    }
}

/// Clears a single File Meta Information (group 0002) element on the meta
/// table, returning whether it was previously present. Mandatory String
/// fields (Media Storage SOP Class/Instance UID, Implementation Class UID)
/// have no "absent" representation, so removing them clears to an empty
/// string rather than deleting the field outright.
fn remove_meta_attribute(meta: &mut FileMetaTable, tag: Tag) -> bool {
    match tag {
        tags::MEDIA_STORAGE_SOP_CLASS_UID => {
            let was_present = !meta.media_storage_sop_class_uid.is_empty();
            meta.media_storage_sop_class_uid = String::new();
            was_present
        }
        tags::MEDIA_STORAGE_SOP_INSTANCE_UID => {
            let was_present = !meta.media_storage_sop_instance_uid.is_empty();
            meta.media_storage_sop_instance_uid = String::new();
            was_present
        }
        tags::IMPLEMENTATION_CLASS_UID => {
            let was_present = !meta.implementation_class_uid.is_empty();
            meta.implementation_class_uid = String::new();
            was_present
        }
        tags::IMPLEMENTATION_VERSION_NAME => meta.implementation_version_name.take().is_some(),
        tags::SOURCE_APPLICATION_ENTITY_TITLE => {
            meta.source_application_entity_title.take().is_some()
        }
        tags::SENDING_APPLICATION_ENTITY_TITLE => {
            meta.sending_application_entity_title.take().is_some()
        }
        tags::RECEIVING_APPLICATION_ENTITY_TITLE => {
            meta.receiving_application_entity_title.take().is_some()
        }
        tags::PRIVATE_INFORMATION_CREATOR_UID => {
            meta.private_information_creator_uid.take().is_some()
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dcmnorm_core::value::DataSetSequence;

    fn build_object_with_sequence() -> DefaultDicomObject {
        let mut item0 = InMemDicomObject::new_empty();
        item0.put_str(tags::PERFORMING_PHYSICIAN_NAME, VR::PN, "DOE^FIRST");
        item0.put_str(tags::SCHEDULED_STATION_NAME, VR::SH, "CT0");

        let mut item1 = InMemDicomObject::new_empty();
        item1.put_str(tags::PERFORMING_PHYSICIAN_NAME, VR::PN, "SMITH^SECOND");
        item1.put_str(tags::SCHEDULED_STATION_NAME, VR::SH, "CT1");

        let mut obj = DefaultDicomObject::new_empty_with_meta(FileMetaTable::default());
        obj.put(InMemElement::new(
            tags::REQUEST_ATTRIBUTES_SEQUENCE,
            VR::SQ,
            DataSetSequence::from(vec![item0, item1]),
        ));
        obj
    }

    #[test]
    fn parse_tag_path_supports_dot_and_bracket_sequence_indices_and_wildcards() {
        let p_dot = parse_tag_path("RequestAttributesSequence.0.PerformingPhysicianName").unwrap();
        assert_eq!(
            p_dot,
            vec![
                DicomPathSegment::Sequence {
                    tag: tags::REQUEST_ATTRIBUTES_SEQUENCE,
                    index: Some(0),
                },
                DicomPathSegment::Leaf(tags::PERFORMING_PHYSICIAN_NAME),
            ]
        );

        let p_bracket =
            parse_tag_path("RequestAttributesSequence[1].PerformingPhysicianName").unwrap();
        assert_eq!(
            p_bracket,
            vec![
                DicomPathSegment::Sequence {
                    tag: tags::REQUEST_ATTRIBUTES_SEQUENCE,
                    index: Some(1),
                },
                DicomPathSegment::Leaf(tags::PERFORMING_PHYSICIAN_NAME),
            ]
        );

        let p_wild = parse_tag_path("RequestAttributesSequence.PerformingPhysicianName").unwrap();
        assert_eq!(
            p_wild,
            vec![
                DicomPathSegment::Sequence {
                    tag: tags::REQUEST_ATTRIBUTES_SEQUENCE,
                    index: None,
                },
                DicomPathSegment::Leaf(tags::PERFORMING_PHYSICIAN_NAME),
            ]
        );

        assert!(parse_tag_path("NotARealDicomAlias").is_err());
    }

    #[test]
    fn set_and_remove_attribute_path_modify_targeted_and_wildcard_sq_items() {
        let mut obj = build_object_with_sequence();

        set_attribute_path(
            &mut obj,
            "RequestAttributesSequence[0].PerformingPhysicianName",
            Some(VR::PN),
            "[REDACTED_PN]".to_string(),
        )
        .unwrap();
        let seq = obj
            .element(tags::REQUEST_ATTRIBUTES_SEQUENCE)
            .unwrap()
            .items()
            .unwrap();
        assert_eq!(
            seq[0]
                .element(tags::PERFORMING_PHYSICIAN_NAME)
                .unwrap()
                .to_str()
                .unwrap(),
            "[REDACTED_PN]"
        );
        assert_eq!(
            seq[1]
                .element(tags::PERFORMING_PHYSICIAN_NAME)
                .unwrap()
                .to_str()
                .unwrap(),
            "SMITH^SECOND"
        );

        assert!(
            remove_attribute_path(&mut obj, "RequestAttributesSequence.ScheduledStationName")
                .unwrap()
        );
        let seq_after = obj
            .element(tags::REQUEST_ATTRIBUTES_SEQUENCE)
            .unwrap()
            .items()
            .unwrap();
        assert!(seq_after[0].element(tags::SCHEDULED_STATION_NAME).is_err());
        assert!(seq_after[1].element(tags::SCHEDULED_STATION_NAME).is_err());
    }

    fn set(object: &mut DefaultDicomObject, assignment: &str) -> Result<(), io::Error> {
        let (tag, vr, value) = parse_attribute_override(assignment)?;
        set_attribute(object, tag, vr, value)
    }

    #[test]
    fn a_numeric_field_is_set_as_a_number() {
        let mut object = DefaultDicomObject::new_empty_with_meta(FileMetaTable::default());
        set(&mut object, "Rows=100").unwrap();
        set(&mut object, "SamplesPerPixel=1").unwrap();
        assert_eq!(
            object.element(tags::ROWS).unwrap().value().primitive(),
            Some(&PrimitiveValue::from(100_u16))
        );
        assert_eq!(
            object
                .element(tags::SAMPLES_PER_PIXEL)
                .unwrap()
                .value()
                .primitive(),
            Some(&PrimitiveValue::from(1_u16))
        );
    }

    #[test]
    fn a_nested_path_that_does_not_exist_is_an_error() {
        let mut object = build_object_with_sequence();
        let before = format!("{object:?}");
        for (key, step) in [
            (
                "RequestAttributesSequence[2].ScheduledStationName",
                "RequestAttributesSequence[2]",
            ),
            (
                "ReferencedStudySequence[0].ReferencedSOPInstanceUID",
                "ReferencedStudySequence",
            ),
            (
                "RequestAttributesSequence[1].ScheduledProtocolCodeSequence[0].CodeValue",
                "RequestAttributesSequence[1].ScheduledProtocolCodeSequence",
            ),
            (
                "RequestAttributesSequence.ScheduledProtocolCodeSequence[0].CodeValue",
                "RequestAttributesSequence[0].ScheduledProtocolCodeSequence",
            ),
        ] {
            let error = set_attribute_path(&mut object, key, None, "X".to_owned())
                .expect_err(key)
                .to_string();
            assert!(error.contains(&format!("{step} ")), "{key}: {error}");
        }
        assert_eq!(format!("{object:?}"), before);
    }

    fn empty_object() -> DefaultDicomObject {
        DefaultDicomObject::new_empty_with_meta(FileMetaTable::default())
    }

    fn value_of(object: &InMemDicomObject, tag: Tag) -> (VR, PrimitiveValue) {
        let element = object.element(tag).unwrap();
        let value = element.value().primitive().unwrap().clone();
        (element.vr(), value)
    }

    #[test]
    fn several_values_tags_and_empty_values_are_read_by_vr() {
        let mut object = empty_object();
        for (assignment, tag, vr, value) in [
            (
                "RecommendedDisplayCIELabValue=1\\2\\ 65535 ",
                tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE,
                VR::US,
                PrimitiveValue::U16(vec![1, 2, 65535].into()),
            ),
            (
                "PixelAspectRatio=1\\2",
                tags::PIXEL_ASPECT_RATIO,
                VR::IS,
                PrimitiveValue::from("1\\2"),
            ),
            (
                "ImageOrientationVolume=1\\-0.5\\1e-3",
                tags::IMAGE_ORIENTATION_VOLUME,
                VR::FD,
                PrimitiveValue::F64(vec![1.0, -0.5, 1e-3].into()),
            ),
            (
                "FrameIncrementPointer=(0018,1063)\\FrameTimeVector\\00181063",
                tags::FRAME_INCREMENT_POINTER,
                VR::AT,
                PrimitiveValue::Tags(
                    vec![tags::FRAME_TIME, tags::FRAME_TIME_VECTOR, tags::FRAME_TIME].into(),
                ),
            ),
            ("Rows=", tags::ROWS, VR::US, PrimitiveValue::Empty),
            (
                "EncapsulatedDocument=",
                tags::ENCAPSULATED_DOCUMENT,
                VR::OB,
                PrimitiveValue::Empty,
            ),
            (
                "PatientName=A^B\\C",
                tags::PATIENT_NAME,
                VR::PN,
                PrimitiveValue::from("A^B\\C"),
            ),
        ] {
            set(&mut object, assignment).expect(assignment);
            assert_eq!(value_of(&object, tag), (vr, value), "{assignment}");
        }
    }

    #[test]
    fn the_limits_of_each_numeric_vr() {
        for (vr, fits, too_small, too_large) in [
            (VR::US, "0\\65535", "-1", "65536"),
            (VR::SS, "-32768\\32767", "-32769", "32768"),
            (VR::UL, "0\\4294967295", "-1", "4294967296"),
            (
                VR::SL,
                "-2147483648\\2147483647",
                "-2147483649",
                "2147483648",
            ),
            (
                VR::UV,
                "0\\18446744073709551615",
                "-1",
                "18446744073709551616",
            ),
            (
                VR::SV,
                "-9223372036854775808\\9223372036854775807",
                "-9223372036854775809",
                "9223372036854775808",
            ),
            (VR::FL, "-3.4e38\\3.4e38", "-3.5e38", "3.5e38"),
            (VR::FD, "-1.7e308\\1.7e308", "-1.8e308", "1.8e308"),
        ] {
            let value = text_to_primitive(vr, fits).expect(fits);
            assert_eq!(value.multiplicity(), 2, "{vr}");
            for text in [too_small, too_large, "x", " ", "1\\\\2", "1\\x", "1,2"] {
                assert!(text_to_primitive(vr, text).is_err(), "{vr} {text:?}");
            }
        }
        for text in ["1.0", "0x10"] {
            assert!(text_to_primitive(VR::US, text).is_err(), "{text}");
        }
    }

    #[test]
    fn a_value_that_is_not_of_the_vr_is_an_error_that_changes_nothing() {
        let mut object = empty_object();
        set(&mut object, "Rows=100").unwrap();
        let before = object.clone();
        for (assignment, parts) in [
            ("Rows=abc", ["Rows (0028,0010)", "US", "\"abc\""]),
            ("Rows=70000", ["Rows (0028,0010)", "US", "\"70000\""]),
            (
                "FrameIncrementPointer=Nothing",
                ["FrameIncrementPointer (0028,0009)", "AT", "\"Nothing\""],
            ),
            ("PixelData=1", ["PixelData (7FE0,0010)", "OW", "as text"]),
            (
                "EncapsulatedDocument=abc",
                ["EncapsulatedDocument (0042,0011)", "OB", "as text"],
            ),
        ] {
            let error = set(&mut object, assignment).unwrap_err().to_string();
            for part in parts {
                assert!(error.contains(part), "{assignment}: {error}");
            }
        }
        for vr in [
            VR::OB,
            VR::OD,
            VR::OF,
            VR::OL,
            VR::OV,
            VR::OW,
            VR::UN,
            VR::SQ,
        ] {
            let error = set_attribute(&mut object, tags::ROWS, vr, "1".to_owned());
            assert!(error.is_err(), "{vr}");
        }
        assert_eq!(object, before);
    }

    #[test]
    fn us_or_ss_is_what_the_element_has_or_pixel_representation_asks_for() {
        let padding = |object: &DefaultDicomObject| value_of(object, tags::PIXEL_PADDING_VALUE);

        // nothing known: unsigned
        let mut object = empty_object();
        set(&mut object, "PixelPaddingValue=65000").unwrap();
        assert_eq!(padding(&object), (VR::US, 65000_u16.into()));
        let error = set(&mut object, "PixelPaddingValue=-1").unwrap_err();
        assert!(error.to_string().contains("remove it first"), "{error}");
        let error = set(&mut object, "PixelPaddingValue=x").unwrap_err();
        assert!(!error.to_string().contains("remove"), "{error}");

        // signed pixels
        let mut object = empty_object();
        set(&mut object, "PixelRepresentation=1").unwrap();
        set(&mut object, "PixelPaddingValue=-2000").unwrap();
        assert_eq!(padding(&object), (VR::SS, (-2000_i16).into()));

        // the element's own VR wins
        let mut object = empty_object();
        object.put(InMemElement::new(
            tags::PIXEL_PADDING_VALUE,
            VR::SS,
            PrimitiveValue::from(-1_i16),
        ));
        set(&mut object, "PixelPaddingValue=-2").unwrap();
        assert_eq!(padding(&object), (VR::SS, (-2_i16).into()));
        set(&mut object, "PixelPaddingValue=").unwrap();
        assert_eq!(padding(&object), (VR::SS, PrimitiveValue::Empty));

        // in one call the order of the two does not matter
        let mut object = empty_object();
        set_attributes(
            &mut object,
            &["PixelPaddingValue=-2000", "PixelRepresentation=1"],
        )
        .unwrap();
        assert_eq!(padding(&object), (VR::SS, (-2000_i16).into()));
        let values = [("PixelPaddingValue", "-3"), ("PixelRepresentation", "1")];
        let values = values.map(|(key, value)| (key.to_owned(), value.to_owned()));
        let mut object = empty_object();
        set_attributes_from_map(&mut object, &values.into()).unwrap();
        assert_eq!(padding(&object), (VR::SS, (-3_i16).into()));

        // an item takes the Pixel Representation around it, or its own
        let mut own = InMemDicomObject::new_empty();
        own.put(InMemElement::new(
            tags::PIXEL_REPRESENTATION,
            VR::US,
            PrimitiveValue::from(0_u16),
        ));
        object.put(InMemElement::new(
            tags::ICON_IMAGE_SEQUENCE,
            VR::SQ,
            DataSetSequence::from(vec![InMemDicomObject::new_empty(), own]),
        ));
        let set_nested = |object: &mut DefaultDicomObject, key: &str, value: &str| {
            set_attribute_path(object, key, None, value.to_owned())
        };
        set_nested(
            &mut object,
            "IconImageSequence[0].SmallestImagePixelValue",
            "-5",
        )
        .unwrap();
        // the second item refuses -6, so the first keeps its -5
        assert!(set_nested(
            &mut object,
            "IconImageSequence.SmallestImagePixelValue",
            "-6"
        )
        .is_err());
        set_nested(
            &mut object,
            "IconImageSequence[1].SmallestImagePixelValue",
            "5",
        )
        .unwrap();
        let items = object.element(tags::ICON_IMAGE_SEQUENCE).unwrap();
        let items = items.items().unwrap();
        let tag = tags::SMALLEST_IMAGE_PIXEL_VALUE;
        assert_eq!(value_of(&items[0], tag), (VR::SS, (-5_i16).into()));
        assert_eq!(value_of(&items[1], tag), (VR::US, 5_u16.into()));

        // US or OW: numbers, unless the file has words
        let mut object = empty_object();
        set(&mut object, "LUTData=1\\2").unwrap();
        assert_eq!(value_of(&object, tags::LUT_DATA).0, VR::US);
        let words = PrimitiveValue::U16(vec![1].into());
        object.put(InMemElement::new(tags::LUT_DATA, VR::OW, words));
        assert!(set(&mut object, "LUTData=1\\2").is_err());
    }

    #[test]
    fn a_path_without_an_index_sets_the_items_that_have_the_rest() {
        let mut object = build_object_with_sequence();
        let code = InMemDicomObject::new_empty();
        let items = object
            .get_mut(tags::REQUEST_ATTRIBUTES_SEQUENCE)
            .and_then(|element| element.items_mut())
            .unwrap();
        items[1].put(InMemElement::new(
            tags::SCHEDULED_PROTOCOL_CODE_SEQUENCE,
            VR::SQ,
            DataSetSequence::from(vec![code]),
        ));
        let key = "RequestAttributesSequence.ScheduledProtocolCodeSequence.CodeValue";
        set_attribute_path(&mut object, key, None, "X".to_owned()).unwrap();
        let items = object.element(tags::REQUEST_ATTRIBUTES_SEQUENCE).unwrap();
        let items = items.items().unwrap();
        assert!(items[0]
            .element(tags::SCHEDULED_PROTOCOL_CODE_SEQUENCE)
            .is_err());
        let codes = items[1].element(tags::SCHEDULED_PROTOCOL_CODE_SEQUENCE);
        let codes = codes.unwrap().items().unwrap();
        assert_eq!(
            value_of(&codes[0], tags::CODE_VALUE),
            (VR::SH, PrimitiveValue::from("X"))
        );

        for (key, problem) in [
            ("PatientName[0].CodeValue", "not a sequence"),
            ("PatientName.CodeValue", "not a sequence"),
        ] {
            let mut object = empty_object();
            object.put_str(tags::PATIENT_NAME, VR::PN, "A");
            let error = set_attribute_path(&mut object, key, None, "1".to_owned());
            let error = error.unwrap_err().to_string();
            assert!(error.contains(problem), "{key}: {error}");
        }
    }

    #[test]
    fn a_path_without_an_index_that_matches_nothing_is_returned_and_the_rest_is_set() {
        let mut object = build_object_with_sequence();
        object.put(InMemElement::new(
            tags::ICON_IMAGE_SEQUENCE,
            VR::SQ,
            DataSetSequence::from(Vec::<InMemDicomObject>::new()),
        ));
        let unmatched = set_attributes(
            &mut object,
            &[
                "ReferencedStudySequence.ReferencedSOPInstanceUID=1.2",
                "IconImageSequence.Rows=1",
                "RequestAttributesSequence.ScheduledProtocolCodeSequence.CodeValue=X",
                "RequestAttributesSequence.ScheduledStationName=Y",
                "PatientName=A",
            ],
        )
        .unwrap();
        let sentences: Vec<String> = unmatched.iter().map(ToString::to_string).collect();
        assert_eq!(
            sentences,
            [
                "nothing was set for 'ReferencedStudySequence.ReferencedSOPInstanceUID': \
                 ReferencedStudySequence is not in the data set",
                "nothing was set for 'IconImageSequence.Rows': IconImageSequence has no items",
                "nothing was set for \
                 'RequestAttributesSequence.ScheduledProtocolCodeSequence.CodeValue': \
                 RequestAttributesSequence[0].ScheduledProtocolCodeSequence is not in the data set",
            ]
        );
        assert_eq!(
            value_of(&object, tags::PATIENT_NAME).1,
            PrimitiveValue::from("A")
        );
        let mut set = |key: &str| set_attribute_path(&mut object, key, None, "1".to_owned());
        assert!(!set("IconImageSequence.Rows").unwrap());
        assert!(set("RequestAttributesSequence.ScheduledStationName").unwrap());
    }

    #[test]
    fn a_nested_private_attribute_needs_a_vr_the_file_gives() {
        let (number, unknown) = (Tag(0x0009, 0x1001), Tag(0x0009, 0x1002));
        let mut item = InMemDicomObject::new_empty();
        item.put(InMemElement::new(
            number,
            VR::US,
            PrimitiveValue::from(1_u16),
        ));
        item.put(InMemElement::new(
            unknown,
            VR::UN,
            PrimitiveValue::from(vec![1_u8, 0]),
        ));
        let mut object = empty_object();
        object.put(InMemElement::new(
            tags::ICON_IMAGE_SEQUENCE,
            VR::SQ,
            DataSetSequence::from(vec![item]),
        ));
        let mut set = |tag: &str| {
            let key = format!("IconImageSequence[0].{tag}");
            set_attribute_path(&mut object, &key, None, "5".to_owned())
        };
        for tag in ["(0009,1002)", "(0009,1003)"] {
            let error = set(tag).unwrap_err().to_string();
            assert!(error.contains(tag) && error.contains("VR"), "{error}");
        }
        set("(0009,1001)").unwrap();
        let item = &object.element(tags::ICON_IMAGE_SEQUENCE).unwrap();
        let item = &item.items().unwrap()[0];
        assert_eq!(value_of(item, number), (VR::US, 5_u16.into()));
    }

    /// Set in a file of each uncompressed syntax, written and read again.
    #[test]
    fn set_values_survive_the_file_in_every_byte_order() {
        use super::super::{read_dicom_bytes, transcode_dicom_bytes, write_dicom_bytes};
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/test/files/mr.dcm");
        let source = std::fs::read(path).unwrap();
        for syntax in [
            "1.2.840.10008.1.2",
            "1.2.840.10008.1.2.1",
            "1.2.840.10008.1.2.1.99",
            "1.2.840.10008.1.2.2",
        ] {
            let bytes = transcode_dicom_bytes(&source, syntax).unwrap();
            let mut object = read_dicom_bytes(&bytes).unwrap();
            object.remove_element(tags::PIXEL_PADDING_VALUE);
            set_attributes(
                &mut object,
                &[
                    "PixelPaddingValue=-2000",
                    "PixelRepresentation=1",
                    "SamplesPerPixel=1",
                    "RecommendedDisplayCIELabValue=1\\300",
                    "ReferencedSamplePositions=70000\\2",
                    "ReferencePixelX0=-70000",
                    "ExaminedBodyThickness=1.5",
                    "SelectorUVValue=18446744073709551615",
                    "SelectorSVValue=-9223372036854775808",
                    "SlabThickness=0.1",
                    "FrameIncrementPointer=FrameTime",
                    "Manufacturer=",
                ],
            )
            .unwrap();
            let object = read_dicom_bytes(write_dicom_bytes(&mut object).unwrap()).unwrap();
            for (tag, vr, value) in [
                (tags::PIXEL_PADDING_VALUE, VR::SS, (-2000_i16).into()),
                (tags::PIXEL_REPRESENTATION, VR::US, 1_u16.into()),
                (tags::SAMPLES_PER_PIXEL, VR::US, 1_u16.into()),
                (
                    tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE,
                    VR::US,
                    PrimitiveValue::U16(vec![1, 300].into()),
                ),
                (
                    tags::REFERENCED_SAMPLE_POSITIONS,
                    VR::UL,
                    PrimitiveValue::U32(vec![70000, 2].into()),
                ),
                (tags::REFERENCE_PIXEL_X0, VR::SL, (-70000_i32).into()),
                (tags::EXAMINED_BODY_THICKNESS, VR::FL, 1.5_f32.into()),
                (tags::SLAB_THICKNESS, VR::FD, 0.1_f64.into()),
                (tags::SELECTOR_UV_VALUE, VR::UV, u64::MAX.into()),
                (tags::SELECTOR_SV_VALUE, VR::SV, i64::MIN.into()),
                (
                    tags::FRAME_INCREMENT_POINTER,
                    VR::AT,
                    PrimitiveValue::from(tags::FRAME_TIME),
                ),
                (tags::MANUFACTURER, VR::LO, PrimitiveValue::Empty),
            ] {
                assert_eq!(value_of(&object, tag), (vr, value), "{tag} in {syntax}");
            }
        }
    }
}
