//! `dcmnorm --cad-create`, run as the user runs it: which image a number of the description means, and a report that is
//! kept beside its images.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use dcmnorm::dicom_io::{read_cad_report, read_dicom_file};
use serde_json::json;

struct Run {
    dir: PathBuf,
}

impl Run {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("dcmnorm-cad-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Run { dir }
    }

    fn try_dcmnorm(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_dcmnorm"))
            .args(args)
            .output()
            .unwrap()
    }

    fn dcmnorm(&self, args: &[&str]) -> Output {
        let output = self.try_dcmnorm(args);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }

    fn path(&self, name: &str) -> String {
        self.dir.join(name).to_str().unwrap().to_owned()
    }

    /// An image with the SOP Instance UID `uid`, stored with `syntax`.
    fn image(&self, name: &str, uid: &str, syntax: &str) -> String {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/files/mr.dcm");
        let path = self.path(name);
        let set = format!("SOPInstanceUID={uid}");
        let args = [source.to_str().unwrap(), &path, "--transfer-syntax", syntax];
        self.dcmnorm(&[&args[..], &["--set", &set]].concat());
        path
    }

    fn description(&self) -> String {
        let code = |value: &str, meaning: &str| json!({ "codeValue": value, "codingSchemeDesignator": "SCT", "codeMeaning": meaning });
        let mass = code("129788004", "Mammographic breast mass");
        let spec = json!({
            "algorithm": { "name": "Finder", "version": "1" },
            "detections": [{ "finding": mass }],
            "findings": [{ "finding": mass, "image": 0, "center": [10, 12] }],
        });
        let path = self.path("result.json");
        std::fs::write(&path, spec.to_string()).unwrap();
        path
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

const LITTLE_ENDIAN: &str = "1.2.840.10008.1.2.1";
const DEFLATED: &str = "1.2.840.10008.1.2.1.99";

#[test]
fn an_image_is_the_one_at_its_place_in_the_command() {
    let run = Run::new("order");
    let left = run.image("a-left.dcm", "1.2.3.1", LITTLE_ENDIAN);
    let right = run.image("b-right.dcm", "1.2.3.2", DEFLATED);
    let (spec, output) = (run.description(), run.path("cad.dcm"));
    for (first, second, uid) in [(&left, &right, "1.2.3.1"), (&right, &left, "1.2.3.2")] {
        run.dcmnorm(&["--cad-create", &spec, first, second, &output]);
        let read = read_cad_report(&read_dicom_file(&output).unwrap()).unwrap();
        assert_eq!(read["references"].as_array().unwrap().len(), 2);
        assert_eq!(read["findings"][0]["image"], 0);
        assert_eq!(read["references"][0]["sopInstanceUid"], uid);
    }
}

#[test]
fn an_image_that_is_given_twice_is_refused() {
    let run = Run::new("twice");
    let a = run.image("a.dcm", "1.2.3.1", LITTLE_ENDIAN);
    let b = run.image("b.dcm", "1.2.3.2", LITTLE_ENDIAN);
    let (spec, output) = (run.description(), run.path("cad.dcm"));
    let result = run.try_dcmnorm(&["--cad-create", &spec, &a, &a, &b, &output]);
    let said = String::from_utf8_lossy(&result.stderr).into_owned();
    assert!(
        !result.status.success() && said.contains("a.dcm is there twice"),
        "{said}"
    );
    assert!(!Path::new(&output).exists());
}

#[test]
fn a_report_beside_its_images_is_written_again() {
    let run = Run::new("beside");
    let folder = run.path("images");
    std::fs::create_dir_all(&folder).unwrap();
    run.image("images/a.dcm", "1.2.3.1", LITTLE_ENDIAN);
    let (spec, output) = (run.description(), run.path("images/cad.dcm"));
    for _ in 0..2 {
        run.dcmnorm(&["--cad-create", &spec, &folder, &output]);
        let read = read_cad_report(&read_dicom_file(&output).unwrap()).unwrap();
        assert_eq!(read["references"].as_array().unwrap().len(), 1);
    }
}
