//! What the command says and does with video, run as the user runs it: with no FFmpeg that works,
//! and with a decoy that leaves a trace when it is called.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use dcmnorm_core::{DataElement, PrimitiveValue, VR};

struct Run {
    dir: PathBuf,
}

impl Run {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("dcmnorm-video-{name}-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        let decoy = dir.join("bin/ffmpeg");
        let script = format!(
            "#!/bin/sh\n: > '{}'\nexit 1\n",
            dir.join("called").display()
        );
        std::fs::write(&decoy, script).unwrap();
        std::fs::set_permissions(&decoy, std::fs::Permissions::from_mode(0o755)).unwrap();
        Run { dir }
    }

    fn dcmnorm(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_dcmnorm"))
            .args(args)
            .env("PATH", self.dir.join("bin"))
            .output()
            .unwrap()
    }

    fn path(&self, name: &str) -> String {
        self.dir.join(name).to_str().unwrap().to_owned()
    }

    fn ffmpeg_was_called(&self) -> bool {
        self.dir.join("called").exists()
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn clip(name: &str) -> String {
    let files = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/files");
    files.join(name).to_str().unwrap().to_owned()
}

/// Then nothing calls the `ffmpeg` command.
fn ffmpeg_is_linked() -> bool {
    dcmnorm::dicom_io::video_engine_name_for("1.2.840.10008.1.2.4.107") == Some("builtin")
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

const EXPLICIT: &str = "1.2.840.10008.1.2.1";
const MAIN: &str = "1.2.840.10008.1.2.4.100";
const HEVC: &str = "1.2.840.10008.1.2.4.107";

/// A whole video in one fragment is what PS3.5 asks for. The check needs no FFmpeg, not even for
/// the video that it cannot count without.
#[test]
fn the_logic_check_takes_healthy_video_and_never_calls_ffmpeg() {
    let run = Run::new("logic");
    let video = run.path("video.dcm");
    let made = run.dcmnorm(&[&clip("us2.dcm"), &video, "--transfer-syntax", MAIN]);
    assert!(made.status.success(), "{}", stderr(&made));
    let healthy = clip("video/mpeg2/ipb_closed.dcm");
    let (h264, hevc) = (
        clip("video/h264/h264_small.dcm"),
        clip("video/hevc/hevc_small.dcm"),
    );
    for file in [&video, &healthy, &h264, &hevc] {
        let output = run.dcmnorm(&["--check-dicom-logic", file]);
        let said = String::from_utf8_lossy(&output.stdout).into_owned();
        assert!(output.status.success(), "{said}");
    }

    for source in [&healthy, &h264] {
        let wrong = run.path("wrong.dcm");
        let set = run.dcmnorm(&[source, &wrong, "--set", "NumberOfFrames=50"]);
        assert!(set.status.success(), "{}", stderr(&set));
        let output = run.dcmnorm(&["--check-dicom-logic", "--verbose", &wrong]);
        assert_eq!(output.status.code(), Some(1));
        let said = String::from_utf8_lossy(&output.stdout).into_owned();
        assert!(
            said.contains("[error] pixel/video-frame-count-mismatch: NumberOfFrames is 50"),
            "{said}"
        );
    }
    assert!(!run.ffmpeg_was_called());
}

#[test]
fn mpeg2_and_encoding_h264_never_call_ffmpeg() {
    let run = Run::new("no-ffmpeg");
    let (native, video) = (run.path("native.dcm"), run.path("video.dcm"));
    let h264 = run.path("h264.dcm");
    let image = run.path("frame.png");
    let source = clip("video/mpeg2/ipb_closed.dcm");
    for args in [
        vec![&*source, &native, "--transfer-syntax", EXPLICIT],
        vec![&*native, &video, "--transfer-syntax", MAIN],
        vec![&*video, &image, "--render-frame", "5"],
        vec![
            &*video,
            &h264,
            "--transfer-syntax",
            "1.2.840.10008.1.2.4.102",
        ],
    ] {
        let output = run.dcmnorm(&args);
        assert!(output.status.success(), "{args:?}: {}", stderr(&output));
        assert_eq!(stderr(&output), "", "{args:?}");
    }
    assert!(!run.ffmpeg_was_called());
}

/// Converting, rendering and the histogram; a wrong frame count is a warning from the index.
#[test]
fn reading_h264_never_calls_ffmpeg() {
    let run = Run::new("h264");
    let wrong = run.path("wrong.dcm");
    let source = clip("video/h264/h264_open_gop_mp4.dcm");
    let output = run.dcmnorm(&[&source, &wrong, "--set", "NumberOfFrames=999"]);
    assert!(output.status.success(), "{}", stderr(&output));
    let (native, frame, all) = (
        run.path("native.dcm"),
        run.path("one.png"),
        run.path("all.png"),
    );
    for args in [
        vec![&*wrong, &native, "--transfer-syntax", EXPLICIT],
        vec![&*wrong, &frame, "--render-frame", "17"],
        vec![&*wrong, &all, "--render-all-frames"],
        vec![&*wrong, "--histogram"],
    ] {
        let output = run.dcmnorm(&args);
        let text = stderr(&output);
        assert!(output.status.success(), "{args:?}: {text}");
        assert_eq!(text.matches("warning: ").count(), 1, "{args:?}: {text}");
        assert!(text.contains("999") && text.contains("36"), "{text}");
    }

    let damaged = clip("video/h264/h264_flipped.dcm");
    let output = run.dcmnorm(&[&damaged, &native, "--transfer-syntax", EXPLICIT]);
    assert!(!output.status.success());
    assert!(stderr(&output).contains("frame 13"), "{}", stderr(&output));
    let output = run.dcmnorm(&[&damaged, &frame, "--render-frame", "14"]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert!(!run.ffmpeg_was_called());
}

#[test]
fn a_wrong_frame_count_is_a_warning_wherever_frames_are_used() {
    let run = Run::new("count");
    let wrong = run.path("wrong.dcm");
    let source = clip("video/mpeg2/ipb_closed.dcm");
    let output = run.dcmnorm(&[&source, &wrong, "--set", "NumberOfFrames=999"]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stderr(&output), "", "nothing was decoded");

    // Textures are grey only.
    let (video, grey) = (run.path("video.dcm"), run.path("grey.dcm"));
    for args in [
        [&*clip("us2.dcm"), &video, "--transfer-syntax", MAIN],
        [&*video, &grey, "--set", "NumberOfFrames=999"],
    ] {
        let output = run.dcmnorm(&args);
        assert!(output.status.success(), "{}", stderr(&output));
    }

    let out = |name: &str| run.path(name);
    let (converted, edited, frame, all, texture) = (
        out("out.dcm"),
        out("edited.dcm"),
        out("one.png"),
        out("all.png"),
        out("one.gputex"),
    );
    for args in [
        vec![&*wrong, &converted, "--transfer-syntax", EXPLICIT],
        vec![
            &*wrong,
            &edited,
            "--transfer-syntax",
            EXPLICIT,
            "--set",
            "PatientID=X",
        ],
        vec![&*wrong, &frame, "--render-frame", "35"],
        vec![&*wrong, &all, "--render-all-frames"],
        vec![&*grey, &texture, "--output-type", "texture"],
        vec![&*wrong, "--histogram"],
    ] {
        let output = run.dcmnorm(&args);
        let text = stderr(&output);
        assert!(output.status.success(), "{args:?}: {text}");
        let warnings: Vec<&str> = text
            .lines()
            .filter(|l| l.starts_with("warning: "))
            .collect();
        assert_eq!(warnings.len(), 1, "{args:?}: {text}");
        let held = if args[0] == grey { "227" } else { "36" };
        assert!(
            warnings[0].contains("999") && warnings[0].contains(held),
            "{text}"
        );
    }

    // So does a movie, which needs no FFmpeg.
    let movie = run.path("out.mp4");
    let output = run.dcmnorm(&[&wrong, &movie]);
    let text = stderr(&output);
    assert!(output.status.success(), "{text}");
    assert_eq!(&std::fs::read(&movie).unwrap()[4..8], b"ftyp");
    assert!(!run.ffmpeg_was_called());
    assert!(
        text.contains("warning: ") && text.contains("999") && text.contains("36"),
        "{text}"
    );

    // Copied as it is, the video is not decoded and nothing is corrected.
    let copy = run.path("copy.dcm");
    let output = run.dcmnorm(&[&wrong, &copy, "--transfer-syntax", MAIN]);
    assert_eq!(stderr(&output), "");
}

/// The file's header may be longer than what is read to tell DICOM from JSON.
#[test]
fn a_long_header_does_not_hide_the_video() {
    let run = Run::new("header");
    let (long, native) = (run.path("long.dcm"), run.path("native.dcm"));
    let object = dcmnorm::dicom_io::read_dicom_file(clip("video/mpeg2/ipb_closed.dcm")).unwrap();
    let old = object.meta().clone();
    let meta = dcmnorm_object::FileMetaTableBuilder::new()
        .media_storage_sop_class_uid(old.media_storage_sop_class_uid())
        .media_storage_sop_instance_uid(old.media_storage_sop_instance_uid())
        .private_information_creator_uid("1.2.3")
        .private_information(vec![7; 70_000])
        .transfer_syntax(old.transfer_syntax());
    let mut object = object.into_inner();
    object.put_str(
        dcmnorm_dictionary::tags::NUMBER_OF_FRAMES,
        dcmnorm_core::VR::IS,
        "999",
    );
    object
        .with_meta(meta)
        .unwrap()
        .write_to_file(&long)
        .unwrap();
    let output = run.dcmnorm(&[&long, &native, "--transfer-syntax", EXPLICIT]);
    let text = stderr(&output);
    assert!(output.status.success(), "{text}");
    assert!(text.contains("warning: ") && text.contains("999"), "{text}");
}

#[test]
fn a_damaged_video_is_not_converted() {
    let run = Run::new("damaged");
    let (native, image) = (run.path("native.dcm"), run.path("frame.png"));
    let source = clip("video/mpeg2/truncated.dcm");
    let output = run.dcmnorm(&[&source, &native, "--transfer-syntax", EXPLICIT]);
    assert!(!output.status.success());
    assert!(
        stderr(&output).contains("frame 20"),
        "frames count from 0, like --render-frame: {}",
        stderr(&output)
    );
    assert!(!Path::new(&native).exists());
    let output = run.dcmnorm(&[&source, &image, "--render-frame", "19"]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert!(!run
        .dcmnorm(&[&source, &image, "--render-frame", "20"])
        .status
        .success());
}

#[test]
fn the_list_says_what_is_builtin() {
    let run = Run::new("list");
    let output = run.dcmnorm(&["--list-transfer-syntaxes"]);
    let text = String::from_utf8(output.stdout).unwrap();
    let row = |uid: &str| -> Vec<&str> {
        let line = text.lines().find(|l| l.split(' ').next() == Some(uid));
        line.unwrap().split_whitespace().skip(3).take(3).collect()
    };
    assert_eq!(row(MAIN), ["yes", "yes", "builtin"]);
    assert_eq!(row("1.2.840.10008.1.2.4.101"), ["yes", "yes", "builtin"]);
    assert_eq!(row("1.2.840.10008.1.2.4.100.1"), ["yes", "no", "builtin"]);
    assert_eq!(row("1.2.840.10008.1.2.4.101.1"), ["yes", "no", "builtin"]);
    // H.264 is built in too; Blu-ray, 3D and the fragmentable forms are only read.
    for (last, encode) in [
        ("102", "yes"),
        ("104", "yes"),
        ("103", "no"),
        ("106", "no"),
        ("102.1", "no"),
        ("106.1", "no"),
    ] {
        let uid = format!("1.2.840.10008.1.2.4.{last}");
        assert_eq!(row(&uid), ["yes", encode, "builtin"]);
    }
    let hevc = row(HEVC);
    if ffmpeg_is_linked() {
        // Our own build of FFmpeg has no HEVC encoder, a system one may have.
        let encode = dcmnorm::dicom_io::can_encode_transfer_syntax(HEVC);
        assert_eq!(hevc, ["yes", if encode { "yes" } else { "no" }, "builtin"]);
    } else {
        assert_eq!(hevc, ["no", "no", "n/a"]);
    }
}

/// HEVC is decoded by FFmpeg, which takes its time: once is enough for the frames and for the warning
/// about their number.
#[test]
fn hevc_is_decoded_once() {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let real = std::env::split_paths(&path)
        .map(|dir| dir.join("ffmpeg"))
        .find(|file| file.is_file());
    let Some(real) = real else {
        eprintln!("skipping: no ffmpeg on PATH");
        return;
    };
    let run = Run::new("once");
    let decodes = run.path("decodes");
    let script = format!(
        "#!/bin/sh\ncase \"$*\" in *'-i pipe:0'*'rawvideo'*) echo >> '{decodes}';; esac\nexec '{}' \"$@\"\n",
        real.display()
    );
    std::fs::write(run.path("bin/ffmpeg"), script).unwrap();

    let wrong = run.path("wrong.dcm");
    let source = clip("video/hevc/hevc_small.dcm");
    let output = run.dcmnorm(&[&source, &wrong, "--set", "NumberOfFrames=9"]);
    assert!(output.status.success(), "{}", stderr(&output));

    let out = |name: &str| run.path(name);
    let (converted, redacted, frame, all, movie) = (
        out("out.dcm"),
        out("redacted.dcm"),
        out("one.png"),
        out("all.png"),
        out("out.mp4"),
    );
    for args in [
        vec![&*wrong, &converted, "--transfer-syntax", EXPLICIT],
        vec![
            &*wrong,
            &redacted,
            "--transfer-syntax",
            EXPLICIT,
            "--redact-box",
            "0,0,8,8",
        ],
        vec![&*wrong, &frame, "--render-frame", "4"],
        vec![&*wrong, &all, "--render-all-frames"],
        vec![&*wrong, &movie],
        vec![&*wrong, "--histogram"],
    ] {
        let _ = std::fs::remove_file(&decodes);
        let output = run.dcmnorm(&args);
        let text = stderr(&output);
        assert!(output.status.success(), "{args:?}: {text}");
        assert_eq!(text.matches("warning: ").count(), 1, "{args:?}: {text}");
        assert!(text.contains("is 9") && text.contains("5 frames"), "{text}");
        if !ffmpeg_is_linked() {
            let count = std::fs::read_to_string(&decodes).unwrap().lines().count();
            assert_eq!(count, 1, "{args:?}");
        }
    }
}

/// Redaction encodes the video again, also when its transfer syntax stays. An H.264 file that says it
/// is grey becomes colour then. Without a redaction it stays as it is, and there is nothing to say.
#[test]
fn redacting_grey_h264_comes_with_a_warning() {
    let run = Run::new("grey-h264");
    let (source, out) = (clip("video/h264/h264_small.dcm"), run.path("out.dcm"));
    let (grey, colour) = (run.path("grey.dcm"), run.path("colour.dcm"));
    let mut object = dcmnorm::dicom_io::read_dicom_file(&source).unwrap();
    object.put(DataElement::new(
        dcmnorm_dictionary::tags::SAMPLES_PER_PIXEL,
        VR::US,
        PrimitiveValue::from(1u16),
    ));
    object.put(DataElement::new(
        dcmnorm_dictionary::tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("MONOCHROME2"),
    ));
    dcmnorm::dicom_io::write_dicom_file(&mut object, &grey).unwrap();
    let samples = |path: &str| {
        let object = dcmnorm::dicom_io::read_dicom_file(path).unwrap();
        let samples = object.get(dcmnorm_dictionary::tags::SAMPLES_PER_PIXEL);
        samples.unwrap().to_int::<u16>().unwrap()
    };
    let uid = "1.2.840.10008.1.2.4.102";
    let redact = ["--redact-box", "0,0,8,8"];
    let target = ["--transfer-syntax", uid];
    for more in [&redact[..], &[redact, target].concat()] {
        let output = run.dcmnorm(&[&[&*grey, &*out], more].concat());
        let text = stderr(&output);
        assert!(output.status.success(), "{text}");
        assert_eq!(samples(&out), 3);
        assert!(text.contains("now in colour for good"), "{more:?}: {text}");
        let output = run.dcmnorm(&[&[&*source, &*colour], more].concat());
        assert_eq!(stderr(&output), "", "{more:?}");
    }
    let output = run.dcmnorm(&[&[&*grey, &*out], &target[..]].concat());
    assert_eq!(stderr(&output), "");
    assert_eq!(samples(&out), 1);
}

/// Grey can't be had back from H.264, so the user is told, also where nothing else goes wrong.
#[test]
fn grey_to_h264_comes_with_a_warning() {
    const H264: &str = "1.2.840.10008.1.2.4.102";
    let run = Run::new("grey");
    let (grey, out) = (clip("us2.dcm"), run.path("out.dcm"));
    let convert = |uid, more: &[&str]| {
        let args = [&[&*grey, &*out, "--transfer-syntax", uid], more].concat();
        let output = run.dcmnorm(&args);
        let text = stderr(&output);
        assert!(output.status.success(), "{text}");
        text
    };
    for more in [&[][..], &["--redact-box", "0,0,8,8"]] {
        let text = convert(H264, more);
        assert_eq!(text.matches("warning: ").count(), 1, "{text}");
        assert!(text.contains("window of the file fixed in"), "{text}");
    }
    let useless = ["--set", "WindowCenter=240", "--set", "WindowWidth=20"];
    let text = convert(H264, &useless);
    assert!(text.contains("window of the file was ignored"), "{text}");
    assert_eq!(convert("1.2.840.10008.1.2.4.100", &[]), "");

    // The boxes make no window good or useless: what the note says is what the file gets. The
    // video is in 60 and 100, and window 2/4 shows only what is below 4, as the boxes are.
    let (dark, two_tones) = (run.path("dark.dcm"), run.path("two_tones.dcm"));
    let paint = |from: &str, shape: &str, grey: &str, uid: &str, to: &str| {
        let args = [
            from,
            to,
            "--transfer-syntax",
            uid,
            "--redact-box",
            shape,
            "--redact-color",
            grey,
        ];
        let output = run.dcmnorm(&args);
        assert!(output.status.success(), "{}", stderr(&output));
        stderr(&output)
    };
    let pixels = |path: &str| {
        let object = dcmnorm::dicom_io::read_dicom_file(path).unwrap();
        let data = object.get(dcmnorm_dictionary::tags::PIXEL_DATA).unwrap();
        data.fragments().unwrap().concat()
    };
    paint(&grey, "0,0,100%,100%", "60,60,60", EXPLICIT, &dark);
    paint(&dark, "0,0,50%,100%", "100,100,100", EXPLICIT, &two_tones);
    let with_window = |center: &str, width: &str, shape: &str, said: &str| {
        let set = [
            format!("WindowCenter={center}"),
            format!("WindowWidth={width}"),
        ];
        let set = run.dcmnorm(&[&two_tones, &dark, "--set", &set[0], "--set", &set[1]]);
        assert!(set.status.success(), "{}", stderr(&set));
        let text = paint(&dark, shape, "0,0,0", H264, &out);
        assert!(text.contains(said), "{text}");
        pixels(&out)
    };
    for shape in ["0,0,60,60", "0,0,55%,100%"] {
        let [fixed, ignored] =
            ["fixed in", "was ignored"].map(|s| format!("window of the file {s}"));
        let whole_range = with_window("128", "256", shape, &fixed);
        assert!(with_window("2", "4", shape, &ignored) == whole_range);
        // This one leaves nothing but the box of the second shape.
        assert!(with_window("100", "60", shape, &fixed) != whole_range);
    }
}
