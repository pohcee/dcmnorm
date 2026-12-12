//! `FrameDecoder` against today's whole-object path: for every grey fixture (and HTJ2K / J2K
//! transcodes), stored values times the frame's rescale equal `decode_frame_grayscale_values`;
//! colour frames equal `decode_frame_texture_rgb_values` with alpha 255. Plus the unsupported
//! reasons, span checks, a frame split over fragments, and `single_frame_part10`.

use std::io::Cursor;
use std::path::{Path, PathBuf};

use dcmnorm_core::value::PixelFragmentSequence;
use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_encoding::transfer_syntax::TransferSyntaxIndex;
use dcmnorm_object::DefaultDicomObject;

use super::frame_decoder::{
    frame_decoder_support, single_frame_part10, FrameDecodeError, FrameDecoder, FrameSampleFormat,
};
use super::frame_index::{index_frames, FrameIndex, IndexFramesOptions, PixelFacts};
use super::io::{read_dicom_bytes, transcode_dicom_bytes, write_dicom_bytes};
use super::render::{
    decode_frame_grayscale_values, decode_frame_rgb_values, decode_frame_texture_rgb_values,
    render_dicom_frame, RenderOutputFormat, RenderPipelineOptions,
};
use super::test_support::{
    native_part10, write_synthetic_enhanced, SyntheticStack, EXPLICIT_VR_BIG_ENDIAN,
};

const HTJ2K: &str = "1.2.840.10008.1.2.4.201";
const J2K: &str = "1.2.840.10008.1.2.4.90";

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("test/files")
        .join(name)
}

fn index_of(bytes: &[u8]) -> FrameIndex {
    index_frames(&mut Cursor::new(bytes), &IndexFramesOptions::default()).unwrap()
}

fn span_bytes(bytes: &[u8], index: &FrameIndex, frame: usize) -> Vec<u8> {
    let (offset, length) = index.spans.as_ref().unwrap()[frame];
    bytes[offset as usize..(offset + length) as usize].to_vec()
}

/// The decoder's output for `frame`, as a fresh buffer.
fn decode(bytes: &[u8], index: &FrameIndex, frame: usize) -> (FrameDecoder, Vec<u8>) {
    let facts = index.pixel.as_ref().unwrap();
    let mut decoder = FrameDecoder::new(facts).unwrap();
    let mut out = vec![0u8; decoder.frame_bytes()];
    decoder
        .decode_into(&span_bytes(bytes, index, frame), &mut out)
        .unwrap();
    (decoder, out)
}

/// Stored values times the frame's rescale, as `decode_frame_grayscale_values` has them.
fn grey_values(bytes: &[u8], index: &FrameIndex, frame: usize) -> Vec<f64> {
    let (decoder, out) = decode(bytes, index, frame);
    let values = index.values.as_ref().unwrap();
    let (slope, intercept) = (values.slope[frame], values.intercept[frame]);
    let signed = match decoder.sample_format() {
        FrameSampleFormat::Uint16 => false,
        FrameSampleFormat::Int16 => true,
        FrameSampleFormat::Rgba8 => panic!("grey decodes to stored values"),
    };
    out.chunks_exact(2)
        .map(|c| {
            let stored = if signed {
                f64::from(i16::from_le_bytes([c[0], c[1]]))
            } else {
                f64::from(u16::from_le_bytes([c[0], c[1]]))
            };
            if slope == 1.0 && intercept == 0.0 {
                stored
            } else {
                stored * slope + intercept
            }
        })
        .collect()
}

fn assert_grey_matches(name: &str, bytes: &[u8]) {
    let index = index_of(bytes);
    let object = read_dicom_bytes(bytes).unwrap();
    let frames = index.spans.as_ref().unwrap().len();
    for frame in [0, frames - 1] {
        let expected = decode_frame_grayscale_values(&object, frame).unwrap().1;
        let actual = grey_values(bytes, &index, frame);
        assert_eq!(actual.len(), expected.len(), "{name} frame {frame}");
        for (i, (a, e)) in actual.iter().zip(&expected).enumerate() {
            assert!(
                a.to_bits() == e.to_bits(),
                "{name} frame {frame} sample {i}: {a} != {e}"
            );
        }
    }
}

/// Whether `decode_into` turns frame 0 down as `codestream_mismatch`.
fn codestream_mismatch(bytes: &[u8], index: &FrameIndex) -> bool {
    let mut decoder = FrameDecoder::new(index.pixel.as_ref().unwrap()).unwrap();
    let mut out = vec![0u8; decoder.frame_bytes()];
    matches!(
        decoder.decode_into(&span_bytes(bytes, index, 0), &mut out),
        Err(FrameDecodeError::Unsupported("codestream_mismatch"))
    )
}

#[test]
fn matches_legacy_grayscale() {
    let required = [
        "ct.dcm",
        "mr.dcm",
        "mr_jpegls_lossless.dcm",
        "mr_rle.dcm",
        "mr_jpeg2000_lossless.dcm",
        "jpeg_extended_12bit.dcm",
        "dx.dcm",
    ];
    let mut checked = Vec::new();
    let mut lut_skipped = Vec::new();
    let mut mismatched = Vec::new();
    let mut paths: Vec<PathBuf> = std::fs::read_dir(fixture(""))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "dcm"))
        .collect();
    paths.sort();
    for path in paths {
        let name = path.file_name().unwrap().to_str().unwrap().to_owned();
        let bytes = std::fs::read(&path).unwrap();
        let Ok(index) = index_frames(&mut Cursor::new(&bytes), &IndexFramesOptions::default())
        else {
            continue;
        };
        let Some(facts) = index.pixel.as_ref() else {
            continue;
        };
        if facts.samples_per_pixel != 1
            || index.spans.is_none()
            || !index.complete
            || frame_decoder_support(facts).is_err()
        {
            continue;
        }
        if facts.has_modality_lut_sequence {
            lut_skipped.push(name);
            continue;
        }
        let object = read_dicom_bytes(&bytes).unwrap();
        if decode_frame_grayscale_values(&object, 0).is_err() {
            // Today's path can't decode it either (a damaged fixture).
            continue;
        }
        if codestream_mismatch(&bytes, &index) {
            // The legacy route corrects the attributes first (dx2.dcm: BitsStored 14 over a
            // wider codestream).
            mismatched.push(name);
            continue;
        }
        assert_grey_matches(&name, &bytes);
        checked.push(name);
    }
    for name in required {
        assert!(checked.iter().any(|c| c == name), "{name} not checked");
    }
    assert!(
        lut_skipped.iter().any(|n| n == "modality_lut_sequence.dcm"),
        "{lut_skipped:?}"
    );
    assert!(mismatched.len() <= 1, "{mismatched:?}");

    for name in ["mr.dcm", "ct.dcm"] {
        let source = std::fs::read(fixture(name)).unwrap();
        // explicit_vr_be.dcm is RGB (matches_legacy_rgb), so big-endian grey comes from here.
        for uid in [HTJ2K, J2K, EXPLICIT_VR_BIG_ENDIAN] {
            let bytes = transcode_dicom_bytes(&source, uid).unwrap();
            assert_grey_matches(&format!("{name} as {uid}"), &bytes);
        }
    }
}

/// `rgb_interleaved.dcm` relabelled YBR_FULL (native), and that as RLE (which keeps YBR).
fn ybr_sources() -> Vec<(String, Vec<u8>)> {
    let mut object =
        read_dicom_bytes(std::fs::read(fixture("rgb_interleaved.dcm")).unwrap()).unwrap();
    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("YBR_FULL"),
    ));
    let native = write_dicom_bytes(&mut object).unwrap();

    // This build has no RLE encoder: one literal-run segment per sample plane.
    let samples = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap();
    let mut rle = vec![0u8; 64];
    rle[..4].copy_from_slice(&3u32.to_le_bytes());
    for plane in 0..3 {
        let offset = rle.len() as u32;
        rle[4 + plane * 4..8 + plane * 4].copy_from_slice(&offset.to_le_bytes());
        let bytes: Vec<u8> = samples.iter().skip(plane).step_by(3).copied().collect();
        for run in bytes.chunks(128) {
            rle.push((run.len() - 1) as u8);
            rle.extend_from_slice(run);
        }
    }
    if rle.len() % 2 == 1 {
        rle.push(0);
    }
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(Vec::<u32>::new(), vec![rle]),
    ));
    object.meta_mut().set_transfer_syntax(
        dcmnorm_transcode::TransferSyntaxRegistry
            .get(uids::RLE_LOSSLESS)
            .unwrap(),
    );
    let rle = write_dicom_bytes(&mut object).unwrap();
    vec![
        ("native YBR_FULL".to_owned(), native),
        ("RLE YBR_FULL".to_owned(), rle),
    ]
}

fn assert_rgb_matches(name: &str, bytes: &[u8]) {
    let index = index_of(bytes);
    let facts = index.pixel.as_ref().unwrap();
    let object = read_dicom_bytes(bytes).unwrap();
    let frames = index.spans.as_ref().unwrap().len();
    for frame in [0, frames - 1] {
        let (decoder, out) = decode(bytes, &index, frame);
        assert_eq!(decoder.sample_format(), FrameSampleFormat::Rgba8, "{name}");
        // ICC is the router's job: with a profile, compare with the same decode before it.
        let expected = if facts.has_icc_profile {
            decode_frame_rgb_values(&object, frame).unwrap().1
        } else {
            decode_frame_texture_rgb_values(&object, frame).unwrap().1
        };
        assert_eq!(out.len() / 4 * 3, expected.len(), "{name} frame {frame}");
        assert!(out.chunks_exact(4).all(|p| p[3] == 255), "{name} alpha");
        let rgb: Vec<u8> = out
            .chunks_exact(4)
            .flat_map(|p| [p[0], p[1], p[2]])
            .collect();
        assert!(rgb == expected, "{name} frame {frame}: RGB differs");
    }
}

#[test]
fn matches_legacy_rgb() {
    let mut names = vec![
        "rgb_interleaved.dcm".to_owned(),
        "rgb_planar.dcm".to_owned(),
        "explicit_vr_be.dcm".to_owned(),
        "sc_jpeg_baseline.dcm".to_owned(),
        "wsi.dcm".to_owned(),
        "wsi_ybr.dcm".to_owned(),
    ];
    for entry in std::fs::read_dir(fixture("")).unwrap() {
        let name = entry.unwrap().file_name().to_str().unwrap().to_owned();
        if name.starts_with("sc_jpeg_dcmtk_ybr_") {
            names.push(name);
        }
    }
    assert!(names.len() >= 11, "{names:?}");
    let mut icc = Vec::new();
    for name in &names {
        let bytes = std::fs::read(fixture(name)).unwrap();
        if index_of(&bytes).pixel.unwrap().has_icc_profile {
            icc.push(name.clone());
        }
        assert_rgb_matches(name, &bytes);
    }
    // Both carry ICC profiles; compared with the decode before ICC is applied.
    assert_eq!(icc, ["wsi.dcm", "wsi_ybr.dcm"]);
    for (name, bytes) in ybr_sources() {
        assert_rgb_matches(&name, &bytes);
    }
    let rgb = std::fs::read(fixture("rgb_interleaved.dcm")).unwrap();
    for uid in [HTJ2K, J2K] {
        let bytes = transcode_dicom_bytes(&rgb, uid).unwrap();
        assert_rgb_matches(&format!("rgb_interleaved.dcm as {uid}"), &bytes);
    }
}

/// A native signed 4x4 frame, BitsStored 12, positive samples with bit 15 set.
fn signed_12bit() -> Vec<u8> {
    let mut object = read_dicom_bytes(native_part10(4, 4, 16, 1)).unwrap();
    let us = |v: u16| PrimitiveValue::U16(vec![v].into());
    object.put(DataElement::new(tags::BITS_STORED, VR::US, us(12)));
    object.put(DataElement::new(tags::HIGH_BIT, VR::US, us(11)));
    object.put(DataElement::new(tags::PIXEL_REPRESENTATION, VR::US, us(1)));
    let samples: Vec<u16> = (0..16u16)
        .map(|i| match i % 4 {
            0 => 0x8000 | (i * 100), // positive, stray bit 15
            1 => 0xF000 | (i * 50),  // positive, stray high nibble
            2 => 0x0800 | i,         // negative in 12 bits
            _ => 0xFFFF,             // -1
        })
        .collect();
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OW,
        PrimitiveValue::U16(samples.into()),
    ));
    write_dicom_bytes(&mut object).unwrap()
}

#[test]
fn signed_12bit_high_bits_masked() {
    let bytes = signed_12bit();
    let index = index_of(&bytes);
    let (decoder, _) = decode(&bytes, &index, 0);
    assert_eq!(decoder.sample_format(), FrameSampleFormat::Int16);
    let object = read_dicom_bytes(&bytes).unwrap();
    let expected = decode_frame_grayscale_values(&object, 0).unwrap().1;
    assert_eq!(grey_values(&bytes, &index, 0), expected);
    assert!(expected.iter().any(|&v| v < 0.0) && expected.iter().any(|&v| v > 0.0));
}

fn facts_of(name: &str) -> PixelFacts {
    index_of(&std::fs::read(fixture(name)).unwrap())
        .pixel
        .unwrap()
}

fn unsupported(facts: &PixelFacts) -> &'static str {
    let reason = frame_decoder_support(facts).unwrap_err();
    match FrameDecoder::new(facts) {
        Err(FrameDecodeError::Unsupported(r)) => assert_eq!(r, reason),
        Err(other) => panic!("expected Unsupported, got {other:?}"),
        Ok(_) => panic!("expected Unsupported"),
    }
    reason
}

#[test]
fn unsupported_reasons() {
    assert_eq!(unsupported(&facts_of("rtdose.dcm")), "bits_allocated");

    let mut palette = facts_of("mr.dcm");
    palette.photometric_interpretation = "PALETTE COLOR".to_owned();
    assert_eq!(unsupported(&palette), "photometric");

    let mut deflated = facts_of("mr.dcm");
    deflated.transfer_syntax_uid = uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN.to_owned();
    assert_eq!(unsupported(&deflated), "transfer_syntax");
    assert_eq!(
        FrameDecodeError::Unsupported("transfer_syntax").to_string(),
        "unsupported: transfer_syntax"
    );

    // An 8-bit grey HTJ2K frame whose facts claim three samples.
    let bytes = transcode_dicom_bytes(native_part10(8, 8, 8, 1), HTJ2K).unwrap();
    let index = index_of(&bytes);
    let mut facts = index.pixel.clone().unwrap();
    facts.samples_per_pixel = 3;
    facts.photometric_interpretation = "RGB".to_owned();
    let mut decoder = FrameDecoder::new(&facts).unwrap();
    let mut out = vec![0u8; decoder.frame_bytes()];
    match decoder.decode_into(&span_bytes(&bytes, &index, 0), &mut out) {
        Err(FrameDecodeError::Unsupported("codestream_mismatch")) => {}
        other => panic!("expected codestream_mismatch, got {other:?}"),
    }
}

#[test]
fn bad_span_rejected() {
    let bytes = std::fs::read(fixture("sc_jpeg_baseline.dcm")).unwrap();
    let index = index_of(&bytes);
    let facts = index.pixel.as_ref().unwrap();
    let mut decoder = FrameDecoder::new(facts).unwrap();
    let (offset, length) = index.spans.as_ref().unwrap()[0];
    let mut out = vec![0u8; decoder.frame_bytes()];

    let late = &bytes[offset as usize + 2..(offset + length) as usize];
    let error = decoder.decode_into(late, &mut out).unwrap_err();
    assert!(matches!(error, FrameDecodeError::BadSpan(_)), "{error:?}");
    assert!(error.to_string().starts_with("bad frame span: "), "{error}");

    let span = &bytes[offset as usize..(offset + length) as usize];
    let mut short = vec![0u8; decoder.frame_bytes() - 4];
    let error = decoder.decode_into(span, &mut short).unwrap_err();
    assert_eq!(
        error,
        FrameDecodeError::OutputSize {
            expected: decoder.frame_bytes(),
            actual: decoder.frame_bytes() - 4,
        }
    );
    assert_eq!(
        error.to_string(),
        format!(
            "output size {}, expected {}",
            decoder.frame_bytes() - 4,
            decoder.frame_bytes()
        )
    );

    // A native span must be exactly one frame.
    let bytes = std::fs::read(fixture("mr.dcm")).unwrap();
    let index = index_of(&bytes);
    let mut decoder = FrameDecoder::new(index.pixel.as_ref().unwrap()).unwrap();
    let span = span_bytes(&bytes, &index, 0);
    let mut out = vec![0u8; decoder.frame_bytes()];
    let error = decoder
        .decode_into(&span[..span.len() - 2], &mut out)
        .unwrap_err();
    assert!(matches!(error, FrameDecodeError::BadSpan(_)), "{error:?}");
}

#[test]
fn multi_fragment_frame_decodes() {
    // The scan_groups_by_soi shape (three frames of two fragments, an empty BOT) with real
    // JPEG: sc_jpeg_baseline's frame split in two.
    let bytes = std::fs::read(fixture("sc_jpeg_baseline.dcm")).unwrap();
    let mut object = read_dicom_bytes(&bytes).unwrap();
    let fragment = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .fragments()
        .unwrap()[0]
        .clone();
    let mut split = (fragment.len() / 2) & !1;
    while fragment[split..].starts_with(&[0xFF, 0xD8]) {
        split += 2;
    }
    let (head, tail) = fragment.split_at(split);
    let fragments: Vec<Vec<u8>> = (0..3)
        .flat_map(|_| [head.to_vec(), tail.to_vec()])
        .collect();
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from("3"),
    ));
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(Vec::<u32>::new(), fragments),
    ));
    let split_bytes = write_dicom_bytes(&mut object).unwrap();
    let split_index = index_of(&split_bytes);
    assert_eq!(split_index.fragments, 6);

    let (_, whole) = decode(&bytes, &index_of(&bytes), 0);
    for frame in 0..3 {
        let (_, out) = decode(&split_bytes, &split_index, frame);
        assert!(out == whole, "frame {frame}");
    }
}

fn enhanced_bytes() -> Vec<u8> {
    let stack = SyntheticStack {
        rows: 6,
        cols: 7,
        row_vector: [1.0, 0.0, 0.0],
        col_vector: [0.0, 1.0, 0.0],
        pixel_spacing: [1.0, 1.0],
        positions: (0..4).map(|k| [0.0, 0.0, k as f64]).collect(),
        modality: "CT",
        frame_of_reference_uid: "1.2.3.4".to_owned(),
        study_instance_uid: "1.2.3.5".to_owned(),
        series_instance_uid: "1.2.3.6".to_owned(),
    };
    let path = write_synthetic_enhanced(&stack, &[0, 1, 2, 3], |p| {
        40.0 * p[0] - 30.0 * p[1] + 100.0 * p[2] - 120.0
    });
    let bytes = std::fs::read(&path).unwrap();
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
    bytes
}

#[test]
fn single_frame_part10_renders_the_same() {
    let enhanced = enhanced_bytes();
    for bytes in [
        enhanced.clone(),
        transcode_dicom_bytes(&enhanced, HTJ2K).unwrap(),
    ] {
        let index = index_of(&bytes);
        let facts = index.pixel.as_ref().unwrap();
        let single =
            single_frame_part10(&index.header, 2, &span_bytes(&bytes, &index, 2), facts).unwrap();
        let single_object: DefaultDicomObject = read_dicom_bytes(&single).unwrap();
        let whole_object = read_dicom_bytes(&bytes).unwrap();
        let render = |object: &DefaultDicomObject, frame_index| {
            let options = RenderPipelineOptions {
                frame_index,
                ..Default::default()
            };
            render_dicom_frame(object, RenderOutputFormat::Png, &options)
                .unwrap()
                .bytes
        };
        assert!(
            render(&single_object, 0) == render(&whole_object, 2),
            "{}",
            facts.transfer_syntax_uid
        );
        // And the decoded values (per-frame rescale from the kept item).
        let single_index = index_of(&single);
        assert_eq!(single_index.spans.as_ref().unwrap().len(), 1);
        assert_eq!(
            grey_values(&single, &single_index, 0),
            decode_frame_grayscale_values(&whole_object, 2).unwrap().1
        );
    }
}
