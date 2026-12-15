//! Shared test helpers: the clips under test/files/video, their manifest entries and the frame
//! numbers drawn in them.
#![allow(dead_code)]

use std::path::PathBuf;

use dcmnorm_video::{Frame, Samples};

pub struct Clip {
    pub data: Vec<u8>,
    /// The clip's manifest.json entry.
    pub entry: serde_json::Value,
}

fn video_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/files/video")
}

/// Every entry of manifest.json.
pub fn manifest() -> Vec<serde_json::Value> {
    let manifest = std::fs::read_to_string(video_dir().join("manifest.json")).unwrap();
    serde_json::from_str(&manifest).unwrap()
}

/// `name` is the manifest's `file`, like `mpeg2/ipb_closed.m2v`.
pub fn clip(name: &str) -> Clip {
    let entry = manifest()
        .iter()
        .find(|e| e["file"] == name)
        .unwrap_or_else(|| panic!("{name} is not in the manifest"))
        .clone();
    let data = std::fs::read(video_dir().join(name)).unwrap();
    Clip { data, entry }
}

/// The frame number drawn in the top 16 rows (see make_clips.py): block `b` of 16x16 luma pixels
/// from the left is white if bit `b` is set, else black. Panics when a block is neither.
pub fn read_marker(frame: &Frame) -> u16 {
    let y = &frame.planes[0];
    let Samples::U8(samples) = &y.samples else {
        panic!("markers are only drawn in 8-bit clips");
    };
    let mut number = 0;
    for b in 0..(y.width / 16).min(16) {
        // Away from the edges, which lossy coding smears.
        let inner: Vec<u32> = (4..12)
            .flat_map(|row| &samples[row * y.width + b * 16 + 4..][..8])
            .map(|&v| u32::from(v))
            .collect();
        let mean = inner.iter().sum::<u32>() / inner.len() as u32;
        let spread = inner.iter().max().unwrap() - inner.iter().min().unwrap();
        assert!(
            !(40..=210).contains(&mean) && spread <= 40,
            "marker block {b} is unclear (mean {mean}, spread {spread})"
        );
        number |= u16::from(mean > 126) << b;
    }
    number
}
