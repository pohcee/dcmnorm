//! What has to leave a file along with the pixels that a redaction covers.

use dcmnorm_core::header::Header;
use dcmnorm_core::value::{PrimitiveValue, Value};
use dcmnorm_core::Tag;
use dcmnorm_dictionary::tags;
use dcmnorm_object::{InMemDicomObject, InMemElement};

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
