//! `dcmnorm wsi edit FILES... -o DIR` on the synthetic pyramid in test/files/wsi_synth.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("dcmnorm-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_dcmnorm"))
        .args(args)
        .output()
        .unwrap()
}

fn levels() -> Vec<String> {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/files/wsi_synth");
    ["pyramid_l0_jpeg", "pyramid_l1_jpeg", "pyramid_l2_native"]
        .map(|name| folder.join(format!("{name}.dcm")).display().to_string())
        .into()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn a_slide_is_redacted_cleaned_and_reported() {
    let dir = Dir::new("wsi-edit");
    // The smallest level becomes a label.
    let label = dir.0.join("label.dcm");
    let label = label.to_str().unwrap();
    let inputs = levels();
    let made = run(&[
        &inputs[2],
        label,
        "--set",
        "ImageType=ORIGINAL\\PRIMARY\\LABEL\\NONE",
    ]);
    assert!(made.status.success(), "{}", stderr(&made));

    let out = dir.0.join("out");
    let output = run(&[
        "wsi",
        "edit",
        &inputs[0],
        &inputs[1],
        label,
        "-o",
        out.to_str().unwrap(),
        "--redact-box",
        "-250,0,25%,64",
        "--redact-color",
        "#00C828",
        "--drop",
        "label,overview",
        "--set",
        "ContainerIdentifier=C1",
        "--set",
        "IssuerOfTheContainerIdentifierSequence=",
        "--remove",
        "SpecimenDescriptionSequence.SpecimenShortDescription",
    ]);
    assert!(output.status.success(), "{}", stderr(&output));
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let files = report["files"].as_array().unwrap();
    assert_eq!(files.len(), 3);
    assert_eq!(files[0]["kind"], "LEVEL");
    assert_eq!(files[0]["tilesRedacted"], 2);
    assert_eq!(files[0]["allTilesEncoded"], false);
    assert_eq!(files[2]["dropped"], true);
    assert!(files[2]["output"].is_null());
    let mut names: Vec<_> = std::fs::read_dir(&out)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, ["pyramid_l0_jpeg.dcm", "pyramid_l1_jpeg.dcm"]);

    let json = run(&[files[1]["output"].as_str().unwrap()]);
    let header = String::from_utf8_lossy(&json.stdout).into_owned();
    assert!(header.contains("\"C1\""), "{header}");
}

#[test]
fn mistakes_are_errors_and_write_nothing() {
    let dir = Dir::new("wsi-edit-errors");
    let out = dir.0.join("out");
    let out = out.to_str().unwrap();
    let inputs = levels();
    for (args, part) in [
        (vec!["--redact-box", "1,2,3"], "--redact-box"),
        (vec!["--redact-box", "5000,0,10,10"], "covers no pixel"),
        (vec!["--drop", "volume"], "expected label, overview"),
        (vec!["--set", "PatientName"], "KEY=VALUE"),
        (vec!["--set", "Rows=1"], "describes the stored pixels"),
        (vec!["--remove", "Nothing"], "Nothing"),
    ] {
        let mut all = vec!["wsi", "edit", &inputs[0], &inputs[1], "-o", out];
        all.extend(args);
        let output = run(&all);
        assert!(!output.status.success(), "{all:?}");
        assert!(stderr(&output).contains(part), "{}", stderr(&output));
        assert!(!Path::new(out).exists(), "{all:?}");
    }
}
