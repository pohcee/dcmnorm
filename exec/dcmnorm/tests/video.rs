//! What the command says and does with video, run as the user runs it: with no FFmpeg that works,
//! and with a decoy that leaves a trace when it is called.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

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
    dcmnorm::dicom_io::video_engine_name_for("1.2.840.10008.1.2.4.102") == Some("builtin")
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

const EXPLICIT: &str = "1.2.840.10008.1.2.1";
const MAIN: &str = "1.2.840.10008.1.2.4.100";

/// A whole video in one fragment is what PS3.5 asks for. The check needs no FFmpeg, not even for
/// the video that it cannot count without.
#[test]
fn the_logic_check_takes_healthy_video_and_never_calls_ffmpeg() {
    let run = Run::new("logic");
    let video = run.path("video.dcm");
    let made = run.dcmnorm(&[&clip("us2.dcm"), &video, "--transfer-syntax", MAIN]);
    assert!(made.status.success(), "{}", stderr(&made));
    let healthy = clip("video/mpeg2/ipb_closed.dcm");
    for file in [&video, &healthy, &clip("video/h264/h264_small.dcm")] {
        let output = run.dcmnorm(&["--check-dicom-logic", file]);
        let said = String::from_utf8_lossy(&output.stdout).into_owned();
        assert!(output.status.success(), "{said}");
    }

    let wrong = run.path("wrong.dcm");
    let set = run.dcmnorm(&[&healthy, &wrong, "--set", "NumberOfFrames=50"]);
    assert!(set.status.success(), "{}", stderr(&set));
    let output = run.dcmnorm(&["--check-dicom-logic", "--verbose", &wrong]);
    assert_eq!(output.status.code(), Some(1));
    let said = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        said.contains("[error] pixel/video-frame-count-mismatch: NumberOfFrames is 50"),
        "{said}"
    );
    assert!(!run.ffmpeg_was_called());
}

#[test]
fn mpeg2_never_calls_ffmpeg() {
    let run = Run::new("no-ffmpeg");
    let (native, video) = (run.path("native.dcm"), run.path("video.dcm"));
    let image = run.path("frame.png");
    let source = clip("video/mpeg2/ipb_closed.dcm");
    for args in [
        vec![&*source, &native, "--transfer-syntax", EXPLICIT],
        vec![&*native, &video, "--transfer-syntax", MAIN],
        vec![&*video, &image, "--render-frame", "5"],
    ] {
        let output = run.dcmnorm(&args);
        assert!(output.status.success(), "{args:?}: {}", stderr(&output));
        assert_eq!(stderr(&output), "", "{args:?}");
    }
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

    // A movie needs FFmpeg for H.264, which fails here, but the warning comes first.
    let movie = run.path("out.mp4");
    let text = stderr(&run.dcmnorm(&[&wrong, &movie]));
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
fn the_list_calls_mpeg2_builtin() {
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
    let h264 = row("1.2.840.10008.1.2.4.102");
    if ffmpeg_is_linked() {
        // Our own build of FFmpeg has no H.264 encoder, a system one may have.
        let encode = dcmnorm::dicom_io::can_encode_transfer_syntax("1.2.840.10008.1.2.4.102");
        assert_eq!(h264, ["yes", if encode { "yes" } else { "no" }, "builtin"]);
    } else {
        assert_eq!(h264, ["no", "no", "n/a"]);
    }
}

/// H.264 is decoded by FFmpeg, which takes its time: once is enough for the frames and for the
/// warning about their number.
#[test]
fn h264_is_decoded_once() {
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
    let source = clip("video/h264/h264_small.dcm");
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
