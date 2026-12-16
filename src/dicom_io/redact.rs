//! What has to leave a file along with the pixels that a redaction covers.

use std::borrow::Cow;

use dcmnorm_core::header::Header;
use dcmnorm_core::value::{PrimitiveValue, Value};
use dcmnorm_core::{DataElement, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{InMemDicomObject, InMemElement};

use super::common::keyword_for_tag;

const FLOAT_PIXELS: [Tag; 2] = [tags::FLOAT_PIXEL_DATA, tags::DOUBLE_FLOAT_PIXEL_DATA];

/// Removes every element that still shows the pixels of this image after they are painted over, or
/// may hold them: the icon image, wherever it is; its pixel data in float form, which has the same
/// Rows and Columns; its former pixel data; and the padding after the data set.
pub(super) fn remove_copies_of_the_pixels(object: &mut InMemDicomObject) {
    for tag in FLOAT_PIXELS {
        remove_all(object, tag);
    }
    clean(object, false);
}

/// Whether an element goes. `former`: it is in an item with values the image used to have.
fn goes(tag: Tag, former: bool) -> bool {
    tag == tags::ICON_IMAGE_SEQUENCE
        || tag == tags::DATA_SET_TRAILING_PADDING
        || former && (tag == tags::PIXEL_DATA || FLOAT_PIXELS.contains(&tag))
}

/// Whether the items of a sequence hold former values of the image itself (PS3.3 C.12.1.1.9).
fn holds_former_values(tag: Tag) -> bool {
    tag == tags::MODIFIED_ATTRIBUTES_SEQUENCE
        || tag == tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE
}

fn clean(object: &mut InMemDicomObject, former: bool) {
    let mut gone: Vec<Tag> = Vec::new();
    for element in object.iter_mut() {
        let tag = element.tag();
        if goes(tag, former) {
            gone.push(tag);
        } else if let Some(items) = element.items_mut() {
            if tag == tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE {
                let before = items.len();
                items.retain(|item| !is_former_value_that_goes(item));
                if items.is_empty() && before > 0 {
                    gone.push(tag);
                }
            }
            for item in items.iter_mut() {
                clean(item, holds_former_values(tag));
            }
        } else if element.vr() == VR::UN || tag == tags::NONCONFORMING_DATA_ELEMENT_VALUE {
            let mut unreadable = Vec::new();
            let cleaned = match element.to_bytes() {
                Ok(value) => {
                    match clean_unknown_value(&value, holds_former_values(tag), 0, &mut unreadable)
                    {
                        Some(cleaned) if cleaned == value => None,
                        cleaned => Some(cleaned.map(Cow::into_owned)),
                    }
                }
                Err(_) => None,
            };
            match cleaned {
                None => {}
                Some(Some(cleaned)) => {
                    *element = DataElement::new(tag, element.vr(), PrimitiveValue::from(cleaned));
                }
                Some(None) => {
                    unreadable.push(tag);
                    gone.push(tag);
                }
            }
            for tag in unreadable {
                eprintln!(
                    "warning: {} is removed as a whole: it seems to hold an icon image, but it \
                     can't be read",
                    keyword_for_tag(tag)
                );
            }
        }
    }
    for tag in gone {
        remove_all(object, tag);
    }
}

/// An item of the Nonconforming Modified Attributes Sequence has the former value as bytes, and
/// says in other elements what it is the value of.
fn is_former_value_that_goes(item: &InMemDicomObject) -> bool {
    let names = |tag| match item.get(tag).map(InMemElement::value) {
        Some(Value::Primitive(PrimitiveValue::Tags(tags))) => tags.to_vec(),
        _ => Vec::new(),
    };
    names(tags::SELECTOR_ATTRIBUTE)
        .into_iter()
        .chain(names(tags::SELECTOR_SEQUENCE_POINTER))
        .any(|tag| goes(tag, true))
}

/// Also an element that a faulty file holds twice.
fn remove_all(object: &mut InMemDicomObject, tag: Tag) {
    while object.remove_element(tag) {}
}

const ITEM: Tag = Tag(0xFFFE, 0xE000);
const ITEM_END: Tag = Tag(0xFFFE, 0xE00D);
const SEQUENCE_END: Tag = Tag(0xFFFE, 0xE0DD);
const UNDEFINED: u32 = u32::MAX;
/// Deeper than any real file, and well within the stack.
const MAX_DEPTH: usize = 64;

/// A value of unknown VR without what goes, or `None` if it has to go as a whole: it holds the tag
/// of an icon image, but can't be read.
///
/// A sequence whose VR the writer did not know is such a value, and its elements are in Implicit
/// VR Little Endian then (PS3.5 6.2.2). Nothing but the lengths around a removed element changes,
/// and any other value is returned as it is. `unreadable` gets the elements further inside that
/// went as a whole.
fn clean_unknown_value<'a>(
    value: &'a [u8],
    former: bool,
    depth: usize,
    unreadable: &mut Vec<Tag>,
) -> Option<Cow<'a, [u8]>> {
    const ICON: [u8; 4] = [0x88, 0x00, 0x00, 0x02];
    if !value.starts_with(&[0xFE, 0xFF, 0x00, 0xE0]) {
        return Some(Cow::Borrowed(value));
    }
    let known = unreadable.len();
    let mut rest = value;
    if let Some(cleaned) = clean_items(&mut rest, false, former, depth, unreadable) {
        return Some(Cow::Owned(cleaned));
    }
    unreadable.truncate(known);
    let has_icon = value.windows(ICON.len()).any(|bytes| bytes == ICON);
    (!has_icon).then_some(Cow::Borrowed(value))
}

/// The items of a sequence up to its end: the end of `input`, or a delimiter if it is `open`.
fn clean_items(
    input: &mut &[u8],
    open: bool,
    former: bool,
    depth: usize,
    unreadable: &mut Vec<Tag>,
) -> Option<Vec<u8>> {
    if depth > MAX_DEPTH {
        return None;
    }
    let mut out = Vec::new();
    while open || !input.is_empty() {
        match take_header(input)? {
            (ITEM, UNDEFINED) => {
                put_header(&mut out, ITEM, UNDEFINED);
                out.extend(clean_elements(input, true, former, depth, unreadable)?);
                put_header(&mut out, ITEM_END, 0);
            }
            (ITEM, length) => {
                let mut item = take(input, length)?;
                let item = clean_elements(&mut item, false, former, depth, unreadable)?;
                put_header(&mut out, ITEM, item.len() as u32);
                out.extend(item);
            }
            (SEQUENCE_END, 0) if open || input.is_empty() => {
                put_header(&mut out, SEQUENCE_END, 0);
                return Some(out);
            }
            _ => return None,
        }
    }
    Some(out)
}

/// The elements of an item. The delimiter of an `open` one is taken, but not returned.
fn clean_elements(
    input: &mut &[u8],
    open: bool,
    former: bool,
    depth: usize,
    unreadable: &mut Vec<Tag>,
) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    while open || !input.is_empty() {
        let (tag, length) = take_header(input)?;
        if (tag, length) == (ITEM_END, 0) && open {
            return Some(out);
        }
        if tag.group() == ITEM.group() {
            return None;
        }
        if length == UNDEFINED {
            let value = if tag == tags::PIXEL_DATA {
                take_fragments(input)?
            } else {
                let former = holds_former_values(tag);
                clean_items(input, true, former, depth + 1, unreadable)?
            };
            if !goes(tag, former) {
                put_header(&mut out, tag, UNDEFINED);
                out.extend(value);
            }
            continue;
        }
        let value = take(input, length)?;
        if goes(tag, former) {
            continue;
        }
        match clean_unknown_value(value, holds_former_values(tag), depth + 1, unreadable) {
            Some(value) => {
                put_header(&mut out, tag, value.len() as u32);
                out.extend_from_slice(&value);
            }
            None => unreadable.push(tag),
        }
    }
    Some(out)
}

/// The fragments of compressed pixel data, with the delimiter after them.
fn take_fragments(input: &mut &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let (tag, length) = take_header(input)?;
        put_header(&mut out, tag, length);
        match (tag, length) {
            (SEQUENCE_END, 0) => return Some(out),
            (ITEM, length) if length != UNDEFINED => out.extend_from_slice(take(input, length)?),
            _ => return None,
        }
    }
}

fn take<'a>(input: &mut &'a [u8], length: u32) -> Option<&'a [u8]> {
    let (taken, rest) = input.split_at_checked(length as usize)?;
    *input = rest;
    Some(taken)
}

fn take_header(input: &mut &[u8]) -> Option<(Tag, u32)> {
    let header = take(input, 8)?;
    let number = |at: usize| u16::from_le_bytes([header[at], header[at + 1]]);
    let length = u32::from(number(4)) | u32::from(number(6)) << 16;
    Some((Tag(number(0), number(2)), length))
}

fn put_header(out: &mut Vec<u8>, tag: Tag, length: u32) {
    out.extend_from_slice(&tag.group().to_le_bytes());
    out.extend_from_slice(&tag.element().to_le_bytes());
    out.extend_from_slice(&length.to_le_bytes());
}
