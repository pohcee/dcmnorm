//! DICOM video through our own codecs.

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
    render_dicom_frame_pixels, render_dicom_to_recompressed_object, RenderOutputFormat,
    RenderPipelineOptions,
};
use super::types::RenderError;
use super::video::{self, check_label, counters};
use super::{video_conversion_note, video_frame_count_note};

/// H.264, in a file of its own.
#[cfg(feature = "video-h264")]
#[path = "video_h264_tests.rs"]
mod h264;

/// HEVC, too.
#[cfg(feature = "video-hevc")]
#[path = "video_hevc_tests.rs"]
mod hevc;

const EXPLICIT: &str = "1.2.840.10008.1.2.1";
const MAIN: &str = "1.2.840.10008.1.2.4.100";
const HIGH: &str = "1.2.840.10008.1.2.4.101";
const H264: &str = "1.2.840.10008.1.2.4.102";
const H264_42: &str = "1.2.840.10008.1.2.4.104";
const HEVC: &str = "1.2.840.10008.1.2.4.107";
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

/// The frame number in the blocks along the top of a clip's frame.
#[cfg(any(feature = "video-h264", feature = "video-hevc"))]
fn marker(frame: &[u8], width: usize, samples: usize) -> usize {
    (0..16.min(width / 16)).fold(0, |marker, bit| {
        let middle = 8 * width + bit * 16 + 8;
        marker | usize::from(frame[middle * samples] > 126) << bit
    })
}

/// Every clip of a codec that is whole: the size, the attributes and each frame in its place. That
/// covers 10 bits and 4:2:2, fields, all containers and 1088 coded lines for 1080. Returns how many
/// there are.
#[cfg(any(feature = "video-h264", feature = "video-hevc"))]
fn reads_every_clip_of(codec: &str) -> u32 {
    let mut read_clips = 0;
    for entry in manifest() {
        let damaged = !entry["damaged_frames"].as_array().unwrap().is_empty();
        if entry["codec"] != codec || damaged {
            continue;
        }
        let name = entry["dicom"].as_str().unwrap();
        let object = read(&format!("video/{name}"));
        assert_eq!(video_frame_count_note(&object), None, "{name}");
        let native = to(&object, EXPLICIT);
        let size = |key: &str| entry[key].as_u64().unwrap() as usize;
        let (width, height, frames) = (size("width"), size("height"), size("frames"));
        let grey = entry["grey"].as_bool().unwrap();
        let samples = if grey { 1 } else { 3 };
        assert_eq!(
            text(&native, tags::NUMBER_OF_FRAMES).unwrap(),
            frames.to_string(),
            "{name}"
        );
        let expected = if grey { "MONOCHROME2" } else { "RGB" };
        assert_eq!(
            text(&native, tags::PHOTOMETRIC_INTERPRETATION).unwrap(),
            expected,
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
        let all = pixels(&native);
        assert_eq!(all.len(), width * height * samples * frames, "{name}");
        for (n, frame) in all.chunks(all.len() / frames).enumerate() {
            assert_eq!(marker(frame, width, samples), n, "{name}");
        }
        read_clips += 1;
    }
    read_clips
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
        // H.264 can signal every rate, so it has the true one.
        (H264, 1024, 768, 3, 10.0, rate(10, 1)),
        (H264, 1920, 1080, 1, 29.97, rate(30000, 1001)),
        (H264, 1023, 767, 3, 12.5, rate(25, 2)),
        (H264_42, 640, 480, 3, 25.0, rate(25, 1)),
        (H264_42, 1920, 1080, 3, 60.0, rate(60, 1)),
        // But for a rounded FrameTime that would be just beyond the level.
        (H264, 1920, 1080, 3, 1000.0 / 33.0, rate(30, 1)),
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
        // MPEG-2 comes first: it keeps grey as it is.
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
        (MAIN, 1023, 767, 3, 25.0, vec!["1023x767", H264]),
        (
            H264,
            1920,
            1080,
            3,
            60.0,
            vec!["level 4.1", "at 60", H264_42],
        ),
        (H264, 2048, 1152, 3, 30.0, vec!["2048x1152", HTJ2K]),
        (
            H264_42,
            1920,
            1080,
            3,
            100.0,
            vec!["level 4.2", "100", HTJ2K],
        ),
        (H264_42, 6000, 100, 3, 1.0, vec!["6000x100", HTJ2K]),
        // What is beyond H.264's levels has no video syntax to go to.
        (MAIN, 6000, 4000, 1, 25.0, vec!["6000x4000", HTJ2K]),
        (MAIN, 720, 480, 4, 25.0, vec!["SamplesPerPixel", "4"]),
        (H264, 720, 480, 4, 25.0, vec!["SamplesPerPixel", "4"]),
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

#[test]
fn a_refusal_names_a_target_that_works() {
    let source = cine(1024, 768, 1, 2);
    let message = refusal(&source, MAIN);
    for name in ["1024x768", H264, "colour"] {
        assert!(message.contains(name), "{name} in {message}");
    }
    to(&source, H264);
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
    let at =
        |width, height, written: &[Written]| label_written(HIGH, width, height, 3, 25.0, written);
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
        |written: &[Written]| label_written(HIGH, 1280, 720, 3, 25.0, written).unwrap_err();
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
        let message = label_written(HIGH, 1280, 720, 3, 25.0, &time(text)).expect_err(text);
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
    let refused = |uid, (width, height), fps, written: &[Written]| {
        label_written(uid, width, height, 3, fps, written).unwrap_err()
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
        let message = refused(uid, size, fps, &written);
        assert!(
            message.contains(&format!("Correct {names} first")) && message.contains(HTJ2K),
            "{written:?}: {message}"
        );
        assert!(
            !message.contains("H.264") && !message.contains("FFmpeg"),
            "{written:?}: {message}"
        );
    }
    // Timing that only `.101` cannot signal still has H.264 to go to.
    for written in [
        vec![cine("24")],
        vec![cine("24"), time("41.67")],
        vec![cine("10"), time("100"), vector("100")],
    ] {
        let message = refused(HIGH, hd, 24.0, &written);
        assert!(
            message.contains(H264) && message.contains(HTJ2K) && !message.contains("Correct"),
            "{written:?}: {message}"
        );
    }
    // An image that no video syntax takes is none after a correction either.
    let message = refused(MAIN, (6000, 4000), 25.0, &[cine("25"), time("100")]);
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
    let index = video::open(&object).unwrap().index;
    for frame in [0, 17, 35] {
        counters::reset();
        raw_frame(&object, frame).unwrap();
        let segment = &index.segments[index.segment_of(frame as u32).unwrap()];
        let (decoded, most) = (counters::pictures_decoded(), segment.units.len());
        assert!(
            (1..=most).contains(&decoded) && most < 36,
            "{frame}: {decoded}"
        );
        if frame == 0 {
            assert_eq!(decoded, 1);
        }
    }
    counters::reset();
    to(&object, EXPLICIT);
    assert!(counters::segments_decoded() > 1);
}

/// What differs from the attributes is scaled to them.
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
        let native = base < 102 || cfg!(feature = "video-h264");
        assert_eq!(entry(&uid).can_decode_pixel_data, native, "{uid}");
        assert_eq!(video_engine_name_for(&uid), Some("builtin"));
    }
    for uid in [H264, H264_42] {
        assert!(entry(uid).can_encode_pixel_data);
        assert!(can_encode_transfer_syntax(uid) && mpeg::can_encode_video(uid));
    }
    for (read_only, written) in [
        ("100.1", "100"),
        ("101.1", "101"),
        ("102.1", "102"),
        ("103", "102"),
        ("103.1", "102"),
        ("104.1", "104"),
        ("105", "104"),
        ("105.1", "104"),
        ("106", "104"),
        ("106.1", "104"),
    ] {
        let uid = format!("1.2.840.10008.1.2.4.{read_only}");
        assert!(!entry(&uid).can_encode_pixel_data, "{uid}");
        assert!(!can_encode_transfer_syntax(&uid) && !mpeg::can_encode_video(&uid));
        let message = refusal(&cine(320, 240, 3, 1), &uid);
        let instead = format!("1.2.840.10008.1.2.4.{written} instead");
        assert!(message.contains(&instead), "{message}");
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
    // 36 frames of 6400 x 6400 x 3. What is advised must be possible.
    assert!(message.contains("at least 4.5 GB of memory"), "{message}");
    assert!(message.contains("single frames"), "{message}");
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
        for uid in [MAIN, H264] {
            let message = refusal(&object, uid);
            assert!(
                message.contains("4 frames") && message.contains("NumberOfFrames"),
                "{message}"
            );
            assert!(message.contains(declared.unwrap_or("no ")), "{message}");
        }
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

/// An MP4 clip in a program stream whose last video packet claims more than there is.
#[cfg(any(feature = "video-h264", feature = "video-hevc"))]
fn that_lost_its_end(name: &str, codec: VideoCodec) -> DefaultDicomObject {
    let mut object = read(&format!("video/{name}.dcm"));
    let mp4 = fragments(&object).concat();
    let track = dcmnorm_video::container::elementary_stream(&mp4, codec).unwrap();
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
        // The same in the fragmentable syntax, in two fragments. HEVC has no such syntax.
        if entry["codec"] == "hevc" {
            continue;
        }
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

#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn h264_is_marked_as_lossy() {
    for uid in [H264, H264_42] {
        let native = cine(320, 240, 3, 3);
        let encoded = to(&native, uid);
        let [flag, written, method] = lossy(&encoded);
        assert_eq!(flag.as_deref(), Some("01"));
        assert_eq!(method.as_deref(), Some("ISO_14496_10"));
        let written: f64 = written.unwrap().parse().unwrap();
        assert!((written / ratio(&native, &encoded) - 1.0).abs() < 0.001);
        assert_eq!(logic(&encoded), []);
        assert_eq!(lossy(&to(&encoded, EXPLICIT)), lossy(&encoded));
    }
}

/// A target that is only read is refused before the video is decoded for it.
#[test]
fn a_target_that_is_only_read_is_refused_at_once() {
    for uid in [
        "1.2.840.10008.1.2.4.100.1",
        "1.2.840.10008.1.2.4.102.1",
        "1.2.840.10008.1.2.4.103",
        "1.2.840.10008.1.2.4.105",
        "1.2.840.10008.1.2.4.106",
        HEVC,
        "1.2.840.10008.1.2.4.108",
    ] {
        counters::reset();
        let message = refusal(&clip("ipb_closed"), uid);
        assert!(message.contains("does not write it"), "{message}");
        assert_eq!(counters::segments_decoded(), 0, "{uid}");
    }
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

/// The frames of an H.264 object that we wrote, as RGB.
fn h264_frames(object: &DefaultDicomObject) -> Vec<Vec<u8>> {
    let [file] = &fragments(object)[..] else {
        panic!("one fragment");
    };
    assert_eq!(&file[4..8], b"ftyp");
    assert_eq!(video_frame_count_note(object), None);
    let native = to(object, EXPLICIT);
    let size = |tag| usize::from(number(&native, tag).unwrap());
    let frame_len = size(tags::ROWS) * size(tags::COLUMNS) * 3;
    pixels(&native)
        .chunks_exact(frame_len)
        .map(<[u8]>::to_vec)
        .collect()
}

fn as_rgb(grey: &[u8]) -> Vec<u8> {
    grey.iter().flat_map(|&v| [v; 3]).collect()
}

#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn h264_dicom_holds_the_frames_as_colour_in_mp4() {
    for (uid, samples) in [(H264, 1), (H264, 3), (H264_42, 1)] {
        let mut source = cine(320, 240, samples, 12);
        put_text(&mut source, tags::CINE_RATE, VR::IS, "10");
        put_text(&mut source, tags::FRAME_TIME, VR::DS, "100");
        let encoded = to(&source, uid);
        assert_eq!(encoded.meta().transfer_syntax(), uid);
        for (tag, value) in [
            (tags::ROWS, 240),
            (tags::COLUMNS, 320),
            (tags::SAMPLES_PER_PIXEL, 3),
            (tags::PLANAR_CONFIGURATION, 0),
            (tags::BITS_ALLOCATED, 8),
            (tags::BITS_STORED, 8),
            (tags::HIGH_BIT, 7),
            (tags::PIXEL_REPRESENTATION, 0),
        ] {
            assert_eq!(number(&encoded, tag), Some(value), "{tag}");
        }
        for (tag, value) in [
            (tags::PHOTOMETRIC_INTERPRETATION, "YBR_PARTIAL_420"),
            (tags::NUMBER_OF_FRAMES, "12"),
            (tags::CINE_RATE, "10"),
            (tags::FRAME_TIME, "100"),
        ] {
            assert_eq!(text(&encoded, tag).as_deref(), Some(value), "{tag}");
        }
        let element = encoded.element(tags::PIXEL_DATA).unwrap();
        assert!(element.offset_table().unwrap().is_empty());
        assert_eq!(fragments(&encoded)[0].len() % 2, 0);
        assert_eq!(logic(&encoded), []);

        let native = pixels(&source);
        let frames = h264_frames(&encoded);
        assert_eq!(frames.len(), 12);
        for (n, (before, after)) in native
            .chunks_exact(320 * 240 * usize::from(samples))
            .zip(&frames)
            .enumerate()
        {
            let quality = if samples == 1 {
                psnr(&as_rgb(before), after)
            } else {
                // The colours of this pattern change faster than 4:2:0 can follow.
                let grey = |rgb: &[u8]| -> Vec<u8> {
                    let sum = |p: &[u8]| p.iter().map(|&v| u16::from(v)).sum::<u16>();
                    rgb.chunks_exact(3).map(|p| (sum(p) / 3) as u8).collect()
                };
                psnr(&grey(before), &grey(after))
            };
            assert!(quality >= 30.0, "{uid} frame {n}: {quality:.2} dB");
        }
    }
}

/// H.264 cannot show an odd number of columns or rows of colour video.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn h264_of_an_odd_size_gets_one_more() {
    let source = cine(321, 239, 1, 2);
    let encoded = to(&source, H264);
    assert_eq!(number(&encoded, tags::COLUMNS), Some(322));
    assert_eq!(number(&encoded, tags::ROWS), Some(240));
    let frame = &h264_frames(&encoded)[0];
    let mut inside = Vec::new();
    for row in frame.chunks_exact(322 * 3).take(239) {
        inside.extend_from_slice(&row[..321 * 3]);
    }
    let before = pixels(&source);
    assert!(psnr(&as_rgb(&before[..321 * 239]), &inside) >= 35.0);
}

/// What our decoder reads from an H.264 DICOM file of ours is what the encoder had in mind, to the last
/// bit, and neither of them minds how many threads there are.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn h264_of_ours_is_read_back_as_it_was_encoded() {
    use dcmnorm_video::h264::encode::{H264Config, H264Encoder, Level, DEFAULT_QUANTISER};
    use dcmnorm_video::{from_grey8, from_rgb8, to_rgb8};

    let (width, height, frames) = (161, 121, 60);
    for samples in [1, 3] {
        let mut source = cine(width, height, samples, frames);
        // So that the values go in as they are stored.
        source.remove_element(tags::WINDOW_CENTER);
        source.remove_element(tags::WINDOW_WIDTH);
        let on = |threads: usize| {
            let pool = rayon::ThreadPoolBuilder::new().num_threads(threads);
            pool.build().unwrap().install(|| {
                let encoded = to(&source, H264);
                let native = pixels(&to(&encoded, EXPLICIT));
                (encoded, native)
            })
        };
        let (encoded, native) = on(1);
        let (encoded_by_many, native_by_many) = on(4);
        assert!(fragments(&encoded) == fragments(&encoded_by_many));
        assert!(native == native_by_many);
        let segments = video::open(&encoded).unwrap().index.segments.len();
        assert!(segments >= 3, "{segments} groups of pictures");

        let (width, height) = (usize::from(width), usize::from(height));
        let mut encoder = H264Encoder::new(&H264Config {
            width: width as u32,
            height: height as u32,
            frame_rate: Rational { num: 25, den: 1 },
            quantiser: DEFAULT_QUANTISER,
            highest_level: Level::L4_1,
        })
        .unwrap()
        .keeping_reconstruction();
        let before = pixels(&source);
        for frame in before.chunks_exact(width * height * usize::from(samples)) {
            let from = if samples == 1 { from_grey8 } else { from_rgb8 };
            encoder.add(&from(frame, width, height).unwrap()).unwrap();
        }
        let (_, rebuilt) = encoder.finish_with_reconstruction().unwrap();
        assert_eq!(rebuilt.len(), frames);
        let (width, height) = (width + 1, height + 1);
        assert_eq!(native.len(), frames * width * height * 3);
        for (n, (read, rebuilt)) in native
            .chunks_exact(width * height * 3)
            .zip(&rebuilt)
            .enumerate()
        {
            assert!(
                read == to_rgb8(rebuilt, width, height).unwrap(),
                "{samples} samples, frame {n}"
            );
        }
    }
}

/// Colour has no window, so the grey is stored the way that it is to be shown.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn grey_becomes_colour_that_looks_like_it() {
    let source = cine(320, 240, 1, 2);
    let before = pixels(&source);
    let check = |object: &DefaultDicomObject, shown: &dyn Fn(usize, u8) -> u8| {
        let encoded = to(object, H264);
        for (n, after) in h264_frames(&encoded).iter().enumerate() {
            let stored = &before[n * 320 * 240..][..320 * 240];
            let expected: Vec<u8> = stored.iter().map(|&v| shown(n, v)).collect();
            let quality = psnr(&as_rgb(&expected), after);
            assert!(quality >= 33.0, "frame {n}: {quality:.2} dB");
        }
        for tag in [
            tags::WINDOW_CENTER,
            tags::WINDOW_WIDTH,
            tags::RESCALE_SLOPE,
            tags::PRESENTATION_LUT_SHAPE,
        ] {
            assert!(encoded.get(tag).is_none(), "{tag}");
        }
        encoded
    };
    let window = |center: f64, width: f64| {
        move |_: usize, v: u8| {
            ((f64::from(v) - (center - 0.5)) / (width - 1.0) * 255.0 + 127.5).clamp(0.0, 255.0)
                as u8
        }
    };

    let mut inverse = source.clone();
    let tag = tags::PHOTOMETRIC_INTERPRETATION;
    put_text(&mut inverse, tag, VR::CS, "MONOCHROME1");
    check(&inverse, &|_, v| 255 - v);

    let mut windowed = source.clone();
    put_text(&mut windowed, tags::WINDOW_CENTER, VR::DS, "220");
    put_text(&mut windowed, tags::WINDOW_WIDTH, VR::DS, "400");
    put_text(&mut windowed, tags::RESCALE_SLOPE, VR::DS, "2");
    put_text(&mut windowed, tags::RESCALE_INTERCEPT, VR::DS, "0");
    check(&windowed, &window(110.25, 200.5));

    // One that would make everything white is a mistake in the file.
    let mut useless = source.clone();
    put_text(&mut useless, tags::WINDOW_CENTER, VR::DS, "-5000");
    put_text(&mut useless, tags::WINDOW_WIDTH, VR::DS, "10");
    check(&useless, &|_, v| v);

    let encoded = check(&with_grouped_windows(source.clone(), 2, None), &|n, v| {
        let (center, width) = window_of(n);
        window(center - 10.0 * n as f64, width)(n, v)
    });
    let groups = encoded.get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
    for item in groups.unwrap().items().unwrap() {
        assert!(item.get(tags::FRAME_VOILUT_SEQUENCE).is_none());
    }
}

/// `.102` promises level 4.1 to its reader, in size and speed and in the bits a second.
#[test]
fn h264_keeps_to_the_level_of_its_label() {
    let source = cine(1920, 1080, 1, 3);
    for (rate, uid) in [("30", H264), ("60", H264_42)] {
        let mut source = source.clone();
        put_text(&mut source, tags::CINE_RATE, VR::IS, rate);
        let file = fragments(&to(&source, uid)).concat();
        let at = file.windows(4).position(|w| w == b"avcC").unwrap();
        // Version, profile, constraints, level.
        let level = file[at + 7];
        assert!(level <= if uid == H264 { 41 } else { 42 }, "{level}");
    }
    let mut fast = source;
    put_text(&mut fast, tags::CINE_RATE, VR::IS, "60");
    assert!(refusal(&fast, H264).contains(H264_42));
}

/// The share of samples that are neither black nor white.
fn between(frames: &[Vec<u8>]) -> f64 {
    let all = frames.iter().flatten();
    let count = all.clone().filter(|v| (16..240).contains(*v)).count();
    count as f64 / all.count() as f64
}

fn without_window(mut object: DefaultDicomObject) -> DefaultDicomObject {
    object.remove_element(tags::WINDOW_CENTER);
    object.remove_element(tags::WINDOW_WIDTH);
    object
}

/// The renderer does not use a window that shows next to nothing, and here the result is for good.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn a_window_that_shows_next_to_nothing_is_ignored() {
    let mut source = without_window(read("us2.dcm"));
    let plain = h264_frames(&to(&source, H264));
    put_text(&mut source, tags::WINDOW_CENTER, VR::DS, "240");
    put_text(&mut source, tags::WINDOW_WIDTH, VR::DS, "20");
    assert!(h264_frames(&to(&source, H264)) == plain);
    assert!(between(&plain) > 0.1);

    // Rescaled values, as the window goes by them, and the other way round.
    put_text(&mut source, tags::RESCALE_INTERCEPT, VR::DS, "-1000");
    put_text(&mut source, tags::RESCALE_SLOPE, VR::DS, "1");
    put_text(&mut source, tags::WINDOW_CENTER, VR::DS, "-760");
    put_text(&mut source, tags::PRESENTATION_LUT_SHAPE, VR::CS, "INVERSE");
    let inverse = h264_frames(&to(&source, H264));
    let mean = |frame: &[u8]| frame.iter().map(|&v| f64::from(v)).sum::<f64>() / frame.len() as f64;
    assert!((mean(&inverse[0]) + mean(&plain[0]) - 255.0).abs() < 2.0);
}

fn sequence(tag: Tag, items: Vec<InMemDicomObject>) -> DataElement<InMemDicomObject> {
    DataElement::new(tag, VR::SQ, DataSetSequence::from(items))
}

fn note_of(object: &DefaultDicomObject, uid: &str) -> String {
    video_conversion_note(object, uid).expect("a note")
}

fn put_window(object: &mut DefaultDicomObject, center: &str, width: &str) {
    put_text(object, tags::WINDOW_CENTER, VR::DS, center);
    put_text(object, tags::WINDOW_WIDTH, VR::DS, width);
}

/// Grey frames of 320x240, dark ones (20 to 99) and bright ones (180 to 219), or even in the value
/// given.
enum Scene {
    Dark,
    Bright,
    Even(u8),
}

fn scenes(frames: &[Scene]) -> DefaultDicomObject {
    let mut object = without_window(cine(320, 240, 1, frames.len()));
    let data = frames.iter().flat_map(|scene| {
        (0..320 * 240).map(move |n| match scene {
            Scene::Dark => 20 + (n % 320 / 4) as u8,
            Scene::Bright => 180 + (n % 320 / 8) as u8,
            Scene::Even(value) => *value,
        })
    });
    let data = data.collect();
    put_pixels(&mut object, data);
    object
}

fn even(frame: &[u8]) -> bool {
    let [least, most] = [frame.iter().min(), frame.iter().max()].map(|v| *v.unwrap());
    most - least < 8
}

/// One window is used for the whole video or not at all, so that the video does not change its look
/// on the way. What counts is for how many frames it is good, not for how many pixels.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn one_window_is_ignored_if_it_blanks_more_than_half_of_the_frames() {
    use Scene::{Bright, Dark, Even};
    for (frames, blanked, pictures, used) in [
        (vec![Dark, Dark, Dark, Bright], 1, 4, true),
        (vec![Dark, Bright], 1, 2, true),
        (vec![Dark, Bright, Bright], 2, 3, false),
        (vec![Bright], 1, 1, false),
        // Frames that are even to begin with have no say.
        (vec![Even(0), Even(0), Dark, Bright], 1, 2, true),
        (vec![Even(60), Even(60), Even(60), Bright], 1, 1, false),
    ] {
        let mut source = scenes(&frames);
        let plain = h264_frames(&to(&source, H264));
        put_window(&mut source, "60", "80");
        for inverse in [false, true] {
            if inverse {
                let tag = tags::PHOTOMETRIC_INTERPRETATION;
                put_text(&mut source, tag, VR::CS, "MONOCHROME1");
            }
            let shown = h264_frames(&to(&source, H264));
            let note = note_of(&source, H264);
            for (frame, (scene, shown)) in frames.iter().zip(&shown).enumerate() {
                let blank = matches!(scene, Even(_)) || used && matches!(scene, Bright);
                assert_eq!(even(shown), blank, "{frame}: {note}");
            }
            if !used && !inverse {
                assert!(shown == plain, "{note}");
            }
            let (what, how_many) = if used {
                (
                    "window of the file fixed in",
                    format!("{blanked} of the {pictures} frame"),
                )
            } else {
                (
                    "window of the file was ignored",
                    format!("{blanked} of the {pictures} frame"),
                )
            };
            assert!(
                note.contains(what) && note.contains(&how_many),
                "{how_many}: {note}"
            );
        }
    }
    // Without a picture the pixels decide, as there may be something small.
    let mut black = scenes(&[Even(0), Even(0)]);
    put_window(&mut black, "60", "80");
    assert!(h264_frames(&to(&black, H264))
        .concat()
        .iter()
        .all(|&v| v < 3));
    assert!(note_of(&black, H264).contains("next to nothing of the video"));
}

/// Then the look changes with the frames anyhow, and each can be judged alone.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn of_windows_for_each_frame_only_the_useless_are_ignored() {
    use Scene::{Bright, Dark};
    let ds = |tag, value: &str| DataElement::new(tag, VR::DS, PrimitiveValue::from(value));
    let with_windows = |frames: &[Scene], windows: &[[&str; 2]]| {
        let mut object = scenes(frames);
        let items = windows.iter().map(|[center, width]| {
            let window = InMemDicomObject::from_element_iter([
                ds(tags::WINDOW_CENTER, center),
                ds(tags::WINDOW_WIDTH, width),
            ]);
            let window = sequence(tags::FRAME_VOILUT_SEQUENCE, vec![window]);
            InMemDicomObject::from_element_iter([window])
        });
        let groups = tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE;
        object.put(sequence(groups, items.collect()));
        object
    };
    let frames = [Dark, Bright, Bright, Dark];
    let source = with_windows(
        &frames,
        &[["60", "80"], ["900", "10"], ["5", "10"], ["60", "90"]],
    );
    let shown = h264_frames(&to(&source, H264));
    let plain = h264_frames(&to(&scenes(&frames), H264));
    // The frames are predicted from each other, so they are only near.
    assert!(psnr(&shown[1], &plain[1]) > 30.0 && psnr(&shown[2], &plain[2]) > 30.0);
    assert!(psnr(&shown[0], &plain[0]) < 25.0 && psnr(&shown[3], &plain[3]) < 25.0);
    let note = note_of(&source, H264);
    assert!(
        note.contains("2 of 4 frames show the whole range"),
        "{note}"
    );

    // The same window written down for each frame is one window.
    let source = with_windows(&[Dark, Bright, Bright], &[["60", "80"]; 3]);
    let plain = h264_frames(&to(&scenes(&[Dark, Bright, Bright]), H264));
    assert!(h264_frames(&to(&source, H264)) == plain);
    assert!(note_of(&source, H264).contains("2 of the 3 frames"));
}

type Draw<'a> = &'a dyn Fn(usize, usize) -> u8;

/// A video of 320x240 with the windows given: one for all frames, or one for each.
fn video_of(frames: &[Draw], windows: &[[&str; 2]]) -> DefaultDicomObject {
    let mut object = without_window(cine(320, 240, 1, frames.len()));
    let frame =
        |draw: &Draw| -> Vec<u8> { (0..320 * 240).map(|n| draw(n % 320, n / 320)).collect() };
    put_pixels(&mut object, frames.iter().flat_map(frame).collect());
    if let [[center, width]] = windows {
        put_window(&mut object, center, width);
        return object;
    }
    let items = windows.iter().map(|[center, width]| {
        let ds = |tag, value: &str| DataElement::new(tag, VR::DS, PrimitiveValue::from(value));
        let window = InMemDicomObject::from_element_iter([
            ds(tags::WINDOW_CENTER, center),
            ds(tags::WINDOW_WIDTH, width),
        ]);
        let window = sequence(tags::FRAME_VOILUT_SEQUENCE, vec![window]);
        InMemDicomObject::from_element_iter([window])
    });
    let groups = tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE;
    object.put(sequence(groups, items.collect()));
    object
}

fn in_spot(x: usize, y: usize) -> bool {
    (100..124).contains(&x) && (100..124).contains(&y)
}

/// A few bright pixels on black can be all that matters.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn something_small_is_a_picture() {
    let spot = |x, y| if in_spot(x, y) { 120 } else { 0 };
    let bright = |x: usize, _| 180 + (x / 8) as u8;
    let tissue = |x: usize, y: usize| if y < 60 { 0 } else { 20 + (x / 2) as u8 };
    let spot_shows = |source: &DefaultDicomObject, frames: &[usize]| {
        let shown = h264_frames(&to(source, H264));
        for &n in frames {
            let grey = |x: usize, y: usize| shown[n][(y * 320 + x) * 3];
            assert!(grey(112, 112).abs_diff(grey(10, 10)) > 90, "frame {n}");
        }
    };
    let mut frames: Vec<Draw> = vec![&bright; 2];
    frames.resize(20, &spot);
    let mut source = video_of(&frames, &[["220", "40"]]);
    for photometric in ["MONOCHROME2", "MONOCHROME1"] {
        let tag = tags::PHOTOMETRIC_INTERPRETATION;
        put_text(&mut source, tag, VR::CS, photometric);
        spot_shows(&source, &[2, 10, 19]);
        let note = note_of(&source, H264);
        assert!(
            note.contains("ignored") && note.contains("18 of the 20 frames"),
            "{note}"
        );
    }

    // With windows of their own: useless ones only, and some good ones.
    let windows = [["220", "40"], ["230", "30"], ["900", "10"]];
    let source = video_of(&[&spot, &spot, &spot], &windows);
    spot_shows(&source, &[0, 1, 2]);
    assert!(note_of(&source, H264).contains("3 of the 3 frames"));
    let windows = [["220", "40"], ["100", "160"], ["230", "30"], ["60", "120"]];
    let source = video_of(&[&spot, &tissue, &spot, &spot], &windows);
    spot_shows(&source, &[0, 2, 3]);
    let note = note_of(&source, H264);
    assert!(
        note.contains("2 of 4 frames show the whole range"),
        "{note}"
    );
}

/// Noise is no picture, and neither is what is the same all over, whatever its value.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn noise_has_no_say() {
    let noise = |x: usize, y: usize| ((x * 7 + y * 13) % 11 % 3) as u8;
    let tissue = |x: usize, y: usize| {
        if y < 60 {
            noise(x, y)
        } else {
            60 + (x / 4) as u8 + noise(y, x)
        }
    };
    let mut frames: Vec<Draw> = vec![&noise; 6];
    frames.resize(10, &tissue);
    let source = video_of(&frames, &[["100", "80"]]);
    let note = note_of(&source, H264);
    assert!(
        note.contains("fixed in") && !note.contains("next to nothing"),
        "{note}"
    );
    assert!(h264_frames(&to(&source, H264))[7][200 * 320 * 3] < 16);
}

/// How a window treats one frame: what is to be seen may be darker than its ground, and may have
/// shades that are lost though its outline is not.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn what_stands_out_from_the_ground_decides() {
    let noise = |x: usize, y: usize| ((x * 7 + y * 13) % 11 % 3) as u8;
    let vessel = |x: usize, y: usize| {
        let wave = 150 + y / 8 - x / 10;
        noise(x, y) + if x.abs_diff(wave) < 6 { 60 } else { 200 }
    };
    let half = |x: usize, y: usize| {
        if x < 170 {
            noise(x, y)
        } else {
            90 + (y / 2) as u8
        }
    };
    let flat = |x: usize, _| if x < 170 { 0 } else { 120 };
    let few = |count: usize| move |x: usize, y: usize| if y == 9 && x < count { 200 } else { 0 };
    let (dots, dust) = (few(16), few(15));
    let cases: [(&str, Draw, [&str; 2], bool); 14] = [
        ("vessel", &vessel, ["130", "200"], true),
        ("vessel, black on its ground", &vessel, ["200", "40"], true),
        ("vessel, all white", &vessel, ["30", "40"], false),
        ("vessel, all black", &vessel, ["240", "20"], false),
        ("vessel, all grey", &vessel, ["2000", "8000"], false),
        ("half", &half, ["120", "160"], true),
        ("half, only its outline", &half, ["2", "4"], false),
        ("half, only its outline", &half, ["60", "20"], false),
        ("half, in black and white", &half, ["150.5", "1"], false),
        ("half, all black", &half, ["240", "20"], false),
        ("flat, as white", &flat, ["60", "20"], true),
        ("flat, all black", &flat, ["240", "20"], false),
        ("dots", &dots, ["240", "20"], false),
        ("dust, with something inside", &dust, ["0", "20"], true),
    ];
    for (name, draw, window, used) in cases {
        let mut source = video_of(&[draw], &[window]);
        for (photometric, shape) in [
            ("MONOCHROME2", "IDENTITY"),
            ("MONOCHROME1", "INVERSE"),
            ("MONOCHROME2", "INVERSE"),
        ] {
            let tag = tags::PHOTOMETRIC_INTERPRETATION;
            put_text(&mut source, tag, VR::CS, photometric);
            put_text(&mut source, tags::PRESENTATION_LUT_SHAPE, VR::CS, shape);
            let note = note_of(&source, H264);
            let said = if used { "fixed in" } else { "was ignored" };
            assert!(
                note.contains(said),
                "{name} {window:?} {photometric}: {note}"
            );
        }
    }
    // Too faint to tell from noise, but if there is nothing else it must not become black.
    let faint = |x: usize, _| 50 + (x / 50) as u8;
    let source = video_of(&[&faint, &faint], &[["220", "40"]]);
    assert!(h264_frames(&to(&source, H264))[1].iter().all(|&v| v > 40));
    let source = video_of(&[&faint, &faint], &[["220", "40"], ["230", "30"]]);
    assert!(h264_frames(&to(&source, H264))[1].iter().all(|&v| v > 40));
}

/// Old files keep an overlay in the bits above BitsStored. Boxes must not bring it into the picture.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn redaction_leaves_bits_above_bits_stored_out() {
    let boxes = [crate::dicom_io::BoundingBox {
        x: 0,
        y: 0,
        width: crate::dicom_io::BoxLength::Pixels(20),
        height: crate::dicom_io::BoxLength::Pixels(20),
    }];
    let make = |overlay: u8| {
        let draw = |x: usize, y: usize| (x / 4) as u8 + if y > 200 { overlay } else { 0 };
        let mut object = video_of(&[&draw], &[["64", "128"]]);
        for (tag, value) in [(tags::BITS_STORED, 7u16), (tags::HIGH_BIT, 6)] {
            object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
        }
        let boxed =
            super::redact_dicom_pixels_to_transfer_syntax(&object, H264, &boxes, [0; 3]).unwrap();
        h264_frames(&boxed)
    };
    assert!(make(128) == make(0));
}

/// Boxes may hide what the window was good for, or be all that it shows. What was decided before
/// them, and said to the user, holds.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn redaction_does_not_change_the_look() {
    let boxes = [crate::dicom_io::BoundingBox {
        x: 0,
        y: 0,
        width: crate::dicom_io::BoxLength::Pixels(60),
        height: crate::dicom_io::BoxLength::Pixels(60),
    }];
    let redact = |object: &DefaultDicomObject| {
        super::redact_dicom_pixels_to_transfer_syntax(object, H264, &boxes, [0; 3]).unwrap()
    };
    let outside = |object: &DefaultDicomObject| -> Vec<u8> {
        let frame = h264_frames(object).swap_remove(0);
        frame[80 * 3 * 320..].to_vec()
    };
    // Black boxes are all that is inside.
    let mut ignored = scenes(&[Scene::Dark]);
    put_window(&mut ignored, "2", "4");
    // What is inside is hidden.
    let mut used = scenes(&[Scene::Bright]);
    let mut data = pixels(&used);
    for y in 0..60 {
        for x in 0..60 {
            data[y * 320 + x] = 40 + x as u8;
        }
    }
    put_pixels(&mut used, data);
    put_window(&mut used, "70", "60");
    for (object, said) in [(&ignored, "was ignored"), (&used, "fixed in")] {
        assert!(note_of(object, H264).contains(said));
        for object in [object, &to(object, HTJ2K)] {
            let redacted = redact(object);
            let [with, without] = [&redacted, &to(object, H264)].map(outside);
            assert!(psnr(&with, &without) > 35.0, "{said}");
            assert_eq!(even(&with), said == "fixed in");
            assert!(redacted.get(tags::WINDOW_CENTER).is_none());
            assert_eq!(number(&redacted, tags::SAMPLES_PER_PIXEL), Some(3));
        }
    }
    // Box colours are stored values, so they look as they do without H.264.
    let mut inverse = scenes(&[Scene::Dark]);
    let tag = tags::PHOTOMETRIC_INTERPRETATION;
    put_text(&mut inverse, tag, VR::CS, "MONOCHROME1");
    put_window(&mut inverse, "60", "80");
    assert!(h264_frames(&redact(&inverse))[0][..90]
        .iter()
        .all(|&v| v > 250));
}

/// Unlike a window it may be anything, also what shows nothing.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn a_voi_lut_is_used_unless_it_hides_the_video() {
    let source = without_window(cine(320, 240, 1, 2));
    let with_lut = |entry: &dyn Fn(u16) -> u16| {
        let mut object = source.clone();
        let descriptor = PrimitiveValue::U16(vec![256, 0, 16].into());
        let data = PrimitiveValue::U16((0..256).map(entry).collect());
        let lut = InMemDicomObject::from_element_iter([
            DataElement::new(tags::LUT_DESCRIPTOR, VR::US, descriptor),
            DataElement::new(tags::LUT_DATA, VR::OW, data),
        ]);
        object.put(sequence(tags::VOILUT_SEQUENCE, vec![lut]));
        object
    };
    let negative = with_lut(&|v| (255 - v) * 257);
    let expected: Vec<u8> = pixels(&source)[..320 * 240]
        .iter()
        .map(|v| 255 - v)
        .collect();
    let shown = h264_frames(&to(&negative, H264));
    assert!(psnr(&as_rgb(&expected), &shown[0]) > 33.0);
    assert!(note_of(&negative, H264).contains("fixed in"));

    let nothing = with_lut(&|_| 0);
    assert!(h264_frames(&to(&nothing, H264)) == h264_frames(&to(&source, H264)));
    assert!(note_of(&nothing, H264).contains("was ignored"));
}

#[test]
fn the_conversion_note_says_what_is_lost() {
    let mut grey = without_window(cine(320, 240, 1, 2));
    let note = note_of(&grey, H264);
    assert!(note.contains("in colour for good"), "{note}");
    assert!(!note.contains("window of the file"), "{note}");
    assert!(note.contains(HTJ2K) && note.contains(MAIN), "{note}");
    assert!(!note.contains("strict readers"), "{note}");
    // MPEG-2 and lossless take grey as it is.
    for uid in [MAIN, HTJ2K, EXPLICIT] {
        assert_eq!(video_conversion_note(&grey, uid), None);
    }
    assert_eq!(video_conversion_note(&to(&grey, H264), H264), None);
    assert_eq!(video_conversion_note(&cine(320, 240, 3, 2), H264), None);

    let note = note_of(&cine(321, 240, 3, 2), H264);
    assert!(note.starts_with("Columns is now 322, not 321"), "{note}");
    // 800 columns are too many for .100.
    let note = note_of(&cine(800, 601, 1, 2), H264_42);
    assert!(note.contains("Rows is now 602, not 601"), "{note}");
    assert!(note.contains(HTJ2K) && !note.contains(MAIN), "{note}");

    // .101 has two sizes, square pixels and a highest rate.
    let mut large = cine(1280, 720, 1, 2);
    let note = note_of(&large, H264);
    assert!(note.contains(HIGH) && !note.contains(MAIN), "{note}");
    put_text(&mut large, tags::PIXEL_ASPECT_RATIO, VR::IS, "2\\1");
    assert!(!note_of(&large, H264).contains(HIGH));
    large.remove_element(tags::PIXEL_ASPECT_RATIO);
    put_text(&mut large, tags::CINE_RATE, VR::IS, "90");
    assert!(!note_of(&large, H264_42).contains(HIGH));

    put_text(&mut grey, tags::WINDOW_CENTER, VR::DS, "240");
    put_text(&mut grey, tags::WINDOW_WIDTH, VR::DS, "20");
    let ignored = note_of(&grey, H264);
    assert!(
        ignored.contains("window of the file was ignored"),
        "{ignored}"
    );
    // The pixels of a compressed file are looked at just the same.
    assert_eq!(note_of(&to(&grey, HTJ2K), H264), ignored);
    put_text(&mut grey, tags::WINDOW_CENTER, VR::DS, "120");
    let used = note_of(&to(&grey, HTJ2K), H264);
    assert!(used.contains("window of the file fixed in"), "{used}");

    for (class, name) in [
        ("1.2.840.10008.5.1.4.1.1.7.2", "Multi-frame Grayscale Byte"),
        ("1.2.840.10008.5.1.4.1.1.12.1", "X-Ray Angiographic"),
    ] {
        put_text(&mut grey, tags::SOP_CLASS_UID, VR::UI, class);
        let note = note_of(&grey, H264);
        assert!(
            note.contains(name) && note.contains("strict readers"),
            "{note}"
        );
    }
}

/// What speaks of grey values that are gone would make a reader measure or show the wrong things.
#[test]
fn nothing_is_left_that_speaks_of_the_grey_values() {
    let us = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
    let cs = |tag, value: &str| DataElement::new(tag, VR::CS, PrimitiveValue::from(value));
    let item = |elements: Vec<DataElement<InMemDicomObject>>| {
        vec![InMemDicomObject::from_element_iter(elements)]
    };
    let mapping = || {
        let first = us(tags::REAL_WORLD_VALUE_FIRST_VALUE_MAPPED, 0);
        sequence(tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE, item(vec![first]))
    };
    let group = || {
        let presentation = || cs(tags::PIXEL_PRESENTATION, "MONOCHROME");
        let frame_type = vec![presentation(), cs(tags::FRAME_TYPE, "ORIGINAL")];
        let data_type = vec![
            us(tags::ZERO_VELOCITY_PIXEL_VALUE, 128),
            cs(tags::DATA_TYPE, "TISSUE_VELOCITY"),
        ];
        item(vec![
            mapping(),
            sequence(tags::FRAME_PIXEL_SHIFT_SEQUENCE, item(vec![])),
            sequence(tags::MR_IMAGE_FRAME_TYPE_SEQUENCE, item(frame_type)),
            sequence(tags::IMAGE_DATA_TYPE_SEQUENCE, item(data_type)),
        ])
    };
    let mut source = cine(320, 240, 1, 1);
    source.put(mapping());
    source.put(sequence(tags::MASK_SUBTRACTION_SEQUENCE, item(vec![])));
    source.put(cs(tags::PIXEL_INTENSITY_RELATIONSHIP, "LOG"));
    source.put(cs(tags::PIXEL_PRESENTATION, "MONOCHROME"));
    source.put(us(tags::PIXEL_PADDING_VALUE, 0));
    source.put(us(tags::SMALLEST_PIXEL_VALUE_IN_SERIES, 0));
    source.put(sequence(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE, group()));
    source.put(sequence(
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        group(),
    ));
    let region = vec![
        us(tags::PIXEL_COMPONENT_PHYSICAL_UNITS, 5),
        us(tags::PHYSICAL_UNITS_X_DIRECTION, 3),
    ];
    source.put(sequence(tags::SEQUENCE_OF_ULTRASOUND_REGIONS, item(region)));

    let encoded = to(&source, H264);
    for tag in [
        tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE,
        tags::MASK_SUBTRACTION_SEQUENCE,
        tags::PIXEL_INTENSITY_RELATIONSHIP,
        tags::PIXEL_PADDING_VALUE,
        tags::SMALLEST_PIXEL_VALUE_IN_SERIES,
    ] {
        assert!(encoded.get(tag).is_none(), "{tag}");
    }
    let colour = |item: &InMemDicomObject| {
        let value = item.get(tags::PIXEL_PRESENTATION).unwrap();
        assert_eq!(value.to_str().unwrap(), "TRUE_COLOR");
    };
    colour(&encoded);
    let only = |object: &InMemDicomObject, tag| -> InMemDicomObject {
        object.get(tag).unwrap().items().unwrap()[0].clone()
    };
    for groups in [
        tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
    ] {
        let group = only(&encoded, groups);
        for tag in [
            tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE,
            tags::FRAME_PIXEL_SHIFT_SEQUENCE,
        ] {
            assert!(group.get(tag).is_none(), "{tag}");
        }
        let frame_type = only(&group, tags::MR_IMAGE_FRAME_TYPE_SEQUENCE);
        colour(&frame_type);
        assert!(frame_type.get(tags::FRAME_TYPE).is_some());
        let data_type = only(&group, tags::IMAGE_DATA_TYPE_SEQUENCE);
        assert!(data_type.get(tags::ZERO_VELOCITY_PIXEL_VALUE).is_none());
        assert!(data_type.get(tags::DATA_TYPE).is_some());
    }
    // Where a region is and how long a pixel is in it stay true.
    let region = only(&encoded, tags::SEQUENCE_OF_ULTRASOUND_REGIONS);
    assert!(region.get(tags::PIXEL_COMPONENT_PHYSICAL_UNITS).is_none());
    assert!(region.get(tags::PHYSICAL_UNITS_X_DIRECTION).is_some());

    // Whole slide images have a profile and a palette for each way that light takes.
    let path = || {
        item(vec![
            DataElement::new(
                tags::ICC_PROFILE,
                VR::OB,
                PrimitiveValue::from(vec![1u8, 2]),
            ),
            sequence(tags::PALETTE_COLOR_LOOKUP_TABLE_SEQUENCE, item(vec![])),
            DataElement::new(
                tags::OPTICAL_PATH_IDENTIFIER,
                VR::SH,
                PrimitiveValue::from("1"),
            ),
        ])
    };
    let mut slide = cine(320, 240, 1, 1);
    slide.put(sequence(tags::OPTICAL_PATH_SEQUENCE, path()));
    let path = only(&to(&slide, H264), tags::OPTICAL_PATH_SEQUENCE);
    assert!(path.get(tags::ICC_PROFILE).is_none());
    assert!(path
        .get(tags::PALETTE_COLOR_LOOKUP_TABLE_SEQUENCE)
        .is_none());
    assert!(path.get(tags::OPTICAL_PATH_IDENTIFIER).is_some());

    // MPEG-2 keeps the grey values, near enough, and so all of this.
    assert!(to(&source, MAIN).get(tags::PIXEL_PADDING_VALUE).is_some());
}

/// Rendered pixels have the window in them, which a reader must not apply once more.
#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn rendered_pixels_go_back_without_their_window() {
    let mut source = cine(320, 240, 1, 1);
    put_text(&mut source, tags::WINDOW_CENTER, VR::DS, "120");
    put_text(&mut source, tags::WINDOW_WIDTH, VR::DS, "60");
    let options = RenderPipelineOptions::default();
    let shown = render_dicom_frame_pixels(&source, &options).unwrap().bytes;
    let rendered = |uid| render_dicom_to_recompressed_object(&source, uid, &options).unwrap();
    let native = rendered(EXPLICIT);
    assert!(pixels(&native) == shown);
    assert!(native.get(tags::WINDOW_CENTER).is_none());
    let video = h264_frames(&rendered(H264));
    assert!(psnr(&as_rgb(&shown), &video[0]) > 33.0);
}

/// A palette is rendered in colour, and the object has to say so.
#[test]
fn a_rendered_palette_is_rgb() {
    let mut source = cine(320, 240, 1, 1);
    put_text(
        &mut source,
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        "PALETTE COLOR",
    );
    for (descriptor, data) in [
        (
            tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
            tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DATA,
        ),
        (
            tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
            tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DATA,
        ),
        (
            tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
            tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DATA,
        ),
    ] {
        let value = PrimitiveValue::U16(vec![256, 0, 16].into());
        source.put(DataElement::new(descriptor, VR::US, value));
        let table = PrimitiveValue::U16((0..256).map(|v| v * 257).collect());
        source.put(DataElement::new(data, VR::OW, table));
    }
    let options = RenderPipelineOptions::default();
    let shown = render_dicom_frame_pixels(&source, &options).unwrap().bytes;
    let object = render_dicom_to_recompressed_object(&source, EXPLICIT, &options).unwrap();
    assert_eq!(number(&object, tags::SAMPLES_PER_PIXEL), Some(3));
    let photometric = text(&object, tags::PHOTOMETRIC_INTERPRETATION);
    assert_eq!(photometric.as_deref(), Some("RGB"));
    assert!(pixels(&object) == shown);
    let again = render_dicom_frame_pixels(&object, &options).unwrap().bytes;
    assert!(again == shown);
}
