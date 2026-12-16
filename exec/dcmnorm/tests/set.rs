//! `dcmnorm --set`, run as the user runs it: what the output holds, and that a value or a path
//! that is refused is reported and writes nothing.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use dcmnorm::dicom_io::read_dicom_file;
use dcmnorm_dictionary::tags;

struct Run {
    dir: PathBuf,
}

impl Run {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("dcmnorm-set-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Run { dir }
    }

    fn dcmnorm(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_dcmnorm"))
            .args(args)
            .output()
            .unwrap()
    }

    fn path(&self, name: &str) -> String {
        self.dir.join(name).to_str().unwrap().to_owned()
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn fixture(name: &str) -> String {
    let files = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/files");
    files.join(name).to_str().unwrap().to_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn a_number_is_written_as_a_number_in_every_byte_order() {
    let run = Run::new("numbers");
    let source = fixture("mr.dcm");
    for syntax in [
        "1.2.840.10008.1.2",
        "1.2.840.10008.1.2.1",
        "1.2.840.10008.1.2.2",
    ] {
        let edited = run.path("edited.dcm");
        let output = run.dcmnorm(&[
            &source,
            &edited,
            "--transfer-syntax",
            syntax,
            "--set",
            "Rows=100",
            "--set",
            "SamplesPerPixel=1",
        ]);
        assert!(output.status.success(), "{}", stderr(&output));
        let object = read_dicom_file(&edited).unwrap();
        let number = |tag| object.element(tag).unwrap().to_int::<u16>().unwrap();
        assert_eq!(number(tags::ROWS), 100, "{syntax}");
        assert_eq!(number(tags::SAMPLES_PER_PIXEL), 1, "{syntax}");
    }
}

#[test]
fn a_path_that_matches_no_item_is_a_warning_and_the_rest_is_written() {
    let run = Run::new("unmatched");
    let edited = run.path("edited.dcm");
    let output = run.dcmnorm(&[
        &fixture("mr.dcm"),
        &edited,
        "--set",
        "IconImageSequence.Rows=1",
        "--set",
        "PatientName=A",
    ]);
    let message = stderr(&output);
    assert!(output.status.success(), "{message}");
    let warning = "'IconImageSequence.Rows': IconImageSequence is not in the data set";
    assert!(message.contains(warning), "{message}");
    assert!(message.contains("warning: ") && message.contains("mr.dcm"));
    let object = read_dicom_file(&edited).unwrap();
    let name = object.element(tags::PATIENT_NAME).unwrap();
    assert_eq!(name.to_str().unwrap(), "A");
}

#[test]
fn what_is_refused_is_reported_and_writes_nothing() {
    let run = Run::new("refused");
    let source = fixture("mr.dcm");
    for (assignment, parts) in [
        ("Rows=abc", ["Rows (0028,0010)", "US value", "\"abc\""]),
        ("Rows=70000", ["Rows (0028,0010)", "US value", "\"70000\""]),
        (
            "IconImageSequence[0].Rows=1",
            [
                "IconImageSequence[0].Rows",
                "IconImageSequence",
                "is not in",
            ],
        ),
    ] {
        let edited = run.path("edited.dcm");
        let set = ["--set", "PatientName=A", "--set", assignment];
        let output = run.dcmnorm(&[&[source.as_str(), &edited], &set[..]].concat());
        assert!(!output.status.success(), "{assignment}");
        for part in parts {
            let message = stderr(&output);
            assert!(message.contains(part), "{assignment}: {message}");
        }
        assert!(!Path::new(&edited).exists(), "{assignment}");
    }

    // in place, over several files: the file that cannot take the edit is reported and kept
    let files = ["a.dcm", "b.dcm", "c.dcm"].map(|name| run.path(name));
    for file in &files {
        std::fs::copy(&source, file).unwrap();
    }
    let signed = run.dcmnorm(&[&files[1], "--overwrite", "--set", "PixelRepresentation=1"]);
    assert!(signed.status.success(), "{}", stderr(&signed));
    let removed = run.dcmnorm(&[&files[1], "--overwrite", "--remove", "PixelPaddingValue"]);
    assert!(removed.status.success(), "{}", stderr(&removed));
    let before = std::fs::read(&files[1]).unwrap();
    let output = run.dcmnorm(&[
        &files[0],
        &files[1],
        &files[2],
        "--overwrite",
        "--set",
        "PixelPaddingValue=40000",
    ]);
    assert!(!output.status.success());
    assert!(stderr(&output).contains("b.dcm"), "{}", stderr(&output));
    assert_eq!(std::fs::read(&files[1]).unwrap(), before);
    for file in [&files[0], &files[2]] {
        let object = read_dicom_file(file).unwrap();
        let padding = object.element(tags::PIXEL_PADDING_VALUE).unwrap();
        assert_eq!(padding.to_int::<i32>().unwrap(), 40000);
    }
}
