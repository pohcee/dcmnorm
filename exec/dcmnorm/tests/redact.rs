//! What a file redacted by the command still holds of the pixels that were covered.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use dcmnorm::dicom_io::{read_dicom_file, write_dataset_as_dicom_file};
use dcmnorm_core::header::Header;
use dcmnorm_core::value::{DataSetSequence, PixelFragmentSequence};
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::InMemDicomObject;

const IMPLICIT: &str = "1.2.840.10008.1.2";
const EXPLICIT: &str = "1.2.840.10008.1.2.1";
const DEFLATED: &str = "1.2.840.10008.1.2.1.99";
const JPEG_LS: &str = "1.2.840.10008.1.2.4.80";
const J2K: &str = "1.2.840.10008.1.2.4.90";

const PRIVATE_SEQUENCE: Tag = Tag(0x0029, 0x1010);

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("dcmnorm-redact-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn dcmnorm(args: &[&str], files: &[&Path]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_dcmnorm"))
        .args(args)
        .args(files)
        .output()
        .unwrap()
}

fn assert_success(output: &Output, what: &str) {
    let said = format!("{output:?}");
    assert!(output.status.success(), "{what}: {said}");
}

fn text(tag: Tag, vr: VR, value: &str) -> DataElement<InMemDicomObject> {
    DataElement::new(tag, vr, PrimitiveValue::from(value))
}

/// An 8-bit image of the given size without its pixels.
fn image(rows: u16, columns: u16) -> InMemDicomObject {
    let number = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
    InMemDicomObject::from_element_iter([
        number(tags::SAMPLES_PER_PIXEL, 1),
        text(tags::PHOTOMETRIC_INTERPRETATION, VR::CS, "MONOCHROME2"),
        number(tags::ROWS, rows),
        number(tags::COLUMNS, columns),
        number(tags::BITS_ALLOCATED, 8),
        number(tags::BITS_STORED, 8),
        number(tags::HIGH_BIT, 7),
        number(tags::PIXEL_REPRESENTATION, 0),
    ])
}

fn pixels(values: Vec<u8>) -> DataElement<InMemDicomObject> {
    DataElement::new(tags::PIXEL_DATA, VR::OB, PrimitiveValue::from(values))
}

fn sequence(tag: Tag, item: InMemDicomObject) -> DataElement<InMemDicomObject> {
    DataElement::new(tag, VR::SQ, DataSetSequence::from(vec![item]))
}

/// The 16 by 16 pixels of the image: bright on the left, where the box goes.
fn source_pixels() -> Vec<u8> {
    (0..256)
        .map(|at| if at % 16 < 8 { 200 } else { 40 })
        .collect()
}

/// A 4 by 4 thumbnail of [`source_pixels`].
fn icon(pixel_data: DataElement<InMemDicomObject>) -> DataElement<InMemDicomObject> {
    let mut item = image(4, 4);
    item.put(pixel_data);
    sequence(tags::ICON_IMAGE_SEQUENCE, item)
}

fn native_icon() -> DataElement<InMemDicomObject> {
    icon(pixels([200, 200, 40, 40].repeat(4)))
}

/// An image with its icon, and with icons in the items of a standard and a private sequence.
fn image_with_icons() -> InMemDicomObject {
    let mut object = image(16, 16);
    object.put(text(
        tags::SOP_CLASS_UID,
        VR::UI,
        "1.2.840.10008.5.1.4.1.1.7",
    ));
    object.put(text(tags::SOP_INSTANCE_UID, VR::UI, "2.25.1"));
    object.put(text(tags::PATIENT_ID, VR::LO, "SYNTHETIC"));
    object.put(native_icon());
    let mut series = InMemDicomObject::from_element_iter([native_icon()]);
    series.put(text(tags::SERIES_INSTANCE_UID, VR::UI, "2.25.2"));
    object.put(sequence(
        tags::REFERENCED_STUDY_SEQUENCE,
        InMemDicomObject::from_element_iter([sequence(tags::REFERENCED_SERIES_SEQUENCE, series)]),
    ));
    object.put(text(Tag(0x0029, 0x0010), VR::LO, "DCMNORM TEST"));
    object.put(sequence(
        PRIVATE_SEQUENCE,
        InMemDicomObject::from_element_iter([native_icon()]),
    ));
    object.put(pixels(source_pixels()));
    object
}

fn icons_in(object: &InMemDicomObject) -> usize {
    object
        .iter()
        .map(|element| {
            let nested = element.value().items().unwrap_or(&[]);
            usize::from(element.tag() == tags::ICON_IMAGE_SEQUENCE)
                + nested.iter().map(icons_in).sum::<usize>()
        })
        .sum()
}

#[test]
fn a_redacted_file_keeps_no_icon_image() {
    let dir = Dir::new("icons");
    let source = dir.path("source.dcm");
    write_dataset_as_dicom_file(image_with_icons(), &source, EXPLICIT).unwrap();
    assert_eq!(icons_in(&read_dicom_file(&source).unwrap()), 3);

    let redact = ["--redact-box", "0,0,8,16"];
    let mut redacted = Vec::new();
    for syntax in [IMPLICIT, EXPLICIT, DEFLATED, J2K, JPEG_LS] {
        let output = dir.path(&format!("{syntax}.dcm"));
        let args = [&redact[..], &["--transfer-syntax", syntax]].concat();
        assert_success(&dcmnorm(&args, &[&source, &output]), syntax);
        redacted.push(output);
    }
    let same_syntax = dir.path("same-syntax.dcm");
    assert_success(&dcmnorm(&redact, &[&source, &same_syntax]), "same syntax");
    redacted.push(same_syntax);
    let in_place = dir.path("in-place.dcm");
    std::fs::copy(&source, &in_place).unwrap();
    let args = [&redact[..], &["--overwrite"]].concat();
    assert_success(&dcmnorm(&args, &[&in_place]), "in place");
    redacted.push(in_place);

    for path in &redacted {
        let name = path.display();
        let object = read_dicom_file(path).unwrap();
        assert_eq!(icons_in(&object), 0, "{name}");
        // What held an icon is still there otherwise.
        let study = object.element(tags::REFERENCED_STUDY_SEQUENCE).unwrap();
        let series = study.items().unwrap()[0]
            .element(tags::REFERENCED_SERIES_SEQUENCE)
            .unwrap();
        assert!(
            series.items().unwrap()[0]
                .get(tags::SERIES_INSTANCE_UID)
                .is_some(),
            "{name}"
        );
        assert!(object.get(PRIVATE_SEQUENCE).is_some(), "{name}");
    }
}

/// An icon can only be compressed as the image is, so redacting such a file used to fail: the
/// image is decoded for it, and the icon was not.
#[test]
fn a_compressed_icon_image_does_not_stand_in_the_way() {
    let dir = Dir::new("compressed");
    let (plain, source) = (dir.path("plain.dcm"), dir.path("source.dcm"));
    let mut object = image_with_icons();
    for tag in [
        tags::ICON_IMAGE_SEQUENCE,
        tags::REFERENCED_STUDY_SEQUENCE,
        PRIVATE_SEQUENCE,
    ] {
        object.remove_element(tag);
    }
    write_dataset_as_dicom_file(object, &plain, EXPLICIT).unwrap();
    assert_success(
        &dcmnorm(&["--transfer-syntax", JPEG_LS], &[&plain, &source]),
        "compressing",
    );
    let mut compressed = read_dicom_file(&source).unwrap();
    compressed.put(icon(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(Vec::new(), vec![vec![0u8; 66]]),
    )));
    dcmnorm::dicom_io::write_dicom_file(&mut compressed, &source).unwrap();

    let output = dir.path("redacted.dcm");
    assert_success(
        &dcmnorm(&["--redact-box", "0,0,8,16"], &[&source, &output]),
        "redacting",
    );
    assert_eq!(icons_in(&read_dicom_file(&output).unwrap()), 0);
}

#[test]
fn a_file_that_is_not_redacted_keeps_its_icon_images() {
    let dir = Dir::new("kept");
    let source = dir.path("source.dcm");
    write_dataset_as_dicom_file(image_with_icons(), &source, EXPLICIT).unwrap();
    for (name, args) in [
        ("converted", ["--transfer-syntax", JPEG_LS]),
        ("edited", ["--set", "PatientID=OTHER"]),
    ] {
        let output = dir.path(name);
        assert_success(
            &dcmnorm(
                &[&args[..], &["--output-type", "dicom"]].concat(),
                &[&source, &output],
            ),
            name,
        );
        assert_eq!(icons_in(&read_dicom_file(&output).unwrap()), 3, "{name}");
    }
}

/// What may hold covered pixels but can't be read is not passed on in silence.
#[test]
fn the_command_says_what_it_could_not_clean() {
    let dir = Dir::new("warnings");
    let (source, output) = (dir.path("source.dcm"), dir.path("output.dcm"));
    let overlay = Tag(0x6000, 0x3000);
    let mut object = image(16, 16);
    object.put(text(
        tags::SOP_CLASS_UID,
        VR::UI,
        "1.2.840.10008.5.1.4.1.1.7",
    ));
    object.put(text(tags::SOP_INSTANCE_UID, VR::UI, "2.25.1"));
    object.put(pixels(source_pixels()));
    // The beginning of an icon image, and then nothing that makes sense.
    let mut damaged = vec![1u8, 2, 0x88, 0, 0, 2, 9, 9, 9, 9];
    damaged.extend([0xFE, 0xFF, 0, 0xE0, 9, 9]);
    for element in 0x20..0x40 {
        object.put(DataElement::new(
            Tag(0x0029, 0x1000 + element),
            VR::UN,
            PrimitiveValue::from(damaged.clone()),
        ));
    }
    object.put(DataElement::new(
        overlay,
        VR::OB,
        PrimitiveValue::from(vec![0xFFu8; 32]),
    ));
    write_dataset_as_dicom_file(object, &source, EXPLICIT).unwrap();

    let said = dcmnorm(&["--redact-box", "0,0,8,16"], &[&source, &output]);
    assert_success(&said, "redacting");
    let redacted = read_dicom_file(&output).unwrap();
    for element in 0x20..0x40 {
        assert!(redacted.get(Tag(0x0029, 0x1000 + element)).is_none());
    }
    assert!(redacted.get(overlay).is_some());
    let said = String::from_utf8(said.stderr).unwrap();
    for what in ["(0029,1020)", "the overlay in group 6000"] {
        let warned = |line: &str| line.starts_with("warning: ") && line.contains(what);
        assert!(said.lines().any(warned), "{what}: {said}");
    }
    // A damaged file may have any number of them, so only the first few are named.
    assert!(said.contains("27 more elements"), "{said}");
    assert!(said.lines().count() < 10, "{said}");
}

#[test]
fn a_box_that_covers_nothing_gives_a_warning() {
    let dir = Dir::new("beside");
    let source = dir.path("source.dcm");
    write_dataset_as_dicom_file(image_with_icons(), &source, EXPLICIT).unwrap();
    for output in ["output.dcm", "output.png", "output.raw", "output.mp4"] {
        for (bounds, covers) in [
            ("16,0,5,5", false),
            ("0,0,0,5", false),
            ("0,0,5,0%", false),
            ("15,15,5,5", true),
            ("-1,-1,1,1", true),
        ] {
            let args = ["--redact-box", "1,1,2,2", &format!("--redact-box={bounds}")];
            let said = dcmnorm(&args, &[&source, &dir.path(output)]);
            assert_success(&said, bounds);
            let said = String::from_utf8(said.stderr).unwrap();
            let warnings = said.matches("covers no pixel").count();
            assert_eq!(warnings, usize::from(!covers), "{bounds} {output}: {said}");
        }
    }
}
