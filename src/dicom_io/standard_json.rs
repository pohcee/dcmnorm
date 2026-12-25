use dcmnorm_core::header::EmptyObject;
use dcmnorm_core::value::{Value as DicomValue, MAX_SEQUENCE_DEPTH};
use dcmnorm_core::{Length, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};

use super::bulk_data::{
    bulk_representation, is_bulk_value, primitive_is_bulk, raw_bytes_to_dicom_value,
    resolve_standard_bulk_bytes,
};
use super::common::{
    apply_meta_element, extract_transfer_syntax_from_standard, json_number_from_f32,
    json_number_from_f64, json_value_to_numbers, json_value_to_text, keyword_for_tag, tag_key,
};
use super::types::{
    BulkRepresentation, DicomJsonBulkDataMode, DicomJsonError, DicomJsonWriteOptions,
};

pub(super) fn write_standard_json_value(
    object: &DefaultDicomObject,
    options: DicomJsonWriteOptions<'_>,
) -> Result<JsonValue, DicomJsonError> {
    if object.sequence_too_deep().is_some() {
        return Err(DicomJsonError::SequenceTooDeep);
    }
    let mut json = JsonMap::new();

    for element in object.meta().to_element_iter() {
        if element.header().tag == tags::FILE_META_INFORMATION_GROUP_LENGTH {
            continue;
        }

        let value =
            write_standard_element(element.header().tag, element.vr(), element.value(), options)?;

        json.insert(
            tag_key(element.header().tag),
            if options.omit_keyword_vm {
                value
            } else {
                decorate_standard_element_json(
                    value,
                    element.header().tag,
                    standard_vm(element.header().tag, element.vr(), element.value()),
                )?
            },
        );
    }

    for element in object.iter() {
        let value =
            write_standard_element(element.header().tag, element.vr(), element.value(), options)?;

        json.insert(
            tag_key(element.header().tag),
            if options.omit_keyword_vm {
                value
            } else {
                decorate_standard_element_json(
                    value,
                    element.header().tag,
                    standard_vm(element.header().tag, element.vr(), element.value()),
                )?
            },
        );
    }

    Ok(JsonValue::Object(json))
}

/// [`write_standard_json_value`], written to `out` as it goes and taking the object apart: see
/// [`super::json::write_dicom_json_owned`]. The same bytes as serializing that value.
pub(super) fn write_standard_json_streaming(
    object: DefaultDicomObject,
    options: DicomJsonWriteOptions<'_>,
    out: &mut Vec<u8>,
) -> Result<(), DicomJsonError> {
    use super::json::{write_items, write_map_with_holes, PendingItems};
    let decorate = |value: JsonValue, tag: Tag, vm: u32| {
        if options.omit_keyword_vm {
            Ok(value)
        } else {
            decorate_standard_element_json(value, tag, vm)
        }
    };
    let mut json = JsonMap::new();
    // per top-level key: the element's own JSON, with its "Value" still to be written
    let mut holes: std::collections::HashMap<String, (JsonMap<String, JsonValue>, PendingItems)> =
        Default::default();
    for element in object.meta().to_element_iter() {
        let tag = element.header().tag;
        if tag == tags::FILE_META_INFORMATION_GROUP_LENGTH {
            continue;
        }
        let value = write_standard_element(tag, element.vr(), element.value(), options)?;
        let value = decorate(value, tag, standard_vm(tag, element.vr(), element.value()))?;
        holes.remove(&tag_key(tag));
        json.insert(tag_key(tag), value);
    }
    for element in object.into_inner().into_elements() {
        let tag = element.header().tag;
        let vr = element.vr();
        let key = tag_key(tag);
        let streamed = matches!(element.value(), DicomValue::Sequence(sequence) if !sequence.items().is_empty());
        if streamed {
            let vm = standard_vm(tag, vr, element.value());
            let mut shell = JsonMap::new();
            shell.insert(
                "vr".to_owned(),
                JsonValue::String(vr.to_string().to_owned()),
            );
            shell.insert("Value".to_owned(), JsonValue::Null);
            let JsonValue::Object(shell) = decorate(JsonValue::Object(shell), tag, vm)? else {
                unreachable!("an element's JSON is an object");
            };
            let items = element
                .into_value()
                .into_items()
                .map(|items| items.into_vec());
            json.insert(key.clone(), JsonValue::Null);
            holes.insert(
                key,
                (
                    shell,
                    PendingItems {
                        tag,
                        items: items.unwrap_or_default(),
                    },
                ),
            );
        } else {
            let value = write_standard_element(tag, vr, element.value(), options)?;
            let value = decorate(value, tag, standard_vm(tag, vr, element.value()))?;
            holes.remove(&key);
            json.insert(key, value);
        }
    }
    write_map_with_holes(out, &json, &mut holes, |out, (shell, pending)| {
        let mut value = std::collections::HashMap::from([("Value".to_owned(), pending)]);
        write_map_with_holes(out, &shell, &mut value, |out, pending| {
            write_items(out, pending, |item, tag, index| {
                item.to_standard_json(options.for_sequence_item(tag, index))
            })
        })
    })
}

pub(super) fn read_standard_json_value(
    value: &JsonValue,
    bulk_data_source: Option<&[u8]>,
) -> Result<DefaultDicomObject, DicomJsonError> {
    let JsonValue::Object(entries) = value else {
        return Err(DicomJsonError::InvalidJsonRoot);
    };

    let transfer_syntax_uid = extract_transfer_syntax_from_standard(entries)
        .unwrap_or_else(|| dcmnorm_dictionary::uids::EXPLICIT_VR_LITTLE_ENDIAN.to_owned());

    let mut dataset_elements = Vec::new();
    let mut meta_builder = dcmnorm_object::FileMetaTableBuilder::new();

    for (tag_text, element_json) in entries {
        let tag = tag_text
            .parse()
            .map_err(|_| DicomJsonError::InvalidStandardElement {
                tag: tag_text.clone(),
                message: "invalid tag key".to_owned(),
            })?;

        if tag == tags::FILE_META_INFORMATION_GROUP_LENGTH {
            continue;
        }

        let (vr, value) = read_standard_element(
            tag_text,
            tag,
            element_json,
            bulk_data_source,
            transfer_syntax_uid.as_str(),
            0,
        )?;
        let element = dcmnorm_core::DataElement::new(tag, vr, value);

        if tag.group() == 0x0002 {
            apply_meta_element(&mut meta_builder, &element)?;
        } else {
            dataset_elements.push(element);
        }
    }

    let dataset = InMemDicomObject::from_element_iter(dataset_elements);
    Ok(dataset.with_meta(meta_builder.transfer_syntax(transfer_syntax_uid))?)
}

/// Serializes a single element (top-level or nested inside a sequence item)
/// to its standard-JSON representation, recursing into `Value` for `SQ`.
/// Applying the same bulk-data handling at every nesting depth is what keeps
/// bulk data inside sequences consistent with top-level bulk data.
fn write_standard_element<I, P>(
    tag: Tag,
    vr: VR,
    value: &DicomValue<I, P>,
    options: DicomJsonWriteOptions<'_>,
) -> Result<JsonValue, DicomJsonError>
where
    I: StandardJsonItem,
    P: AsRef<[u8]>,
{
    let mut object = JsonMap::new();
    object.insert(
        "vr".to_owned(),
        JsonValue::String(vr.to_string().to_owned()),
    );

    match value {
        // PS3.18 F.2.5: a sequence with no items (zero length) has no "Value"; an empty item
        // is `{}` in a non-empty "Value"
        DicomValue::Sequence(sequence) if sequence.items().is_empty() => {}
        DicomValue::Sequence(sequence) => {
            let items = sequence
                .items()
                .iter()
                .enumerate()
                .map(|(index, item)| {
                    item.to_standard_json(options.for_sequence_item(tag, index))
                        .map(JsonValue::Object)
                })
                .collect::<Result<Vec<_>, DicomJsonError>>()?;
            object.insert("Value".to_owned(), JsonValue::Array(items));
        }
        DicomValue::PixelSequence(_) => {
            insert_bulk_representation(&mut object, tag, vr, value, options)?;
        }
        DicomValue::Primitive(PrimitiveValue::Empty) => {}
        DicomValue::Primitive(_) if primitive_is_bulk(vr) => {
            insert_bulk_representation(&mut object, tag, vr, value, options)?;
        }
        DicomValue::Primitive(primitive) => {
            object.insert(
                "Value".to_owned(),
                standard_primitive_to_json(vr, primitive),
            );
        }
    }

    Ok(JsonValue::Object(object))
}

/// `WaveformData` is conventionally always inlined rather than referenced by
/// `BulkDataURI`, matching the read side's [`super::bulk_data::is_bulk_value`]
/// exclusion; every other bulk VR is eligible for a URI in URI mode.
fn insert_bulk_representation<I, P>(
    object: &mut JsonMap<String, JsonValue>,
    tag: Tag,
    vr: VR,
    value: &DicomValue<I, P>,
    options: DicomJsonWriteOptions<'_>,
) -> Result<(), DicomJsonError>
where
    P: AsRef<[u8]>,
{
    let effective_options = if tag == tags::WAVEFORM_DATA {
        DicomJsonWriteOptions {
            bulk_data_mode: DicomJsonBulkDataMode::InlineBinary,
            ..options
        }
    } else {
        options
    };

    match bulk_representation(tag, vr, value, effective_options)? {
        BulkRepresentation::Uri(uri) => {
            object.insert("BulkDataURI".to_owned(), JsonValue::String(uri));
        }
        BulkRepresentation::InlineBinary(encoded) => {
            object.insert("InlineBinary".to_owned(), JsonValue::String(encoded));
        }
    }

    Ok(())
}

fn decorate_standard_element_json(
    value: JsonValue,
    tag: Tag,
    multiplicity: u32,
) -> Result<JsonValue, DicomJsonError> {
    let JsonValue::Object(mut object) = value else {
        return Err(DicomJsonError::InvalidStandardElement {
            tag: tag_key(tag),
            message: "expected an object value".to_owned(),
        });
    };

    object.insert(
        "Keyword".to_owned(),
        JsonValue::String(keyword_for_tag(tag)),
    );
    object.insert(
        "VM".to_owned(),
        JsonValue::Number(JsonNumber::from(multiplicity)),
    );
    Ok(JsonValue::Object(object))
}

/// Per PS3.18 Annex F, PN is an array of `{"Alphabetic": ..., "Ideographic":
/// ..., "Phonetic": ...}` objects and numeric VRs prefer JSON numbers (with
/// "NaN"/"inf"/"-inf" string tokens for non-finite floats); everything else
/// is a plain string array.
///
/// An empty component of a multi-valued attribute (`one\\three`) is `null` (PS3.18 F.2.5), and
/// an AT value is the referenced tag as eight uppercase hex digits, `"00181063"` (F.2.3).
fn standard_primitive_to_json(vr: VR, primitive: &PrimitiveValue) -> JsonValue {
    match vr {
        VR::PN => JsonValue::Array(
            primitive
                .to_multi_str()
                .iter()
                .map(|name| {
                    if name.is_empty() {
                        JsonValue::Null
                    } else {
                        person_name_to_json(name)
                    }
                })
                .collect(),
        ),
        VR::AT => match primitive {
            PrimitiveValue::Tags(tags) => JsonValue::Array(
                tags.iter()
                    .map(|tag| {
                        JsonValue::String(format!("{:04X}{:04X}", tag.group(), tag.element()))
                    })
                    .collect(),
            ),
            // an AT read as raw integers: each pair of 16-bit words is (group, element)
            PrimitiveValue::U16(words) => JsonValue::Array(
                words
                    .chunks_exact(2)
                    .map(|pair| JsonValue::String(format!("{:04X}{:04X}", pair[0], pair[1])))
                    .collect(),
            ),
            PrimitiveValue::U32(values) => JsonValue::Array(
                values
                    .iter()
                    .map(|v| JsonValue::String(format!("{v:08X}")))
                    .collect(),
            ),
            other => text_values_json(other),
        },
        VR::FD | VR::IS | VR::FL | VR::DS | VR::SL | VR::SS | VR::SV | VR::UL | VR::US | VR::UV => {
            standard_numbers_json(primitive)
        }
        _ => text_values_json(primitive),
    }
}

/// A string array, with `null` for each empty component (PS3.18 F.2.5).
fn text_values_json(primitive: &PrimitiveValue) -> JsonValue {
    JsonValue::Array(
        primitive
            .to_multi_str()
            .iter()
            .map(|text| text_or_null(text))
            .collect(),
    )
}

fn text_or_null(text: &str) -> JsonValue {
    if text.is_empty() {
        JsonValue::Null
    } else {
        JsonValue::String(text.to_owned())
    }
}

fn person_name_to_json(raw: &str) -> JsonValue {
    let mut parts = raw.splitn(3, '=');
    let mut object = JsonMap::new();

    if let Some(alphabetic) = parts.next() {
        if !alphabetic.is_empty() {
            object.insert(
                "Alphabetic".to_owned(),
                JsonValue::String(alphabetic.to_owned()),
            );
        }
    }
    if let Some(ideographic) = parts.next() {
        if !ideographic.is_empty() {
            object.insert(
                "Ideographic".to_owned(),
                JsonValue::String(ideographic.to_owned()),
            );
        }
    }
    if let Some(phonetic) = parts.next() {
        if !phonetic.is_empty() {
            object.insert(
                "Phonetic".to_owned(),
                JsonValue::String(phonetic.to_owned()),
            );
        }
    }

    JsonValue::Object(object)
}

/// Mirrors the actual stored [`PrimitiveValue`] variant (not just the VR),
/// since values read from a file often keep DS/IS as text (`Strs`) while
/// values built programmatically may already be typed numbers.
fn standard_numbers_json(primitive: &PrimitiveValue) -> JsonValue {
    match primitive {
        PrimitiveValue::Empty => JsonValue::Array(Vec::new()),
        PrimitiveValue::Str(text) => JsonValue::Array(vec![text_or_null(text.trim())]),
        PrimitiveValue::Strs(strings) => JsonValue::Array(
            strings
                .iter()
                .map(|text| text_or_null(text.trim()))
                .collect(),
        ),
        PrimitiveValue::U8(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| JsonValue::Number((*v).into()))
                .collect(),
        ),
        PrimitiveValue::I16(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| JsonValue::Number(JsonNumber::from(*v)))
                .collect(),
        ),
        PrimitiveValue::U16(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| JsonValue::Number((*v).into()))
                .collect(),
        ),
        PrimitiveValue::I32(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| JsonValue::Number(JsonNumber::from(*v)))
                .collect(),
        ),
        PrimitiveValue::U32(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| JsonValue::Number((*v).into()))
                .collect(),
        ),
        PrimitiveValue::I64(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| match i32::try_from(*v) {
                    Ok(narrowed) => JsonValue::Number(JsonNumber::from(narrowed)),
                    Err(_) => JsonValue::String(v.to_string()),
                })
                .collect(),
        ),
        PrimitiveValue::U64(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| match i32::try_from(*v) {
                    Ok(narrowed) => JsonValue::Number(JsonNumber::from(narrowed)),
                    Err(_) => JsonValue::String(v.to_string()),
                })
                .collect(),
        ),
        PrimitiveValue::F32(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| match json_number_from_f32(*v) {
                    Some(number) => number,
                    None if v.is_nan() => JsonValue::String("NaN".to_owned()),
                    None if v.is_sign_positive() => JsonValue::String("inf".to_owned()),
                    None => JsonValue::String("-inf".to_owned()),
                })
                .collect(),
        ),
        PrimitiveValue::F64(values) => JsonValue::Array(
            values
                .iter()
                .map(|v| match json_number_from_f64(*v) {
                    Some(number) => number,
                    None if v.is_nan() => JsonValue::String("NaN".to_owned()),
                    None if v.is_sign_positive() => JsonValue::String("inf".to_owned()),
                    None => JsonValue::String("-inf".to_owned()),
                })
                .collect(),
        ),
        _ => JsonValue::Array(Vec::new()),
    }
}

/// Mirror of [`write_standard_element`] for reading: recurses into `Value`
/// for `SQ` and requires `InlineBinary`/`BulkDataURI` for bulk VRs at every
/// nesting depth, so a sequence-nested bulk element round-trips the same way
/// a top-level one does.
fn read_standard_element(
    tag_text: &str,
    tag: Tag,
    element_json: &JsonValue,
    bulk_data_source: Option<&[u8]>,
    transfer_syntax_uid: &str,
    depth: usize,
) -> Result<(VR, DicomValue<InMemDicomObject>), DicomJsonError> {
    let JsonValue::Object(object) = element_json else {
        return Err(DicomJsonError::InvalidStandardElement {
            tag: tag_text.to_owned(),
            message: "expected an object".to_owned(),
        });
    };
    let vr = standard_element_vr(tag_text, object)?;

    if vr == VR::SQ {
        if depth == MAX_SEQUENCE_DEPTH {
            return Err(DicomJsonError::SequenceTooDeep);
        }
        let items = match object.get("Value") {
            Some(JsonValue::Array(items)) => items.as_slice(),
            None | Some(JsonValue::Null) => &[],
            _ => {
                return Err(DicomJsonError::InvalidStandardElement {
                    tag: tag_text.to_owned(),
                    message: "expected an array of sequence items".to_owned(),
                })
            }
        };

        let mut sequence_items = Vec::with_capacity(items.len());
        for item in items {
            let JsonValue::Object(item_object) = item else {
                return Err(DicomJsonError::InvalidStandardElement {
                    tag: tag_text.to_owned(),
                    message: "expected each sequence item to be a JSON object".to_owned(),
                });
            };

            sequence_items.push(read_standard_dataset_object(
                item_object,
                bulk_data_source,
                transfer_syntax_uid,
                depth + 1,
            )?);
        }

        return Ok((
            VR::SQ,
            DicomValue::new_sequence(sequence_items, Length::UNDEFINED),
        ));
    }

    if primitive_is_bulk(vr) {
        return match resolve_standard_bulk_bytes(tag, vr, object, bulk_data_source)? {
            Some(bytes) => Ok((
                vr,
                raw_bytes_to_dicom_value(
                    tag,
                    vr,
                    &bytes,
                    transfer_syntax_uid,
                    object.contains_key("InlineBinary"),
                )?,
            )),
            None => Err(DicomJsonError::InvalidStandardElement {
                tag: tag_text.to_owned(),
                message: "bulk data requires InlineBinary or BulkDataURI".to_owned(),
            }),
        };
    }

    let value_json = object.get("Value").unwrap_or(&JsonValue::Null);
    let primitive = standard_json_to_primitive(tag_text, vr, value_json)?;
    Ok((vr, primitive.into()))
}

fn read_standard_dataset_object(
    object: &JsonMap<String, JsonValue>,
    bulk_data_source: Option<&[u8]>,
    transfer_syntax_uid: &str,
    depth: usize,
) -> Result<InMemDicomObject, DicomJsonError> {
    let mut elements = Vec::with_capacity(object.len());

    for (tag_text, element_json) in object {
        let tag = tag_text
            .parse()
            .map_err(|_| DicomJsonError::InvalidStandardElement {
                tag: tag_text.clone(),
                message: "invalid tag key".to_owned(),
            })?;

        let (vr, value) = read_standard_element(
            tag_text,
            tag,
            element_json,
            bulk_data_source,
            transfer_syntax_uid,
            depth,
        )?;
        elements.push(dcmnorm_core::DataElement::new(tag, vr, value));
    }

    Ok(InMemDicomObject::from_element_iter(elements))
}

fn standard_element_vr(
    tag_text: &str,
    object: &JsonMap<String, JsonValue>,
) -> Result<VR, DicomJsonError> {
    let Some(JsonValue::String(vr)) = object.get("vr") else {
        return Err(DicomJsonError::InvalidStandardElement {
            tag: tag_text.to_owned(),
            message: "missing vr field".to_owned(),
        });
    };

    vr.parse()
        .map_err(|_| DicomJsonError::InvalidStandardElement {
            tag: tag_text.to_owned(),
            message: format!("invalid VR {vr}"),
        })
}

fn standard_json_to_primitive(
    tag_text: &str,
    vr: VR,
    value: &JsonValue,
) -> Result<PrimitiveValue, DicomJsonError> {
    if value.is_null() {
        return Ok(PrimitiveValue::Empty);
    }

    if vr == VR::AT {
        return Ok(PrimitiveValue::Tags(
            standard_json_to_tags(tag_text, value)?.into(),
        ));
    }

    match vr {
        VR::SS => {
            return Ok(PrimitiveValue::I16(
                json_value_to_numbers(tag_text, value)?.into(),
            ))
        }
        VR::US => {
            return Ok(PrimitiveValue::U16(
                json_value_to_numbers(tag_text, value)?.into(),
            ))
        }
        VR::SL => {
            return Ok(PrimitiveValue::I32(
                json_value_to_numbers(tag_text, value)?.into(),
            ))
        }
        VR::UL => {
            return Ok(PrimitiveValue::U32(
                json_value_to_numbers(tag_text, value)?.into(),
            ))
        }
        VR::SV => {
            return Ok(PrimitiveValue::I64(
                json_value_to_numbers(tag_text, value)?.into(),
            ))
        }
        VR::UV => {
            return Ok(PrimitiveValue::U64(
                json_value_to_numbers(tag_text, value)?.into(),
            ))
        }
        VR::FL => {
            return Ok(PrimitiveValue::F32(
                json_value_to_numbers(tag_text, value)?.into(),
            ))
        }
        VR::FD => {
            return Ok(PrimitiveValue::F64(
                json_value_to_numbers(tag_text, value)?.into(),
            ))
        }
        _ => {}
    }

    let JsonValue::Array(items) = value else {
        return Err(DicomJsonError::InvalidStandardElement {
            tag: tag_text.to_owned(),
            message: "expected \"Value\" to be a JSON array".to_owned(),
        });
    };

    if items.is_empty() {
        return Ok(PrimitiveValue::Empty);
    }

    // a `null` item is an empty component (PS3.18 F.2.5)
    if vr == VR::PN {
        let names = items
            .iter()
            .map(|item| match item {
                JsonValue::Null => Ok(String::new()),
                item => standard_json_to_person_name(tag_text, item),
            })
            .collect::<Result<Vec<_>, _>>()?;
        return Ok(PrimitiveValue::Strs(names.into()));
    }

    let strings = items
        .iter()
        .map(|item| match item {
            JsonValue::Null => Ok(String::new()),
            item => json_value_to_text(tag_text, item),
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(PrimitiveValue::Strs(strings.into()))
}

fn standard_json_to_person_name(
    tag_text: &str,
    item: &JsonValue,
) -> Result<String, DicomJsonError> {
    let JsonValue::Object(object) = item else {
        return Err(DicomJsonError::InvalidStandardElement {
            tag: tag_text.to_owned(),
            message: "expected a person name object".to_owned(),
        });
    };

    let alphabetic = match object.get("Alphabetic") {
        Some(JsonValue::String(text)) => text.as_str(),
        _ => "",
    };
    let ideographic = match object.get("Ideographic") {
        Some(JsonValue::String(text)) => Some(text.as_str()),
        _ => None,
    };
    let phonetic = match object.get("Phonetic") {
        Some(JsonValue::String(text)) => Some(text.as_str()),
        _ => None,
    };

    Ok(match (ideographic, phonetic) {
        (None, None) => alphabetic.to_owned(),
        (Some(ideographic), None) => format!("{alphabetic}={ideographic}"),
        (None, Some(phonetic)) => format!("{alphabetic}=={phonetic}"),
        (Some(ideographic), Some(phonetic)) => {
            format!("{alphabetic}={ideographic}={phonetic}")
        }
    })
}

fn standard_json_to_tags(tag_text: &str, value: &JsonValue) -> Result<Vec<Tag>, DicomJsonError> {
    let JsonValue::Array(items) = value else {
        return Err(DicomJsonError::InvalidStandardElement {
            tag: tag_text.to_owned(),
            message: "expected \"Value\" to be a JSON array".to_owned(),
        });
    };

    items
        .iter()
        .map(|item| {
            let JsonValue::String(text) = item else {
                return Err(DicomJsonError::InvalidStandardElement {
                    tag: tag_text.to_owned(),
                    message: "expected a hexadecimal tag string".to_owned(),
                });
            };
            text.parse()
                .map_err(|_| DicomJsonError::InvalidStandardElement {
                    tag: tag_text.to_owned(),
                    message: format!("invalid tag reference: {text}"),
                })
        })
        .collect()
}

fn standard_vm<I, P>(tag: Tag, vr: VR, value: &DicomValue<I, P>) -> u32 {
    if is_bulk_value(tag, vr, value) {
        match value {
            DicomValue::Primitive(PrimitiveValue::Empty) => 0,
            _ => 1,
        }
    } else {
        value.multiplicity()
    }
}

trait StandardJsonItem {
    fn to_standard_json(
        &self,
        options: DicomJsonWriteOptions<'_>,
    ) -> Result<JsonMap<String, JsonValue>, DicomJsonError>;
}

impl StandardJsonItem for InMemDicomObject {
    fn to_standard_json(
        &self,
        options: DicomJsonWriteOptions<'_>,
    ) -> Result<JsonMap<String, JsonValue>, DicomJsonError> {
        let mut object = JsonMap::new();

        for element in self.iter() {
            let value = write_standard_element(
                element.header().tag,
                element.vr(),
                element.value(),
                options,
            )?;
            object.insert(tag_key(element.header().tag), value);
        }

        Ok(object)
    }
}

impl StandardJsonItem for EmptyObject {
    fn to_standard_json(
        &self,
        _options: DicomJsonWriteOptions<'_>,
    ) -> Result<JsonMap<String, JsonValue>, DicomJsonError> {
        Ok(JsonMap::new())
    }
}
