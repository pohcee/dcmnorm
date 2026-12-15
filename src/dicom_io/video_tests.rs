//! MPEG-2 DICOM through our own codec. Nothing here needs FFmpeg, so nothing is ever skipped.

use std::path::PathBuf;

use dcmnorm_core::value::{DataSetSequence, PixelFragmentSequence};
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use dcmnorm_transcode::TransferSyntaxRegistry;
use dcmnorm_video::{index, Limits, Rational, VideoCodec};

use dcmnorm_encoding::transfer_syntax::TransferSyntaxIndex;

use super::io::{
    can_encode_transfer_syntax, is_mpeg_transfer_syntax, list_transfer_syntax_support,
    read_dicom_bytes, read_dicom_file, transcode_dcmnorm_object, video_engine_name_for,
    write_dicom_bytes,
};
use super::mpeg;
use super::render::{
    render_all_dicom_frames, render_all_dicom_video_frames, render_dicom_frame,
    render_dicom_frame_pixels, RenderOutputFormat, RenderPipelineOptions,
};
use super::types::RenderError;
use super::video::{self, check_label, counters};
use super::video_frame_count_note;

const EXPLICIT: &str = "1.2.840.10008.1.2.1";
const MAIN: &str = "1.2.840.10008.1.2.4.100";
const HIGH: &str = "1.2.840.10008.1.2.4.101";
const H264: &str = "1.2.840.10008.1.2.4.102";
const H264_42: &str = "1.2.840.10008.1.2.4.104";
const JPEG: &str = "1.2.840.10008.1.2.4.50";
const HTJ2K: &str = "1.2.840.10008.1.2.4.201";

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files")
        .join(name)
}

fn read(name: &str) -> DefaultDicomObject {
    read_dicom_file(fixture(name)).unwrap()
}

/// A clip of test/files/video by its name.
fn clip(name: &str) -> DefaultDicomObject {
    read(&format!("video/mpeg2/{name}.dcm"))
}

fn manifest() -> Vec<serde_json::Value> {
    let text = std::fs::read_to_string(fixture("video/manifest.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

fn text(object: &DefaultDicomObject, tag: Tag) -> Option<String> {
    let element = object.get(tag)?;
    Some(element.to_str().unwrap().trim().to_owned())
}

fn number(object: &DefaultDicomObject, tag: Tag) -> Option<u16> {
    object.get(tag).map(|e| e.uint16().unwrap())
}

fn pixels(object: &DefaultDicomObject) -> Vec<u8> {
    let element = object.element(tags::PIXEL_DATA).unwrap();
    element.to_bytes().unwrap().to_vec()
}

fn put_text(object: &mut DefaultDicomObject, tag: Tag, vr: VR, value: &str) {
    object.put(DataElement::new(tag, vr, PrimitiveValue::from(value)));
}

fn put_number(object: &mut DefaultDicomObject, tag: Tag, value: u16) {
    object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
}

fn set_transfer_syntax(object: &mut DefaultDicomObject, uid: &str) {
    let ts = TransferSyntaxRegistry.get(uid).unwrap();
    object.meta_mut().set_transfer_syntax(ts);
}

fn fragments(object: &DefaultDicomObject) -> Vec<Vec<u8>> {
    let element = object.element(tags::PIXEL_DATA).unwrap();
    element.fragments().expect("encapsulated").to_vec()
}

fn set_fragments(object: &mut DefaultDicomObject, table: Vec<u32>, fragments: Vec<Vec<u8>>) {
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(table, fragments),
    ));
}

fn to(object: &DefaultDicomObject, uid: &str) -> DefaultDicomObject {
    transcode_dcmnorm_object(object, uid).unwrap_or_else(|e| panic!("to {uid}: {e}"))
}

fn refusal(object: &DefaultDicomObject, uid: &str) -> String {
    let Err(error) = transcode_dcmnorm_object(object, uid) else {
        panic!("{uid} should have been refused");
    };
    error.to_string()
}

/// Frame `frame` as stored, rendered on its own.
fn raw_frame(object: &DefaultDicomObject, frame: usize) -> Result<Vec<u8>, RenderError> {
    let options = RenderPipelineOptions {
        frame_index: frame,
        ..Default::default()
    };
    render_dicom_frame(object, RenderOutputFormat::Raw, &options).map(|f| f.bytes)
}

fn psnr(a: &[u8], b: &[u8]) -> f64 {
    assert_eq!(a.len(), b.len());
    let sum: f64 = a
        .iter()
        .zip(b)
        .map(|(&a, &b)| (f64::from(a) - f64::from(b)).powi(2))
        .sum();
    10.0 * (255.0 * 255.0 * a.len() as f64 / sum).log10()
}

/// `frames` native frames with a gradient that moves, as grey or RGB.
fn cine(columns: u16, rows: u16, samples: u16, frames: usize) -> DefaultDicomObject {
    let mut object = read("us2.dcm");
    for tag in [tags::FRAME_INCREMENT_POINTER, tags::PLANAR_CONFIGURATION] {
        object.remove_element(tag);
    }
    put_number(&mut object, tags::ROWS, rows);
    put_number(&mut object, tags::COLUMNS, columns);
    put_number(&mut object, tags::SAMPLES_PER_PIXEL, samples);
    put_text(
        &mut object,
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        &frames.to_string(),
    );
    let photometric = if samples == 1 { "MONOCHROME2" } else { "RGB" };
    put_text(
        &mut object,
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        photometric,
    );
    if samples == 3 {
        put_number(&mut object, tags::PLANAR_CONFIGURATION, 0);
    }
    let mut data = Vec::new();
    for n in 0..frames {
        for y in 0..usize::from(rows) {
            for x in 0..usize::from(columns) {
                for c in 0..usize::from(samples) {
                    data.push((((x + 2 * n) * (c + 1) + y) / 4 % 200 + 20) as u8);
                }
            }
        }
    }
    put_pixels(&mut object, data);
    object
}

fn put_pixels(object: &mut DefaultDicomObject, data: Vec<u8>) {
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::from(data),
    ));
}

/// The rate that the stream of an encoded object signals.
fn signalled_rate(object: &DefaultDicomObject) -> (u32, u32) {
    let stream = fragments(object).concat();
    let index = index(&stream, VideoCodec::Mpeg2, &Limits::default()).unwrap();
    let rate = index.frame_rate.unwrap();
    (rate.num, rate.den)
}

#[test]
fn reads_every_mpeg2_clip() {
    let mut read_clips = 0;
    for entry in manifest() {
        let damaged = !entry["damaged_frames"].as_array().unwrap().is_empty();
        if entry["codec"] != "mpeg2" || damaged {
            continue;
        }
        let name = entry["dicom"].as_str().unwrap();
        let object = read(&format!("video/{name}"));
        let native = to(&object, EXPLICIT);
        let frames = entry["frames"].as_u64().unwrap();
        let grey = entry["grey"].as_bool().unwrap();
        let samples = if grey { 1 } else { 3 };
        let size = entry["width"].as_u64().unwrap() * entry["height"].as_u64().unwrap();
        assert_eq!(native.meta().transfer_syntax(), EXPLICIT, "{name}");
        assert_eq!(
            text(&native, tags::NUMBER_OF_FRAMES).unwrap(),
            frames.to_string(),
            "{name}"
        );
        // An odd number of bytes is padded when it is written, not here.
        assert_eq!(
            pixels(&native).len() as u64,
            frames * size * samples,
            "{name}"
        );
        let expected = if grey { "MONOCHROME2" } else { "RGB" };
        assert_eq!(
            text(&native, tags::PHOTOMETRIC_INTERPRETATION).unwrap(),
            expected,
            "{name}"
        );
        assert_eq!(
            number(&native, tags::PLANAR_CONFIGURATION),
            (!grey).then_some(0),
            "{name}"
        );
        for (tag, value) in [
            (tags::BITS_ALLOCATED, 8),
            (tags::BITS_STORED, 8),
            (tags::HIGH_BIT, 7),
            (tags::PIXEL_REPRESENTATION, 0),
        ] {
            assert_eq!(number(&native, tag), Some(value), "{name} {tag}");
        }
        assert_eq!(video_frame_count_note(&object), None, "{name}");
        read_clips += 1;
    }
    assert!(read_clips >= 15, "{read_clips} clips");
}

/// Every frame is the one its marker says, also when the container is another one.
#[test]
fn frames_come_in_order_and_one_frame_equals_the_same_frame_of_all() {
    let native = to(&clip("ipb_closed"), EXPLICIT);
    let frame_len = 352 * 288 * 3;
    for (n, frame) in pixels(&native).chunks(frame_len).enumerate() {
        let marker = (0..16).fold(0, |marker, bit| {
            let middle = 8 * 352 + bit * 16 + 8;
            marker | usize::from(frame[middle * 3] > 126) << bit
        });
        assert_eq!(marker, n);
    }
    for name in ["ipb_closed_ts", "ipb_closed_ps", "ipb_closed_mp4"] {
        assert!(pixels(&to(&clip(name), EXPLICIT)) == pixels(&native));
    }
    for name in ["ipb_closed", "ipb_open", "grey", "interlaced_field"] {
        let object = clip(name);
        let native = to(&object, EXPLICIT);
        let all = pixels(&native);
        let frames: usize = text(&native, tags::NUMBER_OF_FRAMES)
            .unwrap()
            .parse()
            .unwrap();
        for (n, expected) in all.chunks(all.len() / frames).enumerate() {
            assert!(
                raw_frame(&object, n).unwrap() == expected,
                "{name} frame {n}"
            );
        }
    }
}

#[test]
fn mpeg2_round_trip_us_and_us2() {
    for (name, frames) in [("us.dcm", 1), ("us2.dcm", 227)] {
        let source = read(name);
        let back = to(&to(&source, MAIN), EXPLICIT);
        for tag in [tags::ROWS, tags::COLUMNS, tags::SAMPLES_PER_PIXEL] {
            assert_eq!(number(&back, tag), number(&source, tag), "{name} {tag}");
        }
        assert_eq!(
            text(&back, tags::NUMBER_OF_FRAMES),
            text(&source, tags::NUMBER_OF_FRAMES),
            "{name}"
        );
        assert_eq!(
            text(&back, tags::PHOTOMETRIC_INTERPRETATION),
            text(&source, tags::PHOTOMETRIC_INTERPRETATION),
            "{name}"
        );
        let (before, after) = (pixels(&source), pixels(&back));
        let frame_len = before.len() / frames;
        for n in 0..frames {
            let range = n * frame_len..(n + 1) * frame_len;
            let quality = psnr(&before[range.clone()], &after[range]);
            assert!(quality >= 35.0, "{name} frame {n}: {quality:.2} dB");
        }
    }
}

#[test]
fn encoded_attributes() {
    for samples in [1, 3] {
        for (uid, columns, rows) in [(MAIN, 320, 240), (HIGH, 1280, 720)] {
            let encoded = to(&cine(columns, rows, samples, 3), uid);
            let (photometric, planar) = if samples == 3 {
                ("YBR_PARTIAL_420", Some(0))
            } else {
                ("MONOCHROME2", None)
            };
            assert_eq!(encoded.meta().transfer_syntax(), uid);
            assert_eq!(
                text(&encoded, tags::PHOTOMETRIC_INTERPRETATION).unwrap(),
                photometric
            );
            assert_eq!(number(&encoded, tags::PLANAR_CONFIGURATION), planar);
            assert_eq!(number(&encoded, tags::SAMPLES_PER_PIXEL), Some(samples));
            assert_eq!(number(&encoded, tags::BITS_ALLOCATED), Some(8));
            assert_eq!(number(&encoded, tags::BITS_STORED), Some(8));
            assert_eq!(number(&encoded, tags::HIGH_BIT), Some(7));
            assert_eq!(number(&encoded, tags::PIXEL_REPRESENTATION), Some(0));
            let fragments = fragments(&encoded);
            assert_eq!(fragments.len(), 1);
            assert_eq!(fragments[0].len() % 2, 0);
            // A table with an entry per frame would point into the middle of the stream.
            let element = encoded.element(tags::PIXEL_DATA).unwrap();
            assert!(element.offset_table().unwrap().is_empty());
        }
    }
}

#[test]
fn fragmentable_reads() {
    let object = clip("ipb_closed");
    let expected = pixels(&to(&object, EXPLICIT));
    let stream = fragments(&object).concat();
    let (first, rest) = stream.split_at(1000);
    let (second, third) = rest.split_at(50_000);
    let split = vec![first.to_vec(), second.to_vec(), third.to_vec()];

    for uid in ["1.2.840.10008.1.2.4.100.1", "1.2.840.10008.1.2.4.101.1"] {
        let mut object = object.clone();
        set_transfer_syntax(&mut object, uid);
        set_fragments(&mut object, Vec::new(), split.clone());
        assert!(pixels(&to(&object, EXPLICIT)) == expected, "{uid}");
        let frame = raw_frame(&object, 7).unwrap();
        assert!(frame == expected[7 * frame.len()..8 * frame.len()], "{uid}");
        assert_eq!(video_frame_count_note(&object), None);
    }
}

#[test]
fn offset_tables_and_padding_are_not_video() {
    let object = clip("intra");
    let expected = pixels(&to(&object, EXPLICIT));
    let mut stream = fragments(&object).concat();
    while stream.last() == Some(&0) {
        stream.pop();
    }
    for padding in 0..4 {
        let mut padded = stream.clone();
        padded.resize(stream.len() + padding, 0);
        for table in [vec![], vec![0], vec![0, 5000]] {
            let mut object = object.clone();
            set_fragments(&mut object, table, vec![padded.clone()]);
            assert!(pixels(&to(&object, EXPLICIT)) == expected);
        }
    }
    // The same through the parser, which is what tells the table from the fragments.
    let mut padded = object.clone();
    set_fragments(&mut padded, vec![0], vec![stream, vec![0, 0]]);
    let bytes = super::io::write_dicom_bytes(&mut padded).unwrap();
    let reread = super::io::read_dicom_bytes(bytes).unwrap();
    assert!(pixels(&to(&reread, EXPLICIT)) == expected);
}

#[test]
fn label_rules() {
    let rate = |num, den| Rational { num, den };
    for (uid, width, height, samples, fps, expected) in [
        (MAIN, 720, 480, 3, 30.0, rate(30, 1)),
        (MAIN, 720, 576, 3, 25.0, rate(25, 1)),
        (MAIN, 720, 480, 1, 29.97, rate(30000, 1001)),
        (MAIN, 720, 480, 3, 24.0, rate(24, 1)),
        (MAIN, 640, 480, 3, 10.0, rate(24000, 1001)),
        // Main Level has more than 480 lines at 25 frames a second only.
        (MAIN, 720, 576, 3, 24.0, rate(25, 1)),
        (MAIN, 512, 512, 1, 10.0, rate(25, 1)),
        (MAIN, 512, 481, 1, 23.976, rate(25, 1)),
        // FrameTime is often rounded: 33.3 ms and 33 ms both mean 30 a second.
        (MAIN, 720, 480, 3, 1000.0 / 33.3, rate(30, 1)),
        (MAIN, 720, 480, 3, 1000.0 / 33.0, rate(30, 1)),
        // High Level goes by the attributes as written: see `high_level_judges_the_written_rates`.
        (HIGH, 1920, 1080, 3, 25.0, rate(25, 1)),
        (HIGH, 1920, 1080, 3, 30.0, rate(30, 1)),
        (HIGH, 1280, 720, 3, 50.0, rate(50, 1)),
        (HIGH, 1280, 720, 3, 59.94, rate(60000, 1001)),
        (HIGH, 1280, 720, 3, 60.0, rate(60, 1)),
    ] {
        let what = format!("{uid} {width}x{height} at {fps}");
        assert_eq!(
            check_label(uid, width, height, samples, fps),
            Ok(expected),
            "{what}"
        );
    }

    for (uid, width, height, samples, fps, named) in [
        (MAIN, 720, 576, 3, 30.0, vec!["25", H264]),
        (MAIN, 1024, 768, 3, 25.0, vec!["720x576", "1024x768", H264]),
        (MAIN, 720, 480, 3, 60.0, vec!["30", "60", H264]),
        // The other MPEG-2 syntax comes first: it needs no FFmpeg.
        (MAIN, 1280, 720, 3, 50.0, vec!["1280x720", HIGH]),
        (HIGH, 640, 480, 3, 30.0, vec!["1920x1080", "640x480", MAIN]),
        (HIGH, 1024, 768, 3, 30.0, vec!["1280x720", H264]),
        (HIGH, 1920, 1088, 3, 30.0, vec!["1920x1080", H264]),
        // Above 60 in general, above 30 for 1080 lines.
        (HIGH, 1280, 720, 3, 62.5, vec!["60", "62.5", H264]),
        (HIGH, 1920, 1080, 3, 50.0, vec!["30", "50", H264_42]),
        // Rates that table 8-2 does not have are refused, not written as the nearest one.
        (
            HIGH,
            1920,
            1080,
            3,
            24.0,
            vec!["8.2.6", "24", "25", H264, HTJ2K],
        ),
        (
            HIGH,
            1280,
            720,
            3,
            10.0,
            vec!["8.2.6", "10", "25", H264, HTJ2K],
        ),
        (
            HIGH,
            1280,
            720,
            1,
            23.976,
            vec!["8.2.6", "23.976", H264, HTJ2K],
        ),
        (
            HIGH,
            1280,
            720,
            3,
            48.0,
            vec!["8.2.6", "48", "50", H264, HTJ2K],
        ),
        (HIGH, 1280, 720, 3, 1000.0 / 16.0, vec!["62.5", HTJ2K]),
        (HIGH, 1280, 720, 3, 35.0, vec!["35", HTJ2K]),
        // Odd sizes, and what is beyond H.264's levels, have no video syntax to go to.
        (MAIN, 1023, 767, 3, 25.0, vec!["1023x767", HTJ2K]),
        (MAIN, 6000, 4000, 1, 25.0, vec!["6000x4000", HTJ2K]),
        (MAIN, 720, 480, 4, 25.0, vec!["SamplesPerPixel", "4"]),
        (MAIN, 0, 480, 3, 25.0, vec!["0x480"]),
        (
            "1.2.840.10008.1.2.4.100.1",
            320,
            240,
            3,
            25.0,
            vec!["read", MAIN],
        ),
    ] {
        let what = format!("{uid} {width}x{height} at {fps}");
        let message = check_label(uid, width, height, samples, fps).expect_err(&what);
        for name in named {
            assert!(message.contains(name), "{what}: {name} in {message}");
        }
    }
}

/// `.102` helps only who can write it.
#[test]
fn a_refusal_is_no_dead_end_without_ffmpeg() {
    let encoder = |available| video::label(MAIN, 1024, 768, 3, 25.0, available).unwrap_err();
    let with = encoder(true);
    assert!(with.contains(H264) && !with.contains(HTJ2K), "{with}");
    let without = encoder(false);
    assert!(
        without.contains(H264) && without.contains(HTJ2K) && without.contains("FFmpeg"),
        "{without}"
    );
    // Nothing about FFmpeg where it does not matter.
    let other = video::label(MAIN, 1280, 720, 3, 25.0, false).unwrap_err();
    assert!(!other.contains("FFmpeg"), "{other}");

    let message = refusal(&cine(1024, 768, 1, 2), MAIN);
    assert!(
        message.contains("1024x768") && message.contains(H264),
        "{message}"
    );
}

#[test]
fn ten_fps_keeps_its_timing() {
    let mut source = cine(320, 240, 1, 12);
    put_text(&mut source, tags::CINE_RATE, VR::IS, "10");
    put_text(&mut source, tags::FRAME_TIME, VR::DS, "100");
    let encoded = to(&source, MAIN);
    let back = to(&encoded, EXPLICIT);
    for object in [&encoded, &back] {
        assert_eq!(text(object, tags::CINE_RATE).unwrap(), "10");
        assert_eq!(text(object, tags::FRAME_TIME).unwrap(), "100");
        assert_eq!(text(object, tags::NUMBER_OF_FRAMES).unwrap(), "12");
    }
    assert_eq!(signalled_rate(&encoded), (24000, 1001));
    assert!(psnr(&pixels(&source), &pixels(&back)) >= 35.0);

    // High Level has no 10 fps: it is refused, not written as 25 beside a FrameTime of 100.
    let mut high = cine(1280, 720, 1, 2);
    put_text(&mut high, tags::FRAME_TIME, VR::DS, "100");
    let message = refusal(&high, HIGH);
    assert!(
        message.contains("8.2.6") && message.contains(HTJ2K),
        "{message}"
    );
}

/// What the attributes of a file may say for High Level, rounded as they usually are.
/// High Level takes a rate of table 8-2 as the file wrote it: a CineRate that is a table rate
/// rounded to its digits, a FrameTime (or the mean of a FrameTimeVector) that is the frame time of
/// one rounded or cut off at its last digit.
#[test]
fn high_level_judges_the_written_rates() {
    use super::video::{label_written, Written};
    let rate = |num, den| Rational { num, den };
    let cine = |text: &str| Written::CineRate(text.to_owned());
    let time = |text: &str| Written::FrameTime(text.to_owned());
    let vector =
        |texts: &[&str]| Written::FrameTimeVector(texts.iter().map(|t| t.to_string()).collect());
    let at = |width, height, written: &[Written]| {
        label_written(HIGH, width, height, 3, 25.0, written, true)
    };
    let hd = |written: &[Written]| at(1280, 720, written);
    for (written, expected) in [
        (vec![cine("25")], rate(25, 1)),
        (vec![cine("30")], rate(30, 1)),
        (vec![cine("29.97")], rate(30000, 1001)),
        (vec![cine("50")], rate(50, 1)),
        (vec![cine("60")], rate(60, 1)),
        (vec![cine("59.94")], rate(60000, 1001)),
        (vec![time("40")], rate(25, 1)),
        (vec![time("40.0")], rate(25, 1)),
        (vec![time("4.0E1")], rate(25, 1)),
        (vec![time("33")], rate(30, 1)),
        (vec![time("33.3")], rate(30, 1)),
        (vec![time("33.33")], rate(30, 1)),
        (vec![time("33.37")], rate(30000, 1001)),
        (vec![time("33.367")], rate(30000, 1001)),
        // As devices write them: padded with zeros, or with more digits than mean anything.
        (vec![time("33.330000")], rate(30, 1)),
        (vec![time("33.333332")], rate(30, 1)),
        (vec![time("33.366700")], rate(30000, 1001)),
        (vec![time("33.0")], rate(30, 1)),
        (vec![time("33.33333333333333")], rate(30, 1)),
        (vec![time("33.333333333333336")], rate(30, 1)),
        (vec![time("40.000")], rate(25, 1)),
        (vec![time("16.670000")], rate(60, 1)),
        (vec![cine("30.000")], rate(30, 1)),
        (vec![cine("29.970000")], rate(30000, 1001)),
        (
            vec![vector(&["33.333333333333336", "33.33333333333333"])],
            rate(30, 1),
        ),
        (vec![time("20")], rate(50, 1)),
        // Zeros in front, up to the 16 bytes of a DS, and exponents.
        (vec![time("0000000000000040")], rate(25, 1)),
        (vec![time("+000000000000040")], rate(25, 1)),
        (vec![time("00000000000033.3")], rate(30, 1)),
        (vec![time("040.000000000000")], rate(25, 1)),
        (vec![time("40.0000000000000")], rate(25, 1)),
        (vec![time("33.3333333333333")], rate(30, 1)),
        (vec![time("40000000000E-9")], rate(25, 1)),
        (vec![time("33000E-3")], rate(30, 1)),
        (vec![time("3333E-2")], rate(30, 1)),
        (vec![time("0.000000000033E12")], rate(30, 1)),
        (vec![time(".04E3")], rate(25, 1)),
        (vec![time("4.E1")], rate(25, 1)),
        (vec![cine("000000000025")], rate(25, 1)),
        (
            vec![vector(&["0000000000000040", "0000000000000040"])],
            rate(25, 1),
        ),
        // Rounded or cut off.
        (vec![time("17")], rate(60000, 1001)),
        (vec![time("16")], rate(60, 1)),
        (vec![time("16.6")], rate(60, 1)),
        (vec![time("16.67")], rate(60, 1)),
        (vec![time("16.68")], rate(60000, 1001)),
        // The mean of the vector, at the digits of its coarsest value.
        (vec![vector(&["16.67", "16.66"])], rate(60, 1)),
        (vec![vector(&["40", "40.0"])], rate(25, 1)),
        // All of them, and the one rate they share.
        (vec![cine("30"), time("33.37")], rate(30000, 1001)),
        (vec![cine("30"), time("33.33")], rate(30, 1)),
        (
            vec![cine("60"), time("16.67"), vector(&["16.7", "16.6"])],
            rate(60, 1),
        ),
    ] {
        assert_eq!(hd(&written), Ok(expected), "{written:?}");
    }
    for written in [
        // Not rounded or cut off from a rate of the table.
        vec![cine("49")],
        vec![cine("51")],
        vec![cine("59")],
        vec![cine("61")],
        vec![cine("24")],
        vec![cine("10")],
        vec![time("20.4")],
        vec![time("16.39")],
        vec![time("33.8")],
        vec![time("19")],
        vec![time("21")],
        vec![time("39")],
        vec![time("41")],
        vec![time("41.67")],
        vec![time("21.0")],
        vec![time("20.40")],
        vec![time("19.000")],
        vec![time("33.800000")],
        vec![time("41.670000")],
        vec![time("0000000000000041")],
        vec![time("00000000000020.4")],
        vec![time("33800E-3")],
        vec![time("9999999999999999")],
        vec![cine("49.0")],
        vec![cine("61.000")],
        vec![vector(&["100", "100"])],
        // They disagree.
        vec![cine("30"), time("100")],
        vec![cine("25"), time("33.33")],
        vec![time("33.37"), cine("25")],
        vec![cine("30"), time("33.33"), vector(&["33.37"])],
        // 1080 lines have no 50 and 60.
        vec![cine("60")],
        vec![time("20")],
    ] {
        let wide = written == vec![cine("60")] || written == vec![time("20")];
        let result = if wide {
            at(1920, 1080, &written)
        } else {
            hd(&written)
        };
        let message = result.expect_err(&format!("{written:?}"));
        assert!(
            message.contains("8.2.6") && message.contains(HTJ2K),
            "{message}"
        );
    }
    // The refusal names the attribute, its value and the other one.
    let message = hd(&[cine("30"), time("100")]).unwrap_err();
    assert!(
        message.contains("CineRate is 30") && message.contains("FrameTime is 100"),
        "{message}"
    );
    let message = hd(&[time("20.4")]).unwrap_err();
    assert!(message.contains("FrameTime is 20.4"), "{message}");
}

/// A refusal says "disagrees" only of attributes that really conflict: no single rate fits both.
#[test]
fn a_refusal_names_the_disagreement_that_there_is() {
    use super::video::{label_written, Written};
    let cine = |text: &str| Written::CineRate(text.to_owned());
    let time = |text: &str| Written::FrameTime(text.to_owned());
    let vector =
        |texts: &[&str]| Written::FrameTimeVector(texts.iter().map(|t| t.to_string()).collect());
    let refused =
        |written: &[Written]| label_written(HIGH, 1280, 720, 3, 25.0, written, true).unwrap_err();
    // Both are 24 a second: the rate is not in the table, and that is all.
    let message = refused(&[cine("24"), time("41.67")]);
    assert!(!message.contains("disagree"), "{message}");
    assert!(message.contains("CineRate is 24"), "{message}");
    // Frame time and vector conflict; the CineRate agrees with each.
    let message = refused(&[cine("30"), time("33.33"), vector(&["33.37", "33.37"])]);
    assert!(message.contains("FrameTime is 33.33"), "{message}");
    assert!(message.contains("FrameTimeVector"), "{message}");
    assert!(message.contains("disagree"), "{message}");
    assert!(!message.contains("CineRate is 30"), "{message}");
    // No table rate for one, and a real conflict with the other.
    let message = refused(&[cine("30"), time("100")]);
    assert!(
        message.contains("FrameTime is 100") && message.contains("disagrees with CineRate is 30")
    );
    // A long vector is cut short.
    let long: Vec<String> = (0..40).map(|n| format!("100.{n}")).collect();
    let long: Vec<&str> = long.iter().map(String::as_str).collect();
    let message = refused(&[vector(&long)]);
    assert!(
        message.contains("40 values") && message.len() < 500,
        "{message}"
    );
}

/// The rate in a refusal is not rounded to one that would have been allowed.
#[test]
fn a_refused_rate_is_shown_as_it_is() {
    use super::video::{label_written, Written};
    let time = |text: &str| [Written::FrameTime(text.to_owned())];
    for (text, shown) in [
        ("33.35", "29.985"),
        ("41.67", "23.998"),
        ("100", "10"),
        // To three decimals these are 30, 29.97 and 25.
        ("33.3334", "29.9999"),
        ("33.3671", "29.9696"),
        ("39.9999", "25.0001"),
    ] {
        let message = label_written(HIGH, 1280, 720, 3, 25.0, &time(text), true).expect_err(text);
        assert!(
            message.contains(&format!("({shown} frames a second), which is none of them")),
            "{text}: {message}"
        );
    }
    let message = check_label(MAIN, 320, 240, 1, 30.5).unwrap_err();
    assert!(message.contains("not 30.5 for"), "{message}");
}

/// Where the attributes contradict each other, every video syntax would signal one of them and
/// leave the other as it is: they are to be corrected first, whichever label was asked for.
#[test]
fn contradicting_attributes_are_to_be_corrected_first() {
    use super::video::{label_written, Written};
    let cine = |text: &str| Written::CineRate(text.to_owned());
    let time = |text: &str| Written::FrameTime(text.to_owned());
    let vector = |text: &str| Written::FrameTimeVector(vec![text.to_owned(); 2]);
    let refused = |uid, (width, height), fps, written: &[Written], h264| {
        label_written(uid, width, height, 3, fps, written, h264).unwrap_err()
    };
    let hd = (1280, 720);
    for (uid, size, fps, written, names) in [
        (
            HIGH,
            hd,
            25.0,
            vec![cine("25"), time("100")],
            "CineRate and FrameTime",
        ),
        (
            HIGH,
            hd,
            25.0,
            vec![cine("25"), time("33.33")],
            "CineRate and FrameTime",
        ),
        (
            HIGH,
            hd,
            100.0,
            vec![cine("100"), time("40")],
            "CineRate and FrameTime",
        ),
        // Beyond H.264, too.
        (
            HIGH,
            hd,
            900.0,
            vec![cine("900"), time("40")],
            "CineRate and FrameTime",
        ),
        (
            HIGH,
            hd,
            30.0,
            vec![time("33.3"), vector("40")],
            "FrameTime and FrameTimeVector",
        ),
        (
            HIGH,
            hd,
            25.0,
            vec![cine("25"), time("100"), vector("33.3")],
            "CineRate and FrameTime and FrameTimeVector",
        ),
        // Refused for its size or its rate, and no other label would do.
        (
            MAIN,
            hd,
            25.0,
            vec![cine("25"), time("100")],
            "CineRate and FrameTime",
        ),
        (
            MAIN,
            (320, 240),
            60.0,
            vec![cine("60"), time("100")],
            "CineRate and FrameTime",
        ),
        (
            HIGH,
            (1024, 768),
            25.0,
            vec![cine("25"), time("100")],
            "CineRate and FrameTime",
        ),
        (
            HIGH,
            (640, 480),
            25.0,
            vec![cine("25"), time("100")],
            "CineRate and FrameTime",
        ),
    ] {
        for h264 in [true, false] {
            let message = refused(uid, size, fps, &written, h264);
            assert!(
                message.contains(&format!("Correct {names} first")) && message.contains(HTJ2K),
                "{written:?}: {message}"
            );
            assert!(
                !message.contains("H.264") && !message.contains("FFmpeg"),
                "{written:?}: {message}"
            );
        }
    }
    // Timing that only `.101` cannot signal still has H.264 to go to.
    for written in [
        vec![cine("24")],
        vec![cine("24"), time("41.67")],
        vec![cine("10"), time("100"), vector("100")],
    ] {
        let message = refused(HIGH, hd, 24.0, &written, true);
        assert!(
            message.contains(H264) && message.contains(HTJ2K) && !message.contains("Correct"),
            "{written:?}: {message}"
        );
    }
    // An image that no video syntax takes is none after a correction either.
    let message = refused(MAIN, (1023, 767), 25.0, &[cine("25"), time("100")], true);
    assert!(
        message.contains(HTJ2K) && !message.contains("Correct"),
        "{message}"
    );
}

/// FrameTimeVector of more than 65,534 bytes is UN in a file of explicit VR (PS3.3 C.7.6.5).
#[test]
fn a_frame_time_vector_stored_as_un_is_read() {
    let un = |object: &mut DefaultDicomObject, increment: &str, count: usize| {
        let text = format!("0{}", format!("\\{increment}").repeat(count - 1));
        object.put(DataElement::new(
            tags::FRAME_TIME_VECTOR,
            VR::UN,
            PrimitiveValue::from(text.into_bytes()),
        ));
    };
    for (increment, rate) in [
        ("40", (25, 1)),
        ("33.33", (30, 1)),
        ("33.37", (30000, 1001)),
    ] {
        let mut source = cine(1280, 720, 1, 2);
        un(&mut source, increment, 30_000);
        // As it comes from a file.
        let source = read_dicom_bytes(write_dicom_bytes(&mut source).unwrap()).unwrap();
        assert_eq!(source.get(tags::FRAME_TIME_VECTOR).unwrap().vr(), VR::UN);
        assert_eq!(signalled_rate(&to(&source, HIGH)), rate, "{increment}");
    }
    let mut source = cine(1280, 720, 1, 2);
    un(&mut source, "100", 30_000);
    let message = refusal(&source, HIGH);
    assert!(
        message.contains("FrameTimeVector (29999 values") && message.contains("is 100\\100"),
        "{message}"
    );
    // It is counted in values, not in bytes.
    let mut object = clip("ipb_closed");
    un(&mut object, "40", 36);
    assert_eq!(video_frame_count_note(&object), None);
    un(&mut object, "40", 30_000);
    let note = video_frame_count_note(&object).unwrap();
    assert!(note.contains("still describes 30000 frames"), "{note}");
}

/// A refused `.100` is told to use `.101` where the attributes fit it, as before: High Level takes
/// the rate as the attributes write it, so does the advice.
#[test]
fn a_refusal_of_main_level_advises_high_level_by_the_attributes() {
    let attributes = |cine_rate: Option<&str>, frame_time: &str| {
        let mut source = cine(1280, 720, 1, 2);
        if let Some(rate) = cine_rate {
            put_text(&mut source, tags::CINE_RATE, VR::IS, rate);
        }
        put_text(&mut source, tags::FRAME_TIME, VR::DS, frame_time);
        source
    };
    for value in ["33.33", "16.67"] {
        let message = refusal(&attributes(None, value), MAIN);
        assert!(message.contains(HIGH), "{value}: {message}");
    }
    let message = refusal(&attributes(Some("30"), "100"), MAIN);
    assert!(!message.contains(HIGH), "{message}");

    // `.101` has square pixels only, so it is no advice for others.
    for (ratio, square) in [
        ("1\\1", true),
        ("2\\2", true),
        ("4\\3", false),
        ("1\\2", false),
    ] {
        for rate in ["40", "33.33"] {
            let mut source = attributes(None, rate);
            put_text(&mut source, tags::PIXEL_ASPECT_RATIO, VR::IS, ratio);
            let message = refusal(&source, MAIN);
            assert_eq!(message.contains(HIGH), square, "{ratio}: {message}");
            assert_eq!(message.contains(HTJ2K), !square, "{ratio}: {message}");
        }
    }
}

/// What comes of the attributes of a file, all of them: `.101` signals the one rate that every one
/// of them fits, and the attributes are left as they were.
#[test]
fn high_level_checks_every_recorded_rate() {
    let attributes = |pairs: &[(&str, &str)]| {
        let mut source = cine(1280, 720, 1, 2);
        for (name, value) in pairs {
            let (tag, vr) = match *name {
                "CineRate" => (tags::CINE_RATE, VR::IS),
                "FrameTime" => (tags::FRAME_TIME, VR::DS),
                _ => (tags::FRAME_TIME_VECTOR, VR::DS),
            };
            put_text(&mut source, tag, vr, value);
        }
        source
    };
    for (pairs, signalled) in [
        (vec![("CineRate", "30")], (30, 1)),
        (vec![("FrameTime", "33.33")], (30, 1)),
        (vec![("CineRate", "30"), ("FrameTime", "33.33")], (30, 1)),
        (
            vec![("CineRate", "30"), ("FrameTime", "33.37")],
            (30000, 1001),
        ),
        (
            vec![("CineRate", "60"), ("FrameTimeVector", "0\\16.7\\16.6")],
            (60, 1),
        ),
    ] {
        let source = attributes(&pairs);
        let encoded = to(&source, HIGH);
        assert_eq!(signalled_rate(&encoded), signalled, "{pairs:?}");
        for (name, value) in &pairs {
            let tag = match *name {
                "CineRate" => tags::CINE_RATE,
                "FrameTime" => tags::FRAME_TIME,
                _ => tags::FRAME_TIME_VECTOR,
            };
            assert_eq!(text(&encoded, tag).as_deref(), Some(*value));
        }
    }
    for pairs in [
        vec![("CineRate", "30"), ("FrameTime", "100")],
        vec![("CineRate", "25"), ("FrameTime", "33.33")],
        vec![("CineRate", "24")],
        vec![("FrameTime", "20.4")],
        vec![("FrameTime", "33.3"), ("FrameTimeVector", "0\\40\\40")],
    ] {
        let message = refusal(&attributes(&pairs), HIGH);
        assert!(message.contains("8.2.6"), "{pairs:?}: {message}");
        for (name, _) in &pairs {
            assert!(
                message.contains(name) || pairs.len() == 1,
                "{pairs:?}: {message}"
            );
        }
    }
    // Main Level keeps its order: the first recorded rate, and the rest is not looked at.
    let mut main = cine(320, 240, 1, 2);
    put_text(&mut main, tags::CINE_RATE, VR::IS, "25");
    put_text(&mut main, tags::FRAME_TIME, VR::DS, "100");
    assert_eq!(signalled_rate(&to(&main, MAIN)), (25, 1));
}

/// Without a recorded rate nothing disagrees with the 25 in the stream, so High Level takes the
/// file as it does Main Level.
#[test]
fn high_level_without_a_rate_signals_25() {
    let source = cine(1280, 720, 1, 2);
    let encoded = to(&source, HIGH);
    assert_eq!(signalled_rate(&encoded), (25, 1));
    assert_eq!(text(&encoded, tags::CINE_RATE), None);
    assert_eq!(text(&encoded, tags::FRAME_TIME), None);
    // One image has no rate to disagree with.
    let mut still = cine(1280, 720, 1, 1);
    put_text(&mut still, tags::CINE_RATE, VR::IS, "10");
    assert_eq!(signalled_rate(&to(&still, HIGH)), (25, 1));
}

/// 60 a second is too fast for `.100`, also when only FrameTime or FrameTimeVector says so.
#[test]
fn the_recorded_rate_decides() {
    for (tag, vr, value, shown) in [
        (tags::CINE_RATE, VR::IS, "60", "60"),
        (tags::FRAME_TIME, VR::DS, "16.67", "59.988"),
        (tags::FRAME_TIME_VECTOR, VR::DS, "0\\16.67\\16.66", "60.006"),
    ] {
        let mut source = cine(320, 240, 1, 3);
        put_text(&mut source, tag, vr, value);
        let message = refusal(&source, MAIN);
        assert!(message.contains(&format!("not {shown} for")), "{message}");
        assert!(message.contains(H264), "{message}");
    }
}

#[test]
fn no_usable_timing_means_25() {
    for value in [None, Some("0"), Some("-5"), Some("junk"), Some("inf")] {
        let mut source = cine(320, 240, 1, 3);
        if let Some(value) = value {
            put_text(&mut source, tags::CINE_RATE, VR::IS, value);
            put_text(&mut source, tags::FRAME_TIME, VR::DS, value);
        }
        let encoded = to(&source, MAIN);
        assert_eq!(signalled_rate(&encoded), (25, 1), "{value:?}");
        // Nothing is made up.
        assert_eq!(text(&encoded, tags::CINE_RATE).as_deref(), value);
        assert_eq!(text(&encoded, tags::FRAME_TIME).as_deref(), value);
    }
    // One image has no rate, whatever the file says.
    let mut still = cine(320, 240, 3, 1);
    put_text(&mut still, tags::CINE_RATE, VR::IS, "60");
    assert_eq!(signalled_rate(&to(&still, MAIN)), (25, 1));
}

#[test]
fn stream_frame_count_wins() {
    for (declared, held_back) in [("999", "963"), ("5", "5"), ("0", "0"), ("junk", "junk")] {
        let mut object = clip("ipb_closed");
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        let note = video_frame_count_note(&object).expect("a note");
        assert!(note.contains(declared) && note.contains("36"), "{note}");
        assert!(note.contains(held_back), "{note}");
        assert_eq!(note.contains("missing"), declared == "999", "{note}");

        let native = to(&object, EXPLICIT);
        assert_eq!(text(&native, tags::NUMBER_OF_FRAMES).unwrap(), "36");
        assert_eq!(pixels(&native).len(), 36 * 352 * 288 * 3);
        let options = RenderPipelineOptions::default();
        let all = render_all_dicom_frames(&object, RenderOutputFormat::Raw, &options).unwrap();
        assert_eq!(all.len(), 36);
        let movie = render_all_dicom_video_frames(&object, &options).unwrap();
        assert_eq!(movie.len(), 36);
        assert!(raw_frame(&object, 35).unwrap() == all[35].bytes);
        assert!(matches!(
            raw_frame(&object, 36),
            Err(RenderError::InvalidFrameIndex {
                requested: 36,
                number_of_frames: 36
            })
        ));
        // Also from one video syntax to the other.
        let again = to(&object, "1.2.840.10008.1.2.1");
        let encoded = to(&again, MAIN);
        assert_eq!(text(&encoded, tags::NUMBER_OF_FRAMES).unwrap(), "36");
        assert_eq!(video_frame_count_note(&encoded), None);
    }

    let mut object = clip("ipb_closed");
    assert_eq!(video_frame_count_note(&object), None);
    object.remove_element(tags::NUMBER_OF_FRAMES);
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains("no NumberOfFrames"), "{note}");
    assert!(note.contains("36"), "{note}");
    assert_eq!(
        text(&to(&object, EXPLICIT), tags::NUMBER_OF_FRAMES).unwrap(),
        "36"
    );

    // One frame and no attribute agree; images and native pixels have no stream.
    let still = to(&read("us.dcm"), MAIN);
    assert_eq!(text(&still, tags::NUMBER_OF_FRAMES), None);
    assert_eq!(video_frame_count_note(&still), None);
    assert_eq!(
        text(&to(&still, EXPLICIT), tags::NUMBER_OF_FRAMES),
        None,
        "nothing to correct"
    );
    assert_eq!(video_frame_count_note(&read("us2.dcm")), None);
}

#[test]
fn truncated_file() {
    let object = clip("truncated");
    assert_eq!(raw_frame(&object, 0).unwrap().len(), 352 * 288 * 3);
    let message = refusal(&object, EXPLICIT);
    assert!(message.contains("frame 20"), "{message}");
    let options = RenderPipelineOptions::default();
    for message in [
        render_all_dicom_frames(&object, RenderOutputFormat::Raw, &options).map(|_| ()),
        render_all_dicom_video_frames(&object, &options).map(|_| ()),
        raw_frame(&object, 20).map(|_| ()),
    ]
    .map(|result| result.unwrap_err().to_string())
    {
        assert!(message.contains("frame 20"), "{message}");
    }
}

/// Damage in the middle: the frames around it can be had, the whole cannot, and what comes after it
/// is not even looked at.
#[test]
fn a_damaged_frame_ends_the_conversion_there() {
    let object = clip("flipped");
    counters::reset();
    let message = refusal(&object, EXPLICIT);
    assert!(message.contains("frame 11"), "{message}");
    assert_eq!(counters::frames_kept(), 11);

    let message = raw_frame(&object, 11).unwrap_err().to_string();
    assert!(message.contains("frame 11"), "{message}");
    let intact = clip("ipb_closed");
    assert!(raw_frame(&object, 30).unwrap() == raw_frame(&intact, 30).unwrap());
}

/// A transport stream with one packet cut out.
#[test]
fn an_incomplete_track_gives_single_frames_only() {
    let mut object = clip("ipb_closed_ts");
    let mut stream = fragments(&object).concat();
    // The last segment is hit, so the first stays whole.
    let packet = stream.len() / 188 * 3 / 4 * 188;
    stream.drain(packet..packet + 188);
    if stream.len() % 2 == 1 {
        stream.push(0);
    }
    set_fragments(&mut object, Vec::new(), vec![stream]);

    counters::reset();
    let message = refusal(&object, EXPLICIT);
    assert!(message.contains("incomplete"), "{message}");
    assert_eq!(counters::segments_decoded(), 0, "there is no use decoding");
    let whole = clip("ipb_closed");
    assert!(raw_frame(&object, 0).unwrap() == raw_frame(&whole, 0).unwrap());
    // Frame numbers may be off from here on, so whoever renders one is told.
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains("incomplete"), "{note}");
    // A damaged frame is an error here, not a guess.
    assert!(!note.contains("itself"), "{note}");
}

#[test]
fn one_frame_is_not_the_whole_video() {
    let object = clip("ipb_closed");
    for frame in [0, 17, 35] {
        counters::reset();
        raw_frame(&object, frame).unwrap();
        assert_eq!(counters::segments_decoded(), 1, "frame {frame}");
    }
    counters::reset();
    to(&object, EXPLICIT);
    assert!(counters::segments_decoded() > 1);
}

/// What differs from the attributes is scaled to them, as FFmpeg was told to.
#[test]
fn frames_are_scaled_to_rows_and_columns() {
    let mut object = clip("ipb_closed");
    let original = raw_frame(&object, 3).unwrap();
    put_number(&mut object, tags::ROWS, 144);
    put_number(&mut object, tags::COLUMNS, 176);
    let native = to(&object, EXPLICIT);
    let all = pixels(&native);
    let frame_len = 176 * 144 * 3;
    assert_eq!(all.len(), 36 * frame_len);
    let small = raw_frame(&object, 3).unwrap();
    assert!(small == all[3 * frame_len..4 * frame_len]);
    let halved: Vec<u8> = (0..144 * 176 * 3)
        .map(|i| {
            let (y, x, c) = (i / (176 * 3), i / 3 % 176, i % 3);
            let at = |y: usize, x: usize| u32::from(original[(y * 352 + x) * 3 + c]);
            let sum = at(2 * y, 2 * x)
                + at(2 * y, 2 * x + 1)
                + at(2 * y + 1, 2 * x)
                + at(2 * y + 1, 2 * x + 1);
            (sum / 4) as u8
        })
        .collect();
    assert!(psnr(&small, &halved) > 25.0, "{}", psnr(&small, &halved));
}

/// Sizes that cannot be held are an error, not an abort.
#[test]
fn absurd_attributes_are_refused() {
    let mut object = clip("long_gop");
    put_number(&mut object, tags::ROWS, 65535);
    put_number(&mut object, tags::COLUMNS, 65535);
    counters::reset();
    let message = refusal(&object, HTJ2K);
    assert!(message.contains("memory"), "{message}");
    assert_eq!(counters::segments_decoded(), 0);

    for (tag, value, named) in [
        (tags::ROWS, 0, "Rows"),
        (tags::SAMPLES_PER_PIXEL, 2, "SamplesPerPixel"),
    ] {
        let mut object = clip("ipb_closed");
        put_number(&mut object, tag, value);
        let message = refusal(&object, EXPLICIT);
        assert!(message.contains(named), "{message}");
        assert!(raw_frame(&object, 0).is_err());
    }
    let mut object = clip("ipb_closed");
    object.remove_element(tags::COLUMNS);
    assert!(refusal(&object, EXPLICIT).contains("Columns"));
}

/// Video decodes to 8 bits whatever the attributes claim.
#[test]
fn wrong_bit_depth_attributes_are_set_right() {
    let mut object = clip("grey");
    let expected = pixels(&to(&object, EXPLICIT));
    put_number(&mut object, tags::BITS_ALLOCATED, 16);
    put_number(&mut object, tags::BITS_STORED, 12);
    put_number(&mut object, tags::HIGH_BIT, 11);
    let native = to(&object, EXPLICIT);
    assert_eq!(number(&native, tags::BITS_ALLOCATED), Some(8));
    assert_eq!(number(&native, tags::BITS_STORED), Some(8));
    assert_eq!(number(&native, tags::HIGH_BIT), Some(7));
    assert!(pixels(&native) == expected);
    assert!(raw_frame(&object, 2).unwrap() == expected[2 * 352 * 288..3 * 352 * 288]);
}

/// However the colour is stored, the video shows the same picture.
#[test]
fn every_native_colour_layout_is_understood() {
    let interleaved = cine(320, 240, 3, 2);
    let reference = pixels(&to(&to(&interleaved, MAIN), EXPLICIT));
    let source = pixels(&interleaved);
    let frame_len = 320 * 240 * 3;
    let planar = |data: &[u8]| -> Vec<u8> {
        data.chunks(frame_len)
            .flat_map(|f| (0..3).flat_map(|c| f.iter().copied().skip(c).step_by(3)))
            .collect()
    };
    let ybr: Vec<u8> = source
        .chunks(3)
        .flat_map(|p| {
            let [r, g, b] = [p[0], p[1], p[2]].map(f64::from);
            [
                0.299 * r + 0.587 * g + 0.114 * b,
                128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b,
                128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b,
            ]
            .map(|v| v.round().clamp(0.0, 255.0) as u8)
        })
        .collect();
    let ybr_422: Vec<u8> = ybr
        .chunks(6)
        .flat_map(|p| [p[0], p[3], p[1], p[2]])
        .collect();

    for (photometric, planar_configuration, data) in [
        ("RGB", 1, planar(&source)),
        ("YBR_FULL", 0, ybr.clone()),
        ("YBR_FULL", 1, planar(&ybr)),
        ("YBR_FULL_422", 0, ybr_422),
    ] {
        let mut object = interleaved.clone();
        put_text(
            &mut object,
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            photometric,
        );
        put_number(
            &mut object,
            tags::PLANAR_CONFIGURATION,
            planar_configuration,
        );
        put_pixels(&mut object, data);
        let encoded = to(&object, MAIN);
        assert_eq!(number(&encoded, tags::PLANAR_CONFIGURATION), Some(0));
        let quality = psnr(&reference, &pixels(&to(&encoded, EXPLICIT)));
        assert!(
            quality > 38.0,
            "{photometric} {planar_configuration}: {quality:.1} dB"
        );
    }
}

/// What video cannot say is refused, not turned into another picture.
#[test]
fn images_that_video_cannot_hold_are_refused() {
    let grey = cine(320, 240, 1, 2);
    for (tag, vr, value, named) in [
        (
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            "MONOCHROME1",
            "MONOCHROME1",
        ),
        (
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            "PALETTE COLOR",
            "PALETTE COLOR",
        ),
    ] {
        let mut object = grey.clone();
        put_text(&mut object, tag, vr, value);
        let message = refusal(&object, MAIN);
        assert!(
            message.contains(named) && message.contains(HTJ2K),
            "{message}"
        );
    }
    let mut signed = grey.clone();
    put_number(&mut signed, tags::PIXEL_REPRESENTATION, 1);
    assert!(refusal(&signed, MAIN).contains("signed"));

    let message = refusal(&read("mr_small.dcm"), MAIN);
    assert!(
        message.contains("8-bit") && message.contains("16"),
        "{message}"
    );

    let mut short = grey.clone();
    put_text(&mut short, tags::NUMBER_OF_FRAMES, VR::IS, "3");
    assert!(refusal(&short, MAIN).contains("too short"));
}

/// Bits above BitsStored are no part of the sample.
#[test]
fn bits_above_bits_stored_are_left_out() {
    let mut object = cine(320, 240, 1, 1);
    let clean: Vec<u8> = pixels(&object).iter().map(|v| v & 0x7F).collect();
    put_number(&mut object, tags::BITS_STORED, 7);
    put_number(&mut object, tags::HIGH_BIT, 6);
    put_pixels(&mut object, clean.iter().map(|v| v | 0x80).collect());
    let back = to(&to(&object, MAIN), EXPLICIT);
    assert!(psnr(&clean, &pixels(&back)) > 35.0);
}

#[test]
fn transfer_syntax_support_says_what_is_built_in() {
    let support = list_transfer_syntax_support();
    let entry = |uid: &str| support.iter().find(|e| e.uid == uid).unwrap();
    for uid in [MAIN, HIGH] {
        assert!(entry(uid).can_decode_pixel_data && entry(uid).can_encode_pixel_data);
        assert!(can_encode_transfer_syntax(uid));
        assert_eq!(video_engine_name_for(uid), Some("builtin"));
    }
    for base in 100..=106 {
        let uid = format!("1.2.840.10008.1.2.4.{base}.1");
        assert!(is_mpeg_transfer_syntax(&uid), "{uid}");
        assert!(!entry(&uid).can_encode_pixel_data, "{uid}");
        assert!(!can_encode_transfer_syntax(&uid), "{uid}");
        assert!(!mpeg::can_encode_video(&uid), "{uid}");
        let native = base < 102;
        assert!(entry(&uid).can_decode_pixel_data || !native, "{uid}");
        if native {
            assert_eq!(video_engine_name_for(&uid), Some("builtin"));
        }
        let message = refusal(&cine(320, 240, 3, 1), &uid);
        let without = format!("1.2.840.10008.1.2.4.{base}");
        assert!(message.contains(&format!("{without} instead")), "{message}");
    }
    for uid in ["1.2.840.10008.1.2.4.107.1", "1.2.840.10008.1.2.4.1001"] {
        assert!(!is_mpeg_transfer_syntax(uid));
    }
}

/// The size is known before the first frame is decoded, and then so is that no file can hold it.
#[test]
fn a_conversion_to_native_beyond_4_gib_is_refused_first() {
    let mut object = clip("ipb_closed");
    put_number(&mut object, tags::ROWS, 6400);
    put_number(&mut object, tags::COLUMNS, 6400);
    counters::reset();
    let message = refusal(&object, EXPLICIT);
    assert!(message.contains("4 GiB"), "{message}");
    assert_eq!(counters::segments_decoded(), 0);
    let boxes: [super::BoundingBox; 0] = [];
    let redacted =
        super::redact_dicom_pixels_to_transfer_syntax(&object, EXPLICIT, &boxes, [0, 0, 0]);
    let message = redacted.map(|_| ()).unwrap_err().to_string();
    assert!(message.contains("4 GiB"), "{message}");
    assert_eq!(counters::segments_decoded(), 0);
    // One frame is small enough.
    assert_eq!(raw_frame(&object, 0).unwrap().len(), 6400 * 6400 * 3);
}

/// The number of histograms is the number of frames, so it must be the true one.
#[test]
fn histograms_cover_the_frames_that_are_there() {
    for declared in ["5", "36", "999"] {
        let mut object = clip("ipb_closed");
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        let all = super::compute_instance_histograms(&object, &Default::default()).unwrap();
        assert_eq!(all.last().unwrap().frame_index, 35, "{declared}");
    }
}

/// What comes after the decoding reads NumberOfFrames more strictly, so it gets the plain number.
#[test]
fn number_of_frames_is_written_plainly() {
    for declared in ["36\0", " 36 ", "36\\36"] {
        let mut object = clip("ipb_closed");
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        // Padding is nothing to talk about.
        let note = video_frame_count_note(&object);
        assert_eq!(note.is_some(), declared.contains('\\'), "{note:?}");
        for uid in [EXPLICIT, HTJ2K, JPEG, MAIN] {
            // MAIN is what it already is, so that goes by way of native.
            let source = if uid == MAIN {
                to(&object, EXPLICIT)
            } else {
                object.clone()
            };
            let converted = to(&source, uid);
            let count = converted.element(tags::NUMBER_OF_FRAMES).unwrap();
            assert_eq!(count.to_str().unwrap(), "36", "{declared:?} to {uid}");
            if uid == HTJ2K || uid == JPEG {
                assert_eq!(fragments(&converted).len(), 36, "{declared:?} to {uid}");
            }
        }
    }
}

/// Native pixel data with more frames than NumberOfFrames says would lose them without a word.
#[test]
fn frames_beyond_number_of_frames_are_not_dropped() {
    let source = cine(320, 240, 1, 4);
    for declared in [Some("3"), Some("0"), Some("junk"), None] {
        let mut object = source.clone();
        match declared {
            Some(text) => put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, text),
            None => {
                object.remove_element(tags::NUMBER_OF_FRAMES);
            }
        }
        let message = refusal(&object, MAIN);
        assert!(
            message.contains("4 frames") && message.contains("NumberOfFrames"),
            "{message}"
        );
        assert!(message.contains(declared.unwrap_or("no ")), "{message}");
    }

    // Bytes after the last frame that make no whole frame are left out on purpose, also where they
    // are more than the one byte that DICOM pads with: real files have them.
    let exact = cine(16, 16, 1, 2);
    let expected = fragments(&to(&exact, MAIN));
    for length in [513, 514, 767] {
        let mut longer = exact.clone();
        let mut data = pixels(&exact);
        data.truncate(512);
        data.resize(length, 0xAA);
        put_pixels(&mut longer, data);
        assert!(fragments(&to(&longer, MAIN)) == expected, "{length}");
    }
    let mut padded = source.clone();
    let mut data = pixels(&source);
    data.resize(5 * 320 * 240 - 2, 0);
    put_pixels(&mut padded, data);
    assert_eq!(video_frame_count_note(&to(&padded, MAIN)), None);
    assert_eq!(
        text(&to(&padded, MAIN), tags::NUMBER_OF_FRAMES).unwrap(),
        "4"
    );
}

#[test]
fn the_note_names_per_frame_attributes_that_do_not_match() {
    let with = |frames: &str, times: usize, groups: usize| {
        let mut object = clip("ipb_closed");
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, frames);
        let times = vec!["40"; times].join("\\");
        put_text(&mut object, tags::FRAME_TIME_VECTOR, VR::DS, &times);
        let items = vec![dcmnorm_object::InMemDicomObject::new_empty(); groups];
        object.put(DataElement::new(
            tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
            VR::SQ,
            dcmnorm_core::value::DataSetSequence::from(items),
        ));
        object
    };
    assert_eq!(video_frame_count_note(&with("36", 36, 36)), None);

    let wrong = with("50", 50, 49);
    let note = video_frame_count_note(&wrong).expect("a note");
    for part in [
        "NumberOfFrames is 50",
        "FrameTimeVector still describes 50 frames",
        "PerFrameFunctionalGroupsSequence still describes 49 frames",
    ] {
        assert!(note.contains(part), "{part} in {note}");
    }
    // They are only named: nobody knows which frames are gone.
    let native = to(&wrong, EXPLICIT);
    let times = text(&native, tags::FRAME_TIME_VECTOR).unwrap();
    assert_eq!(times.split('\\').count(), 50);
    let groups = native.element(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
    assert_eq!(groups.unwrap().items().unwrap().len(), 49);

    // Also when NumberOfFrames itself is right.
    let note = video_frame_count_note(&with("36", 1, 36)).expect("a note");
    assert!(
        note.contains("FrameTimeVector still describes 1 frame"),
        "{note}"
    );
    assert!(!note.contains("1 frames") && !note.contains("NumberOfFrames"));
    assert!(!note.contains("PerFrame"), "{note}");
}

#[test]
fn one_frame_is_singular() {
    let mut object = clip("ipb_closed");
    put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, "37");
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains("1 frame may be missing"), "{note}");
}

/// The H.264 clip in a program stream whose last video packet claims more than there is.
fn h264_that_lost_its_end() -> DefaultDicomObject {
    let mut object = read("video/h264/h264_small.dcm");
    let mp4 = fragments(&object).concat();
    let track = dcmnorm_video::container::elementary_stream(&mp4, VideoCodec::H264).unwrap();
    let mut stream = vec![0, 0, 1, 0xBA, 0x44, 0, 4, 0, 4, 1, 0, 0, 3, 0xF8];
    let mut chunks = track.stream.chunks(60_000).peekable();
    while let Some(chunk) = chunks.next() {
        let missing = if chunks.peek().is_none() { 100 } else { 0 };
        let length = (3 + chunk.len() + missing) as u16;
        stream.extend([0, 0, 1, 0xE0]);
        stream.extend(length.to_be_bytes());
        stream.extend([0x80, 0, 0]);
        stream.extend(chunk);
    }
    set_fragments(&mut object, vec![], vec![stream]);
    object
}

/// As with MPEG-2: one frame can be had despite the loss, the whole cannot.
#[test]
fn h264_with_a_loss_gives_single_frames_only() {
    let object = h264_that_lost_its_end();
    let message = refusal(&object, EXPLICIT);
    assert!(message.contains("incomplete"), "{message}");
    let options = RenderPipelineOptions::default();
    for result in [
        render_all_dicom_frames(&object, RenderOutputFormat::Raw, &options),
        render_all_dicom_video_frames(&object, &options),
    ] {
        let message = result.map(|_| ()).unwrap_err().to_string();
        assert!(message.contains("incomplete"), "{message}");
    }

    if !mpeg_engine_works() {
        eprintln!("skipping the rest: no ffmpeg on PATH");
        return;
    }
    let intact = read("video/h264/h264_small.dcm");
    for frame in [0, 4] {
        assert!(raw_frame(&object, frame).unwrap() == raw_frame(&intact, frame).unwrap());
    }
    assert!(matches!(
        raw_frame(&object, 5),
        Err(RenderError::InvalidFrameIndex {
            requested: 5,
            number_of_frames: 5
        })
    ));
    let itself = "the frame that is rendered may itself be wrong";
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains("incomplete"), "{note}");
    assert!(note.contains(itself), "{note}");
    // As the command does it, with one decoding.
    let (native, note) = super::prepare_video_for_rendering(object.clone(), true).unwrap();
    let note = note.unwrap();
    assert!(note.contains("incomplete"), "{note}");
    // FFmpeg's count may be right and the frame all wrong.
    assert!(note.contains(itself), "{note}");
    assert!(raw_frame(&native, 4).unwrap() == raw_frame(&intact, 4).unwrap());
    assert!(super::prepare_video_for_rendering(object, false).is_err());
}

/// H.264 still goes through FFmpeg: out of its MP4, with the same checks of the frame count, and
/// also when it is fragmentable.
#[test]
fn h264_in_mp4_is_read_by_ffmpeg() {
    if !mpeg_engine_works() {
        eprintln!("skipping: no ffmpeg on PATH");
        return;
    }
    let object = read("video/h264/h264_small.dcm");
    assert_eq!(video_frame_count_note(&object), None);
    let expected = pixels(&to(&object, EXPLICIT));
    assert_eq!(expected.len(), 5 * 64 * 64 * 3);

    let mut wrong = object.clone();
    set_transfer_syntax(&mut wrong, "1.2.840.10008.1.2.4.102.1");
    put_text(&mut wrong, tags::NUMBER_OF_FRAMES, VR::IS, "9");
    let whole = fragments(&wrong).concat();
    let (first, second) = whole.split_at((whole.len() / 3) & !1);
    set_fragments(&mut wrong, vec![], vec![first.to_vec(), second.to_vec()]);
    let note = video_frame_count_note(&wrong).expect("a note");
    assert!(note.contains('9') && note.contains("5 frames"), "{note}");
    let native = to(&wrong, EXPLICIT);
    assert_eq!(text(&native, tags::NUMBER_OF_FRAMES).unwrap(), "5");
    assert_eq!(pixels(&native), expected);
}

/// What `--check-dicom-logic` says of the pixels: each finding's rule and whether it is an error.
fn logic(object: &DefaultDicomObject) -> Vec<(&'static str, bool)> {
    let report = super::check_dicom_logic(object);
    let finding = |f: &super::ConsistencyFinding| (f.rule_id, f.severity == super::Severity::Error);
    let findings = report.findings.iter().map(finding);
    findings
        .filter(|(rule, _)| rule.starts_with("pixel/"))
        .collect()
}

/// PS3.5 puts a whole video into one fragment, so fewer fragments than frames are no fault.
#[test]
fn a_healthy_video_passes_the_logic_check() {
    let mut checked = 0;
    for entry in manifest() {
        if !entry["damaged_frames"].as_array().unwrap().is_empty() {
            continue;
        }
        let name = format!("video/{}", entry["dicom"].as_str().unwrap());
        let mut object = read(&name);
        assert_eq!(logic(&object), [], "{name}");
        // The same in the fragmentable syntax, in two fragments.
        let uid = format!("{}.1", object.meta().transfer_syntax());
        set_transfer_syntax(&mut object, &uid);
        let whole = fragments(&object).concat();
        let (first, second) = whole.split_at((whole.len() / 2) & !1);
        set_fragments(&mut object, vec![], vec![first.to_vec(), second.to_vec()]);
        assert_eq!(logic(&object), [], "{name} as {uid}");
        checked += 1;
    }
    assert!(checked >= 12, "{checked} clips");
    for samples in [1, 3] {
        assert_eq!(logic(&to(&cine(320, 240, samples, 7), MAIN)), []);
    }
}

#[test]
fn the_logic_check_finds_a_wrong_frame_count() {
    const COUNT: &str = "pixel/video-frame-count-mismatch";
    for declared in ["999", "5", "junk"] {
        let mut object = clip("ipb_closed");
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        assert_eq!(logic(&object), [(COUNT, true)], "{declared}");
        let report = super::check_dicom_logic(&object);
        let note = video_frame_count_note(&object).unwrap();
        assert_eq!(report.findings[0].message, note);
    }

    // The count is right, only the times are for another one: every frame is still there.
    let mut object = clip("ipb_closed");
    put_text(&mut object, tags::FRAME_TIME_VECTOR, VR::DS, "40\\40");
    assert_eq!(logic(&object), [(COUNT, false)]);

    // No video at all.
    let mut empty = clip("ipb_closed");
    set_fragments(&mut empty, vec![], vec![]);
    let too_few = "pixel/encapsulated-fragment-count-too-low";
    assert_eq!(logic(&empty), [(too_few, true)]);
}

fn lossy(object: &DefaultDicomObject) -> [Option<String>; 3] {
    [
        tags::LOSSY_IMAGE_COMPRESSION,
        tags::LOSSY_IMAGE_COMPRESSION_RATIO,
        tags::LOSSY_IMAGE_COMPRESSION_METHOD,
    ]
    .map(|tag| text(object, tag))
}

fn some(values: [&str; 3]) -> [Option<String>; 3] {
    values.map(|v| Some(v.to_owned()))
}

/// Native size by encoded size, as the JPEG encoder writes it.
fn ratio(native: &DefaultDicomObject, encoded: &DefaultDicomObject) -> f64 {
    pixels(native).len() as f64 / fragments(encoded).concat().len() as f64
}

#[test]
fn encoded_video_is_marked_as_lossy() {
    for samples in [1, 3] {
        for (uid, columns, rows) in [(MAIN, 320, 240), (HIGH, 1280, 720)] {
            let native = cine(columns, rows, samples, 3);
            let encoded = to(&native, uid);
            let [flag, written, method] = lossy(&encoded);
            assert_eq!(flag.as_deref(), Some("01"));
            assert_eq!(method.as_deref(), Some("ISO_13818_2"));
            let written: f64 = written.unwrap().parse().unwrap();
            let expected = ratio(&native, &encoded);
            assert!((written / expected - 1.0).abs() < 0.001, "{written}");
            // What was lost stays lost.
            assert_eq!(lossy(&to(&encoded, EXPLICIT)), lossy(&encoded));
            assert_eq!(logic(&encoded), []);
        }
    }
}

#[test]
fn earlier_lossy_steps_are_kept_in_step() {
    let marked = |flag: &str, ratios: &str, methods: &str| {
        let mut object = cine(320, 240, 1, 3);
        for (tag, vr, value) in [
            (tags::LOSSY_IMAGE_COMPRESSION, VR::CS, flag),
            (tags::LOSSY_IMAGE_COMPRESSION_RATIO, VR::DS, ratios),
            (tags::LOSSY_IMAGE_COMPRESSION_METHOD, VR::CS, methods),
        ] {
            put_text(&mut object, tag, vr, value);
        }
        // Through a file, so that the values are what a reader makes of them.
        let mut encoded = to(&object, MAIN);
        let bytes = super::write_dicom_bytes(&mut encoded).unwrap();
        let encoded = super::read_dicom_bytes(bytes).unwrap();
        let own = format!("{:.6}", ratio(&object, &encoded));
        let [flag, ratios, methods] = lossy(&encoded).map(Option::unwrap);
        assert_eq!(flag, "01");
        let before = ratios.rsplit_once('\\').map_or("", |(before, last)| {
            let last: f64 = last.parse().unwrap();
            assert!((last / own.parse::<f64>().unwrap() - 1.0).abs() < 0.001);
            before
        });
        (before.to_owned(), methods)
    };
    let pair = |a: &str, b: &str| (a.to_owned(), b.to_owned());
    assert_eq!(
        marked("01", "12.5\\3", "ISO_10918_1\\ISO_15444_1"),
        pair("12.5\\3", "ISO_10918_1\\ISO_15444_1\\ISO_13818_2")
    );
    // The JPEG encoder writes no method. An empty value keeps ours at its own ratio.
    assert_eq!(marked("01", "12.5", ""), pair("12.5", "\\ISO_13818_2"));
    assert_eq!(
        marked("01", "", "ISO_10918_1"),
        pair("", "ISO_10918_1\\ISO_13818_2")
    );
    assert_eq!(marked("00", "", ""), pair("", "ISO_13818_2"));
}

/// A reader that does not know a VR hands the value over as UN bytes.
#[test]
fn earlier_lossy_steps_stored_as_un_are_kept() {
    let mut object = cine(320, 240, 1, 3);
    put_text(&mut object, tags::LOSSY_IMAGE_COMPRESSION, VR::CS, "01");
    for (tag, bytes) in [
        (tags::LOSSY_IMAGE_COMPRESSION_RATIO, &b"12.5\\3 "[..]),
        (
            tags::LOSSY_IMAGE_COMPRESSION_METHOD,
            &b"ISO_10918_1\\ISO_15444_1 "[..],
        ),
    ] {
        object.put(DataElement::new(
            tag,
            VR::UN,
            PrimitiveValue::U8(bytes.to_vec().into()),
        ));
    }
    let encoded = to(&object, MAIN);
    let [_, ratios, methods] = lossy(&encoded).map(Option::unwrap);
    assert!(ratios.starts_with("12.5\\3\\"), "{ratios}");
    assert_eq!(ratios.matches('\\').count(), 2, "{ratios}");
    assert_eq!(methods, "ISO_10918_1\\ISO_15444_1\\ISO_13818_2");
}

/// A video that nobody marked as lossy decodes as it is: no ratio is known, and the attribute's
/// absence means no more than that the file does not say.
#[test]
fn decoding_neither_adds_nor_removes_lossy_marks() {
    let mut unmarked = clip("ipb_closed");
    for tag in [
        tags::LOSSY_IMAGE_COMPRESSION,
        tags::LOSSY_IMAGE_COMPRESSION_RATIO,
        tags::LOSSY_IMAGE_COMPRESSION_METHOD,
    ] {
        unmarked.remove_element(tag);
    }
    assert_eq!(lossy(&to(&unmarked, EXPLICIT)), [None, None, None]);

    let marks = ["01", "12.5\\30", "ISO_10918_1\\ISO_13818_2"];
    let mut object = unmarked;
    put_text(&mut object, tags::LOSSY_IMAGE_COMPRESSION, VR::CS, marks[0]);
    put_text(
        &mut object,
        tags::LOSSY_IMAGE_COMPRESSION_RATIO,
        VR::DS,
        marks[1],
    );
    put_text(
        &mut object,
        tags::LOSSY_IMAGE_COMPRESSION_METHOD,
        VR::CS,
        marks[2],
    );
    assert_eq!(lossy(&to(&object, EXPLICIT)), some(marks));
    assert_eq!(lossy(&to(&object, HTJ2K)), some(marks));
}

/// Encoding through FFmpeg marks the video too.
#[test]
fn h264_and_hevc_are_marked_as_lossy() {
    for (uid, name) in [
        (H264, "ISO_14496_10"),
        ("1.2.840.10008.1.2.4.107", "ISO_23008_2"),
    ] {
        if !can_encode_transfer_syntax(uid) {
            eprintln!("skipping {uid}: no encoder here");
            continue;
        }
        let native = cine(320, 240, 3, 3);
        let encoded = to(&native, uid);
        let [flag, written, method] = lossy(&encoded);
        assert_eq!(flag.as_deref(), Some("01"));
        assert_eq!(method.as_deref(), Some(name));
        let written: f64 = written.unwrap().parse().unwrap();
        assert!((written / ratio(&native, &encoded) - 1.0).abs() < 0.001);
        assert_eq!(lossy(&to(&encoded, EXPLICIT)), lossy(&encoded));
        assert_eq!(logic(&encoded), []);
    }
}

/// A target that is only read is refused before the video is decoded for it.
#[test]
fn a_fragmentable_target_is_refused_at_once() {
    for uid in ["1.2.840.10008.1.2.4.100.1", "1.2.840.10008.1.2.4.102.1"] {
        counters::reset();
        let message = refusal(&clip("ipb_closed"), uid);
        assert!(message.contains("does not write it"), "{message}");
        assert_eq!(counters::segments_decoded(), 0, "{uid}");
    }
}

fn mpeg_engine_works() -> bool {
    cfg!(feature = "ffmpeg-codec-linked") || super::io::ffmpeg_available()
}

/// Bytes that are no MPEG-2, or valid MPEG-2 that is not read, are not silent in the logic check.
#[test]
fn the_logic_check_reports_a_stream_that_cannot_be_read() {
    const UNREADABLE: &str = "pixel/video-stream-unreadable";
    let with_stream = |stream: Vec<u8>| {
        let mut object = clip("ipb_closed");
        set_fragments(&mut object, vec![], vec![stream]);
        object
    };
    let junk = with_stream(vec![0x55; 4000]);
    assert_eq!(logic(&junk), [(UNREADABLE, true)]);
    let message = &super::check_dicom_logic(&junk).findings[0].message;
    assert!(message.contains("can't be read"), "{message}");

    // Another codec's stream under an MPEG-2 transfer syntax.
    let h264 = fragments(&read("video/h264/h264_small.dcm")).concat();
    assert_eq!(logic(&with_stream(h264)), [(UNREADABLE, true)]);

    // Valid, but 4:2:2 (chroma_format 2 in the sequence extension), which is not read.
    let mut stream = fragments(&clip("ipb_closed")).concat();
    let at = stream
        .windows(4)
        .position(|w| w == [0, 0, 1, 0xB5])
        .unwrap();
    assert_eq!(stream[at + 4] >> 4, 1, "a sequence extension");
    stream[at + 5] = (stream[at + 5] & !0x06) | 0x04;
    assert_eq!(logic(&with_stream(stream)), [(UNREADABLE, false)]);

    // MPEG-1 (no sequence extension: here the extensions become user data) is another codec, not
    // MPEG-2 that is not read.
    let mut mpeg1 = fragments(&clip("ipb_closed")).concat();
    let mut turned = 0;
    for at in 0..mpeg1.len() - 4 {
        if mpeg1[at..at + 4] == [0, 0, 1, 0xB5] {
            mpeg1[at + 3] = 0xB2;
            turned += 1;
        }
    }
    assert!(turned > 0);
    let mpeg1 = with_stream(mpeg1);
    assert_eq!(logic(&mpeg1), [(UNREADABLE, true)]);
    let message = &super::check_dicom_logic(&mpeg1).findings[0].message;
    assert!(message.contains("MPEG-1"), "{message}");
    // The finding is about the stream, not NumberOfFrames.
    let finding = &super::check_dicom_logic(&mpeg1).findings[0];
    assert_eq!(finding.tags, vec![tags::PIXEL_DATA]);
    // Still refused when converting, with a message that names MPEG-1.
    let said = refusal(&mpeg1, EXPLICIT);
    assert!(said.contains("MPEG-1"), "{said}");

    // What is healthy stays silent.
    assert_eq!(logic(&clip("ipb_closed")), []);
}

/// `object` with windows in functional groups only: window n of `window_of` for each of the first
/// `per_frame` frames, and that of number `shared` for all others, if any.
fn with_grouped_windows(
    mut object: DefaultDicomObject,
    per_frame: usize,
    shared: Option<usize>,
) -> DefaultDicomObject {
    let sequence = |tag, items: Vec<InMemDicomObject>| {
        DataElement::new(tag, VR::SQ, DataSetSequence::from(items))
    };
    let ds = |tag, value: String| DataElement::new(tag, VR::DS, PrimitiveValue::from(value));
    for tag in [
        tags::WINDOW_CENTER,
        tags::WINDOW_WIDTH,
        tags::RESCALE_SLOPE,
        tags::RESCALE_INTERCEPT,
    ] {
        object.remove_element(tag);
    }
    let group = |n: usize| {
        let (center, width) = window_of(n);
        let window = InMemDicomObject::from_element_iter([
            ds(tags::WINDOW_CENTER, center.to_string()),
            ds(tags::WINDOW_WIDTH, width.to_string()),
        ]);
        let rescale = InMemDicomObject::from_element_iter([
            ds(tags::RESCALE_INTERCEPT, (10 * n).to_string()),
            ds(tags::RESCALE_SLOPE, "1".to_owned()),
        ]);
        InMemDicomObject::from_element_iter([
            sequence(tags::FRAME_VOILUT_SEQUENCE, vec![window]),
            sequence(tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE, vec![rescale]),
        ])
    };
    if per_frame > 0 {
        object.put(sequence(
            tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
            (0..per_frame).map(group).collect(),
        ));
    }
    if let Some(n) = shared {
        object.put(sequence(
            tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
            vec![group(n)],
        ));
    }
    object
}

fn window_of(n: usize) -> (f64, f64) {
    (60.0 + 40.0 * n as f64, 30.0 + 50.0 * n as f64)
}

/// A frame decoded on its own is still frame n of the file, whose window and rescale it takes.
#[test]
fn a_single_frame_has_its_own_window() {
    const JPEG_LS: &str = "1.2.840.10008.1.2.4.80";
    // JPEG-LS is only in builds that have its codec.
    let mut targets = vec![MAIN, HTJ2K];
    if cfg!(feature = "jpeg-ls-codec") {
        targets.push(JPEG_LS);
    }
    // The items for each frame, the shared one, and which of these each of the 4 frames takes.
    for (per_frame, shared, expected) in [
        (4, None, [0, 1, 2, 3]),
        (0, Some(2), [2, 2, 2, 2]),
        (2, Some(3), [0, 1, 3, 3]),
    ] {
        let native = with_grouped_windows(cine(320, 240, 1, 4), per_frame, shared);
        for &uid in &targets {
            let object = to(&native, uid);
            let decoded = to(&object, EXPLICIT);
            for (frame_index, group) in expected.into_iter().enumerate() {
                let options = RenderPipelineOptions {
                    frame_index,
                    ..Default::default()
                };
                // The same pixels without the groups, their values taken into the window.
                let mut bare = decoded.clone();
                bare.remove_element(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
                bare.remove_element(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE);
                let (center, width) = window_of(group);
                let explicit = RenderPipelineOptions {
                    window_center: Some(center - 10.0 * group as f64),
                    window_width: Some(width),
                    ..options.clone()
                };
                let render = |object, options| {
                    let frame = render_dicom_frame_pixels(object, options);
                    frame.unwrap().bytes
                };
                let one = render(&object, &options);
                let what = format!("{uid}: frame {frame_index} of {per_frame} {shared:?}");
                assert!(one == render(&decoded, &options), "{what}");
                assert!(one == render(&bare, &explicit), "{what}");
            }
        }
    }
    // With fewer items than frames and nothing shared, the others have no window.
    if cfg!(feature = "jpeg-ls-codec") {
        let object = to(
            &with_grouped_windows(cine(320, 240, 1, 4), 2, None),
            JPEG_LS,
        );
        let options = RenderPipelineOptions {
            frame_index: 3,
            ..Default::default()
        };
        let mut bare = object.clone();
        bare.remove_element(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
        let render = |object| render_dicom_frame_pixels(object, &options).unwrap().bytes;
        assert!(render(&object) == render(&bare));
    }
}

/// Rows and Columns are the file's claim, and a small stream must not make a huge image of them.
#[test]
fn rows_and_columns_have_the_limits_of_the_stream() {
    for (rows, columns, fits) in [(8192, 16, true), (16, 8193, false), (8193, 16, false)] {
        let mut object = clip("intra");
        put_number(&mut object, tags::ROWS, rows);
        put_number(&mut object, tags::COLUMNS, columns);
        assert_eq!(raw_frame(&object, 0).is_ok(), fits, "{columns}x{rows}");
        let rules: Vec<_> = logic(&object).into_iter().map(|(rule, _)| rule).collect();
        let reported = rules.contains(&"pixel/video-stream-unreadable");
        assert_eq!(reported, !fits, "{rules:?}");
    }
}

/// PS3.5 8.2.5 and 8.2.6: the Basic Offset Table is empty, with one frame too.
#[test]
fn a_video_of_one_frame_has_no_offsets() {
    let encoded = to(&cine(320, 240, 1, 1), MAIN);
    let element = encoded.element(tags::PIXEL_DATA).unwrap();
    assert_eq!(element.fragments().unwrap().len(), 1);
    assert!(element.offset_table().unwrap().is_empty());
}

/// What counts as one frame when it is encoded must be one for every reader.
#[test]
fn an_unreadable_number_of_frames_is_replaced() {
    for declared in ["0", "junk"] {
        let mut source = cine(320, 240, 1, 1);
        put_text(&mut source, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        let encoded = to(&source, MAIN);
        assert_eq!(text(&encoded, tags::NUMBER_OF_FRAMES).unwrap(), "1");
        assert_eq!(video_frame_count_note(&encoded), None);
    }
    let mut source = cine(320, 240, 1, 1);
    source.remove_element(tags::NUMBER_OF_FRAMES);
    assert_eq!(text(&to(&source, MAIN), tags::NUMBER_OF_FRAMES), None);
}

/// PS3.5 8.2.6: High Level has square pixels, and PixelAspectRatio is absent.
#[test]
fn high_level_video_has_square_pixels() {
    let source = |columns, rows, ratio| {
        let mut source = cine(columns, rows, 1, 1);
        put_text(&mut source, tags::PIXEL_ASPECT_RATIO, VR::IS, ratio);
        source
    };
    let encoded = to(&source(1280, 720, "2\\2"), HIGH);
    assert_eq!(text(&encoded, tags::PIXEL_ASPECT_RATIO), None);
    let message = refusal(&source(1280, 720, "4\\3"), HIGH);
    assert!(
        message.contains("PixelAspectRatio") && message.contains(HTJ2K),
        "{message}"
    );
    // Main Level may have others.
    let encoded = to(&source(320, 240, "4\\3"), MAIN);
    assert_eq!(text(&encoded, tags::PIXEL_ASPECT_RATIO).unwrap(), "4\\3");
}

/// Only the fragmentable syntaxes allow a video in pieces, though it is read either way.
#[test]
fn the_logic_check_finds_a_video_in_pieces() {
    let mut object = clip("ipb_closed");
    let whole = fragments(&object).concat();
    let (first, second) = whole.split_at(1000);
    set_fragments(&mut object, vec![], vec![first.to_vec(), second.to_vec()]);
    assert_eq!(logic(&object), [("pixel/video-fragmented", true)]);
    set_transfer_syntax(&mut object, "1.2.840.10008.1.2.4.100.1");
    assert_eq!(logic(&object), []);

    // PS3.5 8.2.10 and 8.2.11 allow several fragments for HEVC, in the one syntax that it has.
    let mut object = read("video/h264/h264_small.dcm");
    let whole = fragments(&object).concat();
    let (first, second) = whole.split_at(1000);
    set_fragments(&mut object, vec![], vec![first.to_vec(), second.to_vec()]);
    for last in 102..=108 {
        set_transfer_syntax(&mut object, &format!("1.2.840.10008.1.2.4.{last}"));
        let reported = logic(&object).contains(&("pixel/video-fragmented", true));
        assert_eq!(reported, last < 107, "{last}");
    }
}
