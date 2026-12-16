//! Redaction must not leave another copy of the pixels it covers.

use dcmnorm_core::header::Header;
use dcmnorm_core::value::{DataSetSequence, PixelFragmentSequence};
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};

use super::{
    read_dicom_bytes, redact_dicom_pixels_to_transfer_syntax, render_all_dicom_frames,
    render_dicom_frame, render_dicom_frame_pixels, render_dicom_to_recompressed_object,
    write_dataset_as_dicom_bytes, write_dicom_bytes, BoundingBox, BoxLength, RenderOutputFormat,
    RenderPipelineOptions,
};

const EXPLICIT: &str = uids::EXPLICIT_VR_LITTLE_ENDIAN;
const BIG_ENDIAN: &str = "1.2.840.10008.1.2.2";
const DEFLATED_FRAMES: &str = "1.2.840.10008.1.2.8.1";
const ENCAPSULATED_UNCOMPRESSED: &str = "1.2.840.10008.1.2.1.98";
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

/// How the samples of a 10 by 6 image of two frames lie in its native pixel data.
struct Layout {
    photometric: &'static str,
    samples: u16,
    planar: u16,
    bits: u16,
}

const ROWS: usize = 6;
const COLUMNS: usize = 10;
const PIXELS: usize = ROWS * COLUMNS;
const FRAMES: usize = 2;

impl Layout {
    fn frame_bits(&self) -> usize {
        let samples = match self.photometric {
            "YBR_FULL_422" => 2,
            _ => usize::from(self.samples),
        };
        PIXELS * samples * usize::from(self.bits)
    }

    /// The first bit of every sample that tells something about a pixel of the first frame.
    fn samples_of(&self, pixel: usize) -> Vec<usize> {
        let bits = usize::from(self.bits);
        let samples = usize::from(self.samples);
        let at = match (self.photometric, self.planar) {
            // Y1 Y2 Cb Cr for two pixels
            ("YBR_FULL_422", 0) => {
                let pair = pixel / 2 * 4;
                vec![pair + pixel % 2, pair + 2, pair + 3]
            }
            ("YBR_FULL_422", _) => {
                let pair = pixel / 2;
                vec![pixel, PIXELS + pair, PIXELS * 3 / 2 + pair]
            }
            (_, 0) => (0..samples).map(|s| pixel * samples + s).collect(),
            _ => (0..samples).map(|s| pixel + s * PIXELS).collect(),
        };
        at.into_iter().map(|sample| sample * bits).collect()
    }

    /// For every bit of the pixel data whether it belongs to a pixel for which `covered` holds.
    fn mask(&self, covered: impl Fn(usize, usize) -> bool) -> Vec<bool> {
        let frame = self.frame_bits();
        let mut mask = vec![false; frame * FRAMES];
        for pixel in (0..PIXELS).filter(|pixel| covered(pixel % COLUMNS, pixel / COLUMNS)) {
            for start in self.samples_of(pixel) {
                for bit in start..start + usize::from(self.bits) {
                    for number in 0..FRAMES {
                        mask[number * frame + bit] = true;
                    }
                }
            }
        }
        mask
    }

    fn image(&self, data: &[u8], extra: Vec<Element>) -> DefaultDicomObject {
        let number = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
        let mut data = data.to_vec();
        data.resize(data.len().next_multiple_of(2), 0);
        let vr = if self.bits > 8 { VR::OW } else { VR::OB };
        let mut elements = vec![
            number(tags::SAMPLES_PER_PIXEL, self.samples),
            text(tags::PHOTOMETRIC_INTERPRETATION, VR::CS, self.photometric),
            text(tags::NUMBER_OF_FRAMES, VR::IS, "2"),
            number(tags::ROWS, ROWS as u16),
            number(tags::COLUMNS, COLUMNS as u16),
            number(tags::BITS_ALLOCATED, self.bits),
            number(tags::BITS_STORED, self.bits),
            number(tags::HIGH_BIT, self.bits - 1),
            bytes(tags::PIXEL_DATA, vr, data),
        ];
        if self.samples > 1 {
            elements.push(number(tags::PLANAR_CONFIGURATION, self.planar));
        }
        elements.extend(extra);
        image(elements)
    }
}

/// The bit that PS3.5 8.1.1 numbers `index`: the first one is the least significant.
fn bit(bytes: &[u8], index: usize) -> bool {
    bytes[index / 8] >> (index % 8) & 1 == 1
}

fn noise(bits: usize) -> Vec<u8> {
    (0..bits.div_ceil(8))
        .map(|at| (at.wrapping_mul(2_654_435_761) >> 13) as u8)
        .collect()
}

/// `data` with every bit changed that the mask names.
fn changed(data: &[u8], mask: &[bool]) -> Vec<u8> {
    let mut data = data.to_vec();
    for index in (0..mask.len()).filter(|index| mask[*index]) {
        data[index / 8] ^= 1 << (index % 8);
    }
    data
}

fn boxed(x: i32, y: i32, width: u32, height: u32) -> BoundingBox {
    let (width, height) = (BoxLength::Pixels(width), BoxLength::Pixels(height));
    BoundingBox {
        x,
        y,
        width,
        height,
    }
}

/// Redacts the image and one that differs from it in every covered bit: that has to make no
/// difference. What isn't covered stays.
fn assert_painted(layout: &Layout, bounds: BoundingBox, covered: impl Fn(usize, usize) -> bool) {
    let name = format!(
        "{} {} bits, planar {}, {bounds:?}",
        layout.photometric, layout.bits, layout.planar
    );
    let mask = layout.mask(covered);
    assert!(mask.contains(&true) && mask.contains(&false), "{name}");
    let data = noise(mask.len());
    let boxes = [bounds];
    let painted = pixels(&redact(&layout.image(&data, vec![]), &boxes));
    let other = layout.image(&changed(&data, &mask), vec![]);
    assert_eq!(painted, pixels(&redact(&other, &boxes)), "{name}");
    for (index, covered) in mask.iter().enumerate() {
        if !covered {
            assert_eq!(
                bit(&painted, index),
                bit(&data, index),
                "{name}: bit {index}"
            );
        }
    }
}

const fn layout(photometric: &'static str, samples: u16, planar: u16, bits: u16) -> Layout {
    Layout {
        photometric,
        samples,
        planar,
        bits,
    }
}

#[test]
fn a_box_covers_the_same_pixels_in_every_layout() {
    for layout in [
        layout("MONOCHROME2", 1, 0, 8),
        layout("MONOCHROME2", 1, 0, 16),
        layout("PALETTE COLOR", 1, 0, 8),
        layout("PALETTE COLOR", 1, 0, 16),
        layout("RGB", 3, 0, 8),
        layout("RGB", 3, 1, 8),
        layout("RGB", 3, 0, 16),
        layout("RGB", 3, 1, 16),
        layout("YBR_FULL", 3, 0, 8),
        layout("YBR_FULL", 3, 1, 8),
        layout("YBR_FULL_422", 3, 0, 8),
        layout("YBR_FULL_422", 3, 1, 8),
    ] {
        let pairs = layout.photometric == "YBR_FULL_422";
        assert_painted(&layout, boxed(0, 2, 10, 3), |_, y| (2..5).contains(&y));
        // Two pixels of a pair share their color, so the box takes both or none.
        let columns = if pairs { 2..8 } else { 3..7 };
        assert_painted(&layout, boxed(3, 1, 4, 3), |x, y| {
            columns.contains(&x) && (1..4).contains(&y)
        });
        assert_painted(&layout, boxed(-2, -1, 2, 1), |x, y| x >= 8 && y == 5);
    }
}

/// Black and white as the file has them, not as three numbers that mean RGB.
#[test]
fn a_box_has_its_color_in_ybr_images_too() {
    for photometric in ["YBR_FULL", "YBR_FULL_422"] {
        let layout = layout(photometric, 3, 0, 8);
        let object = layout.image(&noise(layout.frame_bits() * FRAMES), vec![]);
        for (color, wanted) in [
            ([0; 3], [0; 3]),
            ([255; 3], [255; 3]),
            ([200, 30, 30], [200, 30, 30]),
        ] {
            let boxes = [boxed(0, 0, 10, 6)];
            let redacted =
                redact_dicom_pixels_to_transfer_syntax(&object, EXPLICIT, &boxes, color).unwrap();
            let seen = render_dicom_frame_pixels(&redacted, &Default::default()).unwrap();
            for (seen, wanted) in seen.bytes.iter().zip(wanted.iter().cycle()) {
                assert!(
                    seen.abs_diff(*wanted) <= 2,
                    "{photometric}: {seen} for {wanted}"
                );
            }
        }
    }
}

#[test]
fn a_big_endian_file_is_redacted_as_any_other() {
    for layout in [layout("MONOCHROME2", 1, 0, 16), layout("RGB", 3, 0, 16)] {
        let object = layout.image(&noise(layout.frame_bits() * FRAMES), vec![]);
        let boxes = [boxed(3, 1, 4, 3)];
        let expected = pixels(&redact(&object, &boxes));
        let mut big =
            redact_dicom_pixels_to_transfer_syntax(&object, BIG_ENDIAN, &boxes, [0; 3]).unwrap();
        let big = read_dicom_bytes(write_dicom_bytes(&mut big).unwrap()).unwrap();
        assert_eq!(pixels(&big), expected);
        let mut source = super::transcode_dcmnorm_object(&object, BIG_ENDIAN).unwrap();
        let source = read_dicom_bytes(write_dicom_bytes(&mut source).unwrap()).unwrap();
        assert_eq!(pixels(&redact(&source, &boxes)), expected);
    }
}

/// Nothing is written of pixels that would not be painted.
#[test]
fn a_layout_that_is_not_painted_is_refused() {
    for layout in [
        layout("MONOCHROME2", 1, 0, 32),
        layout("MONOCHROME2", 1, 0, 64),
        layout("CMYK", 4, 0, 8),
        layout("RGB", 3, 2, 8),
        layout("RGB", 3, 0, 1),
        layout("YBR_FULL_422", 3, 0, 16),
        layout("YBR_PARTIAL_422", 3, 0, 8),
        layout("YBR_PARTIAL_420", 3, 0, 8),
    ] {
        let object = layout.image(&noise(layout.frame_bits() * FRAMES), vec![]);
        let refused =
            redact_dicom_pixels_to_transfer_syntax(&object, EXPLICIT, &left_half(), [0; 3]);
        assert!(refused.is_err(), "{} {}", layout.photometric, layout.bits);
    }
}

/// RLE holds every sample of every pixel, also where the file says YBR_FULL_422.
#[test]
fn subsampled_is_what_the_pixel_data_is_not_what_it_says() {
    let full = layout("YBR_FULL", 3, 1, 8);
    let data = noise(full.frame_bits() * FRAMES);
    let frames = data.chunks(PIXELS * 3).map(|frame| {
        let segments = frame.chunks(PIXELS).map(|plane| {
            let mut segment = vec![PIXELS as u8 - 1];
            segment.extend_from_slice(plane);
            segment.push(0);
            segment
        });
        let length = PIXELS as u32 + 2;
        let mut header = vec![3, 64, 64 + length, 64 + 2 * length];
        header.resize(16, 0);
        let header = header.iter().flat_map(|word: &u32| word.to_le_bytes());
        header.chain(segments.flatten()).collect()
    });
    let says = layout("YBR_FULL_422", 3, 0, 8);
    let mut object = says.image(&[], vec![]);
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(Vec::new(), frames.collect::<Vec<Vec<u8>>>()),
    ));
    object.meta_mut().transfer_syntax = uids::RLE_LOSSLESS.to_owned();
    let redacted = redact(&object, &[boxed(3, 1, 4, 3)]);
    assert_eq!(
        redacted
            .element(tags::PHOTOMETRIC_INTERPRETATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "YBR_FULL"
    );
    let painted = pixels(&redacted);
    for (index, painted) in painted.iter().enumerate() {
        let (frame, rest) = (index / (PIXELS * 3), index % (PIXELS * 3));
        let (pixel, sample) = (rest / 3, rest % 3);
        let covered = (3..7).contains(&(pixel % COLUMNS)) && (1..4).contains(&(pixel / COLUMNS));
        let wanted = match covered {
            true => [0, 128, 128][sample],
            false => data[frame * PIXELS * 3 + sample * PIXELS + pixel],
        };
        assert_eq!(*painted, wanted, "{index}");
    }
    // An uncompressed file that says so too can't be painted: which of both is wrong?
    let native = says.image(&data, vec![]);
    let refused = redact_dicom_pixels_to_transfer_syntax(&native, EXPLICIT, &left_half(), [0; 3]);
    assert!(refused.is_err());
}

/// These two hold the native frames, so nothing about the samples changes on the way out: a box
/// on a colour-by-plane image would miss if they were taken for interleaved ones.
#[test]
fn frames_stored_as_they_are_keep_their_layout() {
    let dir = std::env::temp_dir().join(format!("dcmnorm-layout-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for layout in [
        layout("RGB", 3, 1, 8),
        layout("YBR_FULL", 3, 0, 8),
        layout("YBR_FULL", 3, 1, 16),
    ] {
        let data = noise(layout.frame_bits() * FRAMES);
        let object = layout.image(&data, vec![]);
        for syntax in [DEFLATED_FRAMES, ENCAPSULATED_UNCOMPRESSED] {
            let mut encoded = super::transcode_dcmnorm_object(&object, syntax).unwrap();
            let (source, target) = (dir.join("source.dcm"), dir.join("target.dcm"));
            super::write_dicom_file(&mut encoded, &source).unwrap();
            super::transcode_dicom_file(&source, &target, EXPLICIT).unwrap();
            for back in [
                super::transcode_dcmnorm_object(&encoded, EXPLICIT).unwrap(),
                super::read_dicom_file(&target).unwrap(),
            ] {
                assert_eq!(pixels(&back), data, "{} {syntax}", layout.photometric);
                for tag in [tags::PLANAR_CONFIGURATION, tags::PHOTOMETRIC_INTERPRETATION] {
                    let of = |object: &DefaultDicomObject| {
                        let element = object.element(tag).unwrap();
                        element.to_str().unwrap().trim().to_owned()
                    };
                    assert_eq!(of(&back), of(&object), "{syntax}");
                }
            }
            let options = RenderPipelineOptions::default();
            assert_eq!(
                render_dicom_frame_pixels(&encoded, &options).unwrap().bytes,
                render_dicom_frame_pixels(&object, &options).unwrap().bytes,
            );
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn raw_output_is_redacted() {
    for layout in [
        layout("MONOCHROME2", 1, 0, 8),
        layout("MONOCHROME2", 1, 0, 16),
        layout("RGB", 3, 1, 8),
        layout("YBR_FULL_422", 3, 0, 8),
    ] {
        let object = layout.image(&noise(layout.frame_bits() * FRAMES), vec![]);
        let boxes = vec![boxed(4, 1, 4, 3)];
        let expected = pixels(&redact(&object, &boxes));
        let frame = layout.frame_bits() / 8;
        let mut options = RenderPipelineOptions {
            bounding_boxes: boxes,
            ..Default::default()
        };
        let mut sources = vec![(object.clone(), "native")];
        if layout.photometric != "YBR_FULL_422" {
            let compressed = super::transcode_dcmnorm_object(&object, DEFLATED_FRAMES).unwrap();
            sources.push((compressed, "decoded by the frame"));
        }
        for (source, how) in &sources {
            let name = format!("{} {} bits, {how}", layout.photometric, layout.bits);
            let all = render_all_dicom_frames(source, RenderOutputFormat::Raw, &options).unwrap();
            assert_eq!(all.len(), FRAMES, "{name}");
            for (index, output) in all.iter().enumerate() {
                options.frame_index = index;
                let one = render_dicom_frame(source, RenderOutputFormat::Raw, &options).unwrap();
                let wanted = &expected[index * frame..][..frame];
                assert_eq!(one.bytes, wanted, "{name}: frame {index}");
                assert_eq!(output.bytes, wanted, "{name}: frame {index} of all");
            }
        }
    }
}

/// The box is placed on what is written, as it is for PNG.
#[test]
fn a_box_is_placed_on_the_region_in_raw_output() {
    let layout = layout("MONOCHROME2", 1, 0, 8);
    let object = layout.image(&[200; PIXELS * FRAMES], vec![]);
    let options = RenderPipelineOptions {
        region: Some(super::Region::new(2, 1, 4, 3)),
        bounding_boxes: vec![boxed(-1, 0, 1, 2)],
        ..Default::default()
    };
    let raw = render_dicom_frame(&object, RenderOutputFormat::Raw, &options).unwrap();
    let mut expected = vec![200; 12];
    expected[3] = 0;
    expected[7] = 0;
    assert_eq!((raw.width, raw.height, raw.bytes), (4, 3, expected));
}

/// Raw output is not scaled, so a box that was placed on the scaled image would miss.
#[test]
fn raw_output_takes_no_box_for_a_scaled_image() {
    let layout = layout("MONOCHROME2", 1, 0, 8);
    let object = layout.image(&[200; PIXELS * FRAMES], vec![]);
    let scaled = RenderPipelineOptions {
        scale_max_size: Some(5),
        ..Default::default()
    };
    assert!(render_dicom_frame(&object, RenderOutputFormat::Raw, &scaled).is_ok());
    let boxes = RenderPipelineOptions {
        bounding_boxes: vec![boxed(0, 0, 1, 1)],
        ..scaled
    };
    assert!(render_dicom_frame(&object, RenderOutputFormat::Raw, &boxes).is_err());
    assert!(render_all_dicom_frames(&object, RenderOutputFormat::Raw, &boxes).is_err());
}

#[test]
fn raw_output_of_an_unknown_layout_is_refused() {
    let says = layout("YBR_FULL_422", 3, 0, 8);
    let options = RenderPipelineOptions {
        bounding_boxes: left_half(),
        ..Default::default()
    };
    for (layout, data) in [
        (&says, noise(PIXELS * 24 * FRAMES)),
        (
            &layout("YBR_PARTIAL_422", 3, 0, 8),
            noise(PIXELS * 24 * FRAMES),
        ),
    ] {
        let object = layout.image(&data, vec![]);
        assert!(render_dicom_frame(&object, RenderOutputFormat::Raw, &options).is_err());
        assert!(render_all_dicom_frames(&object, RenderOutputFormat::Raw, &options).is_err());
        let plain = RenderPipelineOptions::default();
        assert!(render_dicom_frame(&object, RenderOutputFormat::Raw, &plain).is_ok());
    }
}

fn holds(object: &mut DefaultDicomObject, mark: &[u8]) -> bool {
    let file = write_dicom_bytes(object).unwrap();
    file.windows(mark.len()).any(|bytes| bytes == mark)
}

#[test]
fn former_pixel_data_goes_at_any_depth() {
    let former = |mut inner: Vec<Element>| {
        inner.push(text(tags::PATIENT_ID, VR::LO, "FORMER"));
        inner.push(pixel_data());
        sequence(
            tags::ORIGINAL_ATTRIBUTES_SEQUENCE,
            vec![sequence(tags::MODIFIED_ATTRIBUTES_SEQUENCE, inner)],
        )
    };
    let object = image(vec![former(vec![former(vec![former(vec![])])])]);
    assert_eq!(count(&object, tags::PIXEL_DATA), 4);
    let redacted = redact(&object, &left_half());
    assert_eq!(count(&redacted, tags::PIXEL_DATA), 1);
    assert_eq!(count(&redacted, tags::PATIENT_ID), 3);
}

#[test]
fn former_pixel_data_goes_from_nonconforming_values() {
    let attribute =
        |tag| DataElement::new(tags::SELECTOR_ATTRIBUTE, VR::AT, PrimitiveValue::from(tag));
    let value = |data: &[u8]| {
        bytes(
            tags::NONCONFORMING_DATA_ELEMENT_VALUE,
            VR::OB,
            data.to_vec(),
        )
    };
    let items = |items: Vec<Vec<Element>>| {
        let items: Vec<_> = items
            .into_iter()
            .map(InMemDicomObject::from_element_iter)
            .collect();
        let nonconforming = DataElement::new(
            tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE,
            VR::SQ,
            DataSetSequence::from(items),
        );
        sequence(tags::ORIGINAL_ATTRIBUTES_SEQUENCE, vec![nonconforming])
    };
    let object = image(vec![items(vec![
        vec![attribute(tags::PIXEL_DATA), value(b"MARK")],
        vec![attribute(tags::ICON_IMAGE_SEQUENCE), value(b"MARK")],
        vec![attribute(tags::PATIENT_ID), value(b"KEPT")],
        vec![pixel_data()],
    ])]);
    let mut redacted = redact(&object, &left_half());
    assert!(!holds(&mut redacted, b"MARK"));
    assert!(holds(&mut redacted, b"KEPT"));
    assert_eq!(count(&redacted, tags::PIXEL_DATA), 1);
    // The values that go leave no item that names them without one.
    assert_eq!(count(&redacted, tags::SELECTOR_ATTRIBUTE), 1);
}

#[test]
fn trailing_padding_goes() {
    let padding = || bytes(tags::DATA_SET_TRAILING_PADDING, VR::OB, b"MARK".to_vec());
    let object = image(vec![padding()]);
    assert!(redact(&object, &left_half())
        .get(tags::DATA_SET_TRAILING_PADDING)
        .is_none());
    assert!(redact(&object, &[])
        .get(tags::DATA_SET_TRAILING_PADDING)
        .is_some());
}

/// An element in Implicit VR Little Endian, as a value of unknown VR has them inside.
fn implicit(tag: Tag, value: &[u8]) -> Vec<u8> {
    let mut out = header(tag, value.len() as u32);
    out.extend_from_slice(value);
    out
}

fn header(tag: Tag, length: u32) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&tag.0.to_le_bytes());
    out.extend_from_slice(&tag.1.to_le_bytes());
    out.extend_from_slice(&length.to_le_bytes());
    out
}

const ITEM: Tag = Tag(0xFFFE, 0xE000);
const ITEM_END: Tag = Tag(0xFFFE, 0xE00D);
const SEQUENCE_END: Tag = Tag(0xFFFE, 0xE0DD);
const UNDEFINED: u32 = u32::MAX;

fn unknown_icon() -> Vec<u8> {
    let pixels = implicit(tags::PIXEL_DATA, b"MARK");
    implicit(tags::ICON_IMAGE_SEQUENCE, &implicit(ITEM, &pixels))
}

#[test]
fn an_icon_in_a_sequence_of_unknown_vr_is_removed() {
    let name = implicit(tags::SERIES_DESCRIPTION, b"caf\xE9");
    let blob = implicit(Tag(0x0029, 0x1020), b"\xFE\xFF\x00\xE0\x99\x99\x99\x99");
    let plain = implicit(ITEM, &[&name[..], &blob].concat());
    let with_icon = implicit(ITEM, &[&name[..], &unknown_icon(), &blob].concat());
    // Two levels down, and the length of each level has to be put right.
    let deep = |inner: &[u8]| {
        let middle = implicit(ITEM, &implicit(tags::REFERENCED_SERIES_SEQUENCE, inner));
        implicit(ITEM, &implicit(Tag(0x0029, 0x1030), &middle))
    };
    // The same with lengths that are not given, and compressed pixel data that is not an icon.
    let open = |icon: &[u8]| {
        let fragments = [
            header(tags::PIXEL_DATA, UNDEFINED),
            implicit(ITEM, &[]),
            implicit(ITEM, b"DATA"),
            header(SEQUENCE_END, 0),
        ]
        .concat();
        [
            header(ITEM, UNDEFINED),
            header(tags::REFERENCED_SERIES_SEQUENCE, UNDEFINED),
            header(ITEM, UNDEFINED),
            icon.to_vec(),
            header(ITEM_END, 0),
            header(SEQUENCE_END, 0),
            fragments,
            header(ITEM_END, 0),
        ]
        .concat()
    };
    let open_icon = [
        header(tags::ICON_IMAGE_SEQUENCE, UNDEFINED),
        header(ITEM, UNDEFINED),
        implicit(tags::PIXEL_DATA, b"MARK"),
        header(ITEM_END, 0),
        header(SEQUENCE_END, 0),
    ]
    .concat();
    for (value, cleaned) in [
        (with_icon.clone(), plain.clone()),
        (deep(&with_icon), deep(&plain)),
        (open(&open_icon), open(&[])),
        (open(&unknown_icon()), open(&[])),
        (plain.clone(), plain),
        (blob.clone(), blob),
    ] {
        for tag in [Tag(0x0029, 0x1010), tags::REFERENCED_STUDY_SEQUENCE] {
            let unknown = || bytes(tag, VR::UN, value.clone());
            // At the top level, and in an item that is read as a sequence.
            for (nested, extra) in [
                (false, unknown()),
                (
                    true,
                    sequence(tags::REFERENCED_IMAGE_SEQUENCE, vec![unknown()]),
                ),
            ] {
                let mut redacted = redact(&image(vec![extra.clone()]), &left_half());
                let holder = match nested {
                    true => {
                        let outer = redacted.element(tags::REFERENCED_IMAGE_SEQUENCE).unwrap();
                        outer.items().unwrap()[0].element(tag).unwrap().clone()
                    }
                    false => redacted.element(tag).unwrap().clone(),
                };
                assert_eq!(holder.vr(), VR::UN);
                assert_eq!(holder.to_bytes().unwrap(), cleaned, "{tag} nested {nested}");
                assert!(!holds(&mut redacted, b"MARK"));
                let untouched = redact(&image(vec![extra]), &[]);
                assert_eq!(count(&untouched, tag), 1);
            }
        }
    }
}

#[test]
fn an_unreadable_value_with_an_icon_goes_as_a_whole() {
    let tag = Tag(0x0029, 0x1010);
    let cut = implicit(ITEM, &unknown_icon());
    let cut = &cut[..cut.len() - 2];
    let mut redacted = redact(&image(vec![bytes(tag, VR::UN, cut.to_vec())]), &left_half());
    assert!(redacted.get(tag).is_none());
    assert!(!holds(&mut redacted, b"MARK"));
    // Deep inside only the innermost unreadable value goes.
    let id = implicit(tags::PATIENT_ID, b"KEPT");
    let inner = implicit(Tag(0x0029, 0x1020), cut);
    let value = implicit(ITEM, &[&id[..], &inner].concat());
    let redacted = redact(&image(vec![bytes(tag, VR::UN, value)]), &left_half());
    let kept = redacted
        .element(tag)
        .unwrap()
        .to_bytes()
        .unwrap()
        .into_owned();
    assert_eq!(kept, implicit(ITEM, &id));
    // Items within items without end must not use up the stack.
    let mut deep = unknown_icon();
    for _ in 0..20_000 {
        deep = implicit(Tag(0x0029, 0x1020), &implicit(ITEM, &deep));
    }
    let mut redacted = redact(
        &image(vec![bytes(tag, VR::UN, implicit(ITEM, &deep))]),
        &left_half(),
    );
    assert!(!holds(&mut redacted, b"MARK"));
}

#[test]
fn former_pixel_data_goes_from_a_value_of_unknown_vr() {
    let id = implicit(tags::PATIENT_ID, b"KEPT");
    let value = |former: &[u8]| {
        let modified = implicit(ITEM, &[&id[..], former].concat());
        implicit(
            ITEM,
            &implicit(tags::MODIFIED_ATTRIBUTES_SEQUENCE, &modified),
        )
    };
    let former = [
        implicit(tags::FLOAT_PIXEL_DATA, b"MARK"),
        implicit(tags::PIXEL_DATA, b"MARK"),
    ]
    .concat();
    let tag = tags::ORIGINAL_ATTRIBUTES_SEQUENCE;
    let redacted = redact(
        &image(vec![bytes(tag, VR::UN, value(&former))]),
        &left_half(),
    );
    let kept = redacted
        .element(tag)
        .unwrap()
        .to_bytes()
        .unwrap()
        .into_owned();
    assert_eq!(kept, value(&[]));
}

#[test]
fn an_icon_goes_from_a_nonconforming_sequence() {
    let icon = implicit(ITEM, &unknown_icon());
    let object = image(vec![sequence(
        tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE,
        vec![bytes(tags::NONCONFORMING_DATA_ELEMENT_VALUE, VR::OB, icon)],
    )]);
    assert!(!holds(&mut redact(&object, &left_half()), b"MARK"));
}

/// An overlay of 5 rows and 7 columns whose first bit lies on the given row and column.
fn overlay(group: u16, origin: [i16; 2], frames: usize, data: Vec<u8>) -> Vec<Element> {
    let number = |element, value: u16| {
        DataElement::new(Tag(group, element), VR::US, PrimitiveValue::from(value))
    };
    let origin = PrimitiveValue::I16(origin.to_vec().into());
    vec![
        number(0x0010, 5),
        number(0x0011, 7),
        text(Tag(group, 0x0015), VR::IS, &frames.to_string()),
        text(Tag(group, 0x0040), VR::CS, "G"),
        DataElement::new(Tag(group, 0x0050), VR::SS, origin),
        number(0x0100, 1),
        number(0x0102, 0),
        bytes(Tag(group, 0x3000), VR::OW, data),
    ]
}

#[test]
fn an_overlay_loses_what_lies_in_the_box() {
    let layout = layout("MONOCHROME2", 1, 0, 8);
    let data = noise(layout.frame_bits() * FRAMES);
    // 5 x 7 is not a whole number of bytes, so the second frame begins inside one.
    let bits = noise(16 * 5);
    for (group, origin) in [(0x6000, [2, 3]), (0x6002, [-1, 8]), (0x601E, [1, 1])] {
        for frames in [1, 2usize] {
            let length = (35 * frames).div_ceil(16) * 2;
            let extra = overlay(group, origin, frames, bits[..length].to_vec());
            let redacted = redact(&layout.image(&data, extra), &[boxed(3, 1, 4, 3)]);
            let element = redacted.element(Tag(group, 0x3000)).unwrap();
            let after = element.to_bytes().unwrap();
            assert_eq!(after.len(), length);
            for index in 0..length * 8 {
                let pixel = index % 35;
                let row = pixel as i32 / 7 + i32::from(origin[0]) - 1;
                let column = pixel as i32 % 7 + i32::from(origin[1]) - 1;
                let covered =
                    index < 35 * frames && (1..4).contains(&row) && (3..7).contains(&column);
                // Two frames of this size can also be read with the second one in its own bytes.
                if frames == 1 || covered {
                    let wanted = bit(&bits, index) && !covered;
                    assert_eq!(bit(&after, index), wanted, "{group:04X} {frames}: {index}");
                }
            }
        }
    }
}

/// Where the bits are is not known, so they stay, and the command says so.
#[test]
fn an_overlay_without_its_geometry_stays() {
    for missing in [0x0010, 0x0011] {
        let mut extra = overlay(0x6000, [1, 1], 1, vec![0xFF; 6]);
        extra.retain(|element| element.tag().1 != missing);
        let redacted = redact(&image(extra), &left_half());
        let element = redacted.element(Tag(0x6000, 0x3000)).unwrap();
        assert_eq!(element.to_bytes().unwrap(), [0xFF; 6].as_slice());
    }
}

/// The bits of an embedded overlay are in the pixels, above those of the image.
#[test]
fn an_overlay_in_the_pixel_data_is_painted_with_it() {
    let layout = layout("MONOCHROME2", 1, 0, 16);
    let number = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
    let mut extra = overlay(0x6000, [1, 1], 1, Vec::new());
    extra.retain(|element| !matches!(element.tag().1, 0x0100 | 0x0102 | 0x3000));
    extra.push(number(Tag(0x6000, 0x0100), 16));
    extra.push(number(Tag(0x6000, 0x0102), 15));
    extra.push(number(tags::BITS_STORED, 12));
    extra.push(number(tags::HIGH_BIT, 11));
    let object = layout.image(&[0xFF; PIXELS * 2 * FRAMES], extra);
    let painted = pixels(&redact(&object, &[boxed(0, 0, 10, 6)]));
    assert!(painted.iter().all(|byte| *byte == 0));
}

/// Some software starts every frame in a new byte, which shows in the length.
#[test]
fn an_overlay_with_gaps_between_its_frames_loses_the_right_bits() {
    // 5 bytes for 35 bits, in each of 4 frames: 20 bytes instead of 18.
    let extra = overlay(0x6000, [1, 1], 4, vec![0xFF; 20]);
    let layout = layout("MONOCHROME2", 1, 0, 8);
    let data = noise(layout.frame_bits() * FRAMES);
    let redacted = redact(&layout.image(&data, extra), &[boxed(0, 0, 7, 5)]);
    let element = redacted.element(Tag(0x6000, 0x3000)).unwrap();
    // Other bits may be gone as well, as the frames could also be without gaps.
    let covered = [0xFF, 0xFF, 0xFF, 0xFF, 0x07].repeat(4);
    let after = element.to_bytes().unwrap();
    assert!(after
        .iter()
        .zip(covered)
        .all(|(byte, mask)| byte & mask == 0));
}

#[test]
fn the_refusal_of_compressed_pixel_data_elsewhere_says_what_to_do() {
    let compressed = || {
        let fragments = PixelFragmentSequence::new(Vec::new(), vec![vec![0u8; 4]]);
        DataElement::new(tags::PIXEL_DATA, VR::OB, fragments)
    };
    for (tag, name, argument) in [
        (PRIVATE_SEQUENCE, "(0029,1010)", "00291010"),
        (
            tags::REFERENCED_IMAGE_SEQUENCE,
            "ReferencedImageSequence",
            "00081140",
        ),
    ] {
        let plain = image(vec![]);
        let mut object = super::transcode_dcmnorm_object(&plain, DEFLATED_FRAMES).unwrap();
        let inner = sequence(tags::REFERENCED_SERIES_SEQUENCE, vec![compressed()]);
        object.put(sequence(tag, vec![inner]));
        let error = redact_dicom_pixels_to_transfer_syntax(&object, EXPLICIT, &left_half(), [0; 3])
            .map(|_| ())
            .unwrap_err()
            .to_string();
        let advice = format!("--remove {argument}");
        for part in [name, &advice] {
            assert!(error.contains(part), "{error}");
        }
        object.remove_element(tag);
        redact(&object, &left_half());
    }
}

#[test]
fn a_box_covers_the_same_pixels_of_one_bit() {
    let layout = layout("MONOCHROME2", 1, 0, 1);
    // Sixty pixels: the second frame begins in the middle of a byte.
    assert_painted(&layout, boxed(0, 2, 10, 3), |_, y| (2..5).contains(&y));
    assert_painted(&layout, boxed(3, 1, 4, 3), |x, y| {
        (3..7).contains(&x) && (1..4).contains(&y)
    });
}

#[test]
fn a_one_bit_image_shows_the_lowest_bit_first() {
    let layout = layout("MONOCHROME2", 1, 0, 1);
    let data = noise(layout.frame_bits() * FRAMES);
    let object = layout.image(&data, vec![]);
    let mut sources = vec![object.clone()];
    for syntax in [DEFLATED_FRAMES, ENCAPSULATED_UNCOMPRESSED] {
        let mut encoded = super::transcode_dcmnorm_object(&object, syntax).unwrap();
        let encoded = read_dicom_bytes(write_dicom_bytes(&mut encoded).unwrap()).unwrap();
        let back = super::transcode_dcmnorm_object(&encoded, EXPLICIT).unwrap();
        for index in 0..PIXELS * FRAMES {
            assert_eq!(bit(&pixels(&back), index), bit(&data, index), "{syntax}");
        }
        sources.push(encoded);
    }
    for source in &sources {
        for frame in 0..FRAMES {
            let options = RenderPipelineOptions {
                frame_index: frame,
                ..Default::default()
            };
            let wanted: Vec<bool> = (0..PIXELS)
                .map(|pixel| bit(&data, frame * PIXELS + pixel))
                .collect();
            let seen = render_dicom_frame_pixels(source, &options).unwrap();
            let seen: Vec<bool> = seen.bytes.iter().map(|value| *value == 255).collect();
            assert_eq!(seen, wanted);
            // A frame on its own begins with the first bit.
            let raw = render_dicom_frame(source, RenderOutputFormat::Raw, &options).unwrap();
            assert_eq!(raw.bytes.len(), PIXELS.div_ceil(8));
            let raw: Vec<bool> = (0..PIXELS).map(|pixel| bit(&raw.bytes, pixel)).collect();
            assert_eq!(raw, wanted);
        }
    }
}

/// Also the frames of an overlay follow each other without a gap.
#[test]
fn every_frame_of_an_overlay_is_drawn() {
    let layout = layout("MONOCHROME2", 1, 0, 8);
    // Bit 35 + 8 is the second row and column of the second frame.
    let mut data = vec![0u8; 10];
    data[43 / 8] |= 1 << (43 % 8);
    let object = layout.image(&[0; PIXELS * FRAMES], overlay(0x6000, [1, 1], 2, data));
    for (frame, wanted) in [(0, None), (1, Some(COLUMNS + 1))] {
        let options = RenderPipelineOptions {
            frame_index: frame,
            overlay_color: [255; 3],
            ..Default::default()
        };
        let seen = render_dicom_frame_pixels(&object, &options).unwrap();
        let drawn = seen.bytes.iter().position(|value| *value == 255);
        assert_eq!(drawn, wanted);
    }
}

fn in_unknown(tag: Tag, value: Vec<u8>) -> Option<Vec<u8>> {
    let redacted = redact(&image(vec![bytes(tag, VR::UN, value)]), &left_half());
    let element = redacted.get(tag)?;
    Some(element.to_bytes().unwrap().into_owned())
}

/// Pixels and tables may have the bytes of the tag of an icon image too.
#[test]
fn a_value_without_a_sequence_keeps_the_bytes_of_the_tag() {
    let private = Tag(0x0029, 0x1010);
    let mut values = [0x88, 0, 0, 2].repeat(8);
    assert_eq!(in_unknown(private, values.clone()), Some(values.clone()));
    values.extend(unknown_icon());
    for tag in [
        tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DATA,
        tags::IMAGE_COMMENTS,
        Tag(0x5400, 0x1010),
    ] {
        assert_eq!(in_unknown(tag, values.clone()), Some(values.clone()));
        let inside = implicit(ITEM, &implicit(tag, &values));
        assert_eq!(in_unknown(private, inside.clone()), Some(inside));
    }
    // A private one may be a format of its own that holds an icon.
    assert_eq!(in_unknown(private, values.clone()), None);
    let inside = implicit(ITEM, &implicit(Tag(0x0029, 0x1020), &values));
    assert_eq!(in_unknown(private, inside), Some(implicit(ITEM, &[])));
}

#[test]
fn an_icon_in_other_encodings_goes_with_its_value() {
    let private = Tag(0x0029, 0x1010);
    let big = b"\xFF\xFE\xE0\x00\0\0\0\x14\0\x88\x02\0\0\0\0\x0C\xFF\xFE\xE0\0\0\0\0\x04MARK";
    assert_eq!(in_unknown(private, big.to_vec()), None);
    let big = b"\xFF\xFE\xE0\x00\0\0\0\x18\0\x88\x02\0SQ\0\0\0\0\0\x0C\xFF\xFE\xE0\0\0\0\0\x04MARK";
    assert_eq!(in_unknown(private, big.to_vec()), None);
    let explicit =
        b"\xFE\xFF\0\xE0\x18\0\0\0\x88\0\0\x02SQ\0\0\x0C\0\0\0\xFE\xFF\0\xE0\x04\0\0\0MARK";
    assert_eq!(in_unknown(private, explicit.to_vec()), None);
    // Former pixel data where only a whole value can go.
    let former = b"\xFF\xFE\xE0\x00\0\0\0\x0C\x7F\xE0\0\x10\0\0\0\x04MARK";
    let tag = tags::MODIFIED_ATTRIBUTES_SEQUENCE;
    assert_eq!(in_unknown(tag, former.to_vec()), None);
    assert!(in_unknown(tags::REFERENCED_STUDY_SEQUENCE, former.to_vec()).is_some());
}

#[test]
fn former_pixel_data_goes_from_nonconforming_values_of_unknown_vr() {
    let value = |tag: Tag, value: &[u8]| {
        let name = [tag.0.to_le_bytes(), tag.1.to_le_bytes()].concat();
        let name = implicit(tags::SELECTOR_ATTRIBUTE, &name);
        let value = implicit(tags::NONCONFORMING_DATA_ELEMENT_VALUE, value);
        implicit(ITEM, &[name, value].concat())
    };
    let sequence = |items: &[u8]| {
        implicit(
            ITEM,
            &implicit(tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE, items),
        )
    };
    let kept = value(tags::PATIENT_ID, b"KEPT");
    let all = [value(tags::PIXEL_DATA, b"MARK"), kept.clone()].concat();
    let found = in_unknown(tags::ORIGINAL_ATTRIBUTES_SEQUENCE, sequence(&all));
    assert_eq!(found, Some(sequence(&kept)));
}

/// An element in Explicit VR, in Little or Big Endian, with the undefined length if it is `open`.
fn explicit(big: bool, open: bool, tag: Tag, vr: &str, value: &[u8]) -> Vec<u8> {
    let number = |number: u16| match big {
        true => number.to_be_bytes(),
        false => number.to_le_bytes(),
    };
    let long = |number: u32| match big {
        true => number.to_be_bytes(),
        false => number.to_le_bytes(),
    };
    let name = |tag: Tag| [number(tag.0), number(tag.1)].concat();
    let length = long(if open { UNDEFINED } else { value.len() as u32 });
    let mut out = name(tag);
    if !vr.is_empty() {
        out.extend_from_slice(vr.as_bytes());
        out.extend([0, 0]);
    }
    out.extend(length);
    out.extend_from_slice(value);
    if open {
        out.extend(name(if vr.is_empty() {
            ITEM_END
        } else {
            SEQUENCE_END
        }));
        out.extend([0; 4]);
    }
    out
}

/// Nothing is read from such a value but what it seems to hold.
#[test]
fn former_pixel_data_in_explicit_vr_goes_with_the_unknown_value_around_it() {
    let holders = [
        PRIVATE_SEQUENCE,
        tags::REFERENCED_STUDY_SEQUENCE,
        Tag(0x0008, 0xEEEE),
    ];
    for (big, open) in [(false, false), (false, true), (true, false), (true, true)] {
        let element = |tag, vr, value: &[u8]| explicit(big, open, tag, vr, value);
        let data = |tag| explicit(big, false, tag, "OB", b"MARK");
        let sequence = |tag, item: &[u8]| element(tag, "SQ", &element(ITEM, "", item));
        for tag in holders {
            for pixels in [tags::PIXEL_DATA, tags::FLOAT_PIXEL_DATA] {
                let modified = sequence(tags::MODIFIED_ATTRIBUTES_SEQUENCE, &data(pixels));
                let original = sequence(tags::ORIGINAL_ATTRIBUTES_SEQUENCE, &modified);
                let nonconforming = sequence(
                    tags::NONCONFORMING_MODIFIED_ATTRIBUTES_SEQUENCE,
                    &explicit(
                        big,
                        false,
                        tags::SELECTOR_ATTRIBUTE,
                        "AT",
                        &explicit(big, false, pixels, "", b"MARK")[..4],
                    ),
                );
                for former in [modified, original, nonconforming] {
                    let value = element(ITEM, "", &former);
                    assert_eq!(in_unknown(tag, value.clone()), None, "{big} {open} {tag}");
                    let inside = implicit(ITEM, &implicit(tag, &value));
                    let cleaned = in_unknown(PRIVATE_SEQUENCE, inside);
                    assert_eq!(cleaned, Some(implicit(ITEM, &[])), "{big} {open} {tag}");
                }
            }
            // Another image with former values that are no pixels: both stay.
            let nested = sequence(tags::REFERENCED_STUDY_SEQUENCE, &[]);
            let modified = sequence(tags::MODIFIED_ATTRIBUTES_SEQUENCE, &nested);
            let original = sequence(tags::ORIGINAL_ATTRIBUTES_SEQUENCE, &modified);
            let item = [original, data(tags::PIXEL_DATA)].concat();
            let value = element(ITEM, "", &item);
            assert_eq!(
                in_unknown(tag, value.clone()),
                Some(value),
                "{big} {open} {tag}"
            );
        }
    }
}

/// 80 bits hold two frames of 35 one after the other, and also with each in bytes of its own.
#[test]
fn an_overlay_that_can_be_read_in_two_ways_is_cleared_in_both() {
    let layout = layout("MONOCHROME2", 1, 0, 8);
    let data = noise(layout.frame_bits() * FRAMES);
    let extra = overlay(0x6000, [1, 1], 2, vec![0xFF; 10]);
    let redacted = redact(&layout.image(&data, extra), &[boxed(0, 0, 7, 1)]);
    let element = redacted.element(Tag(0x6000, 0x3000)).unwrap();
    let after = element.to_bytes().unwrap();
    for index in 0..80 {
        let covered = index < 7 || (35..42).contains(&index) || (40..47).contains(&index);
        assert_eq!(bit(&after, index), !covered, "{index}");
    }
}
