//! Synthetic DICOM fixtures for the volume, registration and Spatial Registration tests: slices
//! written from scratch (no PHI, no source file) whose pixels sample an analytic phantom at each
//! pixel's true patient position, so a test knows exactly what every voxel should hold.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use dcmnorm_core::header::Length;
use dcmnorm_core::value::DataSetSequence;
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, FileMetaTableBuilder, InMemDicomObject};

use super::io::write_dicom_file;
use super::volume_export::generate_uid;

pub(crate) type Vec3 = [f64; 3];

/// The geometry of one synthetic stack: slice `k` has `ImagePositionPatient = first_position +
/// offsets[k]` (any direction, so a gantry tilt is an offset with an in-plane component).
pub(crate) struct SyntheticStack {
    pub rows: u16,
    pub cols: u16,
    pub row_vector: Vec3,
    pub col_vector: Vec3,
    /// `PixelSpacing` order: [row spacing (along col_vector), column spacing (along row_vector)].
    pub pixel_spacing: [f64; 2],
    pub positions: Vec<Vec3>,
    pub modality: &'static str,
    pub frame_of_reference_uid: String,
    pub study_instance_uid: String,
    pub series_instance_uid: String,
}

fn ds(values: &[f64]) -> PrimitiveValue {
    PrimitiveValue::Strs(
        values
            .iter()
            .map(|value| format!("{value:.6}"))
            .collect::<Vec<_>>()
            .into(),
    )
}

fn text(value: &str) -> PrimitiveValue {
    PrimitiveValue::Strs(vec![value.to_owned()].into())
}

pub(crate) fn unique_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("dcmnorm-{prefix}-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Writes one file per slice into a fresh temp directory and returns the paths, in REVERSE
/// slice order (so `build_volume`'s spatial sort is exercised). `phantom(world)` gives the value
/// stored at each pixel (rounded to int16, RescaleSlope 1, RescaleIntercept 0).
pub(crate) fn write_synthetic_stack(
    stack: &SyntheticStack,
    phantom: impl Fn(Vec3) -> f64,
) -> Vec<PathBuf> {
    let dir = unique_dir("synthetic-stack");
    let mut paths = Vec::with_capacity(stack.positions.len());
    for (index, position) in stack.positions.iter().enumerate().rev() {
        let mut pixels = Vec::with_capacity(stack.rows as usize * stack.cols as usize);
        for row in 0..stack.rows as usize {
            for col in 0..stack.cols as usize {
                let world = [0, 1, 2].map(|axis| {
                    position[axis]
                        + stack.row_vector[axis] * col as f64 * stack.pixel_spacing[1]
                        + stack.col_vector[axis] * row as f64 * stack.pixel_spacing[0]
                });
                let value = phantom(world)
                    .round()
                    .clamp(i16::MIN as f64, i16::MAX as f64) as i16;
                pixels.push(value as u16);
            }
        }
        let sop_instance_uid = generate_uid();
        let sop_class = match stack.modality {
            "MR" => uids::MR_IMAGE_STORAGE,
            "PT" => uids::POSITRON_EMISSION_TOMOGRAPHY_IMAGE_STORAGE,
            _ => uids::CT_IMAGE_STORAGE,
        };
        let meta = FileMetaTableBuilder::new()
            .media_storage_sop_class_uid(sop_class)
            .media_storage_sop_instance_uid(sop_instance_uid.clone())
            .transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .build()
            .unwrap();
        let mut object = DefaultDicomObject::new_empty_with_meta(meta);
        object.put(DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            text(sop_class),
        ));
        object.put(DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            text(&sop_instance_uid),
        ));
        object.put(DataElement::new(
            tags::PATIENT_NAME,
            VR::PN,
            text("SYNTHETIC^PHANTOM"),
        ));
        object.put(DataElement::new(tags::PATIENT_ID, VR::LO, text("SYN-0001")));
        object.put(DataElement::new(
            tags::PATIENT_BIRTH_DATE,
            VR::DA,
            text("19700101"),
        ));
        object.put(DataElement::new(tags::PATIENT_SEX, VR::CS, text("O")));
        object.put(DataElement::new(
            tags::STUDY_INSTANCE_UID,
            VR::UI,
            text(&stack.study_instance_uid),
        ));
        object.put(DataElement::new(tags::STUDY_DATE, VR::DA, text("20260101")));
        object.put(DataElement::new(tags::STUDY_TIME, VR::TM, text("120000")));
        object.put(DataElement::new(
            tags::ACCESSION_NUMBER,
            VR::SH,
            text("SYNACC1"),
        ));
        object.put(DataElement::new(tags::STUDY_ID, VR::SH, text("1")));
        object.put(DataElement::new(
            tags::SERIES_INSTANCE_UID,
            VR::UI,
            text(&stack.series_instance_uid),
        ));
        object.put(DataElement::new(
            tags::FRAME_OF_REFERENCE_UID,
            VR::UI,
            text(&stack.frame_of_reference_uid),
        ));
        object.put(DataElement::new(
            tags::MODALITY,
            VR::CS,
            text(stack.modality),
        ));
        object.put(DataElement::new(
            tags::INSTANCE_NUMBER,
            VR::IS,
            text(&(index + 1).to_string()),
        ));
        object.put(DataElement::new(
            tags::IMAGE_POSITION_PATIENT,
            VR::DS,
            ds(position),
        ));
        let iop = [
            stack.row_vector[0],
            stack.row_vector[1],
            stack.row_vector[2],
            stack.col_vector[0],
            stack.col_vector[1],
            stack.col_vector[2],
        ];
        object.put(DataElement::new(
            tags::IMAGE_ORIENTATION_PATIENT,
            VR::DS,
            ds(&iop),
        ));
        object.put(DataElement::new(
            tags::PIXEL_SPACING,
            VR::DS,
            ds(&stack.pixel_spacing),
        ));
        object.put(DataElement::new(
            tags::ROWS,
            VR::US,
            PrimitiveValue::U16(vec![stack.rows].into()),
        ));
        object.put(DataElement::new(
            tags::COLUMNS,
            VR::US,
            PrimitiveValue::U16(vec![stack.cols].into()),
        ));
        object.put(DataElement::new(
            tags::SAMPLES_PER_PIXEL,
            VR::US,
            PrimitiveValue::U16(vec![1u16].into()),
        ));
        object.put(DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            text("MONOCHROME2"),
        ));
        object.put(DataElement::new(
            tags::BITS_ALLOCATED,
            VR::US,
            PrimitiveValue::U16(vec![16u16].into()),
        ));
        object.put(DataElement::new(
            tags::BITS_STORED,
            VR::US,
            PrimitiveValue::U16(vec![16u16].into()),
        ));
        object.put(DataElement::new(
            tags::HIGH_BIT,
            VR::US,
            PrimitiveValue::U16(vec![15u16].into()),
        ));
        object.put(DataElement::new(
            tags::PIXEL_REPRESENTATION,
            VR::US,
            PrimitiveValue::U16(vec![1u16].into()),
        ));
        object.put(DataElement::new(tags::RESCALE_SLOPE, VR::DS, ds(&[1.0])));
        object.put(DataElement::new(
            tags::RESCALE_INTERCEPT,
            VR::DS,
            ds(&[0.0]),
        ));
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OW,
            PrimitiveValue::U16(pixels.into()),
        ));
        let path = dir.join(format!("slice-{index:04}.dcm"));
        write_dicom_file(&mut object, &path).unwrap();
        paths.push(path);
    }
    paths
}

pub(crate) fn remove_stack(paths: &[PathBuf]) {
    if let Some(dir) = paths.first().and_then(|path| path.parent()) {
        std::fs::remove_dir_all(dir).ok();
    }
}

fn sequence(tag: Tag, items: Vec<InMemDicomObject>) -> DataElement<InMemDicomObject> {
    DataElement::new(tag, VR::SQ, DataSetSequence::new(items, Length::UNDEFINED))
}

fn item(elements: Vec<DataElement<InMemDicomObject>>) -> InMemDicomObject {
    InMemDicomObject::from_element_iter(elements)
}

/// Writes `stack` as ONE Enhanced CT/MR/PET object (by `stack.modality`): orientation and pixel
/// measures in the Shared Functional Groups, each frame's position and its own rescale
/// (slope `1 + k / 8`, intercept `-50 k`, so a reader that ignores the per-frame Pixel Value
/// Transformation gets visibly wrong values) in the Per-frame Functional Groups. Frames are
/// stored in `frame_order` (indices into `stack.positions`), so sorting is exercised.
pub(crate) fn write_synthetic_enhanced(
    stack: &SyntheticStack,
    frame_order: &[usize],
    phantom: impl Fn(Vec3) -> f64,
) -> PathBuf {
    let dir = unique_dir("synthetic-enhanced");
    let frame_rescale = |k: usize| (1.0 + k as f64 / 8.0, -50.0 * k as f64);
    let mut pixels: Vec<u16> = Vec::new();
    let mut per_frame = Vec::new();
    for (stored, &k) in frame_order.iter().enumerate() {
        let position = stack.positions[k];
        let (slope, intercept) = frame_rescale(stored);
        for row in 0..stack.rows as usize {
            for col in 0..stack.cols as usize {
                let world = [0, 1, 2].map(|axis| {
                    position[axis]
                        + stack.row_vector[axis] * col as f64 * stack.pixel_spacing[1]
                        + stack.col_vector[axis] * row as f64 * stack.pixel_spacing[0]
                });
                let stored_value = ((phantom(world) - intercept) / slope)
                    .round()
                    .clamp(i16::MIN as f64, i16::MAX as f64)
                    as i16;
                pixels.push(stored_value as u16);
            }
        }
        per_frame.push(item(vec![
            sequence(
                tags::PLANE_POSITION_SEQUENCE,
                vec![item(vec![DataElement::new(
                    tags::IMAGE_POSITION_PATIENT,
                    VR::DS,
                    ds(&position),
                )])],
            ),
            sequence(
                tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE,
                vec![item(vec![
                    DataElement::new(tags::RESCALE_SLOPE, VR::DS, ds(&[slope])),
                    DataElement::new(tags::RESCALE_INTERCEPT, VR::DS, ds(&[intercept])),
                    DataElement::new(
                        tags::RESCALE_TYPE,
                        VR::LO,
                        text(if stack.modality == "CT" { "HU" } else { "US" }),
                    ),
                ])],
            ),
        ]));
    }
    let iop = [
        stack.row_vector[0],
        stack.row_vector[1],
        stack.row_vector[2],
        stack.col_vector[0],
        stack.col_vector[1],
        stack.col_vector[2],
    ];
    let shared = item(vec![
        sequence(
            tags::PLANE_ORIENTATION_SEQUENCE,
            vec![item(vec![DataElement::new(
                tags::IMAGE_ORIENTATION_PATIENT,
                VR::DS,
                ds(&iop),
            )])],
        ),
        sequence(
            tags::PIXEL_MEASURES_SEQUENCE,
            vec![item(vec![
                DataElement::new(tags::PIXEL_SPACING, VR::DS, ds(&stack.pixel_spacing)),
                DataElement::new(tags::SLICE_THICKNESS, VR::DS, ds(&[1.0])),
            ])],
        ),
    ]);
    let sop_class = match stack.modality {
        "MR" => uids::ENHANCED_MR_IMAGE_STORAGE,
        "PT" => uids::ENHANCED_PET_IMAGE_STORAGE,
        _ => uids::ENHANCED_CT_IMAGE_STORAGE,
    };
    let sop_instance_uid = generate_uid();
    let meta = FileMetaTableBuilder::new()
        .media_storage_sop_class_uid(sop_class)
        .media_storage_sop_instance_uid(sop_instance_uid.clone())
        .transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .build()
        .unwrap();
    let mut object = DefaultDicomObject::new_empty_with_meta(meta);
    object.put(DataElement::new(
        tags::SOP_CLASS_UID,
        VR::UI,
        text(sop_class),
    ));
    object.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        text(&sop_instance_uid),
    ));
    object.put(DataElement::new(
        tags::PATIENT_NAME,
        VR::PN,
        text("SYNTHETIC^PHANTOM"),
    ));
    object.put(DataElement::new(tags::PATIENT_ID, VR::LO, text("SYN-0001")));
    object.put(DataElement::new(
        tags::STUDY_INSTANCE_UID,
        VR::UI,
        text(&stack.study_instance_uid),
    ));
    object.put(DataElement::new(
        tags::SERIES_INSTANCE_UID,
        VR::UI,
        text(&stack.series_instance_uid),
    ));
    object.put(DataElement::new(
        tags::FRAME_OF_REFERENCE_UID,
        VR::UI,
        text(&stack.frame_of_reference_uid),
    ));
    object.put(DataElement::new(
        tags::MODALITY,
        VR::CS,
        text(stack.modality),
    ));
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        text(&frame_order.len().to_string()),
    ));
    object.put(DataElement::new(
        tags::ROWS,
        VR::US,
        PrimitiveValue::U16(vec![stack.rows].into()),
    ));
    object.put(DataElement::new(
        tags::COLUMNS,
        VR::US,
        PrimitiveValue::U16(vec![stack.cols].into()),
    ));
    object.put(DataElement::new(
        tags::SAMPLES_PER_PIXEL,
        VR::US,
        PrimitiveValue::U16(vec![1u16].into()),
    ));
    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        text("MONOCHROME2"),
    ));
    object.put(DataElement::new(
        tags::BITS_ALLOCATED,
        VR::US,
        PrimitiveValue::U16(vec![16u16].into()),
    ));
    object.put(DataElement::new(
        tags::BITS_STORED,
        VR::US,
        PrimitiveValue::U16(vec![16u16].into()),
    ));
    object.put(DataElement::new(
        tags::HIGH_BIT,
        VR::US,
        PrimitiveValue::U16(vec![15u16].into()),
    ));
    object.put(DataElement::new(
        tags::PIXEL_REPRESENTATION,
        VR::US,
        PrimitiveValue::U16(vec![1u16].into()),
    ));
    object.put(sequence(
        tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
        vec![shared],
    ));
    object.put(sequence(
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        per_frame,
    ));
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OW,
        PrimitiveValue::U16(pixels.into()),
    ));
    let path = dir.join("enhanced.dcm");
    write_dicom_file(&mut object, &path).unwrap();
    path
}

/// The Basic Offset Table [`encapsulated_part10`] writes: empty, the true offsets, or the true
/// offsets each shifted by a constant (a corrupt table a reader must notice).
#[derive(Clone, Copy, Debug)]
pub(crate) enum BotMode {
    Empty,
    Correct,
    Shifted(i64),
}

/// The Part 10 header [`encapsulated_part10`] and [`native_part10`] share: a Secondary Capture
/// object of `frames` `rows` x `cols` MONOCHROME2 frames in `transfer_syntax`, up to (not including) the
/// pixel data, which the callers append themselves.
fn pixel_header_part10(
    transfer_syntax: &str,
    rows: u16,
    cols: u16,
    bits_allocated: u16,
    frames: usize,
) -> Vec<u8> {
    let object = pixel_header_object(transfer_syntax, rows, cols, bits_allocated, frames);
    let mut bytes = Vec::new();
    object.write_all(&mut bytes).unwrap();
    bytes
}

fn pixel_header_object(
    transfer_syntax: &str,
    rows: u16,
    cols: u16,
    bits_allocated: u16,
    frames: usize,
) -> DefaultDicomObject {
    // A fixed UID: generated ones vary in length, which would move every later byte offset between two files built
    // here and make span comparisons across files (wrong_bot_falls_back_to_scan) fail now and then.
    let sop_instance_uid = "2.25.302838382637400871470386364498462419245".to_string();
    let meta = FileMetaTableBuilder::new()
        .media_storage_sop_class_uid(uids::SECONDARY_CAPTURE_IMAGE_STORAGE)
        .media_storage_sop_instance_uid(sop_instance_uid.clone())
        .transfer_syntax(transfer_syntax)
        .build()
        .unwrap();
    let mut object = DefaultDicomObject::new_empty_with_meta(meta);
    let us = |value: u16| PrimitiveValue::U16(vec![value].into());
    object.put(DataElement::new(
        tags::SOP_CLASS_UID,
        VR::UI,
        text(uids::SECONDARY_CAPTURE_IMAGE_STORAGE),
    ));
    object.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        text(&sop_instance_uid),
    ));
    object.put(DataElement::new(tags::MODALITY, VR::CS, text("OT")));
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        text(&frames.to_string()),
    ));
    object.put(DataElement::new(tags::SAMPLES_PER_PIXEL, VR::US, us(1)));
    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        text("MONOCHROME2"),
    ));
    object.put(DataElement::new(tags::ROWS, VR::US, us(rows)));
    object.put(DataElement::new(tags::COLUMNS, VR::US, us(cols)));
    object.put(DataElement::new(
        tags::BITS_ALLOCATED,
        VR::US,
        us(bits_allocated),
    ));
    object.put(DataElement::new(
        tags::BITS_STORED,
        VR::US,
        us(bits_allocated),
    ));
    object.put(DataElement::new(
        tags::HIGH_BIT,
        VR::US,
        us(bits_allocated - 1),
    ));
    object.put(DataElement::new(tags::PIXEL_REPRESENTATION, VR::US, us(0)));
    object
}

fn push_item(bytes: &mut Vec<u8>, group: u16, element: u16, value: &[u8]) {
    bytes.extend_from_slice(&group.to_le_bytes());
    bytes.extend_from_slice(&element.to_le_bytes());
    bytes.extend_from_slice(&(value.len() as u32).to_le_bytes());
    bytes.extend_from_slice(value);
}

/// A JPEG Baseline Part 10 object whose encapsulated Pixel Data holds `frames[i]`'s fragments
/// (each value padded to even length) in order, with the Basic Offset Table `bot` and, when
/// `eot`, an Extended Offset Table (+ lengths: each frame's summed fragment value lengths).
/// Nothing is decoded: the fragment bytes are whatever the test passes.
pub(crate) fn encapsulated_part10(frames: &[Vec<Vec<u8>>], bot: BotMode, eot: bool) -> Vec<u8> {
    encapsulated_part10_ts(uids::JPEG_BASELINE8_BIT, frames, bot, eot)
}

/// [`encapsulated_part10`] in `transfer_syntax`.
pub(crate) fn encapsulated_part10_ts(
    transfer_syntax: &str,
    frames: &[Vec<Vec<u8>>],
    bot: BotMode,
    eot: bool,
) -> Vec<u8> {
    let mut bytes = pixel_header_part10(transfer_syntax, 8, 8, 8, frames.len());

    let mut items = Vec::new();
    let mut offsets = Vec::new();
    let mut lengths = Vec::new();
    for fragments in frames {
        offsets.push(items.len() as u64);
        let mut frame_length = 0u64;
        for fragment in fragments {
            let mut value = fragment.clone();
            if value.len() % 2 == 1 {
                value.push(0);
            }
            frame_length += value.len() as u64;
            push_item(&mut items, 0xFFFE, 0xE000, &value);
        }
        lengths.push(frame_length);
    }

    if eot {
        for (element, values) in [(0x0001u16, &offsets), (0x0002u16, &lengths)] {
            bytes.extend_from_slice(&0x7FE0u16.to_le_bytes());
            bytes.extend_from_slice(&element.to_le_bytes());
            bytes.extend_from_slice(b"OV\0\0");
            bytes.extend_from_slice(&(values.len() as u32 * 8).to_le_bytes());
            for value in values.iter() {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
    }

    bytes.extend_from_slice(&[0xE0, 0x7F, 0x10, 0x00]);
    bytes.extend_from_slice(b"OB\0\0");
    bytes.extend_from_slice(&u32::MAX.to_le_bytes());
    let table: Vec<u8> = match bot {
        BotMode::Empty => Vec::new(),
        BotMode::Correct => offsets
            .iter()
            .flat_map(|&offset| (offset as u32).to_le_bytes())
            .collect(),
        BotMode::Shifted(shift) => offsets
            .iter()
            .flat_map(|&offset| ((offset as i64 + shift) as u32).to_le_bytes())
            .collect(),
    };
    push_item(&mut bytes, 0xFFFE, 0xE000, &table);
    bytes.extend_from_slice(&items);
    push_item(&mut bytes, 0xFFFE, 0xE0DD, &[]);
    bytes
}

/// An Explicit VR Little Endian Part 10 object with `frames` native frames of `rows` x `cols`
/// at `bits_allocated` (1 packs eight pixels per byte), all zero.
pub(crate) fn native_part10(rows: u16, cols: u16, bits_allocated: u16, frames: usize) -> Vec<u8> {
    native_part10_ts(
        uids::EXPLICIT_VR_LITTLE_ENDIAN,
        rows,
        cols,
        bits_allocated,
        frames,
    )
}

/// Explicit VR Big Endian: retired (its dictionary constant is deprecated), still readable.
pub(crate) const EXPLICIT_VR_BIG_ENDIAN: &str = "1.2.840.10008.1.2.2";

/// [`native_part10`] in `transfer_syntax`: Explicit or Implicit VR Little Endian, or Explicit
/// VR Big Endian.
pub(crate) fn native_part10_ts(
    transfer_syntax: &str,
    rows: u16,
    cols: u16,
    bits_allocated: u16,
    frames: usize,
) -> Vec<u8> {
    let mut bytes = pixel_header_part10(transfer_syntax, rows, cols, bits_allocated, frames);
    let bits = rows as usize * cols as usize * bits_allocated as usize * frames;
    let mut value = vec![0u8; bits.div_ceil(8)];
    if value.len() % 2 == 1 {
        value.push(0);
    }
    let length = value.len() as u32;
    let vr: &[u8; 2] = if bits_allocated > 8 { b"OW" } else { b"OB" };
    match transfer_syntax {
        uids::IMPLICIT_VR_LITTLE_ENDIAN => {
            bytes.extend_from_slice(&[0xE0, 0x7F, 0x10, 0x00]);
            bytes.extend_from_slice(&length.to_le_bytes());
        }
        EXPLICIT_VR_BIG_ENDIAN => {
            bytes.extend_from_slice(&[0x7F, 0xE0, 0x00, 0x10]);
            bytes.extend_from_slice(vr);
            bytes.extend_from_slice(&[0, 0]);
            bytes.extend_from_slice(&length.to_be_bytes());
        }
        _ => {
            bytes.extend_from_slice(&[0xE0, 0x7F, 0x10, 0x00]);
            bytes.extend_from_slice(vr);
            bytes.extend_from_slice(&[0, 0]);
            bytes.extend_from_slice(&length.to_le_bytes());
        }
    }
    bytes.extend_from_slice(&value);
    bytes
}

/// A Deflated Explicit VR Little Endian Part 10 object with one 8x8 8-bit frame.
pub(crate) fn deflated_part10() -> Vec<u8> {
    let mut object = pixel_header_object(uids::DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN, 8, 8, 8, 1);
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::U8(vec![0u8; 64].into()),
    ));
    let mut bytes = Vec::new();
    object.write_all(&mut bytes).unwrap();
    bytes
}
