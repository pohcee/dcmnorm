//! Shared test helpers: the clips under test/files/video and their manifest entries.
#![allow(dead_code)]

use std::path::PathBuf;

pub struct Clip {
    pub data: Vec<u8>,
    /// The clip's manifest.json entry.
    pub entry: serde_json::Value,
}

fn video_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/files/video")
}

/// `name` is the manifest's `file`, like `mpeg2/ipb_closed.m2v`.
pub fn clip(name: &str) -> Clip {
    let manifest = std::fs::read_to_string(video_dir().join("manifest.json")).unwrap();
    let manifest: serde_json::Value = serde_json::from_str(&manifest).unwrap();
    let entry = manifest
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["file"] == name)
        .unwrap_or_else(|| panic!("{name} is not in the manifest"))
        .clone();
    let data = std::fs::read(video_dir().join(name)).unwrap();
    Clip { data, entry }
}
