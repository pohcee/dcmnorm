//! Reading segmentations: the files of `test/files/seg` (made with highdicom, see its `make.py`)
//! against what pydicom reads from them, and variants of them with a fault or another layout.

use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::PathBuf;

use dcmnorm_core::header::Length;
use dcmnorm_core::value::DataSetSequence;
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use serde_json::Value as Json;
use sha2::{Digest, Sha256};

use super::placed_frames::{FrameLayout, FramePlane};
use super::segmentation::{
    read_segmentation, Segmentation, SegmentationError, SegmentationKind, SegmentationSamples,
};
use super::{read_dicom_bytes, transcode_dicom_bytes, write_dicom_bytes};

const ROWS: usize = 33;
const COLUMNS: usize = 35;

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files/seg")
        .join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn expected() -> Json {
    serde_json::from_slice(&fixture("expected.json")).unwrap()
}

fn read(bytes: &[u8]) -> Segmentation {
    read_segmentation(&mut Cursor::new(bytes)).unwrap()
}

/// `name.dcm`, changed by `change`, as bytes.
fn changed(name: &str, change: impl FnOnce(&mut DefaultDicomObject)) -> Vec<u8> {
    let mut object = read_dicom_bytes(fixture(&format!("{name}.dcm"))).unwrap();
    change(&mut object);
    write_dicom_bytes(&mut object).unwrap()
}

fn put(item: &mut InMemDicomObject, tag: Tag, vr: VR, value: &str) {
    let values: Vec<String> = value.split('\\').map(str::to_owned).collect();
    item.put(DataElement::new(
        tag,
        vr,
        PrimitiveValue::Strs(values.into()),
    ));
}

fn put_u16(item: &mut InMemDicomObject, tag: Tag, value: u16) {
    item.put(DataElement::new(
        tag,
        VR::US,
        PrimitiveValue::U16(vec![value].into()),
    ));
}

fn put_u32(item: &mut InMemDicomObject, tag: Tag, value: u32) {
    item.put(DataElement::new(
        tag,
        VR::UL,
        PrimitiveValue::U32(vec![value].into()),
    ));
}

fn put_items(item: &mut InMemDicomObject, tag: Tag, items: Vec<InMemDicomObject>) {
    item.put(DataElement::new(
        tag,
        VR::SQ,
        DataSetSequence::new(items, Length::UNDEFINED),
    ));
}

fn items(object: &InMemDicomObject, tag: Tag) -> Vec<InMemDicomObject> {
    object
        .get(tag)
        .and_then(|e| e.value().items())
        .unwrap_or(&[])
        .to_vec()
}

/// Changes each item of the Per-Frame Functional Groups Sequence.
fn change_frames(object: &mut InMemDicomObject, change: impl Fn(usize, &mut InMemDicomObject)) {
    let tag = tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE;
    let mut frames = items(object, tag);
    for (at, frame) in frames.iter_mut().enumerate() {
        change(at, frame);
    }
    put_items(object, tag, frames);
}

fn put_pixels(object: &mut InMemDicomObject, mut bytes: Vec<u8>, frames: usize) {
    if bytes.len() % 2 == 1 {
        bytes.push(0);
    }
    put(object, tags::NUMBER_OF_FRAMES, VR::IS, &frames.to_string());
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::U8(bytes.into()),
    ));
}

fn check_against(name: &str, bytes: &[u8], wanted: &Json) {
    let segmentation = read(bytes);
    let json = segmentation.to_json();
    for key in ["type", "sopInstanceUid", "rows", "columns", "bytesPerPixel"] {
        assert_eq!(json[key], wanted[key], "{name}: {key}");
    }
    let labels: serde_json::Map<_, _> = segmentation
        .segments
        .iter()
        .map(|s| (s.number.to_string(), s.label.clone().into()))
        .collect();
    assert_eq!(Json::Object(labels), wanted["segments"], "{name}");
    assert_eq!(segmentation.problem, None, "{name}");
    assert_eq!(segmentation.warnings, Vec::<String>::new(), "{name}");
    let frames = wanted["frames"].as_array().unwrap();
    assert_eq!(segmentation.frames.len(), frames.len(), "{name}");
    // Backwards, so that nothing rests on the frames being read in order.
    for (at, wanted) in frames.iter().enumerate().rev() {
        let frame = &segmentation.frames[at];
        let place = format!("{name}, frame {at}");
        let segment = wanted["segment"].as_u64().map(|n| n as u16);
        assert_eq!(frame.segment, segment, "{place}");
        let (source, source_frame) = frame.sources[0];
        let reference = &segmentation.references[source as usize];
        assert_eq!(reference.sop_instance_uid, wanted["source"], "{place}");
        assert_eq!(u64::from(source_frame), wanted["sourceFrame"], "{place}");
        match segmentation.planes[frame.plane.unwrap() as usize] {
            FramePlane::Patient { position, .. } => {
                assert_eq!(serde_json::json!(position), wanted["position"], "{place}");
            }
            FramePlane::Image {
                source: s,
                frame: f,
            } => {
                assert_eq!(wanted["position"], Json::Null, "{place}");
                assert_eq!((s, f), (source, source_frame), "{place}");
            }
            other => panic!("{place}: {other:?}"),
        }
        let pixels = segmentation
            .read_frame(&mut Cursor::new(bytes), at)
            .unwrap();
        let hash: String = Sha256::digest(&pixels)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(hash, wanted["sha256"], "{place}");
    }
}

#[test]
fn every_fixture_reads_as_pydicom_reads_it() {
    let expected = expected();
    let expected = expected.as_object().unwrap();
    assert_eq!(expected.len(), 9);
    for (name, wanted) in expected {
        let bytes = fixture(&format!("{name}.dcm"));
        check_against(name, &bytes, wanted);
        let syntax = &read(&bytes).to_json()["transferSyntaxUid"];
        assert_eq!(syntax, &wanted["transferSyntaxUid"], "{name}");
    }
}

#[test]
fn other_transfer_syntaxes_give_the_same_pixels() {
    let expected = expected();
    let deflated_frames = "1.2.840.10008.1.2.8.1";
    let uncompressed_frames = "1.2.840.10008.1.2.1.98";
    for (name, syntaxes) in [
        (
            "binary",
            vec![
                uids::IMPLICIT_VR_LITTLE_ENDIAN,
                deflated_frames,
                uncompressed_frames,
            ],
        ),
        ("fractional", vec![uids::JPEG2000_LOSSLESS, deflated_frames]),
        (
            "labelmap",
            vec![uids::JPEGLS_LOSSLESS, uids::IMPLICIT_VR_LITTLE_ENDIAN],
        ),
        (
            "labelmap16",
            vec![uids::JPEGLS_LOSSLESS, uids::JPEG2000_LOSSLESS],
        ),
    ] {
        for syntax in syntaxes {
            let bytes = transcode_dicom_bytes(fixture(&format!("{name}.dcm")), syntax).unwrap();
            assert_eq!(read(&bytes).transfer_syntax_uid(), syntax);
            check_against(&format!("{name} in {syntax}"), &bytes, &expected[name]);
        }
    }
}

/// Only reads the header, and then only the bytes of the frame asked for.
#[test]
fn a_frame_is_read_without_the_others() {
    struct Counting<'a>(Cursor<&'a [u8]>, u64);
    impl Read for Counting<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.0.read(buf)?;
            self.1 += n as u64;
            Ok(n)
        }
    }
    impl Seek for Counting<'_> {
        fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
            self.0.seek(to)
        }
    }
    // 1,200 frames of 512 x 511 bits: 39 MB.
    let (rows, columns, frames) = (512u16, 511u16, 1200usize);
    let bits = usize::from(rows) * usize::from(columns) * frames;
    let bytes = changed("binary", |object| {
        put_u16(object, tags::ROWS, rows);
        put_u16(object, tags::COLUMNS, columns);
        let first = items(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE).remove(0);
        put_items(
            object,
            tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
            vec![first; frames],
        );
        change_frames(object, |at, frame| {
            let mut position = InMemDicomObject::new_empty();
            let z = format!("0\\0\\{at}");
            put(&mut position, tags::IMAGE_POSITION_PATIENT, VR::DS, &z);
            put_items(frame, tags::PLANE_POSITION_SEQUENCE, vec![position]);
        });
        let mut pixels = vec![0; bits.div_ceil(8)];
        // The last pixel of frame 1,001 and the first of frame 1,002, in one byte.
        let last = 1002 * usize::from(rows) * usize::from(columns) - 1;
        for bit in [last, last + 1] {
            pixels[bit / 8] |= 1 << (bit % 8);
        }
        put_pixels(object, pixels, frames);
    });
    let mut source = Counting(Cursor::new(&bytes), 0);
    let segmentation = read_segmentation(&mut source).unwrap();
    assert!(source.1 < 4_000_000, "read {} bytes", source.1);
    source.1 = 0;
    let frame = segmentation.read_frame(&mut source, 1001).unwrap();
    assert!(source.1 <= 32_706, "read {} bytes", source.1);
    assert_eq!(frame.iter().position(|&v| v == 1), Some(frame.len() - 1));
    let next = segmentation.read_frame(&mut source, 1002).unwrap();
    assert_eq!(next.iter().map(|&v| u32::from(v)).sum::<u32>(), 1);
    assert_eq!(next[0], 1);
}

#[test]
fn a_description_has_what_the_file_says() {
    let segmentation = read(&fixture("binary.dcm"));
    assert_eq!(segmentation.kind, SegmentationKind::Binary);
    assert_eq!(segmentation.layout, Some(FrameLayout::Planes));
    assert_eq!(segmentation.pixel_spacing, Some([0.8, 0.7]));
    assert_eq!(segmentation.spacing_between_slices, Some(2.5));
    assert_eq!(segmentation.segments_overlap.as_deref(), Some("NO"));
    assert_eq!(segmentation.references.len(), 5);
    assert!(segmentation
        .references
        .iter()
        .all(|r| r.series_instance_uid.is_some()));
    // The file has its frames from the top down; the planes go up.
    let heights: Vec<f64> = segmentation
        .planes
        .iter()
        .map(|plane| match plane {
            FramePlane::Patient { position, .. } => position[2],
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(heights, [100.0, 102.5, 105.0, 110.0]);

    let json = segmentation.to_json();
    let liver = &json["segments"][0];
    assert_eq!(liver["type"]["codeValue"], "10200004");
    assert_eq!(liver["category"]["codingSchemeDesignator"], "SCT");
    assert_eq!(liver["color"], "#dc2828");
    assert_eq!(liver["algorithmType"], "MANUAL");
    assert_eq!(liver["trackingId"], "track-1");
    assert_eq!(liver["frames"], 3);
    let spleen = &json["segments"][1];
    assert_eq!(spleen["algorithmType"], "AUTOMATIC");
    assert_eq!(spleen["algorithmName"], "synthetic-model");
    assert_eq!(spleen["algorithmVersion"], "1.2");
    assert_eq!(spleen["trackingUid"], Json::Null);
    let frames = &json["frames"];
    assert_eq!(frames["segment"], serde_json::json!([1, 1, 1, 2, 2]));
    assert_eq!(frames["plane"], serde_json::json!([3, 1, 0, 2, 1]));
    assert_eq!(frames["column"], Json::Null);

    let fractional = read(&fixture("fractional.dcm"));
    assert_eq!(fractional.max_fractional_value, Some(200));
    assert_eq!(fractional.fractional_type.as_deref(), Some("PROBABILITY"));
    let map = read(&fixture("labelmap.dcm"));
    assert_eq!(map.background, Some(0));
    assert_eq!(map.to_json()["segments"][1]["frames"], Json::Null);
    assert_eq!(map.to_json()["frames"]["segment"][0], -1);
    let cine = read(&fixture("cine.dcm"));
    assert_eq!(cine.layout, Some(FrameLayout::Image));
    assert_eq!(
        cine.planes[2],
        FramePlane::Image {
            source: 0,
            frame: 4
        }
    );
}

/// Takes the slide's place in `object`: a 70 x 50 matrix in tiles of 35 x 33.
fn as_slide(object: &mut InMemDicomObject, organization: &str) {
    put(
        object,
        tags::DIMENSION_ORGANIZATION_TYPE,
        VR::CS,
        organization,
    );
    put_u32(object, tags::TOTAL_PIXEL_MATRIX_COLUMNS, 70);
    put_u32(object, tags::TOTAL_PIXEL_MATRIX_ROWS, 50);
    let mut origin = InMemDicomObject::new_empty();
    put(
        &mut origin,
        tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
        VR::DS,
        "12.5",
    );
    put(
        &mut origin,
        tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
        VR::DS,
        "3",
    );
    put_items(
        object,
        tags::TOTAL_PIXEL_MATRIX_ORIGIN_SEQUENCE,
        vec![origin],
    );
    put(
        object,
        tags::IMAGE_ORIENTATION_SLIDE,
        VR::DS,
        "0\\-1\\0\\-1\\0\\0",
    );
}

/// `frames` binary frames, frame k with only pixel k set.
fn numbered_frames(frames: usize) -> Vec<u8> {
    let pixels = ROWS * COLUMNS;
    let mut bytes = vec![0; (frames * pixels).div_ceil(8)];
    for k in 0..frames {
        let bit = k * pixels + k;
        bytes[bit / 8] |= 1 << (bit % 8);
    }
    bytes
}

#[test]
fn full_tiles_lie_in_the_standards_order() {
    // Two focal planes, two segments (listed the wrong way round), four tiles.
    let bytes = changed("binary", |object| {
        as_slide(object, "TILED_FULL");
        put_u32(object, tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES, 2);
        object.remove_element(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
        let mut segments = items(object, tags::SEGMENT_SEQUENCE);
        segments.reverse();
        put_items(object, tags::SEGMENT_SEQUENCE, segments);
        put_pixels(object, numbered_frames(16), 16);
    });
    let segmentation = read(&bytes);
    assert_eq!(segmentation.problem, None);
    assert_eq!(segmentation.layout, Some(FrameLayout::Slide));
    assert_eq!(segmentation.total_pixel_matrix, Some([70, 50]));
    assert_eq!(segmentation.total_pixel_matrix_origin, Some([12.5, 3.0]));
    assert_eq!(segmentation.planes.len(), 2);
    let at = |k: usize| {
        let f = &segmentation.frames[k];
        (f.segment.unwrap(), f.plane.unwrap(), f.column, f.row)
    };
    assert_eq!(at(0), (1, 0, 0, 0));
    assert_eq!(at(1), (1, 0, 35, 0));
    assert_eq!(at(2), (1, 0, 0, 33));
    assert_eq!(at(4), (1, 1, 0, 0));
    assert_eq!(at(8), (2, 0, 0, 0));
    assert_eq!(at(15), (2, 1, 35, 33));
    for k in 0..16 {
        let frame = segmentation
            .read_frame(&mut Cursor::new(&bytes), k)
            .unwrap();
        assert_eq!(frame.iter().position(|&v| v != 0), Some(k));
        assert_eq!(frame.iter().filter(|&&v| v != 0).count(), 1);
    }
    let frames = &segmentation.to_json()["frames"];
    assert_eq!(frames["column"][3], 35);
    assert_eq!(frames["row"][3], 33);

    let one_missing = changed("binary", |object| {
        as_slide(object, "TILED_FULL");
        object.remove_element(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
        put_pixels(object, numbered_frames(7), 7);
    });
    let segmentation = read(&one_missing);
    assert_eq!(segmentation.layout, None);
    assert!(segmentation.problem.as_ref().unwrap().contains("7 frames"));

    // A label map's tiles are of all segments.
    let map = changed("labelmap", |object| {
        as_slide(object, "TILED_FULL");
        object.remove_element(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
    });
    let map = read(&map);
    assert_eq!(map.problem, None);
    assert_eq!((map.frames[3].column, map.frames[3].row), (35, 33));
}

#[test]
fn sparse_tiles_say_where_they_lie() {
    let sparse = |column: u32| {
        changed("binary", |object| {
            as_slide(object, "TILED_SPARSE");
            change_frames(object, |at, frame| {
                let mut place = InMemDicomObject::new_empty();
                for (tag, value) in [
                    (tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX, column),
                    (tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX, 1),
                ] {
                    place.put(DataElement::new(
                        tag,
                        VR::SL,
                        PrimitiveValue::I32(vec![value as i32].into()),
                    ));
                }
                let z = if at == 4 { "1.5" } else { "0" };
                put(
                    &mut place,
                    tags::Z_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                    VR::DS,
                    z,
                );
                put_items(frame, tags::PLANE_POSITION_SLIDE_SEQUENCE, vec![place]);
            });
        })
    };
    let segmentation = read(&sparse(36));
    assert_eq!(segmentation.problem, None);
    let last = &segmentation.frames[4];
    assert_eq!((last.column, last.row, last.plane), (35, 0, Some(1)));
    assert_eq!(
        segmentation.planes[1],
        FramePlane::Slide {
            z_offset: Some(1.5)
        }
    );
    for outside in [71, 0] {
        let segmentation = read(&sparse(outside));
        assert_eq!(segmentation.layout, None, "{outside}");
        assert!(segmentation.problem.is_some(), "{outside}");
    }
}

/// A file that doesn't say where it lies is described with the reason, and its pixels still read.
#[test]
fn missing_or_contradictory_geometry_is_a_problem() {
    let shared = |object: &mut InMemDicomObject, tag: Tag| {
        let mut groups = items(object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE);
        groups[0].remove_element(tag);
        put_items(object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE, groups);
    };
    let without = |at: usize, tag: Tag| {
        changed("binary", |object| {
            change_frames(object, |k, frame| {
                if k == at {
                    frame.remove_element(tag);
                }
            });
        })
    };
    let cases: Vec<(&str, Vec<u8>)> = vec![
        (
            "no pixel spacing",
            changed("binary", |o| shared(o, tags::PIXEL_MEASURES_SEQUENCE)),
        ),
        (
            "no orientation",
            changed("binary", |o| shared(o, tags::PLANE_ORIENTATION_SEQUENCE)),
        ),
        (
            "frame 2 has no position",
            without(2, tags::PLANE_POSITION_SEQUENCE),
        ),
        (
            "frame 1 doesn't say which segment",
            without(1, tags::SEGMENT_IDENTIFICATION_SEQUENCE),
        ),
        (
            "names no frame of reference",
            changed("binary", |o| {
                o.remove_element(tags::FRAME_OF_REFERENCE_UID);
            }),
        ),
        (
            "isn't two directions",
            changed("binary", |o| {
                let mut groups = items(o, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE);
                let mut orientation = InMemDicomObject::new_empty();
                put(
                    &mut orientation,
                    tags::IMAGE_ORIENTATION_PATIENT,
                    VR::DS,
                    "1\\0\\0\\1\\0\\0",
                );
                put_items(
                    &mut groups[0],
                    tags::PLANE_ORIENTATION_SEQUENCE,
                    vec![orientation],
                );
                put_items(o, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE, groups);
            }),
        ),
        (
            "has 5 frames, but describes 4",
            changed("binary", |o| {
                let mut frames = items(o, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
                frames.pop();
                put_items(o, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE, frames);
            }),
        ),
        (
            "names no image",
            changed("xray", |o| {
                change_frames(o, |_, frame| {
                    frame.remove_element(tags::DERIVATION_IMAGE_SEQUENCE);
                });
            }),
        ),
    ];
    for (reason, bytes) in cases {
        let segmentation = read(&bytes);
        assert_eq!(segmentation.layout, None, "{reason}");
        let problem = segmentation.problem.clone().unwrap();
        assert!(problem.contains(reason), "{problem} / {reason}");
        assert!(segmentation.planes.is_empty(), "{reason}");
        assert!(
            segmentation.frames.iter().all(|f| f.plane.is_none()),
            "{reason}"
        );
        assert_eq!(segmentation.segments.len(), 2, "{reason}");
        segmentation
            .read_frame(&mut Cursor::new(&bytes), 1)
            .unwrap();
        let error = segmentation
            .read_volume(&mut Cursor::new(&bytes), &[])
            .unwrap_err();
        assert!(error.to_string().contains(reason), "{error}");
    }
}

#[test]
fn faults_that_leave_it_readable_are_warnings() {
    let warned = |bytes: &[u8], text: &str| {
        let segmentation = read(bytes);
        assert_eq!(segmentation.problem, None, "{text}");
        let warnings = segmentation.warnings.join("; ");
        assert!(warnings.contains(text), "{warnings:?} / {text}");
    };
    warned(
        &changed("binary", |o| {
            let mut segments = items(o, tags::SEGMENT_SEQUENCE);
            segments.pop();
            put_items(o, tags::SEGMENT_SEQUENCE, segments);
        }),
        "segment 2, which isn't described",
    );
    warned(
        &changed("binary", |o| {
            let mut segments = items(o, tags::SEGMENT_SEQUENCE);
            segments.push(segments[1].clone());
            put_items(o, tags::SEGMENT_SEQUENCE, segments);
        }),
        "segment number 2 is there twice",
    );
    warned(
        &changed("fractional", |o| {
            o.remove_element(tags::MAXIMUM_FRACTIONAL_VALUE);
        }),
        "taken as 255",
    );
    let label_map_in_seg = changed("labelmap", |o| {
        put(o, tags::SOP_CLASS_UID, VR::UI, uids::SEGMENTATION_STORAGE);
    });
    warned(&label_map_in_seg, "doesn't belong in SOP Class");
    warned(
        &changed("binary", |o| {
            change_frames(o, |_, frame| {
                let mut segment = InMemDicomObject::new_empty();
                put_u16(&mut segment, tags::REFERENCED_SEGMENT_NUMBER, 1);
                put_items(frame, tags::SEGMENT_IDENTIFICATION_SEQUENCE, vec![segment]);
            });
        }),
        "1 frames lie where another",
    );
}

/// As 3D Slicer writes it: the images of the whole volume, once for all frames.
#[test]
fn images_named_for_all_frames_are_none_of_a_frame_with_a_position() {
    let shared_by = |name: &str, images: usize| {
        changed(name, |o| {
            let frames = items(o, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
            let mut derivation = items(&frames[0], tags::DERIVATION_IMAGE_SEQUENCE).remove(0);
            let sources = frames
                .iter()
                .flat_map(|frame| items(frame, tags::DERIVATION_IMAGE_SEQUENCE))
                .flat_map(|item| items(&item, tags::SOURCE_IMAGE_SEQUENCE))
                .take(images)
                .collect();
            put_items(&mut derivation, tags::SOURCE_IMAGE_SEQUENCE, sources);
            let mut shared = items(o, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE).remove(0);
            let tag = tags::DERIVATION_IMAGE_SEQUENCE;
            put_items(&mut shared, tag, vec![derivation]);
            put_items(o, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE, vec![shared]);
            change_frames(o, |_, frame| {
                frame.remove_element(tag);
            });
        })
    };
    let usual = read(&fixture("binary.dcm"));
    let several = read(&shared_by("binary", 3));
    assert_eq!(several.planes, usual.planes);
    assert!(several.frames.iter().all(|frame| frame.sources.is_empty()));
    assert!(several.references.len() >= 3);
    // One image for all of them is each one's, and without a position there is nothing else to go by.
    let one = read(&shared_by("binary", 1));
    assert!(one.frames.iter().all(|frame| frame.sources.len() == 1));
    let flat = read(&shared_by("xray", 2));
    assert!(flat.frames.iter().all(|frame| !frame.sources.is_empty()));
}

#[test]
fn a_binary_file_of_whole_bytes_reads_as_zero_and_one() {
    let mut pixels = vec![0; ROWS * COLUMNS * 5];
    pixels[7] = 255;
    pixels[ROWS * COLUMNS + 3] = 1;
    let bytes = changed("binary", |o| {
        for (tag, value) in [
            (tags::BITS_ALLOCATED, 8),
            (tags::BITS_STORED, 8),
            (tags::HIGH_BIT, 7),
        ] {
            put_u16(o, tag, value);
        }
        put_pixels(o, pixels, 5);
    });
    let segmentation = read(&bytes);
    let frame = |k| {
        segmentation
            .read_frame(&mut Cursor::new(&bytes), k)
            .unwrap()
    };
    assert_eq!((frame(0)[7], frame(1)[3], frame(2)[3]), (1, 1, 0));
}

/// Cut anywhere, a file is an error or has frames that are the whole file's: never a panic, never
/// other pixels.
#[test]
fn a_file_cut_short_never_gives_other_pixels() {
    for name in ["binary", "labelmap_rle", "binary_deflated"] {
        let bytes = fixture(&format!("{name}.dcm"));
        let whole = read(&bytes);
        let mut read_some = 0;
        for end in (0..bytes.len()).rev().step_by(7) {
            let cut = &bytes[..end];
            let Ok(segmentation) = read_segmentation(&mut Cursor::new(cut)) else {
                continue;
            };
            for k in 0..segmentation.frames.len() {
                if let Ok(pixels) = segmentation.read_frame(&mut Cursor::new(cut), k) {
                    read_some += 1;
                    let wanted = whole.read_frame(&mut Cursor::new(&bytes), k).unwrap();
                    assert_eq!(pixels, wanted, "{name} cut at {end}, frame {k}");
                }
            }
        }
        assert!(read_some > 0 || name == "binary_deflated", "{name}");
    }
}

#[test]
fn what_is_no_segmentation_is_refused() {
    let file = |name: &str| {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test/files");
        std::fs::read(path.join(name)).unwrap()
    };
    for name in ["ct.dcm", "mr.dcm", "rtdose.dcm", "sr.dcm"] {
        let error = read_segmentation(&mut Cursor::new(file(name))).unwrap_err();
        assert!(
            matches!(error, SegmentationError::NotASegmentation(_)),
            "{name}: {error}"
        );
    }
    let error = read_segmentation(&mut Cursor::new(file("notdicom.txt"))).unwrap_err();
    assert!(matches!(error, SegmentationError::Read(_)), "{error}");
    for change in [
        |o: &mut DefaultDicomObject| {
            o.remove_element(tags::PIXEL_DATA);
        },
        |o: &mut DefaultDicomObject| put(o, tags::SEGMENTATION_TYPE, VR::CS, "OTHER"),
        |o: &mut DefaultDicomObject| {
            o.remove_element(tags::SEGMENTATION_TYPE);
        },
    ] {
        let error = read_segmentation(&mut Cursor::new(changed("binary", change))).unwrap_err();
        assert!(matches!(error, SegmentationError::Invalid(_)), "{error}");
    }
    let bytes = fixture("binary.dcm");
    let segmentation = read(&bytes);
    let error = segmentation
        .read_frame(&mut Cursor::new(&bytes), 5)
        .unwrap_err();
    assert!(
        matches!(
            error,
            SegmentationError::NoSuchFrame {
                frame: 5,
                frames: 5
            }
        ),
        "{error}"
    );
    assert!(segmentation.decode_frame(0, &[0; 3]).is_err());
}

#[test]
fn a_volume_has_the_slices_that_the_file_leaves_out() {
    let volume =
        |bytes: &[u8], numbers: &[u16]| read(bytes).read_volume(&mut Cursor::new(bytes), numbers);
    let bytes = fixture("binary.dcm");
    let both = volume(&bytes, &[]).unwrap();
    // 100, 102.5, 105 and 110: the slice at 107.5 has no frame.
    assert_eq!(both.dims, (35, 33, 5));
    assert_eq!(both.geometry.step_mm, 2.5);
    assert_eq!(both.geometry.origin, [-10.5, 20.25, 100.0]);
    assert_eq!(
        (both.geometry.col_spacing_mm, both.geometry.row_spacing_mm),
        (0.7, 0.8)
    );
    let labels = |samples: &SegmentationSamples| match samples {
        SegmentationSamples::Labels8(v) => v.iter().map(|&v| u16::from(v)).collect::<Vec<_>>(),
        SegmentationSamples::Labels16(v) => v.clone(),
        other => panic!("{other:?}"),
    };
    let both = labels(&both.samples);
    let mut truth = vec![0u16; 5 * ROWS * COLUMNS];
    let mut fill =
        |z: std::ops::Range<usize>, y: std::ops::Range<usize>, x: std::ops::Range<usize>, v| {
            for z in z {
                for y in y.clone() {
                    truth[(z * ROWS + y) * COLUMNS..][x.clone()].fill(v);
                }
            }
        };
    // make.py's labels.
    fill(0..2, 5..20, 7..18, 1);
    fill(4..5, 6..9, 34..35, 1);
    fill(1..3, 22..33, 3..33, 2);
    assert!(both == truth);
    let one = labels(&volume(&bytes, &[2]).unwrap().samples);
    assert!(one
        .iter()
        .zip(&truth)
        .all(|(&a, &b)| a == if b == 2 { 2 } else { 0 }));

    let map = fixture("labelmap.dcm");
    assert!(labels(&volume(&map, &[]).unwrap().samples) == truth);
    let wide = labels(&volume(&fixture("labelmap16.dcm"), &[]).unwrap().samples);
    assert_eq!(wide.iter().max(), Some(&300));
    let narrow = labels(&volume(&fixture("labelmap16.dcm"), &[1]).unwrap().samples);
    assert_eq!(narrow.iter().max(), Some(&1));

    let overlap = fixture("overlap.dcm");
    let error = volume(&overlap, &[]).unwrap_err().to_string();
    assert!(error.contains("share a voxel"), "{error}");
    volume(&overlap, &[1]).unwrap();

    let fractional = fixture("fractional.dcm");
    let SegmentationSamples::Fraction(values) = volume(&fractional, &[]).unwrap().samples else {
        panic!("a fractional segment is written as its share");
    };
    assert_eq!(values.iter().copied().fold(0.0, f32::max), 1.0);

    let error = volume(&bytes, &[7]).unwrap_err().to_string();
    assert!(error.contains("no segment 7; there are 1, 2"), "{error}");
    let error = volume(&fixture("xray.dcm"), &[]).unwrap_err().to_string();
    assert!(error.contains("positions in the patient"), "{error}");

    let moved = |x: &'static str, z: &'static str| {
        changed("binary", |o| {
            change_frames(o, |at, frame| {
                if at == 0 {
                    let mut position = InMemDicomObject::new_empty();
                    let place = format!("{x}\\20.25\\{z}");
                    put(&mut position, tags::IMAGE_POSITION_PATIENT, VR::DS, &place);
                    put_items(frame, tags::PLANE_POSITION_SEQUENCE, vec![position]);
                }
            });
        })
    };
    let error = volume(&moved("-10.5", "108.9"), &[])
        .unwrap_err()
        .to_string();
    assert!(error.contains("evenly spaced"), "{error}");
    let error = volume(&moved("-8", "110"), &[]).unwrap_err().to_string();
    assert!(error.contains("straight above"), "{error}");
}

#[test]
fn a_label_maps_palette_gives_the_colours() {
    let bytes = changed("labelmap", |o| {
        put(o, tags::PHOTOMETRIC_INTERPRETATION, VR::CS, "PALETTE COLOR");
        let mut segments = items(o, tags::SEGMENT_SEQUENCE);
        for segment in &mut segments {
            segment.remove_element(tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE);
        }
        put_items(o, tags::SEGMENT_SEQUENCE, segments);
        for (descriptor, data, values) in [
            (
                tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
                tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DATA,
                [0u8, 200, 10, 0],
            ),
            (
                tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
                tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DATA,
                [0, 100, 20, 0],
            ),
            (
                tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
                tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DATA,
                [0, 50, 30, 0],
            ),
        ] {
            o.put(DataElement::new(
                descriptor,
                VR::US,
                PrimitiveValue::U16(vec![4, 0, 8].into()),
            ));
            o.put(DataElement::new(
                data,
                VR::OW,
                PrimitiveValue::U8(values.to_vec().into()),
            ));
        }
    });
    let segmentation = read(&bytes);
    let color = |at: usize| segmentation.segments[at].color;
    assert_eq!(color(1), Some([200, 100, 50]));
    assert_eq!(color(2), Some([10, 20, 30]));
    // The pixels stay numbers.
    let original = fixture("labelmap.dcm");
    for k in 0..4 {
        assert_eq!(
            segmentation
                .read_frame(&mut Cursor::new(&bytes), k)
                .unwrap(),
            read(&original)
                .read_frame(&mut Cursor::new(&original), k)
                .unwrap()
        );
    }
}

/// Frames of segment 1 at `heights`, whose file states the spacing and thickness given.
fn stack(heights: &[f64], spacing: Option<&str>, thickness: &str) -> Vec<u8> {
    changed("binary", |object| {
        let first = items(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE).remove(0);
        put_items(
            object,
            tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
            vec![first; heights.len()],
        );
        change_frames(object, |at, frame| {
            let mut position = InMemDicomObject::new_empty();
            let place = format!("0\\0\\{}", heights[at]);
            put(&mut position, tags::IMAGE_POSITION_PATIENT, VR::DS, &place);
            put_items(frame, tags::PLANE_POSITION_SEQUENCE, vec![position]);
        });
        let mut shared = items(object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE).remove(0);
        let mut measures = InMemDicomObject::new_empty();
        put(&mut measures, tags::PIXEL_SPACING, VR::DS, "0.8\\0.7");
        put(&mut measures, tags::SLICE_THICKNESS, VR::DS, thickness);
        if let Some(spacing) = spacing {
            put(&mut measures, tags::SPACING_BETWEEN_SLICES, VR::DS, spacing);
        }
        put_items(&mut shared, tags::PIXEL_MEASURES_SEQUENCE, vec![measures]);
        put_items(
            object,
            tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
            vec![shared],
        );
        let bytes = (ROWS * COLUMNS * heights.len()).div_ceil(8);
        put_pixels(object, vec![0xFF; bytes], heights.len());
    })
}

#[test]
fn slices_lie_where_their_positions_say() {
    let spaced = |step: f64| -> Vec<f64> {
        (0..60)
            .map(|i| (step * f64::from(i) * 100.0).round() / 100.0)
            .collect()
    };
    for (heights, spacing, thickness, slices, step) in [
        (spaced(2.5), Some("2.5"), "2.5", 60, 2.5),
        // Stated a little wrong: 60 slices on, that would be 6 mm.
        (spaced(2.4), Some("2.5"), "2.5", 60, 2.4),
        // Slices half as thick as they are apart: what lies between them isn't said to be in the segment.
        (spaced(2.4), None, "1.2", 119, 1.2),
        // Room between them that no slice fits in.
        (spaced(2.4), None, "1.5", 60, 2.4),
        // Rounded in the file.
        (spaced(10.0 / 3.0), None, "3", 60, 10.0 / 3.0),
        // Every second slice has no frame, which only the stated spacing tells.
        (spaced(5.0), Some("2.5"), "2.5", 119, 2.5),
        (vec![7.0], None, "3", 1, 3.0),
    ] {
        let bytes = stack(&heights, spacing, thickness);
        let volume = read(&bytes)
            .read_volume(&mut Cursor::new(&bytes), &[])
            .unwrap();
        assert_eq!(volume.dims.2, slices, "{spacing:?} {thickness}");
        let geometry = volume.geometry;
        assert!((geometry.step_mm - step).abs() < 1e-3, "{geometry:?}");
        let last = geometry.origin[2] + geometry.step_mm * f64::from(slices - 1);
        let wanted = heights.last().unwrap();
        assert!((last - wanted).abs() < 0.01, "{last} for {wanted}");
    }
}

/// A small file that names many frames once for all of its own doesn't grow with their product.
#[test]
fn images_named_once_for_very_many_frames_stay_few() {
    const FRAMES: usize = 20_000;
    let bytes = changed("xray", |o| {
        let mut frame = items(o, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE).remove(0);
        let mut derivation = items(&frame, tags::DERIVATION_IMAGE_SEQUENCE).remove(0);
        let mut source = items(&derivation, tags::SOURCE_IMAGE_SEQUENCE).remove(0);
        let numbers: Vec<_> = (1..=5000).map(|n: u32| n.to_string()).collect();
        put(
            &mut source,
            tags::REFERENCED_FRAME_NUMBER,
            VR::IS,
            &numbers.join("\\"),
        );
        put_items(&mut derivation, tags::SOURCE_IMAGE_SEQUENCE, vec![source]);
        let mut shared = items(o, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE).remove(0);
        put_items(
            &mut shared,
            tags::DERIVATION_IMAGE_SEQUENCE,
            vec![derivation],
        );
        put_items(o, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE, vec![shared]);
        frame.remove_element(tags::DERIVATION_IMAGE_SEQUENCE);
        put_items(
            o,
            tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
            vec![frame; FRAMES],
        );
        put_pixels(o, vec![0; (FRAMES * ROWS * COLUMNS).div_ceil(8)], FRAMES);
    });
    let segmentation = read(&bytes);
    assert_eq!(segmentation.frames.len(), FRAMES);
    let kept: usize = segmentation.frames.iter().map(|f| f.sources.len()).sum();
    assert!(kept <= 1 << 24, "{kept}");
    assert!(segmentation
        .frames
        .iter()
        .all(|f| f.sources.len() >= 2 && f.sources[..2] == [(0, 0), (0, 1)]));
}

/// 65,535 by 65,535 pixels in a few bytes: refused before anything is made for them.
#[test]
fn a_one_bit_frame_of_too_many_pixels_is_refused() {
    let deflated = transcode_dicom_bytes(fixture("binary.dcm"), "1.2.840.10008.1.2.8.1").unwrap();
    let mut object = read_dicom_bytes(deflated).unwrap();
    put_u16(&mut object, tags::ROWS, u16::MAX);
    put_u16(&mut object, tags::COLUMNS, u16::MAX);
    let bytes = write_dicom_bytes(&mut object).unwrap();
    let segmentation = read(&bytes);
    let error = segmentation
        .read_frame(&mut Cursor::new(&bytes), 0)
        .unwrap_err();
    assert!(error.to_string().contains("too many pixels"), "{error}");
}
