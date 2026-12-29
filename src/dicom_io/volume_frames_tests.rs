//! `volume_frames` against today's whole-file path: the plan from compact headers equals
//! `build_volume_from_bytes`'s geometry and order, and the textures from stored layers
//! (`FrameDecoder`'s output, one frame at a time) equal `pack_volume_texture` /
//! `pack_frame_stack_texture` over the whole files, meta and payload byte for byte.

use std::io::Cursor;
use std::path::PathBuf;

use dcmnorm_dictionary::tags;

use super::frame_decoder::{FrameDecoder, FrameSampleFormat};
use super::frame_index::{index_frames, FrameIndex, IndexFramesOptions};
use super::io::read_dicom_bytes;
use super::render::decode_frame_grayscale_values;
use super::test_support::{
    remove_stack, write_synthetic_enhanced, write_synthetic_stack, SyntheticStack, Vec3,
};
use super::texture_export::{
    pack_frame_stack_texture, pack_volume_texture, ContentKind, DecodedFrame, PackedTexture,
    TextureCompression,
};
use super::volume::{build_volume, build_volume_from_bytes, extract_file_header};
use super::volume_frames::{
    finish_volume, finished_volume_size, pack_stored_layers, plan_volume_from_geometry,
    plan_volume_from_headers_bytes, plan_volume_of_frames_from_headers_bytes, SliceStackGeometry,
    StoredLayers, VolumeFramePlan,
};

/// The message `PERMANENT_VOLUME_ERROR_RE` (decode-worker.js) maps to VOLUME_UNSUPPORTED.
const PERMANENT_VOLUME_ERROR_PREFIXES: [&str; 6] = [
    "no files given to build a volume",
    "not enough slices to build a volume",
    "missing or unparseable ",
    "inconsistent slice geometry",
    "slices in this series do not all share the same Rows/Columns",
    "unsupported PhotometricInterpretation for volume building",
];

fn phantom(p: Vec3) -> f64 {
    1000.0 * (-((p[0] - 5.0).powi(2) + (p[1] + 8.0).powi(2)) / 32.0).exp() + 0.5 * p[2] - 40.0
}

/// An axial stack tilted `tilt_deg` about L-R (a gantry tilt when > 0), `count` slices 2 mm
/// apart along the table.
fn stack(rows: u16, cols: u16, count: usize, tilt_deg: f64) -> SyntheticStack {
    let t = tilt_deg.to_radians();
    SyntheticStack {
        rows,
        cols,
        row_vector: [1.0, 0.0, 0.0],
        col_vector: [0.0, t.cos(), -t.sin()],
        pixel_spacing: [1.0, 1.0],
        positions: (0..count)
            .map(|k| [-16.0, -20.0, -10.0 + 2.0 * k as f64])
            .collect(),
        modality: "CT",
        frame_of_reference_uid: "2.25.2001".into(),
        study_instance_uid: "2.25.2002".into(),
        series_instance_uid: "2.25.2003".into(),
    }
}

fn read_all(paths: &[PathBuf]) -> Vec<Vec<u8>> {
    let bytes = paths.iter().map(|p| std::fs::read(p).unwrap()).collect();
    remove_stack(paths);
    bytes
}

/// A fixed shuffle (a stride permutation), so the plan's sort is exercised.
fn shuffled<T: Clone>(items: &[T]) -> Vec<T> {
    let n = items.len();
    (0..n).map(|i| items[(i * 7 + 3) % n].clone()).collect()
}

fn index_of(bytes: &[u8]) -> FrameIndex {
    index_frames(&mut Cursor::new(bytes), &IndexFramesOptions::default()).unwrap()
}

/// One frame's stored samples, as FrameDecoder gives them, and whether they're signed.
fn stored(bytes: &[u8], index: &FrameIndex, frame: usize) -> (Vec<u8>, bool) {
    let mut decoder = FrameDecoder::new(index.pixel.as_ref().unwrap()).unwrap();
    let (offset, length) = index.spans.as_ref().unwrap()[frame];
    let mut out = vec![0u8; decoder.frame_bytes()];
    decoder
        .decode_into(
            &bytes[offset as usize..(offset + length) as usize],
            &mut out,
        )
        .unwrap();
    let signed = match decoder.sample_format() {
        FrameSampleFormat::Int16 => true,
        FrameSampleFormat::Uint16 => false,
        FrameSampleFormat::Rgba8 => panic!("grey only"),
    };
    (out, signed)
}

/// The plan's slices as stored layers, in plan order, each frame decoded by itself.
fn layers_for(files: &[Vec<u8>], plan: &VolumeFramePlan) -> (Vec<u8>, StoredLayers) {
    let indexes: Vec<FrameIndex> = files.iter().map(|b| index_of(b)).collect();
    let mut samples = Vec::new();
    let mut layers = StoredLayers {
        width: plan.width,
        height: plan.height,
        depth: plan.depth,
        signed: false,
        slopes: Vec::new(),
        intercepts: Vec::new(),
        layer_signed: Vec::new(),
    };
    for &(file, frame) in &plan.slices {
        let index = &indexes[file];
        let (bytes, signed) = stored(&files[file], index, frame);
        samples.extend_from_slice(&bytes);
        let values = index.values.as_ref().unwrap();
        layers.slopes.push(values.slope[frame]);
        layers.intercepts.push(values.intercept[frame]);
        layers.layer_signed.push(signed);
    }
    layers.signed = layers.layer_signed[0];
    (samples, layers)
}

fn headers(files: &[Vec<u8>]) -> Vec<Vec<u8>> {
    files.iter().map(|b| index_of(b).header).collect()
}

fn plan_of(files: &[Vec<u8>]) -> VolumeFramePlan {
    let headers = headers(files);
    let refs: Vec<&[u8]> = headers.iter().map(Vec::as_slice).collect();
    plan_volume_from_headers_bytes(&refs).unwrap()
}

fn assert_same_texture(name: &str, actual: &PackedTexture, expected: &PackedTexture) {
    assert_eq!(
        actual.meta.to_json(),
        expected.meta.to_json(),
        "{name}: TextureMeta"
    );
    assert!(actual.payload == expected.payload, "{name}: payload bytes");
}

fn whole_volume_texture(files: &[Vec<u8>], target_max_dim: Option<u32>) -> PackedTexture {
    let refs: Vec<&[u8]> = files.iter().map(Vec::as_slice).collect();
    let volume = build_volume_from_bytes(&refs).unwrap();
    pack_volume_texture(&volume, target_max_dim, None, TextureCompression::None).unwrap()
}

fn assert_plan_matches(name: &str, files: &[Vec<u8>]) -> VolumeFramePlan {
    let plan = plan_of(files);
    let refs: Vec<&[u8]> = files.iter().map(Vec::as_slice).collect();
    let volume = build_volume_from_bytes(&refs).unwrap();
    assert_eq!(
        (plan.width, plan.height, plan.depth),
        (volume.cols, volume.rows, volume.num_slices),
        "{name}: dims"
    );
    assert_eq!(plan.origin, volume.origin, "{name}: origin");
    assert_eq!(plan.row_dir, volume.row_vector, "{name}: row dir");
    assert_eq!(plan.col_dir, volume.col_vector, "{name}: col dir");
    assert_eq!(plan.normal_dir, volume.slice_normal, "{name}: normal");
    assert_eq!(plan.row_spacing_mm, volume.row_spacing_mm, "{name}");
    assert_eq!(plan.col_spacing_mm, volume.col_spacing_mm, "{name}");
    assert_eq!(
        plan.slice_spacing_mm,
        volume.nominal_slice_spacing_mm(),
        "{name}: slice spacing"
    );
    assert!(!plan.needs_deshear && !volume.desheared, "{name}");
    // Slice order: each planned slice is the volume's plane at that index.
    let (samples, layers) = layers_for(files, &plan);
    let plane = (plan.width * plan.height) as usize;
    for (k, &(file, frame)) in plan.slices.iter().enumerate() {
        let object = read_dicom_bytes(&files[file]).unwrap();
        let expected: Vec<f32> = decode_frame_grayscale_values(&object, frame)
            .unwrap()
            .1
            .into_iter()
            .map(|v| v as f32)
            .collect();
        assert_eq!(
            &volume.samples[k * plane..(k + 1) * plane],
            expected.as_slice(),
            "{name}: slice {k} is file {file} frame {frame}"
        );
    }
    let packed = finish_volume(&samples, &plan, &layers, None, None).unwrap();
    assert_same_texture(name, &packed, &whole_volume_texture(files, None));
    plan
}

#[test]
fn plan_matches_build_volume() {
    let files = shuffled(&read_all(&write_synthetic_stack(
        &stack(24, 20, 40, 0.0),
        phantom,
    )));
    let plan = assert_plan_matches("40-file stack", &files);
    assert_eq!(plan.slices.len(), 40);
    assert!(plan.slices.iter().all(|&(_, frame)| frame == 0));

    let enhanced_stack = stack(16, 12, 9, 0.0);
    let order = [4, 0, 8, 2, 6, 1, 7, 3, 5];
    let path = write_synthetic_enhanced(&enhanced_stack, &order, phantom);
    let files = vec![std::fs::read(&path).unwrap()];
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
    let plan = assert_plan_matches("enhanced", &files);
    // Frame k of the file holds stack.positions[order[k]]: the plan sorts them back.
    let frames: Vec<usize> = plan.slices.iter().map(|&(_, frame)| frame).collect();
    let mut expected: Vec<usize> = (0..9).collect();
    expected.sort_by_key(|&k| order[k]);
    assert_eq!(frames, expected);
}

/// `write_synthetic_stack`'s files with an Instance Number: `first` for the lowest slice, one more
/// for each slice above it.
fn numbered(stack: &SyntheticStack, first: usize, value: f64) -> Vec<PathBuf> {
    // Written from the last position to the first.
    let paths = write_synthetic_stack(stack, |p| value + p[2]);
    let count = paths.len();
    for (index, path) in paths.iter().enumerate() {
        let mut object = crate::dicom_io::read_dicom_file(path).unwrap();
        object.put(dcmnorm_core::DataElement::new(
            dcmnorm_dictionary::tags::INSTANCE_NUMBER,
            dcmnorm_core::VR::IS,
            dcmnorm_core::PrimitiveValue::from((first + count - 1 - index).to_string()),
        ));
        object.write_to_file(path).unwrap();
    }
    paths
}

/// A scan that takes its slices three times: whatever the order of the files, the volume is of the
/// first time (the lowest Instance Numbers) and not of a mixture.
#[test]
fn a_volume_has_one_image_at_each_position() {
    let stack = stack(8, 6, 8, 0.0);
    let times: Vec<Vec<PathBuf>> = (0..3)
        .map(|time| numbered(&stack, 1 + 8 * time, 1000.0 * (time as f64 + 1.0)))
        .collect();
    let paths: Vec<PathBuf> = shuffled(&times.concat());
    let whole = build_volume(&paths).unwrap();
    let first = build_volume(&times[0]).unwrap();
    assert_eq!(whole.num_slices, 8);
    assert_eq!(whole.slice_zs, first.slice_zs);
    assert!(whole.samples == first.samples, "from files");
    assert!(whole.samples.iter().all(|&v| (900.0..1100.0).contains(&v)));
    drop(times);
    let files = read_all(&paths);
    let plan = assert_plan_matches("three times", &files);
    assert_eq!(plan.slices.len(), 8);
    let refs: Vec<&[u8]> = files.iter().map(Vec::as_slice).collect();
    let from_bytes = build_volume_from_bytes(&refs).unwrap();
    assert!(from_bytes.samples == whole.samples, "from bytes");
}

#[test]
fn pack_stored_layers_matches_quantize() {
    let path = write_synthetic_enhanced(
        &stack(16, 12, 9, 0.0),
        &[0, 1, 2, 3, 4, 5, 6, 7, 8],
        phantom,
    );
    let bytes = std::fs::read(&path).unwrap();
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
    let index = index_of(&bytes);
    let object = read_dicom_bytes(&bytes).unwrap();
    let values = index.values.as_ref().unwrap();
    let mut samples = Vec::new();
    let mut frames = Vec::new();
    let mut signed = false;
    for frame in 0..9 {
        let (out, s) = stored(&bytes, &index, frame);
        signed = s;
        samples.extend_from_slice(&out);
        let (metadata, decoded) = decode_frame_grayscale_values(&object, frame).unwrap();
        frames.push(DecodedFrame {
            values: decoded.into_iter().map(|v| v as f32).collect(),
            width: metadata.cols as u32,
            height: metadata.rows as u32,
        });
    }
    // Already mixed: slope 1 + k/8, intercept -50k.
    assert!(values.slope.windows(2).all(|p| p[0] != p[1]));
    let layers = StoredLayers {
        width: 12,
        height: 16,
        depth: 9,
        signed,
        slopes: values.slope.clone(),
        intercepts: values.intercept.clone(),
        layer_signed: Vec::new(),
    };
    for window in [None, Some((40.0, 400.0))] {
        let packed =
            pack_stored_layers(&samples, &layers, ContentKind::FrameStack, window).unwrap();
        let expected =
            pack_frame_stack_texture(&frames, window, TextureCompression::None, false).unwrap();
        assert_same_texture("framestack", &packed, &expected);
    }

    // Mixed u16 and i16 layers: per-layer signedness.
    let unsigned_layer: Vec<u8> = [7u16, 65000, 3, 9]
        .iter()
        .flat_map(|v| v.to_le_bytes())
        .collect();
    let signed_layer: Vec<u8> = [-5i16, 12, 0, -300]
        .iter()
        .flat_map(|v| v.to_le_bytes())
        .collect();
    let mixed = [unsigned_layer, signed_layer].concat();
    let layers = StoredLayers {
        width: 2,
        height: 2,
        depth: 2,
        signed: false,
        slopes: vec![1.0, 1.0],
        intercepts: vec![0.0, 0.0],
        layer_signed: vec![false, true],
    };
    let packed = pack_stored_layers(&mixed, &layers, ContentKind::FrameStack, None).unwrap();
    let as_frames = vec![
        DecodedFrame {
            values: vec![7.0, 65000.0, 3.0, 9.0],
            width: 2,
            height: 2,
        },
        DecodedFrame {
            values: vec![-5.0, 12.0, 0.0, -300.0],
            width: 2,
            height: 2,
        },
    ];
    let expected =
        pack_frame_stack_texture(&as_frames, None, TextureCompression::None, false).unwrap();
    assert_same_texture("mixed u16/i16", &packed, &expected);
    assert!(packed.meta.lossless);
}

/// Positions so far apart in the slice plane that the grid's size doesn't fit a `usize`.
#[test]
fn slices_that_drift_out_of_any_grid_are_refused() {
    let mut plan = VolumeFramePlan {
        slices: vec![(0, 0), (1, 0)],
        width: 4,
        height: 4,
        depth: 2,
        row_spacing_mm: 1.0,
        col_spacing_mm: 1.0,
        slice_spacing_mm: 1.0,
        origin: [0.0; 3],
        row_dir: [1.0, 0.0, 0.0],
        col_dir: [0.0, 1.0, 0.0],
        normal_dir: [0.0, 0.0, 1.0],
        needs_deshear: true,
        irregular_spacing: false,
        positions: vec![[0.0; 3], [0.0, 0.0, 1.0]],
    };
    for drift in [1e5, 1e10, 1e19, 1e300] {
        for axis in [0, 1] {
            plan.positions[1] = [0.0, 0.0, 1.0];
            plan.positions[1][axis] = drift;
            let refused = finished_volume_size(&plan, None).unwrap_err().to_string();
            assert!(
                refused.contains("too far for one tilted"),
                "{drift}: {refused}"
            );
        }
    }
}

#[test]
fn finish_volume_matches_deshear_and_downsample() {
    let tilted = shuffled(&read_all(&write_synthetic_stack(
        &stack(24, 20, 30, 20.0),
        phantom,
    )));
    let plan = plan_of(&tilted);
    assert!(plan.needs_deshear, "a 20 degree tilt needs a deshear");
    let (samples, layers) = layers_for(&tilted, &plan);
    for target in [None, Some(16)] {
        let packed = finish_volume(&samples, &plan, &layers, target, None).unwrap();
        assert_same_texture(
            &format!("tilted, target {target:?}"),
            &packed,
            &whole_volume_texture(&tilted, target),
        );
    }
    // The desheared grid covers every slice's footprint: more rows than one slice.
    let packed = finish_volume(&samples, &plan, &layers, None, None).unwrap();
    assert!(packed.meta.height > 24, "{}", packed.meta.height);

    let path = write_synthetic_enhanced(
        &stack(24, 20, 12, 0.0),
        &[5, 0, 11, 3, 8, 1, 10, 2, 7, 4, 9, 6],
        phantom,
    );
    let enhanced = vec![std::fs::read(&path).unwrap()];
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
    let plan = plan_of(&enhanced);
    let (samples, layers) = layers_for(&enhanced, &plan);
    let packed = finish_volume(&samples, &plan, &layers, Some(16), Some((10.0, 300.0))).unwrap();
    let refs: Vec<&[u8]> = enhanced.iter().map(Vec::as_slice).collect();
    let volume = build_volume_from_bytes(&refs).unwrap();
    let expected = pack_volume_texture(
        &volume,
        Some(16),
        Some((10.0, 300.0)),
        TextureCompression::None,
    )
    .unwrap();
    assert_same_texture("enhanced, target 16", &packed, &expected);
    assert!(packed.meta.downsampled);
}

#[test]
fn the_finished_size_is_known_before_any_frame_is_decoded() {
    for tilt in [0.0, 20.0] {
        let files = read_all(&write_synthetic_stack(&stack(24, 20, 30, tilt), phantom));
        let plan = plan_of(&files);
        let (samples, layers) = layers_for(&files, &plan);
        for target in [None, Some(16), Some(29), Some(4096)] {
            let meta = finish_volume(&samples, &plan, &layers, target, None)
                .unwrap()
                .meta;
            assert_eq!(
                finished_volume_size(&plan, target).unwrap(),
                (meta.width, meta.height, meta.depth),
                "tilt {tilt}, target {target:?}"
            );
        }
        let mut none = plan.clone();
        none.positions.clear();
        assert!(finished_volume_size(&none, None).is_err());
    }
}

#[test]
fn finish_volume_names_a_slice_count_mismatch() {
    let files = read_all(&write_synthetic_stack(&stack(8, 6, 5, 0.0), phantom));
    let plan = plan_of(&files);
    let (samples, mut layers) = layers_for(&files, &plan);
    // One slice short: the layers hold four of the plan's five.
    let plane = (layers.width * layers.height) as usize;
    layers.depth -= 1;
    layers.slopes.pop();
    layers.intercepts.pop();
    if !layers.layer_signed.is_empty() {
        layers.layer_signed.pop();
    }
    let short = &samples[..samples.len() - plane * 2];
    let message = finish_volume(short, &plan, &layers, None, None)
        .unwrap_err()
        .to_string();
    assert!(
        message.contains("4 slices") && message.contains("5 expected"),
        "{message}"
    );
    // A pipeline inconsistency, not a property of the series: not worded as a permanent volume refusal (the viewer's
    // decode worker codes "inconsistent slice geometry..." VOLUME_UNSUPPORTED and stops offering MPR for the series).
    assert!(
        !message.starts_with("inconsistent slice geometry"),
        "{message}"
    );
}

/// Slices whose geometry and values a caller already holds, in file order, make the volume that
/// `build_volume_from_bytes` makes of the files: sorted, and desheared when tilted.
#[test]
fn a_volume_from_held_slices_is_the_files_volume() {
    for tilt in [0.0, 15.0] {
        let mut files = read_all(&write_synthetic_stack(&stack(24, 20, 5, tilt), phantom));
        files.swap(0, 3);
        let whole: Vec<&[u8]> = files.iter().map(Vec::as_slice).collect();
        let expected = build_volume_from_bytes(&whole).unwrap();
        let from_headers = plan_volume_from_headers_bytes(&whole).unwrap();

        let mut positions = vec![[0.0; 3]; files.len()];
        for (&(file, _), &position) in from_headers.slices.iter().zip(&from_headers.positions) {
            positions[file] = position;
        }
        let plan = plan_volume_from_geometry(&SliceStackGeometry {
            rows: from_headers.height as u16,
            cols: from_headers.width as u16,
            // Any length: the directions are normalized.
            row_vector: from_headers.row_dir.map(|v| v * 2.0),
            col_vector: from_headers.col_dir,
            positions,
            row_spacing_mm: from_headers.row_spacing_mm,
            col_spacing_mm: from_headers.col_spacing_mm,
        })
        .unwrap();
        let order = |plan: &VolumeFramePlan| plan.slices.iter().map(|s| s.0).collect::<Vec<_>>();
        let held: Vec<usize> = plan.slices.iter().map(|s| s.1).collect();
        assert_eq!(held, order(&from_headers));
        assert_eq!(plan.needs_deshear, tilt > 0.0);

        let built = plan.built_geometry().unwrap();
        assert!(built.samples.is_empty());
        assert_eq!((built.rows, built.cols), (expected.rows, expected.cols));
        assert_eq!(built.origin, expected.origin);
        assert_eq!(built.desheared, expected.desheared);

        let mut samples = Vec::new();
        for &slice in &held {
            let object = read_dicom_bytes(&files[slice]).unwrap();
            let (_, frame) = decode_frame_grayscale_values(&object, 0).unwrap();
            samples.extend(frame.iter().map(|&v| v as f32));
        }
        let volume = plan.build_volume(samples, Some("CT".to_owned())).unwrap();
        assert_eq!(volume.samples, expected.samples);
        assert_eq!(volume.slice_zs, expected.slice_zs);
        assert_eq!(volume.origin, expected.origin);
        assert_eq!((volume.rows, volume.cols), (expected.rows, expected.cols));
        assert_eq!(volume.desheared, expected.desheared);
        assert_eq!(volume.modality.as_deref(), Some("CT"));
        assert!(plan.build_volume(vec![0.0; 3], None).is_err());
    }
}

#[test]
fn plan_errors_keep_their_messages() {
    let a = read_all(&write_synthetic_stack(&stack(24, 20, 3, 0.0), phantom));
    let b = read_all(&write_synthetic_stack(&stack(20, 20, 3, 0.0), phantom));
    let files = vec![a[0].clone(), a[1].clone(), b[0].clone()];
    let headers = headers(&files);
    let refs: Vec<&[u8]> = headers.iter().map(Vec::as_slice).collect();
    let whole: Vec<&[u8]> = files.iter().map(Vec::as_slice).collect();
    let message = plan_volume_from_headers_bytes(&refs)
        .unwrap_err()
        .to_string();
    assert_eq!(
        message,
        build_volume_from_bytes(&whole).unwrap_err().to_string()
    );
    assert!(
        PERMANENT_VOLUME_ERROR_PREFIXES
            .iter()
            .any(|prefix| message.starts_with(prefix)),
        "{message}"
    );
    assert!(message.starts_with("slices in this series do not all share the same Rows/Columns"));

    // One slice, and no slices.
    let one = plan_volume_from_headers_bytes(&refs[..1])
        .unwrap_err()
        .to_string();
    assert!(
        one.starts_with("not enough slices to build a volume"),
        "{one}"
    );
    let none = plan_volume_from_headers_bytes(&[]).unwrap_err().to_string();
    assert!(
        none.starts_with("no files given to build a volume"),
        "{none}"
    );
}

/// A time point of an object that holds several: its frames alone are the slices.
#[test]
fn a_plan_of_some_frames_is_of_those_alone() {
    let files = read_all(&write_synthetic_stack(&stack(24, 20, 6, 0.0), phantom));
    let headers = headers(&files);
    let refs: Vec<&[u8]> = headers.iter().map(Vec::as_slice).collect();
    let all = plan_volume_from_headers_bytes(&refs).unwrap();
    let some = [
        None,
        Some(vec![0]),
        None,
        Some(vec![]),
        Some(vec![]),
        Some(vec![]),
    ];
    let part = plan_volume_of_frames_from_headers_bytes(&refs, &some).unwrap();
    assert_eq!((all.depth, part.depth), (6, 3));
    let kept: Vec<usize> = all
        .slices
        .iter()
        .map(|&(file, _)| file)
        .filter(|&file| file < 3)
        .collect();
    let files_of: Vec<usize> = part.slices.iter().map(|&(file, _)| file).collect();
    assert_eq!(files_of, kept);
    let past = plan_volume_of_frames_from_headers_bytes(&refs, &[Some(vec![0, 1])])
        .unwrap_err()
        .to_string();
    assert!(past.contains("no frame 1"), "{past}");
}

/// A DS can spell NaN or infinity, and a spacing can be 0: refused by every way to a volume,
/// from classic slices and from an Enhanced object's functional groups.
#[test]
fn geometry_that_is_no_number_or_no_spacing_is_refused() {
    let with = |change: fn(&mut SyntheticStack)| {
        let mut damaged = stack(24, 20, 4, 0.0);
        change(&mut damaged);
        damaged
    };
    for (attribute, damaged) in [
        (
            "ImagePositionPatient",
            with(|s| s.positions[1][2] = f64::NAN),
        ),
        (
            "ImagePositionPatient",
            with(|s| s.positions[3][0] = f64::INFINITY),
        ),
        (
            "ImageOrientationPatient",
            with(|s| s.row_vector = [f64::NAN, 0.0, 0.0]),
        ),
        ("PixelSpacing", with(|s| s.pixel_spacing = [f64::NAN, 1.0])),
        (
            "PixelSpacing",
            with(|s| s.pixel_spacing = [1.0, f64::INFINITY]),
        ),
        ("PixelSpacing", with(|s| s.pixel_spacing = [0.0, 1.0])),
        ("PixelSpacing", with(|s| s.pixel_spacing = [1.0, -1.0])),
    ] {
        let expected = format!("missing or unparseable {attribute} ");
        let paths = write_synthetic_stack(&damaged, phantom);
        let from_files = build_volume(&paths).unwrap_err().to_string();
        assert!(from_files.starts_with(&expected), "files: {from_files}");
        for files in [
            read_all(&paths),
            read_all(&[write_synthetic_enhanced(&damaged, &[0, 1, 2, 3], phantom)]),
        ] {
            let refs: Vec<&[u8]> = files.iter().map(Vec::as_slice).collect();
            let built = build_volume_from_bytes(&refs).unwrap_err().to_string();
            assert!(built.starts_with(&expected), "bytes: {built}");
            let planned = plan_volume_from_headers_bytes(&refs)
                .unwrap_err()
                .to_string();
            assert_eq!(planned, built);
        }
    }
}

/// Slice 0 of `stack` as the header of a classic four-frame object, its attributes changed.
fn classic_multi_frame(changes: &[(dcmnorm_core::Tag, &str)]) -> Result<Vec<Vec3>, String> {
    use dcmnorm_core::{DataElement, VR};
    let paths = write_synthetic_stack(&stack(4, 4, 2, 0.0), phantom);
    let mut object = read_dicom_bytes(std::fs::read(&paths[0]).unwrap()).unwrap();
    remove_stack(&paths);
    object.put(DataElement::new(tags::NUMBER_OF_FRAMES, VR::IS, "4"));
    for &(tag, value) in changes {
        object.put(DataElement::new(tag, VR::DS, value));
    }
    extract_file_header(&object, 0)
        .map(|header| header.frames.iter().map(|frame| frame.position).collect())
        .map_err(|error| error.to_string())
}

#[test]
fn frame_offsets_that_cannot_be_used_are_refused() {
    let offsets = tags::GRID_FRAME_OFFSET_VECTOR;
    let between = tags::SPACING_BETWEEN_SLICES;
    let heights = |changes: &[_]| -> Result<Vec<f64>, String> {
        let positions = classic_multi_frame(changes)?;
        Ok(positions.iter().map(|p| p[2] - positions[0][2]).collect())
    };
    assert_eq!(
        heights(&[(offsets, "0\\5\\11\\25"), (between, "3")]),
        Ok(vec![0.0, 5.0, 11.0, 25.0])
    );
    for absent in [&[(between, "3")][..], &[(offsets, ""), (between, "3")]] {
        assert_eq!(heights(absent), Ok(vec![0.0, 3.0, 6.0, 9.0]));
    }
    assert_eq!(heights(&[]), Ok(vec![0.0; 4]));
    let refused = |attribute: &str| {
        Err(format!(
            "missing or unparseable {attribute} - MPR requires full slice geometry"
        ))
    };
    for damaged in [
        "0\\5\\NaN\\25",
        "0\\5\\inf\\25",
        "0\\5\\x\\25",
        "0\\5\\\\25",
        "x",
        "0\\5\\11",
        "0\\5\\11\\25\\30",
    ] {
        for changes in [
            &[(offsets, damaged)][..],
            &[(offsets, damaged), (between, "3")],
        ] {
            assert_eq!(
                heights(changes),
                refused("GridFrameOffsetVector"),
                "{damaged}"
            );
        }
    }
    for damaged in ["NaN", "x"] {
        assert_eq!(
            heights(&[(between, damaged)]),
            refused("SpacingBetweenSlices"),
            "{damaged}"
        );
    }
}

/// `x\1\2\3` is not 1, 2, 3: a value that can't be read must not shift the others into its place.
#[test]
fn a_value_that_cannot_be_read_is_not_skipped() {
    let mut whole = stack(8, 8, 4, 15.0);
    whole.pixel_spacing = [1.25, 1.5];
    let text = |values: &[f64]| {
        let values: Vec<String> = values.iter().map(|v| format!("{v:.6}")).collect();
        values.join("\\")
    };
    let orientation = [whole.row_vector, whole.col_vector].concat();
    for (attribute, value) in [
        ("ImagePositionPatient", text(&whole.positions[1])),
        ("ImageOrientationPatient", text(&orientation)),
        ("PixelSpacing", text(&whole.pixel_spacing)),
    ] {
        let expected = format!("missing or unparseable {attribute} ");
        // As long as it was, so that the files stay well-formed; only one slice or frame.
        for damaged in [
            format!("x\\{}", &value[..value.len() - 2]),
            format!("\\{}", &value[..value.len() - 1]),
        ] {
            let paths = write_synthetic_stack(&whole, phantom);
            let enhanced = write_synthetic_enhanced(&whole, &[0, 1, 2, 3], phantom);
            let mut damage = |path: &PathBuf| {
                let mut bytes = std::fs::read(path).unwrap();
                let at = bytes
                    .windows(value.len())
                    .position(|window| window == value.as_bytes())?;
                bytes[at..at + value.len()].copy_from_slice(damaged.as_bytes());
                std::fs::write(path, bytes).unwrap();
                Some(())
            };
            paths.iter().find_map(&mut damage).unwrap();
            damage(&enhanced).unwrap();
            for files in [paths, vec![enhanced]] {
                let from_files = build_volume(&files).err().map(|error| error.to_string());
                let bytes = read_all(&files);
                let refs: Vec<&[u8]> = bytes.iter().map(Vec::as_slice).collect();
                let planned = plan_volume_from_headers_bytes(&refs)
                    .err()
                    .map(|error| error.to_string());
                for error in [from_files, planned] {
                    assert!(
                        error.as_ref().is_some_and(|e| e.starts_with(&expected)),
                        "{damaged}: {error:?}"
                    );
                }
            }
        }
    }
}

/// A backslash too many at the end is no value: nothing is shifted and nothing is missing.
#[test]
fn empty_values_after_the_last_are_dropped() {
    let position = tags::IMAGE_POSITION_PATIENT;
    let orientation = tags::IMAGE_ORIENTATION_PATIENT;
    let spacing = tags::PIXEL_SPACING;
    let offsets = tags::GRID_FRAME_OFFSET_VECTOR;
    let between = tags::SPACING_BETWEEN_SLICES;
    let whole = classic_multi_frame(&[(position, "1\\2\\3"), (between, "3")]);
    let expected: Vec<Vec3> = (0..4)
        .map(|k| [1.0, 2.0, 3.0 + 3.0 * f64::from(k)])
        .collect();
    assert_eq!(whole, Ok(expected));
    for same in [
        &[(position, "1\\2\\3\\"), (between, "3")][..],
        &[(position, "1\\2\\3\\ \\"), (between, "3\\")],
        &[(position, "1\\2\\3"), (offsets, "0\\3\\6\\9\\")],
        &[(position, "1\\2\\3"), (offsets, "\\\\\\"), (between, "3")],
        &[(position, "1\\2\\3"), (spacing, "1\\1\\"), (between, "3")],
        &[
            (position, "1\\2\\3"),
            (orientation, "1\\0\\0\\0\\1\\0\\"),
            (between, "3"),
        ],
    ] {
        assert_eq!(classic_multi_frame(same), whole, "{same:?}");
    }
    for (attribute, damaged) in [
        ("ImagePositionPatient", (position, "\\1\\2\\3")),
        ("ImagePositionPatient", (position, "1\\\\2\\3")),
        ("ImagePositionPatient", (position, "1\\2\\")),
        ("ImagePositionPatient", (position, "\\\\")),
        ("PixelSpacing", (spacing, "\\1\\1")),
        ("PixelSpacing", (spacing, "1\\")),
        ("GridFrameOffsetVector", (offsets, "0\\3\\6\\")),
        ("GridFrameOffsetVector", (offsets, "\\3\\6\\9")),
    ] {
        let error = classic_multi_frame(&[damaged, (between, "3")]).unwrap_err();
        let expected = format!("missing or unparseable {attribute} ");
        assert!(error.starts_with(&expected), "{damaged:?}: {error}");
    }
}
