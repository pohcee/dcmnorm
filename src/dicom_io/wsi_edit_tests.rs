//! Slide edits on the synthetic pyramid in test/files/wsi_synth: three levels of one series, two of
//! JPEG tiles and one of native ones.
use std::io::Cursor;
use std::path::PathBuf;

use dcmnorm_core::value::{DataSetSequence, PixelFragmentSequence, Value};
use dcmnorm_core::{DataElement, Length, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};

use super::io::{read_dicom_bytes, read_dicom_file, transcode_dcmnorm_object, write_dicom_bytes};
use super::wsi_edit::*;
use super::{frame_warnings, ApiErrorKind, BoundingBox, BoxLength};

const LEVELS: [&str; 3] = [
    "pyramid_l0_jpeg.dcm",
    "pyramid_l1_jpeg.dcm",
    "pyramid_l2_native.dcm",
];

fn synth(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files/wsi_synth")
        .join(name)
}
fn open(name: &str) -> DefaultDicomObject {
    read_dicom_file(synth(name)).unwrap()
}
fn bytes_of(object: &DefaultDicomObject) -> Vec<u8> {
    write_dicom_bytes(&mut object.clone()).unwrap()
}
fn pyramid() -> Vec<Vec<u8>> {
    LEVELS
        .map(|name| std::fs::read(synth(name)).unwrap())
        .into()
}
fn put(object: &mut InMemDicomObject, tag: Tag, vr: VR, value: &str) {
    object.put(DataElement::new(tag, vr, PrimitiveValue::from(value)));
}
fn retype(object: &mut DefaultDicomObject, value3: &str, sop: &str) {
    let image_type = format!("ORIGINAL\\PRIMARY\\{value3}\\NONE");
    put(object, tags::IMAGE_TYPE, VR::CS, &image_type);
    put(object, tags::SOP_INSTANCE_UID, VR::UI, sop);
}
fn region(x: i32, y: i32, width: u32, height: u32) -> BoundingBox {
    BoundingBox {
        x,
        y,
        width: BoxLength::Pixels(width),
        height: BoxLength::Pixels(height),
    }
}
fn redact(boxes: &[BoundingBox]) -> WsiEditOptions {
    WsiEditOptions {
        redact: boxes.to_vec(),
        redact_color: [0, 200, 40],
        ..Default::default()
    }
}
fn one(object: &DefaultDicomObject, options: &WsiEditOptions) -> (WsiEditReport, Vec<u8>) {
    let (report, bytes) = edit_wsi_bytes(&[bytes_of(object)], options)
        .unwrap()
        .remove(0);
    (report, bytes.unwrap())
}

/// The whole matrix as RGB, first focal plane.
struct Picture {
    columns: usize,
    rows: usize,
    pixels: Vec<[u8; 3]>,
}

fn picture(object: &DefaultDicomObject) -> Picture {
    let number = |tag| object.get(tag).unwrap().to_int::<usize>().unwrap();
    let (columns, rows) = (
        number(tags::TOTAL_PIXEL_MATRIX_COLUMNS),
        number(tags::TOTAL_PIXEL_MATRIX_ROWS),
    );
    let (tile_columns, tile_rows) = (number(tags::COLUMNS), number(tags::ROWS));
    let samples = number(tags::SAMPLES_PER_PIXEL);
    let native = transcode_dcmnorm_object(object, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    assert!(matches!(
        native
            .get(tags::PHOTOMETRIC_INTERPRETATION)
            .unwrap()
            .to_str()
            .unwrap()
            .trim(),
        "RGB" | "MONOCHROME2"
    ));
    let data = native.get(tags::PIXEL_DATA).unwrap().to_bytes().unwrap();
    let across = columns.div_ceil(tile_columns);
    let mut pixels = Vec::with_capacity(columns * rows);
    for y in 0..rows {
        for x in 0..columns {
            let tile = y / tile_rows * across + x / tile_columns;
            let at =
                tile * tile_columns * tile_rows + y % tile_rows * tile_columns + x % tile_columns;
            let sample = |index: usize| data[at * samples + index % samples];
            pixels.push([sample(0), sample(1), sample(2)]);
        }
    }
    Picture {
        columns,
        rows,
        pixels,
    }
}

fn distance(a: [u8; 3], b: [u8; 3]) -> u8 {
    (0..3).map(|at| a[at].abs_diff(b[at])).max().unwrap()
}

/// Every pixel in the columns and rows has the paint, but for `loss`. A JPEG tile mixes colors at
/// the edge of a region (chroma subsampling, and the blocks that lie across it), so with a loss only
/// what is 8 pixels inside is that close, and the rest is nearer to the paint than to black.
fn assert_painted(
    picture: &Picture,
    columns: std::ops::Range<usize>,
    rows: std::ops::Range<usize>,
    loss: u8,
) {
    for y in rows.clone() {
        for x in columns.clone() {
            let pixel = picture.pixels[y * picture.columns + x];
            let inside = |at: usize, range: &std::ops::Range<usize>| {
                loss <= 1 || at >= range.start + 8 && at + 8 < range.end
            };
            let loss = if inside(x, &columns) && inside(y, &rows) {
                loss
            } else {
                90
            };
            assert!(distance(pixel, [0, 200, 40]) <= loss, "{x},{y}: {pixel:?}");
        }
    }
}

/// Pixels farther than `near` from the columns and rows are as before, but for `loss` on average.
fn assert_kept(
    before: &Picture,
    after: &Picture,
    columns: std::ops::Range<usize>,
    rows: std::ops::Range<usize>,
    near: usize,
    loss: f64,
) {
    assert_eq!((before.columns, before.rows), (after.columns, after.rows));
    let (mut sum, mut count) = (0u64, 0u64);
    for y in 0..before.rows {
        for x in 0..before.columns {
            let inside = |at: usize, range: &std::ops::Range<usize>| {
                at + near >= range.start && at < range.end + near
            };
            if inside(x, &columns) && inside(y, &rows) {
                continue;
            }
            let at = y * before.columns + x;
            sum += u64::from(distance(before.pixels[at], after.pixels[at]));
            count += 1;
        }
    }
    let mean = sum as f64 / count as f64;
    assert!(mean <= loss, "changed by {mean} on average");
}

fn fragments(object: &DefaultDicomObject) -> Vec<Vec<u8>> {
    object
        .get(tags::PIXEL_DATA)
        .unwrap()
        .fragments()
        .unwrap()
        .to_vec()
}

#[test]
fn a_region_is_painted_on_every_level_and_only_its_tiles_change() {
    let inputs = pyramid();
    let edited = edit_wsi_bytes(&inputs, &redact(&[region(480, 480, 64, 64)])).unwrap();
    for (level, (report, bytes)) in edited.iter().enumerate() {
        let before = read_dicom_bytes(&inputs[level]).unwrap();
        let after = read_dicom_bytes(bytes.as_ref().unwrap()).unwrap();
        let scale = 1 << level;
        let range = 480 / scale..544 / scale;
        let loss = if level == 2 { 0 } else { 10 };
        let picture_after = picture(&after);
        assert_painted(&picture_after, range.clone(), range.clone(), loss);
        assert_kept(
            &picture(&before),
            &picture_after,
            range.clone(),
            range,
            10,
            1.0,
        );
        assert_eq!(report.kind, WsiImageKind::Level);
        assert!(!report.all_tiles_encoded);
        assert_eq!(
            (report.tiles, report.tiles_redacted),
            [(12, 4), (4, 4), (4, 4)][level]
        );
        for tag in [tags::PHOTOMETRIC_INTERPRETATION, tags::SOP_INSTANCE_UID] {
            assert_eq!(before.get(tag), after.get(tag));
        }
        if level < 2 {
            let (before, after) = (fragments(&before), fragments(&after));
            let same = before.iter().zip(&after).filter(|(a, b)| a == b).count();
            assert_eq!(same, report.tiles - report.tiles_redacted);
        }
    }
}

#[test]
fn regions_are_measured_on_the_base_level_whatever_the_order_of_the_inputs() {
    let mut inputs = pyramid();
    inputs.reverse();
    let edited = edit_wsi_bytes(
        &inputs,
        &redact(&[
            // the right quarter, and the last 40 rows
            BoundingBox {
                x: -250,
                y: 0,
                width: BoxLength::Percent(25.0),
                height: BoxLength::Percent(10.0),
            },
            region(0, -40, 100, 40),
        ]),
    )
    .unwrap();
    for (at, (_, bytes)) in edited.iter().enumerate() {
        let picture = picture(&read_dicom_bytes(bytes.as_ref().unwrap()).unwrap());
        let scale = 4 >> at;
        assert_painted(&picture, 752 / scale..picture.columns, 0..72 / scale, 10);
        assert_painted(
            &picture,
            0..96 / scale,
            712_usize.div_ceil(scale)..picture.rows,
            10,
        );
    }
}

#[test]
fn a_dropped_base_level_still_gives_the_measure() {
    // A thumbnail alone would be taken for the base level.
    let mut base = open(LEVELS[0]);
    let mut small = open(LEVELS[2]);
    retype(&mut small, "THUMBNAIL", "2.25.9");
    let headers = [&base, &small];
    let options = redact(&[region(400, 200, 40, 40)]);
    let plan = plan_wsi_edit(&headers, &options).unwrap();
    assert_eq!(plan[1].boxes, vec![region(99, 49, 12, 13)]);
    retype(&mut base, "THUMBNAIL", "2.25.8");
    let options = WsiEditOptions {
        drop: vec![super::WsiExtraKind::Thumbnail],
        ..options
    };
    retype(&mut small, "VOLUME", "2.25.9");
    let plan = plan_wsi_edit(&[&base, &small], &options).unwrap();
    assert!(plan[0].dropped && plan[0].boxes.is_empty());
    assert_eq!(plan[1].boxes, vec![region(99, 49, 12, 13)]);
}

/// The transfer syntaxes a slide may have: each tile stays what the header says.
#[test]
fn every_transfer_syntax_keeps_the_untouched_tiles() {
    let base = open(LEVELS[0]);
    let native = transcode_dcmnorm_object(&base, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    for (uid, whole) in [
        (uids::EXPLICIT_VR_LITTLE_ENDIAN, false),
        (uids::IMPLICIT_VR_LITTLE_ENDIAN, false),
        ("1.2.840.10008.1.2.2", true),
        (uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN, true),
        (uids::JPEG_BASELINE8_BIT, false),
        (uids::JPEG2000_LOSSLESS, false),
        (uids::JPEG2000, false),
        (uids::HTJ2K_LOSSLESS, false),
        (uids::HTJ2K, false),
        (uids::JPEGLS_LOSSLESS, false),
        (uids::JPEGXL_LOSSLESS, false),
        (uids::RLE_LOSSLESS, false),
    ] {
        let Ok(source) = transcode_dcmnorm_object(&native, uid) else {
            panic!("{uid} can't be made");
        };
        let (report, bytes) = one(&source, &redact(&[region(300, 300, 50, 60)]));
        let after = read_dicom_bytes(&bytes).unwrap();
        assert_eq!(
            after.meta().transfer_syntax(),
            source.meta().transfer_syntax()
        );
        assert_eq!(report.all_tiles_encoded, whole, "{uid}");
        assert_eq!(report.tiles_redacted, 1, "{uid}");
        for tag in [
            tags::PHOTOMETRIC_INTERPRETATION,
            tags::BITS_STORED,
            tags::PLANAR_CONFIGURATION,
        ] {
            let value = |object: &DefaultDicomObject| {
                let text = object.get(tag)?.to_str().ok()?;
                Some(text.trim().to_owned())
            };
            assert_eq!(value(&source), value(&after), "{uid}");
        }
        let (before, now) = (picture(&source), picture(&after));
        let lossy = [uids::JPEG_BASELINE8_BIT, uids::JPEG2000, uids::HTJ2K].contains(&uid);
        assert_painted(&now, 300..350, 300..360, if lossy { 10 } else { 1 });
        assert_kept(
            &before,
            &now,
            300..350,
            300..360,
            if lossy { 16 } else { 0 },
            if lossy { 1.0 } else { 0.0 },
        );
        if !whole
            && !matches!(
                uid,
                uids::EXPLICIT_VR_LITTLE_ENDIAN | uids::IMPLICIT_VR_LITTLE_ENDIAN
            )
        {
            let same = fragments(&source);
            let same = same
                .iter()
                .zip(fragments(&after))
                .filter(|(a, b)| *a == b)
                .count();
            assert_eq!(same, 11, "{uid}");
        }
    }
}

/// A tile that is encoded again looks whole afterwards. The others are stored as they were and still tell.
#[test]
fn painted_tiles_that_lacked_image_data_are_named() {
    let base = open(LEVELS[0]);
    let mut source = transcode_dcmnorm_object(&base, uids::JPEG2000_LOSSLESS).unwrap();
    for tag in [
        tags::LOSSY_IMAGE_COMPRESSION,
        tags::LOSSY_IMAGE_COMPRESSION_RATIO,
        tags::LOSSY_IMAGE_COMPRESSION_METHOD,
        tags::DERIVATION_DESCRIPTION,
    ] {
        source.remove_element(tag);
    }
    let frames = fragments(&source);
    let area = region(300, 300, 50, 60);
    let touched = {
        let (_, bytes) = one(&source, &redact(std::slice::from_ref(&area)));
        let after = fragments(&read_dicom_bytes(&bytes).unwrap());
        frames.iter().zip(&after).position(|(a, b)| a != b).unwrap()
    };
    // No packets, only the headers and the end marker.
    let without_packets = |tile: &Vec<u8>| {
        let sod = tile.windows(2).position(|m| m == [0xFF, 0x93]).unwrap();
        let sot = tile
            .windows(4)
            .position(|m| m == [0xFF, 0x90, 0, 10])
            .unwrap();
        let mut cut = tile[..sod + 2].to_vec();
        let length = (cut.len() - sot) as u32;
        cut[sot + 6..sot + 10].copy_from_slice(&length.to_be_bytes());
        cut.extend([0xFF, 0xD9]);
        cut.resize(cut.len().next_multiple_of(2), 0);
        cut
    };
    let damaged = |tiles: &[usize]| {
        let mut object = source.clone();
        let mut frames = frames.clone();
        for &tile in tiles {
            frames[tile] = without_packets(&frames[tile]);
        }
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            Value::PixelSequence(PixelFragmentSequence::new(Vec::new(), frames)),
        ));
        object
    };
    let other = (touched + 1) % frames.len();
    let text = |object: &DefaultDicomObject, tag| {
        let text = object.get(tag)?.to_str().ok()?.trim().to_owned();
        Some(text)
    };

    let object = damaged(&[touched, other]);
    let missing = frame_warnings(&object)
        .iter()
        .map(|w| (w.frame_index, w.warning))
        .collect::<Vec<_>>();
    let mut wanted = [touched, other].map(|tile| (tile, "image_data_missing"));
    wanted.sort_unstable();
    assert_eq!(missing, wanted);
    let mut options = redact(std::slice::from_ref(&area));
    options
        .set
        .push(("DerivationDescription".into(), "Edited".into()));
    let (report, bytes) = one(&object, &options);
    assert!(!report.all_tiles_encoded);
    let after = read_dicom_bytes(&bytes).unwrap();
    let note = format!(
        "Edited\r\nImage data missing: frame {} of {} lacked part of its JPEG 2000 data when this file was converted. \
         It has less detail than the original or blank parts.",
        touched + 1,
        frames.len()
    );
    assert_eq!(text(&after, tags::DERIVATION_DESCRIPTION), Some(note));
    assert_eq!(
        text(&after, tags::LOSSY_IMAGE_COMPRESSION).as_deref(),
        Some("01")
    );
    let method = text(&after, tags::LOSSY_IMAGE_COMPRESSION_METHOD);
    assert_eq!(method.as_deref(), Some("ISO_15444_1"));
    let left = frame_warnings(&after);
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].frame_index, other);

    // Only a tile that stays as it is.
    let (_, bytes) = one(&damaged(&[other]), &redact(&[area]));
    let after = read_dicom_bytes(&bytes).unwrap();
    assert_eq!(text(&after, tags::DERIVATION_DESCRIPTION), None);
    assert_eq!(text(&after, tags::LOSSY_IMAGE_COMPRESSION), None);
}

/// Slides often say how JPEG 2000 transforms their colors, or say RGB where the codestream has a
/// transform: a new tile may use another one, as the codestream tells.
#[test]
fn jpeg_2000_tiles_fit_any_name_of_their_colors() {
    let native = open(LEVELS[0]);
    for uid in [uids::JPEG2000, uids::JPEG2000_LOSSLESS] {
        let mut source = transcode_dcmnorm_object(&native, uid).unwrap();
        for name in ["YBR_ICT", "YBR_RCT", "RGB"] {
            put(&mut source, tags::PHOTOMETRIC_INTERPRETATION, VR::CS, name);
            let (report, bytes) = one(&source, &redact(&[region(300, 300, 50, 60)]));
            assert!(!report.all_tiles_encoded);
            let now = picture(&read_dicom_bytes(&bytes).unwrap());
            assert_painted(&now, 300..350, 300..360, 10);
            assert_kept(&picture(&source), &now, 300..350, 300..360, 16, 1.0);
        }
    }
}

/// The color space of a JPEG tile stays marked as it was, also where it is RGB.
#[test]
fn rgb_jpeg_tiles_stay_rgb() {
    let mut source = open(LEVELS[0]);
    let native = picture(&source);
    // The stream as RGB: its samples are then taken as they are.
    let streams: Vec<Vec<u8>> = fragments(&source)
        .into_iter()
        .map(|stream| {
            let marked = crate::slide::codec::mark_jpeg_rgb(stream);
            let info = crate::slide::codec::jpeg_info(&marked).unwrap();
            assert!(info.has_adobe);
            marked
        })
        .map(|mut stream| {
            if stream.len() % 2 == 1 {
                stream.push(0);
            }
            stream
        })
        .collect();
    let ids = crate::slide::codec::jpeg_info(&streams[0])
        .unwrap()
        .components;
    source.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        dcmnorm_core::value::Value::PixelSequence(dcmnorm_core::value::PixelFragmentSequence::new(
            Vec::new(),
            streams,
        )),
    ));
    put(&mut source, tags::PHOTOMETRIC_INTERPRETATION, VR::CS, "RGB");
    let (_, bytes) = one(&source, &redact(&[region(300, 300, 50, 60)]));
    let after = read_dicom_bytes(&bytes).unwrap();
    let info = crate::slide::codec::jpeg_info(&fragments(&after)[5]).unwrap();
    assert_eq!(info.components, ids);
    assert!(info.has_adobe);
    let now = picture(&after);
    if ids[0].0 != 1 {
        assert_painted(&now, 300..350, 300..360, 10);
    }
    assert_kept(&picture(&source), &now, 300..350, 300..360, 16, 1.0);
    assert!(native.pixels != now.pixels);
}

/// Regions at the end of the matrix also cover what fills up its last tiles.
#[test]
fn tiles_covered_whole_and_the_filling_of_the_last_ones_are_painted() {
    let source = open(LEVELS[0]);
    let (report, bytes) = one(&source, &redact(&[region(500, 500, 500, 250)]));
    let after = read_dicom_bytes(&bytes).unwrap();
    assert_eq!(report.tiles_redacted, 6);
    let native = transcode_dcmnorm_object(&after, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    let data = native.get(tags::PIXEL_DATA).unwrap().to_bytes().unwrap();
    let last = &data[data.len() - 256 * 256 * 3..];
    for pixel in last.chunks_exact(3) {
        assert!(distance([pixel[0], pixel[1], pixel[2]], [0, 200, 40]) <= 4);
    }
    let streams = fragments(&after);
    assert_eq!(streams[10], streams[11]);
}

#[test]
fn offset_tables_point_at_the_new_tiles() {
    let source = open(LEVELS[0]);
    let streams = fragments(&source);
    let mut offsets = vec![0u64];
    for stream in &streams {
        offsets.push(offsets[offsets.len() - 1] + 8 + stream.len() as u64);
    }
    offsets.pop();
    let with = |basic: Vec<u32>, extended: bool| {
        let mut object = source.clone();
        for tag in [
            tags::EXTENDED_OFFSET_TABLE,
            tags::EXTENDED_OFFSET_TABLE_LENGTHS,
        ] {
            object.remove_element(tag);
        }
        if extended {
            let lengths: Vec<u64> = streams.iter().map(|stream| stream.len() as u64).collect();
            for (tag, values) in [
                (tags::EXTENDED_OFFSET_TABLE, offsets.clone()),
                (tags::EXTENDED_OFFSET_TABLE_LENGTHS, lengths),
            ] {
                object.put(DataElement::new(
                    tag,
                    VR::OV,
                    PrimitiveValue::U64(values.into()),
                ));
            }
        }
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            dcmnorm_core::value::Value::PixelSequence(
                dcmnorm_core::value::PixelFragmentSequence::new(basic, streams.clone()),
            ),
        ));
        object
    };
    let small: Vec<u32> = offsets.iter().map(|at| *at as u32).collect();
    for (object, basic, extended) in [
        (with(small, false), true, false),
        (with(Vec::new(), true), false, true),
        (with(Vec::new(), false), false, false),
    ] {
        let (_, bytes) = one(
            &object,
            &redact(&[region(10, 10, 50, 50), region(600, 300, 9, 9)]),
        );
        let after = read_dicom_bytes(&bytes).unwrap();
        let streams = fragments(&after);
        let mut expected = vec![0u64];
        for stream in &streams {
            expected.push(expected[expected.len() - 1] + 8 + stream.len() as u64);
        }
        expected.pop();
        let table = after
            .get(tags::PIXEL_DATA)
            .unwrap()
            .value()
            .offset_table()
            .unwrap();
        let table: Vec<u64> = table.iter().map(|at| u64::from(*at)).collect();
        assert_eq!(table, if basic { expected.clone() } else { Vec::new() });
        let eot = after.get(tags::EXTENDED_OFFSET_TABLE);
        assert_eq!(eot.is_some(), extended);
        if let Some(eot) = eot {
            assert_eq!(eot.to_multi_int::<u64>().unwrap(), expected);
            let lengths = after.get(tags::EXTENDED_OFFSET_TABLE_LENGTHS).unwrap();
            for (length, stream) in lengths.to_multi_int::<u64>().unwrap().iter().zip(&streams) {
                assert_eq!(length.next_multiple_of(2), stream.len() as u64);
            }
        }
        // The index of the new file finds all frames by its tables.
        let index = super::index_frames(&mut Cursor::new(&bytes), &Default::default()).unwrap();
        assert_eq!(index.spans.unwrap().len(), 12);
    }
}

#[test]
fn all_focal_planes_and_sparse_tiles_are_painted() {
    let planes = open("full_mono_2planes.dcm");
    let (report, bytes) = one(&planes, &redact(&[region(0, 0, 20, 20)]));
    assert_eq!(report.tiles_redacted, 2);
    let after = read_dicom_bytes(&bytes).unwrap();
    let native = transcode_dcmnorm_object(&after, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    let data = native.get(tags::PIXEL_DATA).unwrap().to_bytes().unwrap();
    let frame = data.len() / report.tiles;
    assert_eq!(data[0], data[report.tiles / 2 * frame]);

    let sparse = open("sparse_native.dcm");
    let (report, _) = one(&sparse, &redact(&[region(192, 0, 10, 10)]));
    assert!(
        report.tiles_redacted >= 2,
        "the tile off the grid overlaps others"
    );
}

#[test]
fn labels_and_overviews_are_dropped_or_left_as_they_are() {
    let mut label = open(LEVELS[2]);
    retype(&mut label, "LABEL", "2.25.1");
    let mut overview = open(LEVELS[1]);
    retype(&mut overview, "OVERVIEW", "2.25.2");
    put(&mut overview, tags::SPECIMEN_LABEL_IN_IMAGE, VR::CS, "YES");
    let inputs = [open(LEVELS[0]), label, overview].map(|object| bytes_of(&object));
    let options = WsiEditOptions {
        drop: vec![super::WsiExtraKind::Label],
        ..redact(&[region(0, 0, 100, 100)])
    };
    let edited = edit_wsi_bytes(&inputs, &options).unwrap();
    assert!(edited[1].0.dropped && edited[1].1.is_none());
    let (report, bytes) = &edited[2];
    assert_eq!(report.kind, WsiImageKind::Overview);
    assert_eq!(report.specimen_label_in_image.as_deref(), Some("YES"));
    assert_eq!(report.tiles_redacted, 0);
    assert_eq!(report.notes.len(), 1);
    assert_eq!(bytes.as_ref().unwrap(), &inputs[2]);
}

#[test]
fn copies_of_the_covered_pixels_go_with_them() {
    let mut source = open(LEVELS[0]);
    let icon = InMemDicomObject::from_element_iter([DataElement::new(
        tags::ROWS,
        VR::US,
        PrimitiveValue::from(1u16),
    )]);
    source.put(DataElement::new(
        tags::ICON_IMAGE_SEQUENCE,
        VR::SQ,
        DataSetSequence::new(vec![icon], Length::UNDEFINED),
    ));
    let (_, bytes) = one(&source, &redact(&[region(0, 0, 10, 10)]));
    let after = read_dicom_bytes(&bytes).unwrap();
    assert!(after.get(tags::ICON_IMAGE_SEQUENCE).is_none());
    let (_, bytes) = one(&source, &WsiEditOptions::default());
    assert_eq!(bytes, bytes_of(&source));
}

fn with_specimen(object: &mut DefaultDicomObject) {
    let mut specimen = InMemDicomObject::new_empty();
    put(
        &mut specimen,
        tags::SPECIMEN_IDENTIFIER,
        VR::LO,
        "S26-1234 A1",
    );
    put(
        &mut specimen,
        tags::SPECIMEN_SHORT_DESCRIPTION,
        VR::LO,
        "from J. Doe",
    );
    object.put(DataElement::new(
        tags::SPECIMEN_DESCRIPTION_SEQUENCE,
        VR::SQ,
        DataSetSequence::new(vec![specimen.clone(), specimen], Length::UNDEFINED),
    ));
    put(object, tags::CONTAINER_IDENTIFIER, VR::LO, "S26-1234");
    put(object, tags::BARCODE_VALUE, VR::LT, "1234");
    put(object, Tag(0x0011, 0x0010), VR::LO, "ACME");
}

#[test]
fn attributes_are_set_emptied_and_removed_without_touching_the_pixels() {
    let mut source = open(LEVELS[0]);
    with_specimen(&mut source);
    let options = WsiEditOptions::from_json(
        r#"{"set": {"ContainerIdentifier": "C1", "SpecimenDescriptionSequence.SpecimenIdentifier":
        "S1", "IssuerOfTheContainerIdentifierSequence": "", "SOPInstanceUID": "2.25.77",
        "AcquisitionContextSequence.PatientID": "X"}, "remove": ["BarcodeValue", "LabelText",
        "SpecimenDescriptionSequence[1].SpecimenShortDescription"], "removePrivateTags": true}"#,
    )
    .unwrap();
    let (report, bytes) = one(&source, &options);
    let after = read_dicom_bytes(&bytes).unwrap();
    assert_eq!(fragments(&source), fragments(&after));
    let string = |object: &InMemDicomObject, tag| {
        object
            .get(tag)
            .map(|element| element.to_str().unwrap().trim_end().to_owned())
    };
    assert_eq!(
        string(&after, tags::CONTAINER_IDENTIFIER).as_deref(),
        Some("C1")
    );
    assert_eq!(string(&after, tags::BARCODE_VALUE), None);
    let specimens = after
        .get(tags::SPECIMEN_DESCRIPTION_SEQUENCE)
        .unwrap()
        .items()
        .unwrap();
    for specimen in specimens {
        assert_eq!(
            string(specimen, tags::SPECIMEN_IDENTIFIER).as_deref(),
            Some("S1")
        );
    }
    assert!(specimens[0].get(tags::SPECIMEN_SHORT_DESCRIPTION).is_some());
    assert!(specimens[1].get(tags::SPECIMEN_SHORT_DESCRIPTION).is_none());
    let issuer = after
        .get(tags::ISSUER_OF_THE_CONTAINER_IDENTIFIER_SEQUENCE)
        .unwrap();
    assert_eq!(
        (issuer.vr(), issuer.items().map(<[_]>::len)),
        (VR::SQ, Some(0))
    );
    assert!(after.get(Tag(0x0011, 0x0010)).is_none());
    assert_eq!(after.meta().media_storage_sop_instance_uid(), "2.25.77");
    assert_eq!(report.notes.len(), 1, "{:?}", report.notes);
    assert!(report.notes[0].contains("AcquisitionContextSequence"));
}

#[test]
fn what_can_not_be_done_safely_is_refused() {
    let inputs = pyramid();
    let error = |inputs: &[Vec<u8>], options: &WsiEditOptions| {
        let error = edit_wsi_bytes(inputs, options).unwrap_err();
        (error.kind, error.message)
    };
    let invalid = |inputs: &[Vec<u8>], options: &WsiEditOptions, part: &str| {
        let (kind, message) = error(inputs, options);
        assert_eq!(kind, ApiErrorKind::InvalidArgument, "{message}");
        assert!(message.contains(part), "{message}");
    };
    invalid(
        &inputs,
        &redact(&[region(1000, 0, 5, 5)]),
        "covers no pixel",
    );
    let set = |key: &str, value: &str| WsiEditOptions {
        set: vec![(key.to_owned(), value.to_owned())],
        ..Default::default()
    };
    invalid(
        &inputs,
        &set("SOPInstanceUID", "2.25.1"),
        "each needs its own",
    );
    invalid(&inputs, &set("Rows", "1"), "describes the stored pixels");
    invalid(&inputs, &set("NoSuchKeyword", "1"), "NoSuchKeyword");
    let remove = WsiEditOptions {
        remove: vec!["PixelData".to_owned()],
        ..Default::default()
    };
    invalid(&inputs, &remove, "describes the stored pixels");
    for key in [
        "PerFrameFunctionalGroupsSequence",
        "PerFrameFunctionalGroupsSequence[0].PlanePositionSlideSequence[0].ColumnPositionInTotalImagePixelMatrix",
    ] {
        invalid(&inputs, &set(key, ""), "where the tiles");
        let remove = WsiEditOptions {
            remove: vec![key.to_owned()],
            ..Default::default()
        };
        invalid(&inputs, &remove, "where the tiles");
    }

    let options = redact(&[region(0, 0, 10, 10)]);
    let changed = |change: &dyn Fn(&mut DefaultDicomObject)| {
        let mut object = open(LEVELS[1]);
        change(&mut object);
        vec![inputs[0].clone(), bytes_of(&object)]
    };
    let stretched = changed(&|object| {
        for (tag, value) in [
            (tags::TOTAL_PIXEL_MATRIX_COLUMNS, 510u32),
            (tags::TOTAL_PIXEL_MATRIX_ROWS, 300),
        ] {
            object.put(DataElement::new(tag, VR::UL, PrimitiveValue::from(value)));
        }
        object.remove_element(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE);
    });
    invalid(&stretched, &options, "proportions");
    // Half the size of the base level, but the same spacing: a part of the slide, or a wrong header.
    let shared = open(LEVELS[0]);
    let shared = shared.get(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE).unwrap();
    let contradictory = changed(&|object| {
        object.put(shared.clone());
    });
    invalid(&contradictory, &options, "disagree about its scale");
    // Orientation and origin count without any spacing too.
    for (tag, value, part) in [
        (
            tags::IMAGE_ORIENTATION_SLIDE,
            "0\\1\\0\\1\\0\\0",
            "another way",
        ),
        (
            tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
            "25",
            "it starts 5.000 mm",
        ),
    ] {
        let elsewhere = changed(&|object| {
            object.remove_element(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE);
            if tag == tags::IMAGE_ORIENTATION_SLIDE {
                put(object, tag, VR::DS, value);
            } else {
                move_origin(object, value);
            }
        });
        invalid(&elsewhere, &options, part);
    }
    for (tag, vr, value) in [
        (tags::NUMBER_OF_FRAMES, VR::IS, "2147483640"),
        (tags::TOTAL_PIXEL_MATRIX_COLUMNS, VR::UL, "3000000000"),
    ] {
        let huge = changed(&|object| {
            let value = match vr {
                VR::UL => PrimitiveValue::from(value.parse::<u32>().unwrap()),
                _ => PrimitiveValue::from(value),
            };
            object.put(DataElement::new(tag, vr, value));
        });
        invalid(&huge, &options, "more than a slide has");
    }
    let other = changed(&|object| put(object, tags::SERIES_INSTANCE_UID, VR::UI, "2.25.4"));
    assert!(error(&other, &options).1.contains("different series"));
    let not_a_slide = changed(&|object| {
        put(
            object,
            tags::SOP_CLASS_UID,
            VR::UI,
            "1.2.840.10008.5.1.4.1.1.7",
        )
    });
    invalid(&not_a_slide, &options, "not a VL Whole Slide");
    let mut lone = open(LEVELS[2]);
    retype(&mut lone, "LABEL", "2.25.1");
    invalid(&[bytes_of(&lone)], &options, "none of the inputs");
}

fn move_origin(object: &mut DefaultDicomObject, x: &str) {
    let mut item = InMemDicomObject::new_empty();
    put(
        &mut item,
        tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
        VR::DS,
        x,
    );
    put(
        &mut item,
        tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
        VR::DS,
        "40",
    );
    object.put(DataElement::new(
        tags::TOTAL_PIXEL_MATRIX_ORIGIN_SEQUENCE,
        VR::SQ,
        DataSetSequence::new(vec![item], Length::UNDEFINED),
    ));
}

/// A level may start up to two pixels from where the base level does: the regions grow by that.
#[test]
fn a_shifted_level_is_covered_by_its_origin_too() {
    let base = open(LEVELS[0]);
    let mut level = open(LEVELS[1]);
    let options = redact(&[region(400, 400, 20, 20)]);
    let columns = |level: &DefaultDicomObject| {
        let bbox = plan_wsi_edit(&[&base, level], &options).unwrap()[1].boxes[0].clone();
        let BoxLength::Pixels(width) = bbox.width else {
            panic!()
        };
        (bbox.x, bbox.x + width as i32)
    };
    assert_eq!(columns(&level), (199, 211));
    // Two pixels of 0.001 mm.
    move_origin(&mut level, "20.002");
    let (start, end) = columns(&level);
    assert!(start <= 197 && end >= 213, "{start} {end}");
}

/// A level that is filled up to whole tiles is larger than the slide: the spacing tells.
#[test]
fn a_filled_up_level_is_covered_by_its_spacing_too() {
    let base = open(LEVELS[0]);
    let mut level = open(LEVELS[1]);
    for (tag, value) in [
        (tags::TOTAL_PIXEL_MATRIX_COLUMNS, 512u32),
        (tags::TOTAL_PIXEL_MATRIX_ROWS, 512),
    ] {
        level.put(DataElement::new(tag, VR::UL, PrimitiveValue::from(value)));
    }
    let plan = plan_wsi_edit(&[&base, &level], &redact(&[region(800, 600, 100, 100)])).unwrap();
    let bbox = &plan[1].boxes[0];
    let BoxLength::Pixels(height) = bbox.height else {
        panic!()
    };
    // Row 600 is row 300 by the spacing, and row 409 by the size.
    assert!(bbox.y <= 299 && bbox.y as u32 + height >= 350, "{bbox:?}");
}

#[test]
fn options_are_read_strictly() {
    let read = |json: &str| WsiEditOptions::from_json(json).map_err(|error| error.message);
    let options = read(
        r##"{"redact": [{"x": -10, "y": 2.0, "width": "25%", "height": 7}], "redactColor":
        "#0a0B0c", "drop": ["label", "OVERVIEW"], "set": null}"##,
    )
    .unwrap();
    assert_eq!(options.redact[0].width, BoxLength::Percent(25.0));
    assert_eq!(options.redact_color, [10, 11, 12]);
    assert_eq!(options.drop.len(), 2);
    for color in ["[10,11,12]", "\"10, 11, 12\""] {
        let options = read(&format!("{{\"redactColor\": {color}}}")).unwrap();
        assert_eq!(options.redact_color, [10, 11, 12]);
    }
    for json in [
        "[]",
        r#"{"redactBoxes": []}"#,
        r#"{"redact": [{"x": 1, "y": 2, "width": 3}]}"#,
        r#"{"redact": [{"x": 1, "y": 2, "width": -3, "height": 1}]}"#,
        r#"{"redact": [{"x": 1.5, "y": 2, "width": 3, "height": 1}]}"#,
        r#"{"redact": [{"x": 1, "y": 2, "width": "3", "height": 1}]}"#,
        r##"{"redactColor": "#12345"}"##,
        r#"{"redactColor": "1,2,300"}"#,
        r#"{"drop": ["VOLUME"]}"#,
        r#"{"drop": "LABEL"}"#,
        r#"{"set": {"A": {}}}"#,
        r#"{"removePrivateTags": "yes"}"#,
    ] {
        assert!(read(json).is_err(), "{json}");
    }
}

#[test]
fn files_appear_all_or_none_and_the_inputs_stay() {
    let folder = std::env::temp_dir().join(format!("dcmnorm-wsi-edit-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&folder);
    let input = folder.join("in");
    std::fs::create_dir_all(&input).unwrap();
    let mut paths = Vec::new();
    for name in LEVELS {
        paths.push(input.join(name));
        std::fs::copy(synth(name), input.join(name)).unwrap();
    }
    let out = folder.join("out");
    let options = redact(&[region(480, 480, 64, 64)]);
    let reports = edit_wsi_files(&paths, &out, &options).unwrap();
    let edited = edit_wsi_bytes(&pyramid(), &options).unwrap();
    for ((report, name), (_, bytes)) in reports.iter().zip(LEVELS).zip(edited) {
        assert_eq!(report.output.as_deref(), out.join(name).to_str());
        assert_eq!(std::fs::read(out.join(name)).unwrap(), bytes.unwrap());
        assert_eq!(
            std::fs::read(input.join(name)).unwrap(),
            std::fs::read(synth(name)).unwrap()
        );
    }
    let json = wsi_edit_report_json(&reports);
    assert_eq!(json["files"][0]["tilesRedacted"], 4);

    let error = |paths: &[PathBuf], out: &std::path::Path| {
        edit_wsi_files(paths, out, &options).unwrap_err().message
    };
    assert!(error(&paths, &input).contains("output folder"));
    // Nothing is replaced, and an image that is left out now can't stay from before.
    assert!(error(&paths, &out).contains("exists already"));
    #[cfg(unix)]
    {
        let links = folder.join("links");
        std::fs::create_dir_all(&links).unwrap();
        std::os::unix::fs::symlink(&paths[0], links.join("a.dcm")).unwrap();
        assert!(error(&[links.join("a.dcm")], &input).contains("output folder"));
    }
    assert!(error(&[paths[0].clone(), synth(LEVELS[0])], &out).contains("two input files"));
    // The last file is cut short: none is written.
    let bytes = std::fs::read(&paths[1]).unwrap();
    std::fs::write(&paths[1], &bytes[..bytes.len() / 2]).unwrap();
    let none = folder.join("none");
    error(&paths, &none);
    assert_eq!(std::fs::read_dir(&none).unwrap().count(), 0);
    std::fs::remove_dir_all(&folder).unwrap();
}
