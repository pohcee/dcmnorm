use dcmnorm_core::dictionary::{DataDictionary, DataDictionaryEntry, VirtualVr};
use dcmnorm_core::header::EmptyObject;
use dcmnorm_core::value::{Value as DicomValue, MAX_SEQUENCE_DEPTH};
use dcmnorm_core::{DataElement, Length, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, StandardDataDictionary};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};

use super::bulk_data::{
    bulk_json_value, primitive_is_bulk, raw_bytes_to_dicom_value, resolve_flat_bulk_bytes,
};
use super::common::{
    apply_meta_element, extract_transfer_syntax_from_flat, flat_key_for_tag, invalid_json_value,
    json_number_from_f32, json_number_from_f64, json_value_to_numbers, json_value_to_text,
    normalize_flat_json_entries, number_or_backslash_string, parse_tag_values,
    should_wrap_flat_element, split_multi_value,
};
use super::types::{DicomJsonError, DicomJsonWriteOptions};

pub(super) fn write_flat_json_value(
    object: &DefaultDicomObject,
    options: DicomJsonWriteOptions<'_>,
) -> Result<JsonValue, DicomJsonError> {
    if object.sequence_too_deep().is_some() {
        return Err(DicomJsonError::SequenceTooDeep);
    }
    let mut json = JsonMap::new();

    for element in object.meta().to_element_iter() {
        if element.header().tag == dcmnorm_dictionary::tags::FILE_META_INFORMATION_GROUP_LENGTH {
            continue;
        }

        let key = flat_key_for_tag(element.header().tag, options.key_style);
        json.insert(
            key.clone(),
            flat_element_to_json(
                key.as_str(),
                element.header().tag,
                element.vr(),
                element.value(),
                options,
            )?,
        );
    }

    for element in object.iter() {
        let key = flat_key_for_tag(element.header().tag, options.key_style);
        json.insert(
            key.clone(),
            flat_element_to_json(
                key.as_str(),
                element.header().tag,
                element.vr(),
                element.value(),
                options,
            )?,
        );
    }

    Ok(JsonValue::Object(json))
}

/// [`write_flat_json_value`], written to `out` as it goes and taking the object apart: see
/// [`super::json::write_dicom_json_owned`]. The same bytes as serializing that value.
pub(super) fn write_flat_json_streaming(
    object: DefaultDicomObject,
    options: DicomJsonWriteOptions<'_>,
    out: &mut Vec<u8>,
) -> Result<(), DicomJsonError> {
    use super::json::{write_items, write_map_with_holes, PendingItems};
    let mut json = JsonMap::new();
    let mut holes: std::collections::HashMap<String, PendingItems> = Default::default();
    for element in object.meta().to_element_iter() {
        if element.header().tag == dcmnorm_dictionary::tags::FILE_META_INFORMATION_GROUP_LENGTH {
            continue;
        }
        let key = flat_key_for_tag(element.header().tag, options.key_style);
        let value = flat_element_to_json(
            key.as_str(),
            element.header().tag,
            element.vr(),
            element.value(),
            options,
        )?;
        holes.remove(&key);
        json.insert(key, value);
    }
    for element in object.into_inner().into_elements() {
        let tag = element.header().tag;
        let key = flat_key_for_tag(tag, options.key_style);
        let streamed = !should_wrap_flat_element(tag)
            && matches!(element.value(), DicomValue::Sequence(sequence) if !sequence.items().is_empty());
        if streamed {
            let items = element
                .into_value()
                .into_items()
                .map(|items| items.into_vec());
            json.insert(key.clone(), JsonValue::Null);
            holes.insert(
                key,
                PendingItems {
                    tag,
                    items: items.unwrap_or_default(),
                },
            );
        } else {
            let value =
                flat_element_to_json(key.as_str(), tag, element.vr(), element.value(), options)?;
            holes.remove(&key);
            json.insert(key, value);
        }
    }
    write_map_with_holes(out, &json, &mut holes, |out, pending| {
        write_items(out, pending, |item, tag, index| {
            Ok(item.to_flat_json(options.for_sequence_item(tag, index)))
        })
    })
}

pub(super) fn read_flat_json_value(
    value: &JsonValue,
    bulk_data_source: Option<&[u8]>,
) -> Result<DefaultDicomObject, DicomJsonError> {
    let JsonValue::Object(entries) = value else {
        return Err(DicomJsonError::InvalidJsonRoot);
    };

    let entries = normalize_flat_json_entries(entries)?;

    let transfer_syntax_uid = extract_transfer_syntax_from_flat(&entries)
        .unwrap_or_else(|| dcmnorm_dictionary::uids::EXPLICIT_VR_LITTLE_ENDIAN.to_owned());

    let mut dataset_elements = Vec::new();
    let mut meta_builder = dcmnorm_object::FileMetaTableBuilder::new();

    for (keyword, json_value) in &entries {
        let tag = StandardDataDictionary
            .parse_tag(keyword)
            .ok_or_else(|| DicomJsonError::UnknownAttribute(keyword.clone()))?;
        let default_vr = flat_vr_from_value(tag, json_value);

        if tag == dcmnorm_dictionary::tags::FILE_META_INFORMATION_GROUP_LENGTH {
            continue;
        }

        let (vr, value) = flat_json_element_to_dicom_parts(
            keyword,
            tag,
            json_value,
            default_vr,
            bulk_data_source,
            transfer_syntax_uid.as_str(),
            0,
        )?;
        let element = DataElement::new(tag, vr, value);

        if tag.group() == 0x0002 {
            apply_meta_element(&mut meta_builder, &element)?;
        } else {
            dataset_elements.push(element);
        }
    }

    let dataset = InMemDicomObject::from_element_iter(dataset_elements);
    Ok(dataset.with_meta(meta_builder.transfer_syntax(transfer_syntax_uid))?)
}

/// The VR of an element the writer did not wrap with its VR (flat JSON carries none): the
/// dictionary VR of its tag, resolved by the shape of the value where that is ambiguous.
///
/// - A bulk value (InlineBinary/BulkDataURI) of a tag whose dictionary VR is not binary was
///   written from a UN element (e.g. a sequence or text the source stored as UN): UN.
/// - US-or-SS (e.g. LUTDescriptor): SS when a value is negative, US otherwise.
/// - US-or-OW (LUTData): OW for a bulk value; numbers as US-or-SS above.
/// - Otherwise the dictionary VR (OB-or-OW, e.g. PixelData: OW); UN for an unknown tag.
fn flat_vr_from_value(tag: Tag, json: &JsonValue) -> VR {
    let bulk = matches!(json, JsonValue::Object(object)
        if object.contains_key("InlineBinary") || object.contains_key("BulkDataURI"));
    let Some(entry) = StandardDataDictionary.by_tag(tag) else {
        return VR::UN;
    };
    match entry.vr() {
        VirtualVr::Lt if bulk => VR::OW,
        VirtualVr::Xs | VirtualVr::Lt if !bulk => {
            if has_negative_number(json) {
                VR::SS
            } else {
                VR::US
            }
        }
        virtual_vr => {
            let vr = virtual_vr.relaxed();
            if bulk && !primitive_is_bulk(vr) {
                VR::UN
            } else {
                vr
            }
        }
    }
}

/// Whether a flat numeric value (a number, a backslash-separated string or an array of either)
/// holds a negative number.
fn has_negative_number(json: &JsonValue) -> bool {
    match json {
        JsonValue::Number(number) => number.as_f64().is_some_and(|value| value < 0.0),
        JsonValue::String(text) => text.split('\\').any(|part| part.trim().starts_with('-')),
        JsonValue::Array(items) => items.iter().any(has_negative_number),
        _ => false,
    }
}

fn flat_element_to_json<I, P>(
    keyword: &str,
    tag: Tag,
    vr: VR,
    value: &DicomValue<I, P>,
    options: DicomJsonWriteOptions<'_>,
) -> Result<JsonValue, DicomJsonError>
where
    I: FlatJsonItem,
    P: AsRef<[u8]>,
{
    let plain_value = flat_value_to_json(keyword, tag, vr, value, options)?;
    if should_wrap_flat_element(tag) {
        Ok(wrap_flat_value(vr, plain_value))
    } else {
        Ok(plain_value)
    }
}

fn flat_value_to_json<I, P>(
    _keyword: &str,
    tag: Tag,
    vr: VR,
    value: &DicomValue<I, P>,
    options: DicomJsonWriteOptions<'_>,
) -> Result<JsonValue, DicomJsonError>
where
    I: FlatJsonItem,
    P: AsRef<[u8]>,
{
    match value {
        DicomValue::Sequence(sequence) => Ok(JsonValue::Array(
            sequence
                .items()
                .iter()
                .enumerate()
                .map(|(index, item)| item.to_flat_json(options.for_sequence_item(tag, index)))
                .map(JsonValue::Object)
                .collect(),
        )),
        DicomValue::PixelSequence(_) => bulk_json_value(tag, vr, value, options),
        DicomValue::Primitive(_) if primitive_is_bulk(vr) => {
            bulk_json_value(tag, vr, value, options)
        }
        DicomValue::Primitive(primitive) => Ok(flat_primitive_to_json(vr, primitive)),
    }
}

fn wrap_flat_value(vr: VR, value: JsonValue) -> JsonValue {
    let mut object = JsonMap::new();
    object.insert(
        "vr".to_owned(),
        JsonValue::String(vr.to_string().to_owned()),
    );

    if let JsonValue::Object(map) = value {
        if map.contains_key("InlineBinary") || map.contains_key("BulkDataURI") {
            object.extend(map);
            return JsonValue::Object(object);
        }
        object.insert("Value".to_owned(), JsonValue::Object(map));
        return JsonValue::Object(object);
    }

    object.insert("Value".to_owned(), value);
    JsonValue::Object(object)
}

fn flat_primitive_to_json(vr: VR, primitive: &PrimitiveValue) -> JsonValue {
    match primitive {
        PrimitiveValue::Empty => JsonValue::Null,
        // IS/DS as text: leading and trailing spaces are not part of the number (PS3.5 Table
        // 6.2-1), trimmed as in standard JSON so the two formats give the same value
        PrimitiveValue::Str(_) | PrimitiveValue::Strs(_) if matches!(vr, VR::IS | VR::DS) => {
            JsonValue::String(
                primitive
                    .to_multi_str()
                    .iter()
                    .map(|value| value.trim())
                    .collect::<Vec<_>>()
                    .join("\\"),
            )
        }
        PrimitiveValue::Str(_)
        | PrimitiveValue::Strs(_)
        | PrimitiveValue::Date(_)
        | PrimitiveValue::DateTime(_)
        | PrimitiveValue::Time(_) => JsonValue::String(primitive.to_multi_str().join("\\")),
        PrimitiveValue::Tags(values) => JsonValue::String(
            values
                .iter()
                .map(|value| format!("({:04X},{:04X})", value.group(), value.element()))
                .collect::<Vec<_>>()
                .join("\\"),
        ),
        PrimitiveValue::U8(values) => number_or_backslash_string(
            values
                .iter()
                .map(|value| JsonValue::Number((*value).into()))
                .collect(),
        ),
        PrimitiveValue::I16(values) => number_or_backslash_string(
            values
                .iter()
                .map(|value| JsonValue::Number(JsonNumber::from(*value)))
                .collect(),
        ),
        PrimitiveValue::U16(values) => number_or_backslash_string(
            values
                .iter()
                .map(|value| JsonValue::Number((*value).into()))
                .collect(),
        ),
        PrimitiveValue::I32(values) => {
            if vr == VR::IS {
                JsonValue::String(
                    values
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                        .join("\\"),
                )
            } else {
                number_or_backslash_string(
                    values
                        .iter()
                        .map(|value| JsonValue::Number(JsonNumber::from(*value)))
                        .collect(),
                )
            }
        }
        PrimitiveValue::U32(values) => number_or_backslash_string(
            values
                .iter()
                .map(|value| JsonValue::Number((*value).into()))
                .collect(),
        ),
        PrimitiveValue::I64(values) => number_or_backslash_string(
            values
                .iter()
                .map(|value| JsonValue::Number(JsonNumber::from(*value)))
                .collect(),
        ),
        PrimitiveValue::U64(values) => number_or_backslash_string(
            values
                .iter()
                .map(|value| JsonValue::Number(JsonNumber::from(*value)))
                .collect(),
        ),
        PrimitiveValue::F32(values) => {
            if vr == VR::DS {
                JsonValue::String(
                    values
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                        .join("\\"),
                )
            } else {
                number_or_backslash_string(
                    values
                        .iter()
                        .filter_map(|value| json_number_from_f32(*value))
                        .collect(),
                )
            }
        }
        PrimitiveValue::F64(values) => {
            if vr == VR::DS {
                JsonValue::String(
                    values
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                        .join("\\"),
                )
            } else {
                number_or_backslash_string(
                    values
                        .iter()
                        .filter_map(|value| json_number_from_f64(*value))
                        .collect(),
                )
            }
        }
    }
}

fn flat_json_to_dicom_value(
    keyword: &str,
    tag: Tag,
    vr: VR,
    json: &JsonValue,
    bulk_data_source: Option<&[u8]>,
    transfer_syntax_uid: &str,
    depth: usize,
) -> Result<DicomValue<InMemDicomObject>, DicomJsonError> {
    if vr == VR::SQ {
        if depth == MAX_SEQUENCE_DEPTH {
            return Err(DicomJsonError::SequenceTooDeep);
        }
        let JsonValue::Array(items) = json else {
            return Err(invalid_json_value(
                keyword,
                "expected an array of sequence items",
            ));
        };

        let mut sequence_items = Vec::with_capacity(items.len());
        for item in items {
            let JsonValue::Object(object) = item else {
                return Err(invalid_json_value(
                    keyword,
                    "expected each sequence item to be a JSON object",
                ));
            };

            sequence_items.push(read_flat_dataset_object(
                object,
                bulk_data_source,
                transfer_syntax_uid,
                depth + 1,
            )?);
        }

        return Ok(DicomValue::new_sequence(sequence_items, Length::UNDEFINED));
    }

    if let Some(bytes) = resolve_flat_bulk_bytes(keyword, json, bulk_data_source)? {
        return raw_bytes_to_dicom_value(
            tag,
            vr,
            &bytes,
            transfer_syntax_uid,
            json.get("InlineBinary").is_some_and(JsonValue::is_string),
        );
    }

    if json.is_null() {
        return Ok(PrimitiveValue::Empty.into());
    }

    let primitive = match vr {
        VR::AE
        | VR::AS
        | VR::CS
        | VR::DA
        | VR::DS
        | VR::DT
        | VR::IS
        | VR::LO
        | VR::PN
        | VR::SH
        | VR::TM
        | VR::UC
        | VR::UI => {
            PrimitiveValue::Strs(split_multi_value(&json_value_to_text(keyword, json)?).into())
        }
        VR::LT | VR::ST | VR::UR | VR::UT => {
            PrimitiveValue::Str(json_value_to_text(keyword, json)?)
        }
        VR::AT => PrimitiveValue::Tags(parse_tag_values(keyword, json)?.into()),
        VR::SS => PrimitiveValue::I16(json_value_to_numbers::<i16>(keyword, json)?.into()),
        VR::US => PrimitiveValue::U16(json_value_to_numbers::<u16>(keyword, json)?.into()),
        VR::SL => PrimitiveValue::I32(json_value_to_numbers::<i32>(keyword, json)?.into()),
        VR::UL => PrimitiveValue::U32(json_value_to_numbers::<u32>(keyword, json)?.into()),
        VR::SV => PrimitiveValue::I64(json_value_to_numbers::<i64>(keyword, json)?.into()),
        VR::UV => PrimitiveValue::U64(json_value_to_numbers::<u64>(keyword, json)?.into()),
        VR::FL => PrimitiveValue::F32(json_value_to_numbers::<f32>(keyword, json)?.into()),
        VR::FD => PrimitiveValue::F64(json_value_to_numbers::<f64>(keyword, json)?.into()),
        VR::OB | VR::OD | VR::OF | VR::OL | VR::OV | VR::OW | VR::UN => {
            return Err(invalid_json_value(
                keyword,
                "bulk data requires InlineBinary, BulkDataURI, or numeric data",
            ))
        }
        VR::SQ => unreachable!(),
    };

    Ok(primitive.into())
}

fn flat_json_element_to_dicom_parts(
    keyword: &str,
    tag: Tag,
    json: &JsonValue,
    default_vr: VR,
    bulk_data_source: Option<&[u8]>,
    transfer_syntax_uid: &str,
    depth: usize,
) -> Result<(VR, DicomValue<InMemDicomObject>), DicomJsonError> {
    let (parsed_vr, inner_value) =
        if let Some((vr, inner_value)) = extract_flat_typed_value(keyword, json)? {
            (vr, inner_value)
        } else {
            (default_vr, json)
        };

    let value = flat_json_to_dicom_value(
        keyword,
        tag,
        parsed_vr,
        inner_value,
        bulk_data_source,
        transfer_syntax_uid,
        depth,
    )?;

    let vr = match &value {
        DicomValue::Sequence(_) => VR::SQ,
        DicomValue::PixelSequence(_) if tag == tags::PIXEL_DATA => VR::OB,
        DicomValue::PixelSequence(_) | DicomValue::Primitive(_) => parsed_vr,
    };

    Ok((vr, value))
}

/// The VR and the value of an element the writer wrapped with its VR: what is in `Value`, or for a
/// bulk value the wrapper itself, which has its `InlineBinary` or `BulkDataURI`. Borrowed, as a
/// sequence holds all that is nested in it.
fn extract_flat_typed_value<'a>(
    keyword: &str,
    json: &'a JsonValue,
) -> Result<Option<(VR, &'a JsonValue)>, DicomJsonError> {
    let JsonValue::Object(object) = json else {
        return Ok(None);
    };

    let Some(JsonValue::String(vr_text)) = object.get("vr") else {
        return Ok(None);
    };

    let vr = vr_text
        .parse()
        .map_err(|_| invalid_json_value(keyword, "invalid VR in flattened element wrapper"))?;

    if object.contains_key("InlineBinary") || object.contains_key("BulkDataURI") {
        return Ok(Some((vr, json)));
    }

    Ok(Some((vr, object.get("Value").unwrap_or(&JsonValue::Null))))
}

fn read_flat_dataset_object(
    object: &JsonMap<String, JsonValue>,
    bulk_data_source: Option<&[u8]>,
    transfer_syntax_uid: &str,
    depth: usize,
) -> Result<InMemDicomObject, DicomJsonError> {
    let object = normalize_flat_json_entries(object)?;
    let mut elements = Vec::new();

    for (keyword, json_value) in &object {
        let tag = StandardDataDictionary
            .parse_tag(keyword)
            .ok_or_else(|| DicomJsonError::UnknownAttribute(keyword.clone()))?;
        let default_vr = flat_vr_from_value(tag, json_value);
        let (vr, value) = flat_json_element_to_dicom_parts(
            keyword,
            tag,
            json_value,
            default_vr,
            bulk_data_source,
            transfer_syntax_uid,
            depth,
        )?;
        elements.push(DataElement::new(tag, vr, value));
    }

    Ok(InMemDicomObject::from_element_iter(elements))
}

trait FlatJsonItem {
    fn to_flat_json(&self, options: DicomJsonWriteOptions<'_>) -> JsonMap<String, JsonValue>;
}

impl FlatJsonItem for InMemDicomObject {
    fn to_flat_json(&self, options: DicomJsonWriteOptions<'_>) -> JsonMap<String, JsonValue> {
        let mut object = JsonMap::new();

        for element in self.iter() {
            let key = flat_key_for_tag(element.header().tag, options.key_style);
            let value = flat_element_to_json(
                key.as_str(),
                element.header().tag,
                element.vr(),
                element.value(),
                options,
            )
            .unwrap_or(JsonValue::Null);
            object.insert(key, value);
        }

        object
    }
}

impl FlatJsonItem for EmptyObject {
    fn to_flat_json(&self, _options: DicomJsonWriteOptions<'_>) -> JsonMap<String, JsonValue> {
        JsonMap::new()
    }
}

#[cfg(test)]
mod tests {
    use dcmnorm_core::{Tag, VR};
    use dcmnorm_dictionary::tags;
    use serde_json::json;

    use super::read_flat_json_value;

    fn vr_of(json: serde_json::Value, tag: Tag) -> VR {
        let object = read_flat_json_value(&json, None).unwrap();
        object.element(tag).unwrap().vr()
    }

    /// The flat format carries no VR: where the dictionary allows more than one, or the value
    /// can't be of the dictionary VR, the reader resolves it from the value's shape.
    #[test]
    fn reads_the_vr_from_the_shape_of_the_value() {
        // US or SS: SS only when a value is negative (a non-negative SS comes back US, the
        // same bytes)
        let descriptor = |value| json!({ "LUTDescriptor": value });
        assert_eq!(
            vr_of(descriptor(json!("4096\\-2048\\16")), tags::LUT_DESCRIPTOR),
            VR::SS
        );
        assert_eq!(
            vr_of(descriptor(json!([4096, -2048, 16])), tags::LUT_DESCRIPTOR),
            VR::SS
        );
        assert_eq!(
            vr_of(descriptor(json!("256\\0\\16")), tags::LUT_DESCRIPTOR),
            VR::US
        );
        // US or OW: numbers are US (or SS), a bulk value OW
        assert_eq!(
            vr_of(json!({ "LUTData": "0\\16\\32" }), tags::LUT_DATA),
            VR::US
        );
        assert_eq!(vr_of(json!({ "LUTData": -5 }), tags::LUT_DATA), VR::SS);
        assert_eq!(
            vr_of(
                json!({ "LUTData": { "InlineBinary": "AAABAA==" } }),
                tags::LUT_DATA
            ),
            VR::OW
        );
        // a bulk value of a tag whose dictionary VR is not binary was a UN element
        let un = vr_of(
            json!({ "SpecificCharacterSet": { "InlineBinary": "SVNPX0lSIDEwMA==" } }),
            tags::SPECIFIC_CHARACTER_SET,
        );
        assert_eq!(un, VR::UN);
        let sequence_as_un = json!({ "CTDIPhantomTypeCodeSequence": { "InlineBinary": "AAAA" } });
        assert_eq!(
            vr_of(sequence_as_un, tags::CTDI_PHANTOM_TYPE_CODE_SEQUENCE),
            VR::UN
        );
        // binary dictionary VRs are unchanged (OB or OW: OW)
        assert_eq!(
            vr_of(
                json!({ "PixelData": { "InlineBinary": "AAAAAA==" } }),
                tags::PIXEL_DATA
            ),
            VR::OW
        );
    }
}
