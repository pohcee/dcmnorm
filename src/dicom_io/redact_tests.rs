//! Redaction must not leave another copy of the pixels it covers.

use dcmnorm_core::header::Header;
use dcmnorm_core::value::DataSetSequence;
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};

use super::{
    read_dicom_bytes, redact_dicom_pixels_to_transfer_syntax, render_dicom_to_recompressed_object,
    write_dataset_as_dicom_bytes, BoundingBox, BoxLength, RenderPipelineOptions,
};

const EXPLICIT: &str = uids::EXPLICIT_VR_LITTLE_ENDIAN;
const PRIVATE_SEQUENCE: Tag = Tag(0x0029, 0x1010);
const OVERLAY_DATA: Tag = Tag(0x6000, 0x3000);

type Element = DataElement<InMemDicomObject>;

fn text(tag: Tag, vr: VR, value: &str) -> Element {
    DataElement::new(tag, vr, PrimitiveValue::from(value))
}

fn bytes(tag: Tag, vr: VR, value: Vec<u8>) -> Element {
    DataElement::new(tag, vr, PrimitiveValue::from(value))
}

fn sequence(tag: Tag, elements: Vec<Element>) -> Element {
    let item = InMemDicomObject::from_element_iter(elements);
    DataElement::new(tag, VR::SQ, DataSetSequence::from(vec![item]))
}

fn pixel_data() -> Element {
    bytes(tags::PIXEL_DATA, VR::OB, vec![200; 16])
}

fn former_pixel_data() -> Element {
    let former = vec![
        text(tags::PATIENT_ID, VR::LO, "FORMER"),
        bytes(tags::FLOAT_PIXEL_DATA, VR::OF, vec![1; 64]),
        bytes(tags::DOUBLE_FLOAT_PIXEL_DATA, VR::OD, vec![1; 128]),
        pixel_data(),
    ];
    sequence(
        tags::ORIGINAL_ATTRIBUTES_SEQUENCE,
        vec![sequence(tags::MODIFIED_ATTRIBUTES_SEQUENCE, former)],
    )
}

/// A 4 by 4 image of one brightness, with everything that may hold its pixels once more.
fn image(extra: Vec<Element>) -> DefaultDicomObject {
    let number = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
    let mut object = InMemDicomObject::from_element_iter([
        text(tags::SOP_CLASS_UID, VR::UI, "1.2.840.10008.5.1.4.1.1.7"),
        text(tags::SOP_INSTANCE_UID, VR::UI, "2.25.1"),
        number(tags::SAMPLES_PER_PIXEL, 1),
        text(tags::PHOTOMETRIC_INTERPRETATION, VR::CS, "MONOCHROME2"),
        number(tags::ROWS, 4),
        number(tags::COLUMNS, 4),
        number(tags::BITS_ALLOCATED, 8),
        number(tags::BITS_STORED, 8),
        number(tags::HIGH_BIT, 7),
        number(tags::PIXEL_REPRESENTATION, 0),
        pixel_data(),
    ]);
    for element in extra {
        object.put(element);
    }
    read_dicom_bytes(write_dataset_as_dicom_bytes(object, EXPLICIT).unwrap()).unwrap()
}

fn left_half() -> Vec<BoundingBox> {
    vec![BoundingBox {
        x: 0,
        y: 0,
        width: BoxLength::Pixels(2),
        height: BoxLength::Percent(100.0),
    }]
}

fn redact(object: &DefaultDicomObject, boxes: &[BoundingBox]) -> DefaultDicomObject {
    redact_dicom_pixels_to_transfer_syntax(object, EXPLICIT, boxes, [0, 0, 0]).unwrap()
}

/// How often `tag` is in the object, at any depth.
fn count(object: &InMemDicomObject, tag: Tag) -> usize {
    object
        .iter()
        .map(|element| {
            let items = element.items().unwrap_or(&[]);
            usize::from(element.tag() == tag)
                + items.iter().map(|item| count(item, tag)).sum::<usize>()
        })
        .sum()
}

fn icon() -> Element {
    sequence(tags::ICON_IMAGE_SEQUENCE, vec![pixel_data()])
}

fn pixels(object: &InMemDicomObject) -> Vec<u8> {
    let element = object.element(tags::PIXEL_DATA).unwrap();
    element.to_bytes().unwrap().into_owned()
}

#[test]
fn redaction_removes_the_other_pixel_data_of_the_same_image() {
    let object = image(vec![
        icon(),
        sequence(PRIVATE_SEQUENCE, vec![icon()]),
        former_pixel_data(),
        bytes(tags::FLOAT_PIXEL_DATA, VR::OF, vec![1; 64]),
        bytes(tags::DOUBLE_FLOAT_PIXEL_DATA, VR::OD, vec![1; 128]),
    ]);
    let redacted = redact(&object, &left_half());
    assert_eq!(count(&redacted, tags::ICON_IMAGE_SEQUENCE), 0);
    assert_eq!(count(&redacted, tags::FLOAT_PIXEL_DATA), 0);
    assert_eq!(count(&redacted, tags::DOUBLE_FLOAT_PIXEL_DATA), 0);
    assert_eq!(count(&redacted, tags::PIXEL_DATA), 1);
    assert_eq!(pixels(&redacted), [0, 0, 200, 200].repeat(4));
    // The other former values stay.
    assert_eq!(count(&redacted, tags::PATIENT_ID), 1);
}

#[test]
fn redaction_leaves_what_need_not_be_the_same_image() {
    let object = image(vec![
        sequence(PRIVATE_SEQUENCE, vec![pixel_data()]),
        bytes(OVERLAY_DATA, VR::OB, vec![0xFF; 2]),
    ]);
    let redacted = redact(&object, &left_half());
    assert_eq!(count(&redacted, tags::PIXEL_DATA), 2);
    assert_eq!(count(&redacted, OVERLAY_DATA), 1);
}

#[test]
fn nothing_is_removed_without_a_box() {
    let object = image(vec![icon(), former_pixel_data()]);
    let same = redact(&object, &[]);
    let rendered =
        render_dicom_to_recompressed_object(&object, EXPLICIT, &RenderPipelineOptions::default())
            .unwrap();
    for output in [&same, &rendered] {
        assert_eq!(count(output, tags::ICON_IMAGE_SEQUENCE), 1);
        assert_eq!(count(output, tags::PIXEL_DATA), 3);
    }
}

/// The boxes used to be left out of these pixels without a word.
#[test]
fn a_rendered_object_is_redacted_too() {
    let object = image(vec![icon(), former_pixel_data()]);
    let options = RenderPipelineOptions {
        bounding_boxes: left_half(),
        bounding_box_color: [7, 7, 7],
        ..Default::default()
    };
    let rendered = render_dicom_to_recompressed_object(&object, EXPLICIT, &options).unwrap();
    let painted = pixels(&rendered);
    for row in painted.chunks(4) {
        assert_eq!(row[..2], [7, 7]);
        assert_ne!(row[2..], [7, 7]);
    }
    assert_eq!(count(&rendered, tags::ICON_IMAGE_SEQUENCE), 0);
    assert_eq!(count(&rendered, tags::PIXEL_DATA), 1);
}

/// Nothing is written of an image that can't be painted.
#[test]
fn an_image_of_float_pixel_data_alone_is_refused() {
    let mut object = image(vec![bytes(tags::FLOAT_PIXEL_DATA, VR::OF, vec![1; 64])]);
    object.remove_element(tags::PIXEL_DATA);
    let refused =
        redact_dicom_pixels_to_transfer_syntax(&object, EXPLICIT, &left_half(), [0, 0, 0]);
    assert!(refused.is_err());
}
