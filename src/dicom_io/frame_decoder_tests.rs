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

use super::consistency::check_dicom_logic;
use super::frame_decoder::{
    frame_decoder_support, single_frame_part10, FrameDecodeError, FrameDecoder, FrameSampleFormat,
};
use dcmnorm_jpeg2000::codestream as j2k_codestream;
use dcmnorm_jpeg2000::htj2k::{self, DecodeIntoError};

use super::frame_index::{index_frames, FrameIndex, IndexFramesOptions, PixelFacts};
use super::io::{read_dicom_bytes, transcode_dicom_bytes, write_dicom_bytes};
use super::render::{
    decode_frame_grayscale_values, decode_frame_rgb_values, decode_frame_texture_rgb_values,
    frame_warning, frame_warnings, overlay_planes, render_all_dicom_frames, render_dicom_frame,
    RenderOutputFormat, RenderPipelineOptions,
};
use super::test_support::{
    native_part10, write_synthetic_enhanced, SyntheticStack, EXPLICIT_VR_BIG_ENDIAN,
};

const HTJ2K: &str = "1.2.840.10008.1.2.4.201";
const J2K: &str = "1.2.840.10008.1.2.4.90";
const JPEG_LS_LOSSLESS: &str = "1.2.840.10008.1.2.4.80";
const JPEG_LOSSLESS_SV1: &str = "1.2.840.10008.1.2.4.70";

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("test/files")
        .join(name)
}

/// Every `.dcm` file in test/files, sorted.
fn dcm_fixtures() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = std::fs::read_dir(fixture(""))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "dcm"))
        .collect();
    paths.sort();
    paths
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
        // BitsStored 14 over a deeper JPEG 2000 codestream.
        "dx2.dcm",
    ];
    let mut checked = Vec::new();
    let mut lut_skipped = Vec::new();
    for path in dcm_fixtures() {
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

    for name in ["mr.dcm", "ct.dcm"] {
        let source = std::fs::read(fixture(name)).unwrap();
        // explicit_vr_be.dcm is RGB (matches_legacy_rgb), so big-endian grey comes from here.
        for uid in [HTJ2K, J2K, EXPLICIT_VR_BIG_ENDIAN] {
            let bytes = transcode_dicom_bytes(&source, uid).unwrap();
            if uid == EXPLICIT_VR_BIG_ENDIAN {
                assert_explicit_vr_big_endian(&bytes);
            }
            assert_grey_matches(&format!("{name} as {uid}"), &bytes);
        }
    }

    // 8-bit grey through HTJ2K's decode_into (one byte per sample).
    let bytes = transcode_dicom_bytes(grey8(false), HTJ2K).unwrap();
    let index = index_of(&bytes);
    assert_eq!(index.pixel.as_ref().unwrap().bits_allocated, 8);
    assert_grey_matches("8-bit grey as HTJ2K", &bytes);
}

/// The file's transfer syntax is Explicit VR Big Endian, and its Pixel Data element header is
/// written that way (big-endian tag, explicit VR).
fn assert_explicit_vr_big_endian(bytes: &[u8]) {
    let index = index_of(bytes);
    assert_eq!(
        index.pixel.as_ref().unwrap().transfer_syntax_uid,
        EXPLICIT_VR_BIG_ENDIAN
    );
    let at = index.pixel_data_offset.unwrap() as usize;
    assert_eq!(&bytes[at..at + 4], &[0x7F, 0xE0, 0x00, 0x10]);
    assert!(matches!(&bytes[at + 4..at + 6], b"OW" | b"OB"));
}

/// A native 2-frame 16x12 8-bit grey object, unsigned or signed (BitsStored 8), with every byte
/// value present.
fn grey8(signed: bool) -> Vec<u8> {
    let mut object = read_dicom_bytes(native_part10(12, 16, 8, 2)).unwrap();
    if signed {
        object.put(DataElement::new(
            tags::PIXEL_REPRESENTATION,
            VR::US,
            PrimitiveValue::U16(vec![1].into()),
        ));
    }
    let samples: Vec<u8> = (0..2 * 12 * 16).map(|i| (i * 7 % 256) as u8).collect();
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::U8(samples.into()),
    ));
    write_dicom_bytes(&mut object).unwrap()
}

#[test]
fn native_signed_8bit_matches_legacy() {
    let bytes = grey8(true);
    let index = index_of(&bytes);
    let (decoder, _) = decode(&bytes, &index, 0);
    assert_eq!(decoder.sample_format(), FrameSampleFormat::Int16);
    assert_grey_matches("signed 8-bit", &bytes);
    let values = grey_values(&bytes, &index, 1);
    assert!(values.iter().any(|&v| v < 0.0) && values.iter().any(|&v| v > 0.0));
}

#[cfg(feature = "render")]
#[test]
fn dx2_renders_the_same_as_its_own_object() {
    // dx2.dcm declares BitsStored 14 over a wider JPEG 2000 codestream.
    let bytes = std::fs::read(fixture("dx2.dcm")).unwrap();
    let index = index_of(&bytes);
    let facts = index.pixel.as_ref().unwrap();
    let single =
        single_frame_part10(&index.header, 0, &span_bytes(&bytes, &index, 0), facts).unwrap();
    let options = RenderPipelineOptions::default();
    let render = |object: &DefaultDicomObject| {
        render_dicom_frame(object, RenderOutputFormat::Png, &options)
            .unwrap()
            .bytes
    };
    assert!(
        render(&read_dicom_bytes(&single).unwrap()) == render(&read_dicom_bytes(&bytes).unwrap())
    );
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

    // Not from the encoder under test elsewhere: one literal-run segment per sample plane.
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

    let mut planar = read_dicom_bytes(std::fs::read(fixture("rgb_planar.dcm")).unwrap()).unwrap();
    planar.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("YBR_FULL"),
    ));
    let planar = write_dicom_bytes(&mut planar).unwrap();

    // JPEG 2000 (HTJ2K) of YBR_FULL samples without the MCT: the decoder hands back YBR.
    // This build's encoders always apply the MCT, so openjph-core writes it.
    let (no_mct_htj2k, no_mct_j2k) = no_mct_ybr(&native);
    vec![
        ("native YBR_FULL".to_owned(), native),
        ("RLE YBR_FULL".to_owned(), rle),
        ("native planar YBR_FULL".to_owned(), planar),
        ("HTJ2K YBR_FULL, no MCT".to_owned(), no_mct_htj2k),
        ("J2K-labelled YBR_FULL, no MCT".to_owned(), no_mct_j2k),
    ]
}

/// `native` (8-bit, three samples, interleaved, YBR_FULL) as a reversible 3-component JPEG 2000
/// codestream without the MCT, labelled HTJ2K and (same codestream) JPEG 2000 Lossless.
fn no_mct_ybr(native: &[u8]) -> (Vec<u8>, Vec<u8>) {
    use openjph_core::codestream::Codestream;
    use openjph_core::file::MemOutfile;
    use openjph_core::types::{Point, Size};

    let mut object = read_dicom_bytes(native).unwrap();
    let rows = u32::from(object.element(tags::ROWS).unwrap().uint16().unwrap());
    let cols = u32::from(object.element(tags::COLUMNS).unwrap().uint16().unwrap());
    let samples = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .into_owned();
    let mut cs = Codestream::new();
    cs.access_siz_mut().set_image_extent(Point::new(cols, rows));
    cs.access_siz_mut().set_num_components(3);
    for c in 0..3 {
        cs.access_siz_mut()
            .set_comp_info(c, Point::new(1, 1), 8, false);
    }
    cs.access_siz_mut().set_tile_size(Size::new(cols, rows));
    cs.access_cod_mut().set_num_decomposition(0);
    cs.access_cod_mut().set_reversible(true);
    cs.access_cod_mut().set_color_transform(false);
    cs.set_planar(0);
    let mut outfile = MemOutfile::new();
    cs.write_headers(&mut outfile, &[]).unwrap();
    let cols = cols as usize;
    for row in samples.chunks_exact(cols * 3).take(rows as usize) {
        for c in 0..3 {
            let line: Vec<i32> = row
                .iter()
                .skip(c)
                .step_by(3)
                .map(|&v| i32::from(v))
                .collect();
            cs.exchange(&line, c as u32).unwrap();
        }
    }
    cs.flush(&mut outfile).unwrap();
    let mut encoded = outfile.get_data().to_vec();
    assert_eq!(j2k_codestream::uses_mct(&encoded), Some(false));
    if encoded.len() % 2 == 1 {
        encoded.push(0);
    }
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(Vec::<u32>::new(), vec![encoded]),
    ));
    let mut labelled = |uid: &str| {
        object
            .meta_mut()
            .set_transfer_syntax(dcmnorm_transcode::TransferSyntaxRegistry.get(uid).unwrap());
        write_dicom_bytes(&mut object).unwrap()
    };
    (labelled(HTJ2K), labelled(J2K))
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
    let required = [
        "rgb_interleaved.dcm",
        "rgb_planar.dcm",
        "explicit_vr_be.dcm",
        "sc_jpeg_baseline.dcm",
        "sc_jpeg_lossless.dcm",
        "us.dcm",
        "wsi.dcm",
        "wsi_ybr.dcm",
    ];
    let mut checked = Vec::new();
    let mut icc = Vec::new();
    for path in dcm_fixtures() {
        let name = path.file_name().unwrap().to_str().unwrap().to_owned();
        let bytes = std::fs::read(&path).unwrap();
        let Ok(index) = index_frames(&mut Cursor::new(&bytes), &IndexFramesOptions::default())
        else {
            continue;
        };
        let Some(facts) = index.pixel.as_ref() else {
            continue;
        };
        if facts.samples_per_pixel != 3
            || index.spans.is_none()
            || !index.complete
            || frame_decoder_support(facts).is_err()
        {
            continue;
        }
        let object = read_dicom_bytes(&bytes).unwrap();
        let legacy_ok = if facts.has_icc_profile {
            decode_frame_rgb_values(&object, 0).is_ok()
        } else {
            decode_frame_texture_rgb_values(&object, 0).is_ok()
        };
        if !legacy_ok {
            // Today's path can't decode it either (a damaged fixture).
            continue;
        }
        if facts.has_icc_profile {
            icc.push(name.clone());
        }
        assert_rgb_matches(&name, &bytes);
        checked.push(name);
    }
    for name in required {
        assert!(
            checked.iter().any(|c| c == name),
            "{name} not checked: {checked:?}"
        );
    }
    let dcmtk_ybr = checked
        .iter()
        .filter(|n| n.starts_with("sc_jpeg_dcmtk_ybr_"))
        .count();
    assert!(dcmtk_ybr >= 5, "{checked:?}");
    // Both carry ICC profiles; compared with the decode before ICC is applied.
    assert_eq!(icc, ["wsi.dcm", "wsi_ybr.dcm"]);
    // JPEG Lossless SV1 comes from the fixture: this build has no encoder for it.
    assert_eq!(
        facts_of("sc_jpeg_lossless.dcm").transfer_syntax_uid,
        JPEG_LOSSLESS_SV1
    );

    for (name, bytes) in ybr_sources() {
        assert_rgb_matches(&name, &bytes);
    }
    let rgb = std::fs::read(fixture("rgb_interleaved.dcm")).unwrap();
    for uid in [HTJ2K, J2K, JPEG_LS_LOSSLESS] {
        let bytes = transcode_dicom_bytes(&rgb, uid).unwrap();
        assert_eq!(index_of(&bytes).pixel.unwrap().transfer_syntax_uid, uid);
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

    // YBR_FULL_422 only from codecs that convert to RGB; RLE and JPEG 2000 (no MCT) keep the
    // subsampled YBR, so they go the legacy route from the start.
    let mut ybr_422 = facts_of("sc_jpeg_baseline.dcm");
    ybr_422.photometric_interpretation = "YBR_FULL_422".to_owned();
    assert!(frame_decoder_support(&ybr_422).is_ok());
    for uid in [uids::RLE_LOSSLESS, J2K, HTJ2K] {
        let mut kept = ybr_422.clone();
        kept.transfer_syntax_uid = uid.to_owned();
        assert_eq!(unsupported(&kept), "photometric", "{uid}");
    }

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
fn htj2k_layout_mismatch_falls_back_to_the_registry() {
    // HTJ2K grey whose SIZ disagrees with the facts in a way the SIZ check doesn't catch (a
    // width other than Columns): decode_into reports LayoutMismatch and the registry reader
    // decodes, as the legacy route does with the same attributes.
    let source = transcode_dicom_bytes(std::fs::read(fixture("mr.dcm")).unwrap(), HTJ2K).unwrap();
    let mut object = read_dicom_bytes(&source).unwrap();
    let columns = object.element(tags::COLUMNS).unwrap().uint16().unwrap();
    object.put(DataElement::new(
        tags::COLUMNS,
        VR::US,
        PrimitiveValue::U16(vec![columns / 2].into()),
    ));
    let bytes = write_dicom_bytes(&mut object).unwrap();
    let index = index_of(&bytes);
    let facts = index.pixel.as_ref().unwrap();
    let span = span_bytes(&bytes, &index, 0);
    let located = j2k_codestream::locate(&span[8..]).unwrap();
    let mut probe = vec![0u8; usize::from(facts.rows) * usize::from(facts.columns) * 2];
    assert!(matches!(
        htj2k::decode_into(
            located.codestream,
            &mut probe,
            2,
            1,
            u32::from(columns / 2),
            u32::from(facts.rows)
        ),
        Err(DecodeIntoError::LayoutMismatch { width, .. }) if width == u32::from(columns)
    ));
    let mut decoder = FrameDecoder::new(facts).unwrap();
    let mut out = vec![0u8; decoder.frame_bytes()];
    decoder.decode_into(&span, &mut out).unwrap();
    let expected = decode_frame_grayscale_values(&read_dicom_bytes(&bytes).unwrap(), 0)
        .unwrap()
        .1;
    assert_eq!(grey_values(&bytes, &index, 0), expected);
}

#[test]
fn a_jpeg2000_frame_without_its_end_marker_is_decoded_with_a_warning() {
    for uid in [J2K, HTJ2K] {
        let bytes = transcode_dicom_bytes(std::fs::read(fixture("mr.dcm")).unwrap(), uid).unwrap();
        let index = index_of(&bytes);
        let mut decoder = FrameDecoder::new(index.pixel.as_ref().unwrap()).unwrap();
        let mut span = span_bytes(&bytes, &index, 0);
        let mut whole = vec![0u8; decoder.frame_bytes()];
        decoder.decode_into(&span, &mut whole).unwrap();
        assert_eq!(decoder.warning(), None, "{uid}");

        let end = span
            .windows(2)
            .rposition(|pair| pair == [0xFF, 0xD9])
            .unwrap();
        span[end..end + 2].fill(0);
        let mut out = vec![0u8; decoder.frame_bytes()];
        decoder.decode_into(&span, &mut out).unwrap();
        assert_eq!(decoder.warning(), Some("end_marker_missing"), "{uid}");
        assert!(out == whole, "{uid}");

        // The next frame's warning is its own.
        span[end..end + 2].copy_from_slice(&[0xFF, 0xD9]);
        decoder.decode_into(&span, &mut out).unwrap();
        assert_eq!(decoder.warning(), None, "{uid}");

        // Nor is there one for a whole frame that doesn't say how many tile-parts it has (TNsot 0).
        let part = span
            .windows(4)
            .position(|bytes| bytes == [0xFF, 0x90, 0x00, 0x0A])
            .unwrap();
        span[part + 11] = 0;
        decoder.decode_into(&span, &mut out).unwrap();
        assert_eq!(decoder.warning(), None, "{uid}");
        assert!(out == whole, "{uid}");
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

/// The scan_groups_by_soi shape (three frames of two fragments, an empty BOT) with real JPEG:
/// sc_jpeg_baseline's frame split in two.
fn split_fragments() -> Vec<u8> {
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
    write_dicom_bytes(&mut object).unwrap()
}

#[test]
fn multi_fragment_frame_decodes() {
    let bytes = std::fs::read(fixture("sc_jpeg_baseline.dcm")).unwrap();
    let split_bytes = split_fragments();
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

#[cfg(feature = "render")]
#[test]
fn single_frame_part10_renders_the_same() {
    let enhanced = enhanced_bytes();
    let big_endian = transcode_dicom_bytes(&enhanced, EXPLICIT_VR_BIG_ENDIAN).unwrap();
    assert_explicit_vr_big_endian(&big_endian);
    for bytes in [
        enhanced.clone(),
        transcode_dicom_bytes(&enhanced, HTJ2K).unwrap(),
        big_endian,
    ] {
        let index = index_of(&bytes);
        let facts = index.pixel.as_ref().unwrap();
        let single =
            single_frame_part10(&index.header, 2, &span_bytes(&bytes, &index, 2), facts).unwrap();
        let single_object: DefaultDicomObject = read_dicom_bytes(&single).unwrap();
        assert_eq!(
            index_of(&single).pixel.unwrap().transfer_syntax_uid,
            facts.transfer_syntax_uid
        );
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

#[cfg(feature = "render")]
#[test]
fn single_frame_part10_keeps_every_item_of_the_span() {
    let bytes = split_fragments();
    let index = index_of(&bytes);
    let facts = index.pixel.as_ref().unwrap();
    let span = span_bytes(&bytes, &index, 1);
    let single = single_frame_part10(&index.header, 1, &span, facts).unwrap();
    let single_index = index_of(&single);
    assert_eq!(single_index.pixel.as_ref().unwrap().number_of_frames, 1);
    assert_eq!(single_index.fragments, 2);
    assert_eq!(span_bytes(&single, &single_index, 0), span);
    let (_, expected) = decode(&bytes, &index, 1);
    let (_, actual) = decode(&single, &single_index, 0);
    assert!(actual == expected);
    let options = RenderPipelineOptions::default();
    let png = |object: &DefaultDicomObject, options: &RenderPipelineOptions| {
        render_dicom_frame(object, RenderOutputFormat::Png, options)
            .unwrap()
            .bytes
    };
    // Today's path can't render the split file (no offsets for frames past 0); every frame of
    // it is sc_jpeg_baseline's one frame.
    let original =
        read_dicom_bytes(std::fs::read(fixture("sc_jpeg_baseline.dcm")).unwrap()).unwrap();
    assert!(png(&read_dicom_bytes(&single).unwrap(), &options) == png(&original, &options));
}

/// sc.dcm as a PALETTE COLOR object (asymmetric 16-bit LUTs), for the legacy route.
fn palette_sc() -> Vec<u8> {
    let mut object = read_dicom_bytes(std::fs::read(fixture("sc.dcm")).unwrap()).unwrap();
    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("PALETTE COLOR"),
    ));
    type Entry = fn(u16) -> u16;
    let channels: [(_, _, Entry); 3] = [
        (
            tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
            tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DATA,
            |i| i * 257,
        ),
        (
            tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
            tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DATA,
            |i| (255 - i) * 257,
        ),
        (
            tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
            tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DATA,
            |i| (i * 7 % 256) * 257,
        ),
    ];
    for (descriptor, data, entry) in channels {
        object.put(DataElement::new(
            descriptor,
            VR::US,
            PrimitiveValue::U16(vec![256, 0, 16].into()),
        ));
        object.put(DataElement::new(
            data,
            VR::OW,
            PrimitiveValue::U16((0..256u16).map(entry).collect::<Vec<_>>().into()),
        ));
    }
    write_dicom_bytes(&mut object).unwrap()
}

/// The same object with its native Pixel Data element written as OW (same bytes).
fn pixel_data_as_ow(bytes: &[u8]) -> Vec<u8> {
    let mut object = read_dicom_bytes(bytes).unwrap();
    let samples = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .to_vec();
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OW,
        PrimitiveValue::U8(samples.into()),
    ));
    write_dicom_bytes(&mut object).unwrap()
}

fn png_of(object: &DefaultDicomObject, frame_index: usize) -> Vec<u8> {
    let options = RenderPipelineOptions {
        frame_index,
        ..Default::default()
    };
    render_dicom_frame(object, RenderOutputFormat::Png, &options)
        .unwrap()
        .bytes
}

/// Explicit VR Big Endian stores 8-bit Pixel Data as OW: bytes swapped within each 16-bit word
/// (dcmnorm's transcoder writes it so). The frame routes must undo the swap, as the whole-file
/// path does: every frame byte-for-byte equal to the little-endian source's.
#[cfg(feature = "render")]
#[test]
fn big_endian_8bit_ow_matches_little_endian() {
    for name in ["sc.dcm", "rgb_interleaved.dcm", "us.dcm", "us2.dcm"] {
        // us2.dcm (multi-frame) stores OB; as OW its big-endian transcode swaps too.
        let source = pixel_data_as_ow(&std::fs::read(fixture(name)).unwrap());
        let bytes = transcode_dicom_bytes(&source, EXPLICIT_VR_BIG_ENDIAN).unwrap();
        assert_explicit_vr_big_endian(&bytes);
        let index = index_of(&bytes);
        let at = index.pixel_data_offset.unwrap() as usize;
        assert_eq!(&bytes[at + 4..at + 6], b"OW", "{name}");
        let facts = index.pixel.as_ref().unwrap();
        assert!(facts.byte_swapped, "{name}");
        assert!(!index_of(&source).pixel.unwrap().byte_swapped, "{name}");
        let source_index = index_of(&source);
        let frames = index.spans.as_ref().unwrap().len();
        for frame in [0, frames - 1] {
            let (_, expected) = decode(&source, &source_index, frame);
            let (_, actual) = decode(&bytes, &index, frame);
            assert!(actual == expected, "{name} frame {frame}");
        }
        if facts.samples_per_pixel == 1 {
            assert_grey_matches(&format!("{name} big-endian"), &bytes);
        } else {
            assert_rgb_matches(&format!("{name} big-endian"), &bytes);
        }

        // The legacy route: the last frame as its own object renders as the source's.
        let last = frames - 1;
        let single = single_frame_part10(
            &index.header,
            last,
            &span_bytes(&bytes, &index, last),
            facts,
        )
        .unwrap();
        let single_object = read_dicom_bytes(&single).unwrap();
        let original = read_dicom_bytes(&source).unwrap();
        assert!(
            png_of(&single_object, 0) == png_of(&original, last),
            "{name}: single frame object renders differently"
        );
    }
}

/// PALETTE COLOR takes the legacy route: a big-endian OW frame as its own object maps the same
/// indices through the palette as the little-endian source.
#[cfg(feature = "render")]
#[test]
fn big_endian_8bit_ow_palette_legacy_route() {
    let source = palette_sc();
    let bytes = transcode_dicom_bytes(&source, EXPLICIT_VR_BIG_ENDIAN).unwrap();
    let index = index_of(&bytes);
    let facts = index.pixel.as_ref().unwrap();
    assert!(facts.byte_swapped);
    assert_eq!(unsupported(facts), "photometric");
    let single =
        single_frame_part10(&index.header, 0, &span_bytes(&bytes, &index, 0), facts).unwrap();
    let original = read_dicom_bytes(&source).unwrap();
    assert!(png_of(&read_dicom_bytes(&single).unwrap(), 0) == png_of(&original, 0));
    assert!(png_of(&read_dicom_bytes(&bytes).unwrap(), 0) == png_of(&original, 0));
}

/// explicit_vr_be.dcm stores its 8-bit Pixel Data as OB: nothing is swapped.
#[cfg(feature = "render")]
#[test]
fn big_endian_8bit_ob_is_not_swapped() {
    let bytes = std::fs::read(fixture("explicit_vr_be.dcm")).unwrap();
    let index = index_of(&bytes);
    let at = index.pixel_data_offset.unwrap() as usize;
    assert_eq!(&bytes[at + 4..at + 6], b"OB");
    let facts = index.pixel.as_ref().unwrap();
    assert!(!facts.byte_swapped);
    assert_rgb_matches("explicit_vr_be.dcm", &bytes);
    let single =
        single_frame_part10(&index.header, 0, &span_bytes(&bytes, &index, 0), facts).unwrap();
    let whole = read_dicom_bytes(&bytes).unwrap();
    assert!(png_of(&read_dicom_bytes(&single).unwrap(), 0) == png_of(&whole, 0));
}

/// A byte-swapped frame of an odd byte count has its last sample in the next word: no spans,
/// the whole-read path.
#[test]
fn big_endian_8bit_ow_odd_frames_are_unsupported() {
    let source = std::fs::read(fixture("sc_odd_length.dcm")).unwrap();
    let bytes = transcode_dicom_bytes(&source, EXPLICIT_VR_BIG_ENDIAN).unwrap();
    let index = index_of(&bytes);
    let facts = index.pixel.as_ref().unwrap();
    assert!(facts.byte_swapped);
    assert_eq!(index.unsupported, Some("byteswapped"));
    assert!(index.spans.is_none());
    assert_eq!(unsupported(facts), "byteswapped");
}

/// A frame size taken from a hostile header is refused before anything is allocated: the
/// native bindings would otherwise abort the process allocating it.
#[test]
fn max_frame_bytes_refuses_a_frame_over_the_limit() {
    let mut facts = facts_of("sc_jpeg_baseline.dcm");
    facts.rows = 65535;
    facts.columns = 65535;
    assert_eq!(facts.samples_per_pixel, 3);
    // 65535 * 65535 * 4 bytes: allowed on 64-bit targets by `new`, which builds no buffer.
    let unbounded = FrameDecoder::new(&facts).unwrap();
    assert_eq!(unbounded.frame_bytes(), 65535 * 65535 * 4);
    match FrameDecoder::with_max_frame_bytes(&facts, FrameDecoder::MAX_NATIVE_FRAME_BYTES) {
        Err(FrameDecodeError::Codec(message)) => {
            assert!(message.starts_with("frame too large"), "{message}")
        }
        Err(other) => panic!("expected Codec, got {other:?}"),
        Ok(_) => panic!("expected the limit to refuse the frame"),
    }
    // At the limit is allowed; one byte under it is not.
    let small = facts_of("sc_jpeg_baseline.dcm");
    let bytes = FrameDecoder::new(&small).unwrap().frame_bytes();
    assert!(FrameDecoder::with_max_frame_bytes(&small, bytes).is_ok());
    assert!(matches!(
        FrameDecoder::with_max_frame_bytes(&small, bytes - 1),
        Err(FrameDecodeError::Codec(_))
    ));
    // Unsupported layouts still say so first.
    let mut rtdose = facts_of("rtdose.dcm");
    rtdose.rows = 65535;
    assert!(matches!(
        FrameDecoder::with_max_frame_bytes(&rtdose, 1),
        Err(FrameDecodeError::Unsupported("bits_allocated"))
    ));
}

#[test]
fn single_frame_part10_promotes_the_frames_optical_path_icc_profile() {
    let name = "wsi.dcm"; // ICC only in OpticalPathSequence
    let bytes = std::fs::read(fixture(name)).unwrap();
    let index = index_of(&bytes);
    let facts = index.pixel.as_ref().unwrap();
    let one = single_frame_part10(&index.header, 0, &span_bytes(&bytes, &index, 0), facts).unwrap();
    let object = read_dicom_bytes(&one).unwrap();
    let source = read_dicom_bytes(&bytes).unwrap();
    assert!(source.get(tags::ICC_PROFILE).is_none());
    let expected = source
        .get(tags::OPTICAL_PATH_SEQUENCE)
        .unwrap()
        .items()
        .unwrap()[0]
        .get(tags::ICC_PROFILE)
        .unwrap()
        .to_bytes()
        .unwrap()
        .to_vec();
    assert!(!expected.is_empty());
    assert_eq!(
        object
            .get(tags::ICC_PROFILE)
            .unwrap()
            .to_bytes()
            .unwrap()
            .to_vec(),
        expected
    );
}

/// A synthetic slide fixture with two optical paths whose ICC profiles differ.
fn slide_with_two_paths(name: &str, focal_planes: Option<u32>) -> DefaultDicomObject {
    use dcmnorm_core::value::DataSetSequence;
    use dcmnorm_object::InMemDicomObject;
    let mut object =
        read_dicom_bytes(std::fs::read(fixture(&format!("wsi_synth/{name}"))).unwrap()).unwrap();
    if let Some(planes) = focal_planes {
        object.put(DataElement::new(
            tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES,
            VR::UL,
            PrimitiveValue::from(planes),
        ));
    }
    object.put(DataElement::new(
        tags::NUMBER_OF_OPTICAL_PATHS,
        VR::UL,
        PrimitiveValue::from(2_u32),
    ));
    let path = |id: &str, icc: &[u8]| {
        let mut item = InMemDicomObject::new_empty();
        item.put(DataElement::new(
            tags::OPTICAL_PATH_IDENTIFIER,
            VR::SH,
            PrimitiveValue::from(id),
        ));
        item.put(DataElement::new(
            tags::ICC_PROFILE,
            VR::OB,
            PrimitiveValue::U8(icc.to_vec().into()),
        ));
        item
    };
    object.put(DataElement::new(
        tags::OPTICAL_PATH_SEQUENCE,
        VR::SQ,
        DataSetSequence::from(vec![path("A", b"profile-A!"), path("B", b"profile-B!")]),
    ));
    object
}

/// The ICC profile `single_frame_part10` gives frame `frame` of `object` on its own (empty when none).
fn promoted_profile(object: &DefaultDicomObject, frame: usize) -> Vec<u8> {
    let bytes = write_dicom_bytes(&mut object.clone()).unwrap();
    let index = index_of(&bytes);
    let facts = index.pixel.as_ref().unwrap();
    let one = single_frame_part10(
        &index.header,
        frame,
        &span_bytes(&bytes, &index, frame),
        facts,
    )
    .unwrap();
    read_dicom_bytes(&one)
        .unwrap()
        .get(tags::ICC_PROFILE)
        .map(|element| element.to_bytes().unwrap().to_vec())
        .unwrap_or_default()
}

#[test]
fn single_frame_part10_gives_a_sparse_frame_its_own_optical_paths_profile() {
    use dcmnorm_core::value::DataSetSequence;
    use dcmnorm_object::InMemDicomObject;
    let mut object = slide_with_two_paths("sparse_native.dcm", None);
    // Frames alternate between path A (even) and B (odd) through their own identifiers.
    let per_frame = object
        .get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
        .unwrap()
        .items()
        .unwrap()
        .to_vec();
    let tagged: Vec<InMemDicomObject> = per_frame
        .into_iter()
        .enumerate()
        .map(|(i, mut item)| {
            let mut id = InMemDicomObject::new_empty();
            id.put(DataElement::new(
                tags::OPTICAL_PATH_IDENTIFIER,
                VR::SH,
                PrimitiveValue::from(if i % 2 == 0 { "A" } else { "B" }),
            ));
            item.put(DataElement::new(
                tags::OPTICAL_PATH_IDENTIFICATION_SEQUENCE,
                VR::SQ,
                DataSetSequence::from(vec![id]),
            ));
            item
        })
        .collect();
    object.put(DataElement::new(
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        VR::SQ,
        DataSetSequence::from(tagged),
    ));
    assert_eq!(promoted_profile(&object, 0), b"profile-A!");
    assert_eq!(promoted_profile(&object, 1), b"profile-B!");
    assert_eq!(promoted_profile(&object, 2), b"profile-A!");
    assert_eq!(promoted_profile(&object, 5), b"profile-B!");
}

#[test]
fn single_frame_part10_gives_a_full_frame_of_the_second_path_that_paths_profile() {
    // full_mono_2planes is 40 frames: relabelled as one focal plane and two paths, frames 0-19
    // are path A and 20-39 path B. 19 and 20 are the last of A and the first of B, so an
    // off-by-one in frame / (planes x tiles) fails here; 3 and 39 are inside each path.
    let object = slide_with_two_paths("full_mono_2planes.dcm", Some(1));
    assert_eq!(promoted_profile(&object, 3), b"profile-A!");
    assert_eq!(promoted_profile(&object, 19), b"profile-A!");
    assert_eq!(promoted_profile(&object, 20), b"profile-B!");
    assert_eq!(promoted_profile(&object, 39), b"profile-B!");
}

/// 16-bit samples as JPEG 2000 (`uid`) whose header then says 12 bits stored.
fn sixteen_bit_codestream_over_twelve(samples: &[u16], signed: bool, uid: &str) -> Vec<u8> {
    let mut object = read_dicom_bytes(native_part10(1, samples.len() as u16, 16, 1)).unwrap();
    let number = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
    object.put(number(tags::PIXEL_REPRESENTATION, u16::from(signed)));
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OW,
        PrimitiveValue::U16(samples.iter().copied().collect()),
    ));
    let native = write_dicom_bytes(&mut object).unwrap();
    let mut object = read_dicom_bytes(transcode_dicom_bytes(native, uid).unwrap()).unwrap();
    object.put(number(tags::BITS_STORED, 12));
    object.put(number(tags::HIGH_BIT, 11));
    write_dicom_bytes(&mut object).unwrap()
}

#[test]
fn a_codestream_deeper_than_bits_stored_is_decoded_as_the_codestream_says() {
    for uid in [J2K, HTJ2K] {
        let uncertain = Some("bit_depth_uncertain");
        for (samples, signed, warning) in [
            (vec![0u16, 1, 2048, 4095], false, None),
            (vec![0, 1, 4096, 65535], false, uncertain),
            (vec![0, 1, 2047, 0xF800], true, None),
            (vec![0, 1, 2048, 0xFFFF], true, uncertain),
            (vec![0, 1, 0xF7FF, 0x8000], true, uncertain),
        ] {
            let bytes = sixteen_bit_codestream_over_twelve(&samples, signed, uid);
            let index = index_of(&bytes);
            let (decoder, out) = decode(&bytes, &index, 0);
            assert_eq!(decoder.warning(), warning, "{uid} {samples:?}");
            let object = read_dicom_bytes(&bytes).unwrap();
            assert_eq!(frame_warning(&object, 0), warning);
            let report = check_dicom_logic(&object);
            let found = report.findings.iter().map(|finding| finding.rule_id);
            assert!(
                found
                    .collect::<Vec<_>>()
                    .contains(&"pixel/jpeg2000-deeper-than-bits-stored"),
                "{uid}"
            );
            let got: Vec<u16> = out
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&c| u16::from_le_bytes(c))
                .collect();
            assert_eq!(got, samples, "{uid} signed={signed}");
            assert_grey_matches(uid, &bytes);
        }
    }
}

/// A made-up X-ray with the faults of files that some converters write: 16-bit samples in the codestream over BitsStored
/// 12, and the VRs "xs" and "lt" with 2-byte lengths.
#[test]
fn an_x_ray_with_unknown_vrs_and_a_deeper_codestream_opens() {
    let bytes = std::fs::read(fixture("dx_unknown_vrs_deep_codestream.dcm")).unwrap();
    let object = read_dicom_bytes(&bytes).unwrap();
    let largest = object.element(tags::LARGEST_IMAGE_PIXEL_VALUE).unwrap();
    assert_eq!((largest.vr(), largest.uint16().unwrap()), (VR::US, 4095));
    let luts = object.element(tags::VOILUT_SEQUENCE).unwrap();
    let [lut] = luts.items().unwrap() else {
        panic!("one item");
    };
    let descriptor = lut.element(tags::LUT_DESCRIPTOR).unwrap();
    assert_eq!(descriptor.to_multi_int::<u16>().unwrap(), [4096, 0, 16]);
    // The table as it is in the file, after its header.
    let header = [&[0x28, 0, 0x06, 0x30][..], b"lt", &[0, 0x20]].concat();
    let at = bytes.windows(8).position(|w| w == header).unwrap() + 8;
    let table = lut.element(tags::LUT_DATA).unwrap();
    assert_eq!(table.to_bytes().unwrap()[..], bytes[at..at + 8192]);
    let (decoder, _) = decode(&bytes, &index_of(&bytes), 0);
    assert_eq!(decoder.warning(), None, "every sample fits in 12 bits");
    assert_grey_matches("dx_unknown_vrs_deep_codestream.dcm", &bytes);
}

/// RGB in the header, and one component of 24 bits in the codestream.
#[test]
fn colors_packed_into_one_component_are_unpacked() {
    let color = |x: u8, y: u8| [x, y, ((u16::from(x) + u16::from(y)) / 2) as u8];
    let uncertain = Some("color_order_uncertain");
    for (name, warning) in [
        ("sc_rgb_in_one_component.dcm", uncertain),
        ("sc_grey_rgb_in_one_component.dcm", None),
    ] {
        let mut expected = Vec::new();
        for y in 0..160 {
            for x in 0..192 {
                let [red, green, mean] = color(x, y);
                expected.extend(if warning.is_some() {
                    [red, green, mean]
                } else {
                    [mean; 3]
                });
            }
        }
        let classic = std::fs::read(fixture(name)).unwrap();
        let mut ht = read_dicom_bytes(&classic).unwrap();
        let codestream = include_bytes!(
            "../../crates/dcmnorm-jpeg2000/src/testdata/rgb-in-one-component-htj2k.j2k"
        );
        ht.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(Vec::<u32>::new(), vec![codestream.to_vec()]),
        ));
        ht.meta_mut().set_transfer_syntax(
            dcmnorm_transcode::TransferSyntaxRegistry
                .get(HTJ2K)
                .unwrap(),
        );
        let mut files = vec![classic];
        if warning.is_some() {
            files.push(write_dicom_bytes(&mut ht).unwrap());
        }
        for bytes in files {
            let (decoder, out) = decode(&bytes, &index_of(&bytes), 0);
            assert_eq!(decoder.warning(), warning, "{name}");
            let rgb: Vec<u8> = out
                .as_chunks::<4>()
                .0
                .iter()
                .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
                .collect();
            assert!(rgb == expected, "{name}");
            assert_rgb_matches(name, &bytes);

            let object = read_dicom_bytes(&bytes).unwrap();
            assert_eq!(frame_warning(&object, 0), warning);
            let mut other = object.clone();
            other.remove_element(tags::BITS_STORED);
            assert_eq!(frame_warning(&other, 0), warning, "as BitsAllocated");
            // Nothing is decoded into a buffer that is not of the codestream's size.
            other.put(DataElement::new(
                tags::ROWS,
                VR::US,
                PrimitiveValue::from(30000u16),
            ));
            assert_eq!(frame_warning(&other, 0), None);
            let rules: Vec<_> = check_dicom_logic(&object)
                .findings
                .iter()
                .map(|finding| finding.rule_id)
                .collect();
            assert!(rules.contains(&"pixel/jpeg2000-packed-colors"), "{rules:?}");
            assert!(!rules.contains(&"pixel/jpeg2000-deeper-than-bits-stored"));

            let native = transcode_dicom_bytes(bytes, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
            let native = read_dicom_bytes(native).unwrap();
            assert_eq!(
                native
                    .element(tags::SAMPLES_PER_PIXEL)
                    .unwrap()
                    .uint16()
                    .unwrap(),
                3
            );
            let stored = native
                .element(tags::PIXEL_DATA)
                .unwrap()
                .to_bytes()
                .unwrap();
            assert!(stored[..] == expected[..], "{name}");
        }
    }
}

const JPEG_LOSSLESS_14: &str = "1.2.840.10008.1.2.4.57";

/// One row of 16-bit samples as JPEG Lossless, each predicted from the one before it (selection value 1).
fn jpeg_lossless_16bit(samples: &[u16]) -> Vec<u8> {
    // The 17 categories of differences as codes of 5 bits, 0 to 16.
    let mut stream = vec![0xFF, 0xD8, 0xFF, 0xC4, 0, 36, 0];
    stream.extend([0, 0, 0, 0, 17, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    stream.extend(0..=16u8);
    stream.extend([0xFF, 0xC3, 0, 11, 16, 0, 1]);
    stream.extend((samples.len() as u16).to_be_bytes());
    stream.extend([1, 1, 0x11, 0, 0xFF, 0xDA, 0, 8, 1, 1, 0, 1, 0, 0]);
    let mut bits = String::new();
    let mut previous = 0x8000u16;
    for &sample in samples {
        let difference = i32::from(sample.wrapping_sub(previous) as i16);
        previous = sample;
        let category = (32 - difference.unsigned_abs().leading_zeros()) as usize;
        bits += &format!("{category:05b}");
        if category > 0 && category < 16 {
            let low = if difference < 0 {
                difference - 1 + (1 << category)
            } else {
                difference
            };
            bits += &format!("{low:0category$b}");
        }
    }
    while !bits.len().is_multiple_of(8) {
        bits.push('1');
    }
    for byte in bits.as_bytes().chunks(8) {
        let byte = u8::from_str_radix(std::str::from_utf8(byte).unwrap(), 2).unwrap();
        stream.push(byte);
        if byte == 0xFF {
            stream.push(0);
        }
    }
    stream.extend([0xFF, 0xD9]);
    stream
}

/// One row of 16-bit samples a frame, in a compressed file whose header says 12 bits stored.
fn sixteen_bits_over_twelve(frames: &[&[u16]], signed: bool, uid: &str) -> Vec<u8> {
    let cols = frames[0].len() as u16;
    let mut object = read_dicom_bytes(native_part10(1, cols, 16, 1)).unwrap();
    let number = |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
    object.put(number(tags::PIXEL_REPRESENTATION, u16::from(signed)));
    object.put(number(tags::BITS_STORED, 12));
    object.put(number(tags::HIGH_BIT, 11));
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from(frames.len().to_string()),
    ));
    let fragments = frames.iter().map(|samples| {
        let mut stream = if uid == JPEG_LS_LOSSLESS {
            let bytes: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
            super::jpeg_ls::encode_jpeg_ls_frame(&bytes, 1, cols, 1, 16, 0, true).unwrap()
        } else {
            jpeg_lossless_16bit(samples)
        };
        if !stream.len().is_multiple_of(2) {
            stream.push(0);
        }
        stream
    });
    let fragments: Vec<Vec<u8>> = fragments.collect();
    let mut offsets = vec![0u32];
    for fragment in &fragments[..fragments.len() - 1] {
        offsets.push(offsets[offsets.len() - 1] + 8 + fragment.len() as u32);
    }
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(offsets, fragments),
    ));
    object
        .meta_mut()
        .set_transfer_syntax(dcmnorm_transcode::TransferSyntaxRegistry.get(uid).unwrap());
    write_dicom_bytes(&mut object).unwrap()
}

fn words(bytes: &[u8]) -> Vec<u16> {
    let words = bytes.as_chunks::<2>().0;
    words.iter().map(|&word| u16::from_le_bytes(word)).collect()
}

const DEEP: [&str; 3] = [JPEG_LOSSLESS_SV1, JPEG_LOSSLESS_14, JPEG_LS_LOSSLESS];

/// JPEG Lossless and JPEG-LS don't say whether samples are signed, and nothing forbids other data above BitsStored. So
/// the greater depth is taken only if a sample needs it.
#[test]
fn jpeg_lossless_and_jpeg_ls_deeper_than_bits_stored_give_what_is_coded() {
    let uncertain = Some("bit_depth_uncertain");
    for uid in DEEP {
        for (samples, signed, expected, warning) in [
            ([0u16, 1, 2048, 4095], false, [0u16, 1, 2048, 4095], None),
            ([0, 1, 4096, 65535], false, [0, 1, 4096, 65535], uncertain),
            ([0, 1, 2047, 0xF800], true, [0, 1, 2047, 0xF800], None),
            // Negative in 12 bits, not extended to 16: right as it is.
            ([0, 1, 0x0800, 0x0FFF], true, [0, 1, 0xF800, 0xFFFF], None),
            (
                [0, 1, 0x1800, 0xFFFF],
                true,
                [0, 1, 0x1800, 0xFFFF],
                uncertain,
            ),
            (
                [0, 1, 0xE7FF, 0x8000],
                true,
                [0, 1, 0xE7FF, 0x8000],
                uncertain,
            ),
        ] {
            let bytes = sixteen_bits_over_twelve(&[&samples], signed, uid);
            let (decoder, out) = decode(&bytes, &index_of(&bytes), 0);
            let case = format!("{uid} signed={signed} {samples:04x?}");
            assert_eq!(words(&out), expected, "{case}");
            assert_eq!(decoder.warning(), warning, "{case}");
            assert_grey_matches(&case, &bytes);
            let object = read_dicom_bytes(&bytes).unwrap();
            assert_eq!(frame_warning(&object, 0), warning, "{case}");
        }
    }
}

/// The frames of one file may differ: each is read as its own samples tell, also when the file is converted, sent or
/// received, and the header of the new file fits all of them.
#[test]
fn deep_frames_keep_their_values_in_every_conversion() {
    let frames: [&[u16]; 3] = [
        &[0, 1, 0x0800, 0x0FFF], // negative in 12 bits
        &[0, 1, 0x1800, 0xFFFF],
        &[5, 6, 7, 8],
    ];
    let signed = [0i32, 1, -2048, -1, 0, 1, 0x1800, -1, 5, 6, 7, 8];
    let unsigned = [0i32, 1, 0x0800, 0x0FFF, 0, 1, 0x1800, 0xFFFF, 5, 6, 7, 8];
    for uid in DEEP {
        for (is_signed, expected) in [(true, signed), (false, unsigned)] {
            let bytes = sixteen_bits_over_twelve(&frames, is_signed, uid);
            let object = read_dicom_bytes(&bytes).unwrap();
            let uncertain: Vec<_> = frame_warnings(&object)
                .iter()
                .map(|warning| (warning.frame_index, warning.warning))
                .collect();
            assert_eq!(uncertain, [(1, "bit_depth_uncertain")]);
            let options = RenderPipelineOptions::default();
            let drawn = render_all_dicom_frames(&object, RenderOutputFormat::Raw, &options);
            let warnings: Vec<_> = drawn.unwrap().iter().map(|frame| frame.warning).collect();
            assert_eq!(warnings, [None, Some("bit_depth_uncertain"), None]);

            // One decoder for all frames: what one of them needs isn't kept for the next.
            let index = index_of(&bytes);
            let mut decoder = FrameDecoder::new(index.pixel.as_ref().unwrap()).unwrap();
            let mut out = vec![0; decoder.frame_bytes()];
            for (frame, expected) in expected.chunks(4).enumerate() {
                decoder
                    .decode_into(&span_bytes(&bytes, &index, frame), &mut out)
                    .unwrap();
                let got: Vec<i32> = words(&out)
                    .iter()
                    .map(|&word| {
                        if is_signed {
                            i32::from(word as i16)
                        } else {
                            i32::from(word)
                        }
                    })
                    .collect();
                assert_eq!(got, expected);
                assert_eq!(decoder.warning().is_some(), frame == 1);
            }

            for target in [
                uids::EXPLICIT_VR_LITTLE_ENDIAN,
                HTJ2K,
                J2K,
                JPEG_LS_LOSSLESS,
            ] {
                if target == uid {
                    continue;
                }
                let case = format!("{uid} to {target} signed={is_signed}");
                for (way, file) in converted(&bytes, uid, target) {
                    let object = read_dicom_bytes(&file).unwrap();
                    assert_eq!(object.meta().transfer_syntax(), target, "{case} {way}");
                    let number = |tag| object.element(tag).unwrap().uint16().unwrap();
                    assert_eq!(number(tags::BITS_STORED), 16, "{case} {way}");
                    assert_eq!(number(tags::HIGH_BIT), 15, "{case} {way}");
                    let values: Vec<i32> = (0..3)
                        .flat_map(|frame| decode_frame_grayscale_values(&object, frame).unwrap().1)
                        .map(|value| value as i32)
                        .collect();
                    assert_eq!(values, expected, "{case} {way}");
                }
            }
        }
    }
}

/// The header of a file is left as it is when all samples fit.
#[test]
fn a_deep_codestream_whose_samples_fit_keeps_its_header() {
    for uid in DEEP {
        let bytes = sixteen_bits_over_twelve(&[&[0, 1, 2048, 4095]], false, uid);
        for (way, file) in converted(&bytes, uid, uids::EXPLICIT_VR_LITTLE_ENDIAN) {
            let object = read_dicom_bytes(&file).unwrap();
            let bits = object.element(tags::BITS_STORED).unwrap().uint16().unwrap();
            assert_eq!(bits, 12, "{uid} {way}");
        }
    }
}

/// `bytes` converted in memory, from file to file, for sending and while it is received.
fn converted(bytes: &[u8], uid: &str, target: &str) -> Vec<(&'static str, Vec<u8>)> {
    use super::streaming_transcode::{
        prepare_streaming_dataset_for_dimse, receive_and_transcode_stream_to_file,
    };
    static COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = format!("dcmnorm-deep-{}-{count}", std::process::id());
    let directory = std::env::temp_dir().join(name);
    std::fs::create_dir_all(&directory).unwrap();
    let (input, output) = (directory.join("in.dcm"), directory.join("out.dcm"));
    std::fs::write(&input, bytes).unwrap();
    let mut files = vec![("memory", transcode_dicom_bytes(bytes, target).unwrap())];

    super::io::transcode_dicom_file(&input, &output, target).unwrap();
    files.push(("file", std::fs::read(&output).unwrap()));

    use dcmnorm_transcode::TransferSyntaxRegistry;
    let sending = prepare_streaming_dataset_for_dimse(&input, target).unwrap();
    if let Some(sending) = sending {
        // Only where nothing has to change but the encoding.
        let mut dataset = Vec::new();
        sending.write_to(&mut dataset).unwrap();
        let sent = dcmnorm_object::InMemDicomObject::read_dataset_with_ts(
            &dataset[..],
            TransferSyntaxRegistry.get(target).unwrap(),
        )
        .unwrap();
        let mut sent = sent
            .with_meta(dcmnorm_object::FileMetaTableBuilder::new().transfer_syntax(target))
            .unwrap();
        files.push(("sent", write_dicom_bytes(&mut sent).unwrap()));
    }

    let mut dataset = Vec::new();
    let source = TransferSyntaxRegistry.get(uid).unwrap();
    read_dicom_bytes(bytes)
        .unwrap()
        .write_dataset_with_ts(&mut dataset, source)
        .unwrap();
    let mut received = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .truncate(true)
        .open(&output)
        .unwrap();
    receive_and_transcode_stream_to_file(
        &mut &dataset[..],
        source,
        target,
        "1.2.840.10008.5.1.4.1.1.7",
        "1.2.3",
        &mut |_| Ok(()),
        &mut received,
        &output,
    )
    .unwrap();
    files.push(("received", std::fs::read(&output).unwrap()));
    std::fs::remove_dir_all(&directory).unwrap();
    files
}

/// An overlay in the bits above BitsStored, as older files have it, is no part of the values.
#[test]
fn an_overlay_above_bits_stored_is_not_taken_for_deeper_samples() {
    for uid in DEEP {
        let bytes = sixteen_bits_over_twelve(&[&[0x8000, 1, 0x8FFF, 0x0800]], false, uid);
        let mut object = read_dicom_bytes(bytes).unwrap();
        for (element, value) in [(0x0010, 1u16), (0x0011, 4), (0x0100, 16), (0x0102, 15)] {
            object.put(DataElement::new(
                dcmnorm_core::Tag(0x6000, element),
                VR::US,
                PrimitiveValue::from(value),
            ));
        }
        let bytes = write_dicom_bytes(&mut object).unwrap();
        let index = index_of(&bytes);
        assert!(index.pixel.as_ref().unwrap().overlay_in_pixels);
        let (decoder, out) = decode(&bytes, &index, 0);
        assert_eq!(words(&out), [0, 1, 0x0FFF, 0x0800], "{uid}");
        assert_eq!(decoder.warning(), None);
        assert_grey_matches(uid, &bytes);
        assert_eq!(frame_warning(&object, 0), None);
        for (way, file) in converted(&bytes, uid, uids::EXPLICIT_VR_LITTLE_ENDIAN) {
            let object = read_dicom_bytes(&file).unwrap();
            let overlay = &overlay_planes(&object, &[0])[0];
            assert_eq!(overlay.frames, [Some(vec![0b0101])], "{uid} {way}");
        }
    }
}
