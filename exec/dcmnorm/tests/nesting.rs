//! A file whose sequences nest too deeply is an error like any other: a message and an exit status,
//! and in batch mode only that file fails.

use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};

use dcmnorm::dicom_io::{read_dicom_bytes, write_dataset_as_dicom_bytes};
use dcmnorm_core::value::MAX_SEQUENCE_DEPTH;
use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::InMemDicomObject;

struct Run {
    dir: PathBuf,
}

impl Run {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("dcmnorm-nesting-cli-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Run { dir }
    }

    fn path(&self, name: &str) -> String {
        self.dir.join(name).to_str().unwrap().to_owned()
    }

    fn file(&self, name: &str, depth: usize) -> String {
        std::fs::write(self.path(name), nested_file(depth)).unwrap();
        self.path(name)
    }

    fn dcmnorm(&self, args: &[&str], input: &str) -> Output {
        let mut command = Command::new(env!("CARGO_BIN_EXE_dcmnorm"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let _ = command.stdin.take().unwrap().write_all(input.as_bytes());
        command.wait_with_output().unwrap()
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Content Sequences of undefined length inside each other, after a SOP Class and Instance UID.
fn nested_file(depth: usize) -> Vec<u8> {
    let text = |tag, value: &str| DataElement::new(tag, VR::UI, PrimitiveValue::from(value));
    let object = InMemDicomObject::from_element_iter([
        text(tags::SOP_CLASS_UID, "1.2.840.10008.5.1.4.1.1.88.33"),
        text(tags::SOP_INSTANCE_UID, "2.25.1"),
    ]);
    let mut file = write_dataset_as_dicom_bytes(object, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    for _ in 0..depth {
        file.extend([0x40, 0x00, 0x30, 0xA7, b'S', b'Q', 0, 0]);
        file.extend([0xFF, 0xFF, 0xFF, 0xFF]);
        file.extend([0xFE, 0xFF, 0x00, 0xE0, 0xFF, 0xFF, 0xFF, 0xFF]);
    }
    for _ in 0..depth {
        file.extend([0xFE, 0xFF, 0x0D, 0xE0, 0, 0, 0, 0]);
        file.extend([0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0]);
    }
    file
}

fn refused(output: &Output, what: &str) {
    let message = String::from_utf8_lossy(&output.stderr);
    // a process that a signal ends has no code
    assert_eq!(output.status.code(), Some(1), "{what}: {message}");
    assert!(message.contains("nest too deeply"), "{what}: {message}");
}

#[test]
fn every_use_of_it_is_an_error() {
    let run = Run::new("single");
    let written = run.path("out.dcm");
    let depth = MAX_SEQUENCE_DEPTH + 1;
    let deep = run.file("deep.dcm", depth);
    let uses: [&[&str]; 8] = [
        &[&deep],
        &[&deep, "--format", "standard"],
        &[&deep, "--bulk-data", "inline"],
        &[&deep, "--filter", "ContentSequence"],
        &[&deep, &written],
        &[&deep, &written, "--set", "PatientName=A"],
        &[&deep, &written, "--remove-private-tags"],
        &[&deep, &written, "--transfer-syntax", "1.2.840.10008.1.2"],
    ];
    for args in uses {
        refused(&run.dcmnorm(args, ""), &format!("{:?}", &args[1..]));
        assert!(!PathBuf::from(&written).exists());
    }
}

#[test]
fn as_deep_as_allowed_it_goes_to_json_and_back() {
    let run = Run::new("limit");
    let file = run.file("fine.dcm", MAX_SEQUENCE_DEPTH);
    for format in ["flat", "standard"] {
        let (json, back) = (run.path("fine.json"), run.path("back.dcm"));
        for args in [
            [&file, &json, "--format", format],
            [&json, &back, "--format", format],
        ] {
            let args = args.map(|arg: &str| arg);
            let output = run.dcmnorm(&args, "");
            let message = String::from_utf8_lossy(&output.stderr);
            assert!(output.status.success(), "{args:?}: {message}");
        }
        let back = read_dicom_bytes(std::fs::read(&back).unwrap()).unwrap();
        assert!(back.get(tags::CONTENT_SEQUENCE).is_some());
    }
    let filtered = run.dcmnorm(&[&file, "--filter", "ContentSequence"], "");
    assert!(filtered.status.success());
}

/// What is in the innermost item may be held a few times, but not once for each level around it.
#[cfg(target_os = "linux")]
#[test]
fn a_large_value_at_the_limit_takes_no_memory_per_level() {
    const VALUE: usize = 4 << 20;
    const MEMORY_KIB: usize = 256 << 10;
    let run = Run::new("memory");
    let value = "A".repeat(VALUE);
    let nested = |open: &str, innermost: String, close: &str| {
        let (open, close) = (
            open.repeat(MAX_SEQUENCE_DEPTH),
            close.repeat(MAX_SEQUENCE_DEPTH),
        );
        format!("{open}{innermost}{close}")
    };
    let flat = nested(
        r#"{"ContentSequence":["#,
        format!(r#"{{"TextValue":"{value}"}}"#),
        "]}",
    );
    let standard = nested(
        r#"{"0040A730":{"vr":"SQ","Value":["#,
        format!(r#"{{"0040A160":{{"vr":"UT","Value":["{value}"]}}}}"#),
        "]}}",
    );
    for (format, text) in [("flat", flat), ("standard", standard)] {
        let (json, file, back) = (
            run.path("in.json"),
            run.path("out.dcm"),
            run.path("back.json"),
        );
        std::fs::write(&json, text).unwrap();
        for (from, to) in [(&json, &file), (&file, &back)] {
            let output = Command::new("sh")
                .args(["-c", r#"ulimit -v "$0" && exec "$@""#])
                .arg(MEMORY_KIB.to_string())
                .arg(env!("CARGO_BIN_EXE_dcmnorm"))
                .args([from, to, "--format", format])
                .output()
                .unwrap();
            let message = String::from_utf8_lossy(&output.stderr);
            assert!(output.status.success(), "{format} {from}: {message}");
        }
        assert!(std::fs::metadata(&back).unwrap().len() > VALUE as u64);
    }
}

#[test]
fn json_that_is_too_deep_is_an_error() {
    let run = Run::new("json");
    let depth = MAX_SEQUENCE_DEPTH + 1;
    let json = run.path("deep.json");
    let text = format!(
        "{}{{}}{}",
        r#"{"ContentSequence":["#.repeat(depth),
        "]}".repeat(depth)
    );
    std::fs::write(&json, text).unwrap();
    refused(&run.dcmnorm(&[&json, &run.path("out.dcm")], ""), "JSON");
}

#[test]
fn in_batch_mode_the_other_files_go_on() {
    let run = Run::new("batch");
    let (first, last) = (run.file("first.dcm", 1), run.file("last.dcm", 2));
    let deep = run.file("deep.dcm", MAX_SEQUENCE_DEPTH + 1);
    let untouched = std::fs::read(&deep).unwrap();

    for (args, input) in [
        (vec![&first[..], &deep, &last], String::new()),
        (vec!["-I"], format!("{first}\n{deep}\n{last}\n")),
    ] {
        let output = run.dcmnorm(&args, &input);
        refused(&output, "batch");
        let message = String::from_utf8_lossy(&output.stderr);
        assert!(message.contains(&format!("{deep}: ")), "{message}");
        assert!(!message.contains(&first) && !message.contains(&last));
        let json = String::from_utf8_lossy(&output.stdout);
        assert_eq!(json.matches("\"SOPInstanceUID\"").count(), 2, "{json}");
    }

    let edit = ["-I", "--set", "PatientName=Edited", "--overwrite"];
    refused(
        &run.dcmnorm(&edit, &format!("{deep}\n{first}\n{last}\n")),
        "batch edit",
    );
    for file in [&first, &last] {
        let object = read_dicom_bytes(std::fs::read(file).unwrap()).unwrap();
        let name = object.element(tags::PATIENT_NAME).unwrap().to_str();
        assert_eq!(name.unwrap(), "Edited");
    }
    assert_eq!(std::fs::read(&deep).unwrap(), untouched);
}
