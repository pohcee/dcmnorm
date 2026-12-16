//! Every output that takes `--redact-box`, for every layout of pixels: nothing of what the boxes
//! cover may come out.
//!
//! Two files differ in covered pixels only, and in what else holds these pixels. If their outputs
//! are the same byte for byte, the outputs can't tell anything about them. That also holds for
//! lossy output, where no pixel can be looked for.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use dcmnorm::dicom_io::{read_dicom_file, write_dataset_as_dicom_file, write_dicom_file};
use dcmnorm_core::value::DataSetSequence;
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};

const EXPLICIT: &str = "1.2.840.10008.1.2.1";

// With this size a frame of one-bit pixels ends inside a byte.
const COLUMNS: usize = 36;
const ROWS: usize = 21;
const FRAMES: usize = 2;
const PIXELS: usize = COLUMNS * ROWS;

/// One box begins at an odd column, the other one counts from the right and bottom edge.
const BOXES: [&str; 4] = ["--redact-box", "5,3,13,9", "--redact-box", "-7,-6,4,25%"];

/// A part of the image to crop to before the boxes are placed.
const REGION: [usize; 4] = [2, 1, 30, 17];

/// Transfer syntaxes to write that give back the same pixels.
const LOSSLESS: [&str; 10] = [
    "1.2.840.10008.1.2",
    EXPLICIT,
    "1.2.840.10008.1.2.1.98",
    "1.2.840.10008.1.2.1.99",
    "1.2.840.10008.1.2.2",
    "1.2.840.10008.1.2.4.80",
    "1.2.840.10008.1.2.4.90",
    "1.2.840.10008.1.2.4.110",
    "1.2.840.10008.1.2.4.201",
    "1.2.840.10008.1.2.8.1",
];
const LOSSY: [&str; 8] = [
    "1.2.840.10008.1.2.4.50",
    "1.2.840.10008.1.2.4.81",
    "1.2.840.10008.1.2.4.91",
    "1.2.840.10008.1.2.4.100",
    "1.2.840.10008.1.2.4.101",
    "1.2.840.10008.1.2.4.102",
    "1.2.840.10008.1.2.4.104",
    "1.2.840.10008.1.2.4.203",
];

struct Layout {
    name: &'static str,
    photometric: &'static str,
    bits: usize,
    samples: usize,
    planar: bool,
    /// Two pixels share their color samples.
    pairs: bool,
}

const LAYOUTS: [Layout; 10] = [
    layout("one bit", "MONOCHROME2", 1, 1),
    layout("8 bits", "MONOCHROME2", 8, 1),
    layout("8 bits with a window", "MONOCHROME2", 8, 1),
    layout("16 bits", "MONOCHROME1", 16, 1),
    layout("palette", "PALETTE COLOR", 8, 1),
    layout("RGB", "RGB", 8, 3),
    Layout {
        planar: true,
        ..layout("RGB planes", "RGB", 8, 3)
    },
    layout("YBR", "YBR_FULL", 8, 3),
    Layout {
        planar: true,
        ..layout("YBR planes", "YBR_FULL", 8, 3)
    },
    Layout {
        pairs: true,
        ..layout("YBR pairs", "YBR_FULL_422", 8, 3)
    },
];

const fn layout(
    name: &'static str,
    photometric: &'static str,
    bits: usize,
    samples: usize,
) -> Layout {
    Layout {
        name,
        photometric,
        bits,
        samples,
        planar: false,
        pairs: false,
    }
}

impl Layout {
    /// The bits of the pixel data that belong to a pixel of a frame.
    fn bits_of(&self, frame: usize, column: usize, row: usize) -> Vec<usize> {
        let at = row * COLUMNS + column;
        let samples: Vec<usize> = if self.pairs {
            // Y Y Cb Cr for every two pixels.
            let pair = at / 2 * 4;
            vec![pair + at % 2, pair + 2, pair + 3]
        } else if self.planar {
            (0..self.samples).map(|plane| plane * PIXELS + at).collect()
        } else {
            (0..self.samples)
                .map(|sample| at * self.samples + sample)
                .collect()
        };
        let before = frame * self.samples_of_a_frame();
        samples
            .into_iter()
            .flat_map(|sample| (before + sample) * self.bits..(before + sample + 1) * self.bits)
            .collect()
    }

    fn samples_of_a_frame(&self) -> usize {
        PIXELS * if self.pairs { 2 } else { self.samples }
    }
}

/// The pixels of the two boxes in an image of this size that begins at `left` and `top`.
fn covered(left: usize, top: usize, columns: usize, rows: usize) -> BTreeSet<(usize, usize)> {
    let quarter = rows / 4;
    let boxes = [(5, 3, 13, 9), (columns - 7, rows - 6, 4, quarter)];
    boxes
        .into_iter()
        .flat_map(|(x, y, width, height)| {
            (y..(y + height).min(rows))
                .flat_map(move |row| (x..x + width).map(move |column| (left + column, top + row)))
        })
        .collect()
}

/// Bytes without a pattern that could hide a pixel taken for another one.
fn noise(length: usize, seed: u32) -> Vec<u8> {
    let mut state = seed;
    (0..length)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            (state >> 11) as u8
        })
        .collect()
}

fn set_bit(data: &mut [u8], at: usize, value: bool) {
    data[at / 8] = data[at / 8] & !(1 << (at % 8)) | u8::from(value) << (at % 8);
}

/// An image of noise. `other` changes every covered pixel, and all other things that hold them.
/// Color that a covered pixel shares with one beside the box stays as it is: in a rendered image
/// it is the color of that pixel.
fn source(layout: &Layout, covered: &BTreeSet<(usize, usize)>, other: bool) -> InMemDicomObject {
    let length = (layout.samples_of_a_frame() * layout.bits * FRAMES).div_ceil(8);
    let mut data = noise(length.next_multiple_of(2), 0x2545_F491);
    let unchanged = data.clone();
    let mut overlay = noise((PIXELS * FRAMES).div_ceil(16) * 2, 0x1234_5677);
    let beside: BTreeSet<usize> = (0..PIXELS * FRAMES)
        .map(|at| (at / PIXELS, at % COLUMNS, at % PIXELS / COLUMNS))
        .filter(|(_, column, row)| !covered.contains(&(*column, *row)))
        .flat_map(|(frame, column, row)| layout.bits_of(frame, column, row))
        .collect();
    for frame in 0..FRAMES {
        // Outside the boxes are the darkest and the brightest pixel, so that the window is the
        // same for both images.
        for (column, value) in [(0, false), (COLUMNS - 1, true)] {
            for bit in layout.bits_of(frame, column, 0) {
                set_bit(&mut data, bit, value);
            }
        }
        for (column, row) in covered.iter().filter(|_| other) {
            for bit in layout.bits_of(frame, *column, *row) {
                if beside.contains(&bit) {
                    continue;
                }
                // Two covered pixels may share a sample, so this must not turn it back.
                let old = unchanged[bit / 8] >> (bit % 8) & 1;
                set_bit(&mut data, bit, old == 0);
            }
            let bit = frame * PIXELS + row * COLUMNS + column;
            let old = overlay[bit / 8] >> (bit % 8) & 1;
            set_bit(&mut overlay, bit, old == 0);
        }
    }

    let number =
        |tag, value: usize| DataElement::new(tag, VR::US, PrimitiveValue::from(value as u16));
    let text = |tag, vr, value: &str| DataElement::new(tag, vr, PrimitiveValue::from(value));
    let sequence = |tag, item: InMemDicomObject| {
        DataElement::new(tag, VR::SQ, DataSetSequence::from(vec![item]))
    };
    let pixel_data = || {
        let value = if layout.bits == 16 {
            let word = |at| u16::from_le_bytes([data[at], data[at + 1]]);
            PrimitiveValue::U16((0..data.len()).step_by(2).map(word).collect())
        } else {
            PrimitiveValue::from(data.clone())
        };
        let vr = if layout.bits == 16 { VR::OW } else { VR::OB };
        DataElement::new(tags::PIXEL_DATA, vr, value)
    };
    let mut object = InMemDicomObject::from_element_iter([
        text(tags::SOP_CLASS_UID, VR::UI, "1.2.840.10008.5.1.4.1.1.7.4"),
        text(tags::SOP_INSTANCE_UID, VR::UI, "2.25.1"),
        number(tags::SAMPLES_PER_PIXEL, layout.samples),
        text(tags::PHOTOMETRIC_INTERPRETATION, VR::CS, layout.photometric),
        text(tags::NUMBER_OF_FRAMES, VR::IS, &FRAMES.to_string()),
        number(tags::ROWS, ROWS),
        number(tags::COLUMNS, COLUMNS),
        number(tags::BITS_ALLOCATED, layout.bits),
        number(tags::BITS_STORED, layout.bits),
        number(tags::HIGH_BIT, layout.bits - 1),
        number(tags::PIXEL_REPRESENTATION, 0),
    ]);
    if layout.samples > 1 {
        object.put(number(
            tags::PLANAR_CONFIGURATION,
            usize::from(layout.planar),
        ));
    }
    if layout.name.ends_with("window") {
        // H.264 takes the pixels as the window shows them.
        object.put(text(tags::WINDOW_CENTER, VR::DS, "90"));
        object.put(text(tags::WINDOW_WIDTH, VR::DS, "120"));
    }
    if layout.photometric == "PALETTE COLOR" {
        for (tags, seed) in [
            ((0x1101, 0x1201), 77),
            ((0x1102, 0x1202), 78),
            ((0x1103, 0x1203), 79),
        ] {
            let descriptor = PrimitiveValue::U16([256, 0, 16].into_iter().collect());
            let colors = noise(256, seed)
                .iter()
                .map(|c| u16::from(*c) << 8)
                .collect();
            object.put(DataElement::new(Tag(0x0028, tags.0), VR::US, descriptor));
            object.put(DataElement::new(
                Tag(0x0028, tags.1),
                VR::OW,
                PrimitiveValue::U16(colors),
            ));
        }
    }

    // What else holds the pixels.
    object.put(sequence(
        tags::ICON_IMAGE_SEQUENCE,
        InMemDicomObject::from_element_iter([pixel_data()]),
    ));
    let former = InMemDicomObject::from_element_iter([pixel_data()]);
    let former =
        InMemDicomObject::from_element_iter([sequence(tags::MODIFIED_ATTRIBUTES_SEQUENCE, former)]);
    object.put(sequence(tags::ORIGINAL_ATTRIBUTES_SEQUENCE, former));
    object.put(text(Tag(0x0029, 0x0010), VR::LO, "DCMNORM TEST"));
    let mut unknown = vec![0xFE, 0xFF, 0x00, 0xE0, 0xFF, 0xFF, 0xFF, 0xFF];
    unknown.extend([0x88, 0, 0, 2, 0xFF, 0xFF, 0xFF, 0xFF]);
    unknown.extend([0xFE, 0xFF, 0x00, 0xE0, 0xFF, 0xFF, 0xFF, 0xFF]);
    unknown.extend([0xE0, 0x7F, 0x10, 0x00]);
    unknown.extend((data.len() as u32).to_le_bytes());
    unknown.extend(&data);
    unknown.extend([0xFE, 0xFF, 0x0D, 0xE0, 0, 0, 0, 0]);
    unknown.extend([0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0]);
    unknown.extend([0xFE, 0xFF, 0x0D, 0xE0, 0, 0, 0, 0]);
    object.put(DataElement::new(
        Tag(0x0029, 0x1010),
        VR::UN,
        PrimitiveValue::from(unknown),
    ));
    object.put(number(Tag(0x6000, 0x0010), ROWS));
    object.put(number(Tag(0x6000, 0x0011), COLUMNS));
    object.put(text(Tag(0x6000, 0x0015), VR::IS, &FRAMES.to_string()));
    object.put(text(Tag(0x6000, 0x0040), VR::CS, "G"));
    object.put(DataElement::new(
        Tag(0x6000, 0x0050),
        VR::SS,
        PrimitiveValue::I16([1, 1].into_iter().collect()),
    ));
    object.put(number(Tag(0x6000, 0x0051), 1));
    object.put(number(Tag(0x6000, 0x0100), 1));
    object.put(number(Tag(0x6000, 0x0102), 0));
    object.put(DataElement::new(
        Tag(0x6000, 0x3000),
        VR::OB,
        PrimitiveValue::from(overlay),
    ));
    object.put(DataElement::new(
        Tag(0xFFFC, 0xFFFC),
        VR::OB,
        PrimitiveValue::from(data.clone()),
    ));
    object.put(pixel_data());
    object
}

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let name = format!("dcmnorm-redact-outputs-{name}-{}", std::process::id());
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    /// The two sources that differ in what the boxes cover.
    fn sources(&self, layout: &Layout, covered: &BTreeSet<(usize, usize)>) -> [PathBuf; 2] {
        [false, true].map(|other| {
            let path = self.path(&format!("{}-{other}.dcm", layout.name));
            write_dataset_as_dicom_file(source(layout, covered, other), &path, EXPLICIT).unwrap();
            path
        })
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

/// What the command writes, or `None` if it refuses. Then it must not leave a file.
fn run(args: &[&str], source: &Path, output: &Path) -> Option<Vec<u8>> {
    let said = dcmnorm(args, &[source, output]);
    let bytes = std::fs::read(output).ok();
    let _ = std::fs::remove_file(output);
    assert_eq!(said.status.success(), bytes.is_some(), "{args:?}: {said:?}");
    bytes
}

/// The output for both sources, which must be the same, or `None` if it is refused.
fn same_for_both(
    what: &str,
    args: &[&str],
    sources: &[PathBuf; 2],
    output: &Path,
) -> Option<Vec<u8>> {
    let [one, other] = [0, 1].map(|at| run(args, &sources[at], output));
    assert!(one == other, "{what}: the output depends on covered pixels");
    one
}

/// The test is worth something only if the covered pixels show without the boxes.
fn assert_sources_differ(what: &str, args: &[&str], sources: &[PathBuf; 2], output: &Path) {
    let [one, other] = [0, 1].map(|at| run(args, &sources[at], output));
    assert!(one.is_some() && one != other, "{what}: nothing is covered");
}

/// Three planes of a frame each, as pixels of three samples.
fn samples_together(planes: &[u8]) -> Vec<u8> {
    (0..planes.len())
        .map(|at| (at / (3 * PIXELS) * 3 * PIXELS, at % (3 * PIXELS)))
        .map(|(frame, at)| planes[frame + at % 3 * PIXELS + at / 3])
        .collect()
}

/// In raw output every covered pixel has the same value, and the others have their own.
#[test]
fn raw_output_changes_covered_pixels_only() {
    let dir = Dir::new("raw");
    let covered = covered(0, 0, COLUMNS, ROWS);
    // Raw frames of one bit each begin with a byte, so they have their own test.
    for layout in LAYOUTS.iter().filter(|layout| layout.bits > 1) {
        let mut covered = covered.clone();
        if layout.pairs {
            // The two pixels of a pair are covered together.
            covered.extend(
                covered
                    .clone()
                    .iter()
                    .map(|(column, row)| (column ^ 1, *row)),
            );
        }
        let [source, _] = dir.sources(layout, &covered);
        let output = dir.path("output.raw");
        let whole = run(&["--render-all-frames"], &source, &output).unwrap();
        let args = [&BOXES[..], &["--render-all-frames"]].concat();
        let redacted = run(&args, &source, &output).unwrap();
        assert_eq!(whole.len(), redacted.len(), "{}", layout.name);
        let bit = |data: &[u8], at: usize| data[at / 8] >> (at % 8) & 1;
        let mut covered_bits = BTreeSet::new();
        let mut values = BTreeSet::new();
        for (frame, (column, row)) in
            (0..FRAMES).flat_map(|frame| covered.iter().map(move |pixel| (frame, pixel)))
        {
            let bits = layout.bits_of(frame, *column, *row);
            values.insert(
                bits.iter()
                    .map(|at| bit(&redacted, *at))
                    .collect::<Vec<_>>(),
            );
            covered_bits.extend(bits);
        }
        assert_eq!(values.len(), 1, "{}", layout.name);
        for at in (0..whole.len() * 8).filter(|at| !covered_bits.contains(at)) {
            assert_eq!(bit(&redacted, at), bit(&whole, at), "{} {at}", layout.name);
        }
    }
}

#[test]
fn no_dicom_output_depends_on_covered_pixels() {
    let dir = Dir::new("dicom");
    let output = dir.path("output.dcm");
    let mut refused = Vec::new();
    for layout in &LAYOUTS {
        let sources = dir.sources(layout, &covered(0, 0, COLUMNS, ROWS));
        let raw = dir.path("output.raw");
        let wanted = run(
            &[&BOXES[..], &["--render-all-frames"]].concat(),
            &sources[0],
            &raw,
        );
        for syntax in LOSSLESS.iter().chain(&LOSSY) {
            let what = format!("{} in {syntax}", layout.name);
            let args = [&BOXES[..], &["--transfer-syntax", syntax]].concat();
            let Some(redacted) = same_for_both(&what, &args, &sources, &output) else {
                refused.push(what);
                continue;
            };
            if LOSSLESS.contains(syntax) {
                // All other pixels are still there.
                let file = dir.path("redacted.dcm");
                std::fs::write(&file, redacted).unwrap();
                let found = run(&["--render-all-frames"], &file, &raw);
                // The codecs take the samples of a pixel together.
                let same = found == wanted
                    || layout.planar && found == wanted.as_deref().map(samples_together);
                assert!(same, "{what}: the pixels differ from raw output");
            }
        }
        // In place, and in the transfer syntax the file has.
        let what = format!("{} in place", layout.name);
        let [one, other] = [0, 1].map(|at| {
            std::fs::copy(&sources[at], &output).unwrap();
            let said = dcmnorm(&[&BOXES[..], &["--overwrite"]].concat(), &[&output]);
            assert!(said.status.success(), "{what}: {said:?}");
            std::fs::read(&output).unwrap()
        });
        assert!(one == other, "{what}");
    }
    // What has no encoder for these pixels is refused, with boxes or without.
    let refuses = |layout: &Layout, syntax: &str| {
        let video = [".4.100", ".4.101", ".4.102", ".4.104"];
        let video = video.iter().any(|end| syntax.ends_with(end));
        let native = syntax.matches('.').count() < 7 || syntax.ends_with(".1.99");
        match layout.name {
            // Our frames are too small for high level.
            _ if syntax.ends_with(".4.101") => true,
            "one bit" => syntax.contains(".1.2.4."),
            "16 bits" | "palette" => video,
            "YBR pairs" => !native && !video,
            _ => false,
        }
    };
    let expected: Vec<String> = LAYOUTS
        .iter()
        .flat_map(|layout| {
            let syntaxes = LOSSLESS.iter().chain(&LOSSY);
            syntaxes
                .filter(|syntax| refuses(layout, syntax))
                .map(|syntax| format!("{} in {syntax}", layout.name))
        })
        .collect();
    assert_eq!(refused, expected);
}

#[test]
fn no_rendered_output_depends_on_covered_pixels() {
    let dir = Dir::new("rendered");
    let region = REGION.map(|number| number.to_string()).join(",");
    let region = ["--region", &region];
    for layout in &LAYOUTS {
        for (part, at) in [(&[][..], [0, 0, COLUMNS, ROWS]), (&region[..], REGION)] {
            let covered = covered(at[0], at[1], at[2], at[3]);
            let sources = dir.sources(layout, &covered);
            for (name, args) in [
                ("output.png", &["--render-frame", "1"][..]),
                ("output.png", &["--no-overlays"]),
                ("output.jpg", &["--render-frame", "1"]),
                ("output.raw", &["--render-frame", "1"]),
                ("output.raw", &["--render-all-frames"]),
                ("output.mp4", &[]),
                ("output.mov", &["--render-fps", "10"]),
            ] {
                let what = format!("{} {part:?} {args:?} to {name}", layout.name);
                let args = [part, args].concat();
                // What has no whole bytes for each pixel is not cropped in raw output.
                let whole_bytes = layout.bits > 1 && !layout.pairs;
                if name == "output.raw" && !whole_bytes && !part.is_empty() {
                    assert_eq!(run(&args, &sources[0], &dir.path(name)), None, "{what}");
                    continue;
                }
                assert_sources_differ(&what, &args, &sources, &dir.path(name));
                let args = [&BOXES[..], &args].concat();
                let found = same_for_both(&what, &args, &sources, &dir.path(name));
                assert!(found.is_some(), "{what}: refused");
            }
        }
    }
}

/// Video can't be changed in the covered pixels only, as every picture is made from others. So a
/// video is compared with its decoded frames in which the covered pixels are changed.
#[test]
fn no_output_of_a_video_depends_on_covered_pixels() {
    let dir = Dir::new("video");
    let clips = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/files/video");
    for clip in [
        "h264/h264_cabac.dcm",
        "h264/h264_grey.dcm",
        "h264/h264_mbaff.dcm",
        "h264/h264_full_range_709.dcm",
        "h264/h264_small.dcm",
        "hevc/hevc_main.dcm",
        "hevc/hevc_main10.dcm",
        "mpeg2/ipb_closed.dcm",
    ] {
        let video = clips.join(clip);
        let native = dir.path("native.dcm");
        let said = dcmnorm(&["--transfer-syntax", EXPLICIT], &[&video, &native]);
        assert!(said.status.success(), "{clip}: {said:?}");
        let mut object = read_dicom_file(&native).unwrap();
        let number = |tag| usize::from(object.element(tag).unwrap().uint16().unwrap());
        let (columns, rows) = (number(tags::COLUMNS), number(tags::ROWS));
        let samples = number(tags::SAMPLES_PER_PIXEL);
        let data = object.element(tags::PIXEL_DATA).unwrap();
        let mut data = data.to_bytes().unwrap().into_owned();
        let covered = covered(0, 0, columns, rows);
        for frame in data.chunks_exact_mut(columns * rows * samples) {
            for (column, row) in &covered {
                let at = (row * columns + column) * samples;
                for value in &mut frame[at..at + samples] {
                    *value = !*value;
                }
            }
        }
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            PrimitiveValue::from(data),
        ));
        let changed = dir.path("changed.dcm");
        write_dicom_file(&mut object, &changed).unwrap();

        // A window, as the range of the pixels must not decide anything.
        let window = ["--window-center", "128", "--window-width", "256"];
        for (name, args) in [
            ("output.dcm", &["--transfer-syntax", EXPLICIT][..]),
            (
                "output.dcm",
                &["--transfer-syntax", "1.2.840.10008.1.2.4.80"],
            ),
            (
                "output.dcm",
                &["--transfer-syntax", "1.2.840.10008.1.2.4.100"],
            ),
            (
                "output.dcm",
                &["--transfer-syntax", "1.2.840.10008.1.2.4.102"],
            ),
            (
                "output.dcm",
                &["--transfer-syntax", "1.2.840.10008.1.2.4.104"],
            ),
            ("output.raw", &["--render-frame", "1"]),
            ("output.raw", &["--render-all-frames"]),
            (
                "output.png",
                &[&["--render-frame", "1"][..], &window].concat(),
            ),
            ("output.jpg", &window),
            ("output.mp4", &window),
            ("output.mov", &window),
        ] {
            let what = format!("{clip} {args:?} to {name}");
            let sources = [video.clone(), changed.clone()];
            let output = dir.path(name);
            if name == "output.raw" {
                assert_sources_differ(&what, args, &sources, &output);
            }
            let args = [&BOXES[..], args].concat();
            let found = same_for_both(&what, &args, &sources, &output);
            assert!(found.is_some(), "{what}: refused");
        }

        // The rest of the picture is still there after encoding it again.
        let all = ["--render-all-frames"];
        let raw = dir.path("output.raw");
        let wanted = run(&[&BOXES[..], &all].concat(), &video, &raw).unwrap();
        // HEVC is not written, so a redaction has to name another transfer syntax.
        let target: &[&str] = match clip.starts_with("hevc") {
            true => &["--transfer-syntax", "1.2.840.10008.1.2.4.104"],
            false => &[],
        };
        let args = [&BOXES[..], target].concat();
        let encoded = run(&args, &video, &dir.path("encoded.dcm")).unwrap();
        std::fs::write(&changed, encoded).unwrap();
        let mut found = run(&all, &changed, &raw).unwrap();
        // H.264 has color only, so grey comes back as three equal samples.
        if found.len() == 3 * wanted.len() {
            found = found.into_iter().step_by(3).collect();
        }
        assert_eq!(found.len(), wanted.len(), "{clip}");
        let off: u64 = found
            .iter()
            .zip(&wanted)
            .map(|(found, wanted)| u64::from(found.abs_diff(*wanted)))
            .sum();
        let average = off as f64 / wanted.len() as f64;
        assert!(average < 6.0, "{clip}: {average}");
    }
}

/// What can't be decoded can't be painted, so no file may hold it. The other frames can be had.
#[test]
fn a_video_with_damaged_frames_is_redacted_where_it_can_be_read() {
    let dir = Dir::new("damaged");
    let video = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../test/files/video/hevc/hevc_lost_reference.dcm");
    let (columns, rows) = (352, 288);
    let covered = covered(0, 0, columns, rows);
    let raw = dir.path("output.raw");
    for frame in ["16", "17", "22", "23"] {
        let args = ["--render-frame", frame];
        let plain = run(&args, &video, &raw);
        let boxed = run(&[&BOXES[..], &args].concat(), &video, &raw);
        assert_eq!(plain.is_some(), ["16", "23"].contains(&frame), "{frame}");
        let wanted = plain.map(|mut pixels| {
            for (column, row) in &covered {
                let at = (row * columns + column) * 3;
                pixels[at..at + 3].fill(0);
            }
            pixels
        });
        assert!(boxed == wanted, "{frame}");
    }
    for (name, args) in [
        ("output.dcm", &["--transfer-syntax", EXPLICIT][..]),
        (
            "output.dcm",
            &["--transfer-syntax", "1.2.840.10008.1.2.4.104"],
        ),
        ("output.raw", &["--render-all-frames"]),
        ("output.mp4", &[]),
    ] {
        let args = [&BOXES[..], args].concat();
        assert!(run(&args, &video, &dir.path(name)).is_none(), "{args:?}");
    }
}

/// A slide: where each of its tiles lies, and the object to change.
struct Slide {
    object: DefaultDicomObject,
    tile: (usize, usize),
    matrix: (usize, usize),
    samples: usize,
    places: Vec<(usize, usize)>,
}

impl Slide {
    fn read(name: &str) -> Self {
        let files = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/files/wsi_synth");
        let object = read_dicom_file(files.join(name)).unwrap();
        let number = |tag| object.element(tag).unwrap().to_int::<usize>().unwrap();
        let tile = (number(tags::COLUMNS), number(tags::ROWS));
        let matrix = (
            number(tags::TOTAL_PIXEL_MATRIX_COLUMNS),
            number(tags::TOTAL_PIXEL_MATRIX_ROWS),
        );
        let groups = object.get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
        let groups = groups.and_then(|groups| groups.items()).unwrap_or(&[]);
        let position = |item: &InMemDicomObject| {
            let place = item.get(tags::PLANE_POSITION_SLIDE_SEQUENCE)?;
            let place = place.items()?.first()?;
            let number = |tag| place.element(tag).unwrap().to_int::<usize>().unwrap() - 1;
            Some((
                number(tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX),
                number(tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX),
            ))
        };
        let (across, down) = (matrix.0.div_ceil(tile.0), matrix.1.div_ceil(tile.1));
        let places = (0..number(tags::NUMBER_OF_FRAMES))
            .map(|frame| {
                let in_order = (
                    frame % (across * down) % across * tile.0,
                    frame % (across * down) / across * tile.1,
                );
                groups.get(frame).and_then(position).unwrap_or(in_order)
            })
            .collect();
        Slide {
            samples: number(tags::SAMPLES_PER_PIXEL),
            tile,
            matrix,
            places,
            object,
        }
    }

    /// Whether a sample of the pixel data is covered by the two boxes. The second one reaches the
    /// end of the matrix, and so it covers what fills up the last tiles, which may repeat the edge.
    fn covers(&self, sample: usize) -> bool {
        let pixel = sample / self.samples;
        let (left, top) = self.places[pixel / (self.tile.0 * self.tile.1)];
        let pixel = pixel % (self.tile.0 * self.tile.1);
        let (x, y) = (left + pixel % self.tile.0, top + pixel / self.tile.0);
        (150..210).contains(&x) && (100..140).contains(&y)
            || x >= self.matrix.0 - 20 && y >= self.matrix.1 - 30
    }

    fn pixels(object: &DefaultDicomObject) -> Vec<u8> {
        let element = object.element(tags::PIXEL_DATA).unwrap();
        element.to_bytes().unwrap().into_owned()
    }

    fn set_pixels(&mut self, pixels: Vec<u8>) {
        let value = PrimitiveValue::from(pixels);
        self.object
            .put(DataElement::new(tags::PIXEL_DATA, VR::OB, value));
    }
}

const SLIDE_BOXES: [&str; 4] = [
    "--redact-box",
    "150,100,60,40",
    "--redact-box",
    "-20,-30,20,30",
];

/// A slide is one image made of tiles, so a box lies on the whole of it and not on each tile.
#[test]
fn the_boxes_lie_on_the_slide_and_not_on_each_tile() {
    let dir = Dir::new("slide");
    for name in [
        "full_mono_2planes.dcm",
        "pyramid_l2_native.dcm",
        "sparse_native.dcm",
    ] {
        let mut slide = Slide::read(name);
        let sources = [dir.path("source.dcm"), dir.path("changed.dcm")];
        write_dicom_file(&mut slide.object, &sources[0]).unwrap();
        let pixels = Slide::pixels(&slide.object);
        let changed = pixels.iter().enumerate();
        let changed = changed.map(|(at, value)| if slide.covers(at) { !value } else { *value });
        let changed = changed.collect();
        slide.set_pixels(changed);
        write_dicom_file(&mut slide.object, &sources[1]).unwrap();

        // The stored samples: black in the box, and as they were everywhere else.
        let output = dir.path("output.dcm");
        run(
            &[&SLIDE_BOXES[..], &["--transfer-syntax", EXPLICIT]].concat(),
            &sources[0],
            &output,
        )
        .map(|bytes| std::fs::write(&output, bytes).unwrap())
        .unwrap();
        let redacted = Slide::pixels(&read_dicom_file(&output).unwrap());
        for (at, value) in redacted.iter().enumerate() {
            let wanted = if slide.covers(at) { 0 } else { pixels[at] };
            assert_eq!(*value, wanted, "{name}: sample {at}");
        }
        let raw = run(
            &[&SLIDE_BOXES[..], &["--render-all-frames"]].concat(),
            &sources[0],
            &dir.path("output.raw"),
        );
        assert!(raw.unwrap() == redacted[..pixels.len()], "{name}");

        // The file shows as a whole what the image of the whole slide shows. A sparse slide also
        // has boxes where there is no tile.
        if name != "sparse_native.dcm" {
            let planes = if name.starts_with("full") { 2 } else { 1 };
            for plane in (0..planes).map(|plane| plane.to_string()) {
                let args = ["--wsi-focal-plane", &plane];
                let png = dir.path("output.png");
                let boxed = run(&[&SLIDE_BOXES[..], &args].concat(), &sources[0], &png);
                assert!(boxed.is_some());
                assert!(boxed == run(&args, &output, &png), "{name} {plane}");
            }
        }

        let tile = 7.min(slide.places.len() - 1).to_string();
        let window = ["--window-center", "128", "--window-width", "256"];
        for (file, args) in [
            (
                "output.dcm",
                &["--transfer-syntax", "1.2.840.10008.1.2.4.90"][..],
            ),
            (
                "output.dcm",
                &["--transfer-syntax", "1.2.840.10008.1.2.4.50"],
            ),
            ("output.raw", &[]),
            ("output.raw", &["--render-frame", &tile]),
            ("output.raw", &["--no-wsi-stitch"]),
            (
                "output.png",
                &[&["--render-frame", &tile][..], &window].concat(),
            ),
            (
                "output.jpg",
                &[
                    &[
                        "--render-frame",
                        &tile,
                        "--region",
                        "5,5,50,40",
                        "--scale-max-size",
                        "90",
                    ][..],
                    &window,
                ]
                .concat(),
            ),
            ("output.mp4", &window),
        ] {
            let what = format!("{name} {args:?} to {file}");
            let args = [&SLIDE_BOXES[..], args].concat();
            let found = same_for_both(&what, &args, &sources, &dir.path(file));
            assert!(found.is_some(), "{what}: refused");
        }
    }
}

#[test]
fn a_tile_whose_place_is_not_known_is_not_written() {
    let dir = Dir::new("tiles");
    let source = dir.path("source.dcm");
    let refuses = |mut object: DefaultDicomObject, what: &str| {
        write_dicom_file(&mut object, &source).unwrap();
        for (file, args) in [
            ("output.dcm", &[][..]),
            ("output.raw", &["--render-all-frames"]),
            ("output.png", &["--render-frame", "3"]),
            ("output.mp4", &[]),
        ] {
            let output = dir.path(file);
            assert!(run(args, &source, &output).is_some(), "{what} to {file}");
            let args = [&SLIDE_BOXES[..], args].concat();
            assert_eq!(run(&args, &source, &output), None, "{what} to {file}");
        }
    };
    let mut sparse = Slide::read("sparse_native.dcm").object;
    sparse.remove_element(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
    refuses(sparse, "no positions");
    let mut no_matrix = Slide::read("full_mono_2planes.dcm").object;
    no_matrix.remove_element(tags::TOTAL_PIXEL_MATRIX_COLUMNS);
    refuses(no_matrix, "no size of the matrix");

    // A part of a slide that is in several files: the frames from the eighth on.
    let part = |offset: Option<u32>| {
        let mut slide = Slide::read("full_mono_2planes.dcm");
        let pixels = Slide::pixels(&slide.object)[7 * 64 * 64..].to_vec();
        slide.set_pixels(pixels);
        slide.object.put(DataElement::new(
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            PrimitiveValue::from("33"),
        ));
        slide.object.put(DataElement::new(
            tags::IN_CONCATENATION_NUMBER,
            VR::US,
            PrimitiveValue::from(2u16),
        ));
        if let Some(offset) = offset {
            slide.object.put(DataElement::new(
                tags::CONCATENATION_FRAME_OFFSET_NUMBER,
                VR::UL,
                PrimitiveValue::from(offset),
            ));
        }
        slide.object
    };
    refuses(part(None), "a part that does not say which");
    let redact = |mut object: DefaultDicomObject| {
        write_dicom_file(&mut object, &source).unwrap();
        let output = dir.path("output.dcm");
        let said = dcmnorm(&SLIDE_BOXES, &[&source, &output]);
        assert!(said.status.success(), "{said:?}");
        Slide::pixels(&read_dicom_file(&output).unwrap())
    };
    let whole = redact(Slide::read("full_mono_2planes.dcm").object);
    assert!(redact(part(Some(7))) == whole[7 * 64 * 64..]);
}

/// Some 8 by 8 frames with one bright value each, and the sizes of the matrix, if it has one.
fn small_frames(frames: u8, matrix: Option<u32>, organization: Option<&str>) -> InMemDicomObject {
    let number = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
    let text = |tag, vr, value: &str| DataElement::new(tag, vr, PrimitiveValue::from(value));
    let pixels: Vec<u8> = (0..frames).flat_map(|frame| [200 + frame; 64]).collect();
    let mut object = InMemDicomObject::from_element_iter([
        text(tags::SOP_CLASS_UID, VR::UI, "1.2.840.10008.5.1.4.1.1.7.2"),
        text(tags::SOP_INSTANCE_UID, VR::UI, "2.25.1"),
        number(tags::SAMPLES_PER_PIXEL, 1),
        text(tags::PHOTOMETRIC_INTERPRETATION, VR::CS, "MONOCHROME2"),
        text(tags::NUMBER_OF_FRAMES, VR::IS, &frames.to_string()),
        number(tags::ROWS, 8),
        number(tags::COLUMNS, 8),
        number(tags::BITS_ALLOCATED, 8),
        number(tags::BITS_STORED, 8),
        number(tags::HIGH_BIT, 7),
        number(tags::PIXEL_REPRESENTATION, 0),
        DataElement::new(tags::PIXEL_DATA, VR::OB, PrimitiveValue::from(pixels)),
    ]);
    if let Some(size) = matrix {
        for tag in [
            tags::TOTAL_PIXEL_MATRIX_COLUMNS,
            tags::TOTAL_PIXEL_MATRIX_ROWS,
        ] {
            object.put(DataElement::new(tag, VR::UL, PrimitiveValue::from(size)));
        }
    }
    if let Some(organization) = organization {
        object.put(text(
            tags::DIMENSION_ORGANIZATION_TYPE,
            VR::CS,
            organization,
        ));
    }
    object
}

/// Every kind of output with a box ends with an error that has `why` in it, and writes nothing.
fn assert_refused(dir: &Dir, source: &Path, why: &str) {
    for (file, args) in [
        ("output.dcm", &[][..]),
        ("jpeg.dcm", &["--transfer-syntax", "1.2.840.10008.1.2.4.90"]),
        ("output.raw", &["--no-wsi-stitch", "--render-frame", "0"]),
        ("output.png", &["--no-wsi-stitch", "--render-frame", "0"]),
        ("output.raw", &["--render-all-frames"]),
        ("output.png", &["--render-all-frames"]),
        ("output.mp4", &[]),
    ] {
        let output = dir.path(file);
        let _ = std::fs::remove_file(&output);
        let args = [&["--redact-box", "0,0,4,4"], args].concat();
        let said = dcmnorm(&args, &[source, &output]);
        let text = String::from_utf8_lossy(&said.stderr);
        assert_eq!(said.status.code(), Some(1), "{source:?} {args:?}: {text}");
        assert!(text.contains(why), "{source:?} {args:?}: {text}");
        assert!(!output.exists(), "{source:?} {args:?}");
    }
}

/// The number of frames is only a claim, and a small file can't have memory taken for it.
#[test]
fn more_frames_than_the_pixel_data_holds_are_refused() {
    let dir = Dir::new("frames");
    let source = dir.path("source.dcm");
    let claim = |object: &mut InMemDicomObject, frames: &str| {
        let frames = PrimitiveValue::from(frames);
        object.put(DataElement::new(tags::NUMBER_OF_FRAMES, VR::IS, frames));
    };
    for (what, matrix, organization) in [
        ("tiled", Some(8), Some("TILED_FULL")),
        ("sparse", Some(8), Some("TILED_SPARSE")),
        ("plain", None, None),
    ] {
        for transfer_syntax in [EXPLICIT, "1.2.840.10008.1.2.4.90", "1.2.840.10008.1.2.1.98"] {
            let path = dir.path(&format!("{what}-{transfer_syntax}.dcm"));
            let object = small_frames(1, matrix, organization);
            write_dataset_as_dicom_file(object, &source, EXPLICIT).unwrap();
            let file = run(&["--transfer-syntax", transfer_syntax], &source, &path);
            std::fs::write(&path, file.unwrap()).unwrap();
            let mut object = read_dicom_file(&path).unwrap();
            claim(&mut object, "2147483647");
            write_dicom_file(&mut object, &path).unwrap();
            let why = match transfer_syntax {
                EXPLICIT => "at least 137438953408 bytes, got 64",
                _ => "NumberOfFrames is 2147483647",
            };
            assert_refused(&dir, &path, why);
        }
    }

    let video =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/files/video/h264/h264_small.dcm");
    let mut object = read_dicom_file(&video).unwrap();
    claim(&mut object, "2147483647");
    write_dicom_file(&mut object, &source).unwrap();
    assert_refused(&dir, &source, "2147483647");

    // As many as there are, in the layouts whose frames have no length of their own.
    for layout in LAYOUTS
        .iter()
        .filter(|layout| layout.bits == 1 || layout.pairs)
    {
        let mut object = source_of(layout);
        write_dataset_as_dicom_file(object.clone(), &source, EXPLICIT).unwrap();
        assert!(
            run(&BOXES, &source, &dir.path("output.dcm")).is_some(),
            "{}",
            layout.name
        );
        claim(&mut object, &(FRAMES + 1).to_string());
        write_dataset_as_dicom_file(object, &source, EXPLICIT).unwrap();
        assert_refused(&dir, &source, "expected at least");
    }
}

fn source_of(layout: &Layout) -> InMemDicomObject {
    source(layout, &BTreeSet::new(), false)
}

/// Where the frames of such a file lie on the matrix can't be told.
#[test]
fn an_image_with_a_matrix_that_says_it_is_not_tiled_is_refused() {
    let dir = Dir::new("not-tiled");
    let source = dir.path("source.dcm");
    for organization in ["3D", "3D_TEMPORAL"] {
        let object = small_frames(4, Some(16), Some(organization));
        write_dataset_as_dicom_file(object, &source, EXPLICIT).unwrap();
        assert_refused(&dir, &source, organization);
    }
    // Each frame is all of the matrix, or nothing says that the file is not tiled.
    for (matrix, organization, covered) in [(8, Some("3D"), 4), (16, None, 1)] {
        let object = small_frames(4, Some(matrix), organization);
        write_dataset_as_dicom_file(object, &source, EXPLICIT).unwrap();
        let output = dir.path("output.dcm");
        let file = run(&["--redact-box", "2,2,3,3"], &source, &output);
        std::fs::write(&output, file.unwrap()).unwrap();
        let pixels = Slide::pixels(&read_dicom_file(&output).unwrap());
        let painted = pixels.chunks(64).filter(|frame| frame.contains(&0));
        assert_eq!(painted.count(), covered);
    }
}
