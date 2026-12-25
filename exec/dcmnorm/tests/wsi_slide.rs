//! `dcmnorm --wsi-layout SLIDE` and `dcmnorm wsi convert SLIDE -o DIR` on a small tiled TIFF
//! written here (uncompressed, two levels).

use std::path::PathBuf;
use std::process::Command;

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A classic little-endian TIFF with tiled RGB images (one IFD each), the first described as an
/// Aperio slide so the vendor metadata is read too.
fn write_tiled_tiff(levels: &[(u32, u32)], tile: u32) -> Vec<u8> {
    let mut out = b"II\x2a\x00\0\0\0\0".to_vec();
    let mut pointer = 4usize;
    for (index, &(width, height)) in levels.iter().enumerate() {
        let across = width.div_ceil(tile);
        let down = height.div_ceil(tile);
        let mut offsets = Vec::new();
        for t in 0..across * down {
            offsets.push(out.len() as u32);
            let value = (t * 40 + index as u32 * 7) as u8;
            out.extend(std::iter::repeat_n(value, (tile * tile * 3) as usize));
        }
        let counts = vec![tile * tile * 3; offsets.len()];
        let description = if index == 0 {
            "Aperio Image Library v12.0.0\r\n64x48 (32x32) RAW|AppMag = 20|MPP = 0.25\0".to_string()
        } else {
            "Aperio Image Library v12.0.0\r\n64x48 -> 32x24\0".to_string()
        };
        let mut values: Vec<(u16, u16, u32, Vec<u8>)> = vec![
            (256, 4, 1, width.to_le_bytes().to_vec()),
            (257, 4, 1, height.to_le_bytes().to_vec()),
            (
                258,
                3,
                3,
                [8u16, 8, 8].iter().flat_map(|v| v.to_le_bytes()).collect(),
            ),
            (259, 3, 1, 1u16.to_le_bytes().to_vec()),
            (262, 3, 1, 2u16.to_le_bytes().to_vec()),
            (270, 2, description.len() as u32, description.into_bytes()),
            (277, 3, 1, 3u16.to_le_bytes().to_vec()),
            (322, 4, 1, tile.to_le_bytes().to_vec()),
            (323, 4, 1, tile.to_le_bytes().to_vec()),
            (
                324,
                4,
                offsets.len() as u32,
                offsets.iter().flat_map(|v| v.to_le_bytes()).collect(),
            ),
            (
                325,
                4,
                counts.len() as u32,
                counts.iter().flat_map(|v| v.to_le_bytes()).collect(),
            ),
        ];
        let mut fields = Vec::new();
        for (_, _, _, bytes) in &mut values {
            if bytes.len() > 4 {
                if out.len() % 2 == 1 {
                    out.push(0);
                }
                fields.push((out.len() as u32).to_le_bytes().to_vec());
                out.extend_from_slice(bytes);
            } else {
                let mut inline = bytes.clone();
                inline.resize(4, 0);
                fields.push(inline);
            }
        }
        if out.len() % 2 == 1 {
            out.push(0);
        }
        let ifd = out.len() as u32;
        out[pointer..pointer + 4].copy_from_slice(&ifd.to_le_bytes());
        out.extend_from_slice(&(values.len() as u16).to_le_bytes());
        for ((tag, kind, count, _), field) in values.iter().zip(&fields) {
            out.extend_from_slice(&tag.to_le_bytes());
            out.extend_from_slice(&kind.to_le_bytes());
            out.extend_from_slice(&count.to_le_bytes());
            out.extend_from_slice(field);
        }
        pointer = out.len();
        out.extend_from_slice(&[0; 4]);
    }
    out
}

#[test]
fn layout_and_convert_a_slide_file() {
    let dir = Dir(std::env::temp_dir().join(format!("dcmnorm-wsi-slide-{}", std::process::id())));
    std::fs::create_dir_all(&dir.0).unwrap();
    let slide = dir.0.join("small.svs");
    std::fs::write(&slide, write_tiled_tiff(&[(64, 48), (32, 24)], 32)).unwrap();
    let dcmnorm = env!("CARGO_BIN_EXE_dcmnorm");

    let output = Command::new(dcmnorm)
        .arg("--wsi-layout")
        .arg(&slide)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let layout: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(layout["vendor"]["format"], "aperio-svs");
    assert_eq!(layout["vendor"]["mppX"], 0.25);
    assert_eq!(layout["levels"].as_array().unwrap().len(), 2);
    assert_eq!(layout["levels"][0]["tiles"]["tilesAcross"], 2);
    assert_eq!(
        layout["levels"][0]["level"]["transferSyntaxUid"],
        "1.2.840.10008.1.2.1"
    );

    let attrs = dir.0.join("attrs.json");
    std::fs::write(&attrs, r#"{"PatientID": "P-7", "AccessionNumber": "ACC1", "StudyInstanceUID": "1.2.826.0.1.3680043.2.1"}"#).unwrap();
    let out_dir = dir.0.join("dicom");
    let output = Command::new(dcmnorm)
        .args(["wsi", "convert"])
        .arg(&slide)
        .arg("-o")
        .arg(&out_dir)
        .arg("--attrs")
        .arg(&attrs)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["instances"].as_array().unwrap().len(), 2);
    let level0 = out_dir.join("level-0.dcm");
    let object = dcmnorm::dicom_io::read_dicom_file(&level0).unwrap();
    let text = |tag| {
        object
            .get(tag)
            .unwrap()
            .to_str()
            .unwrap()
            .trim_end_matches(['\0', ' '])
            .to_string()
    };
    use dcmnorm_dictionary::tags;
    assert_eq!(text(tags::PATIENT_ID), "P-7");
    assert_eq!(text(tags::STUDY_INSTANCE_UID), "1.2.826.0.1.3680043.2.1");
    assert_eq!(text(tags::NUMBER_OF_FRAMES), "4");

    // the converted files describe as the slide does
    let output = Command::new(dcmnorm)
        .arg("--wsi-layout")
        .arg(&level0)
        .arg(out_dir.join("level-1.dcm"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let described: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(described["levels"].as_array().unwrap().len(), 2);
    assert_eq!(
        described["levels"][0]["level"]["pixelSpacingMm"],
        serde_json::json!([0.00025, 0.00025])
    );

    // --attrs also takes a JSON object inline
    let inline_dir = dir.0.join("inline");
    let output = Command::new(dcmnorm)
        .args(["wsi", "convert"])
        .arg(&slide)
        .arg("-o")
        .arg(&inline_dir)
        .args(["--attrs", r#"{"PatientID": "P-8"}"#, "--no-extras"])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let object = dcmnorm::dicom_io::read_dicom_file(inline_dir.join("level-0.dcm")).unwrap();
    assert_eq!(
        object
            .get(tags::PATIENT_ID)
            .unwrap()
            .to_str()
            .unwrap()
            .trim_end_matches(['\0', ' ']),
        "P-8"
    );

    let bad = Command::new(dcmnorm)
        .args(["wsi", "convert"])
        .arg(&slide)
        .arg("-o")
        .arg(&out_dir)
        .args(["--raw-encoding", "webp"])
        .output()
        .unwrap();
    assert!(!bad.status.success());
}
