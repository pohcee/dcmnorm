//! Parametric maps to and from the files of other programs.

use std::io::Cursor;
use std::path::PathBuf;

use dcmnorm_core::VR;
use dcmnorm_dictionary::tags;
use serde_json::{json, Value as Json};

use super::derived_object::put_us;
use super::parametric_map_volume::*;
use super::parametric_map_write_tests::{env, headers, read, slices, write};
use super::spatial_registration::{put_str, Item};
use super::volume_export::{write_nifti_samples, write_nrrd_samples, VolumeSamples};
use super::write_dicom_bytes;

/// Values of the slice `z` of [`headers`]' images of 3 x 2 pixels, with a missing one.
fn values(z: usize) -> Vec<f64> {
    let mut values: Vec<f64> = (0..6).map(|i| (z * 10 + i) as f64 * 0.25 - 2.0).collect();
    values[z] = f64::NAN;
    values
}

fn as_file(name: &str, save: impl FnOnce(&PathBuf)) -> Result<ValueVolume, String> {
    let path = std::env::temp_dir().join(format!("dcmnorm-values-{}-{name}", std::process::id()));
    save(&path);
    let volume = read_value_volume(&path);
    std::fs::remove_file(&path).unwrap();
    volume.map_err(|e| e.to_string())
}

fn build(volume: &ValueVolume, sources: &[Item], changes: Json) -> Result<Vec<u8>, String> {
    let mut spec = json!({ "sopInstanceUid": "1.9.1", "seriesInstanceUid": "1.9.2" });
    for (key, value) in changes.as_object().unwrap() {
        spec[key] = value.clone();
    }
    let object = build_parametric_map_from_volume(volume, sources, &spec, &env());
    Ok(write_dicom_bytes(&mut object.map_err(|e| e.to_string())?).unwrap())
}

fn same(a: &[f32], b: &[f32]) -> bool {
    let equal = |(a, b): (&f32, &f32)| a == b || (a.is_nan() && b.is_nan());
    a.len() == b.len() && a.iter().zip(b).all(equal)
}

fn adc() -> Json {
    json!({ "seriesDescription": "Mine", "maps": [{
        "quantity": { "codeValue": "113041", "codingSchemeDesignator": "DCM", "codeMeaning": "Apparent Diffusion Coefficient" },
        "unit": { "codeValue": "um2/s", "codingSchemeDesignator": "UCUM", "codeMeaning": "um2/s" },
        "range": [-2, 6] }] })
}

#[test]
fn a_map_goes_out_and_comes_back() {
    // The third of four slices isn't in the file.
    let mut spec = slices(4);
    spec["planes"] = json!([{ "source": 3 }, { "source": 0 }, { "source": 1 }]);
    spec["frames"]["plane"] = json!([0, 1, 2]);
    let bytes = write(&spec, &headers(4), &[values(3), values(0), values(1)]).unwrap();
    let map = read(&bytes);
    let volume = map.read_volume(&mut Cursor::new(&bytes), 0).unwrap();
    assert_eq!(volume.dims, (3, 2, 4));
    assert_eq!(volume.geometry.step_mm, 2.0);
    // Its first slice is at one of the two ends.
    let z = volume.geometry.origin[2] + volume.geometry.normal_dir[2] * 2.0 * 3.0;
    let order: Vec<usize> = match (volume.geometry.origin[2], z) {
        (0.0, 6.0) => vec![0, 1, 2, 3],
        (6.0, 0.0) => vec![3, 2, 1, 0],
        ends => panic!("{ends:?}"),
    };
    for (at, &z) in order.iter().enumerate() {
        let wanted: Vec<f32> = match z {
            2 => vec![f32::NAN; 6],
            _ => values(z).into_iter().map(|v| v as f32).collect(),
        };
        assert!(same(&volume.samples[at * 6..][..6], &wanted), "{z}");
    }

    let samples = VolumeSamples::F32(&volume.samples);
    let nifti = |name: &str, gzip| {
        as_file(name, |path| {
            write_nifti_samples(samples, volume.dims, &volume.geometry, "", path, gzip).unwrap()
        })
    };
    let nrrd = as_file("c.nrrd", |path| {
        write_nrrd_samples(samples, volume.dims, &volume.geometry, path).unwrap()
    });
    for file in [nifti("a.nii", false), nifti("b.nii.gz", true), nrrd] {
        let file = file.unwrap();
        let mut sources = headers(4);
        sources.rotate_left(1);
        let again = build(&file, &sources, adc()).unwrap();
        let map = read(&again);
        // The slice without values isn't written.
        assert_eq!(map.maps[0].frames.len(), 3);
        let json = map.to_json();
        assert_eq!(json["seriesDescription"], "Mine");
        assert_eq!(json["maps"][0]["name"], "Apparent Diffusion Coefficient");
        assert_eq!(json["maps"][0]["unit"]["codeValue"], "um2/s");
        assert_eq!(json["maps"][0]["range"], json!([-2.0, 6.0]));
        let back = map.read_volume(&mut Cursor::new(&again), 0).unwrap();
        assert!(same(&back.samples, &volume.samples));
        assert_eq!(back.geometry.origin, volume.geometry.origin);
    }
}

#[test]
fn values_of_64_bits_stay_when_asked() {
    let file = |kind: &str, data: &[u8]| {
        let mut bytes = format!(
            "NRRD0004\ntype: {kind}\ndimension: 3\nsizes: 3 2 1\nspace: LPS\nspace directions: (0.75,0,0) (0,0.5,0) (0,0,2)\nspace origin: (10,20,0)\nendian: little\nencoding: raw\n\n"
        )
        .into_bytes();
        bytes.extend_from_slice(data);
        as_file(&format!("{kind}.nrrd"), |path| {
            std::fs::write(path, &bytes).unwrap()
        })
    };
    let exact = [0.1, 1.0 / 3.0, 1e300, -5.0, 0.0, f64::INFINITY];
    let volume = file("double", &exact.map(f64::to_le_bytes).concat()).unwrap();
    assert_eq!(volume.samples, ValueSamples::Double(exact.to_vec()));
    let bytes = build(&volume, &headers(1), json!({ "stored": "double" })).unwrap();
    let read = read(&bytes);
    let (at, length) = read.frame_range(0).unwrap().unwrap();
    let part = &bytes[at as usize..(at + length) as usize];
    let found = read.decode_frame_f64(0, 0, part).unwrap();
    assert_eq!(found[..5], exact[..5]);
    assert!(found[5].is_nan());

    let short = [1i16, 2, 3, 4, 5, -6].map(i16::to_le_bytes).concat();
    let volume = file("short", &short).unwrap();
    let wanted = vec![1.0, 2.0, 3.0, 4.0, 5.0, -6.0];
    assert_eq!(volume.samples, ValueSamples::Float(wanted));
    assert!(file("float", &short).unwrap_err().contains("ends before"));
}

#[test]
fn what_does_not_fit_is_refused() {
    let bytes = write(&slices(3), &headers(3), &[values(0), values(1), values(2)]).unwrap();
    let map = read(&bytes);
    let volume = map.read_volume(&mut Cursor::new(&bytes), 0).unwrap();
    let error = map.read_volume(&mut Cursor::new(&bytes), 1).unwrap_err();
    assert!(error.to_string().contains("no map 1"), "{error}");
    let mut file = as_file("d.nii", |path| {
        let samples = VolumeSamples::F32(&volume.samples);
        write_nifti_samples(samples, volume.dims, &volume.geometry, "", path, false).unwrap()
    })
    .unwrap();
    let refused = |file: &ValueVolume, sources: usize, changes: Json| {
        build(file, &headers(sources), changes).unwrap_err()
    };
    let error = refused(&file, 2, json!({}));
    assert!(error.contains("where there is no image"), "{error}");
    let error = refused(&file, 3, json!({ "maps": [{}, {}] }));
    assert!(error.contains("one map"), "{error}");
    file.samples = ValueSamples::Float(vec![f32::NAN; 18]);
    let error = refused(&file, 3, json!({}));
    assert!(error.contains("no value"), "{error}");

    // A radiograph's.
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test/files/pm/double.dcm");
    let bytes = std::fs::read(path).unwrap();
    let error = read(&bytes).read_volume(&mut Cursor::new(&bytes), 0);
    assert!(error.is_err());
}

/// 2 x 2 x 2 voxels of 1 mm in the patient, and images of 2 x 2 pixels of it.
fn crossing(images: &[(&str, &str)]) -> (ValueVolume, Vec<Item>) {
    let volume = ValueVolume {
        dims: [2; 3],
        to_patient: Some([
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
        ]),
        samples: ValueSamples::Float((1..=8).map(|v| v as f32).collect()),
    };
    let sources = headers(images.len()).into_iter().zip(images);
    let sources = sources.map(|(mut source, (position, orientation))| {
        for (tag, value) in [
            (tags::IMAGE_POSITION_PATIENT, *position),
            (tags::IMAGE_ORIENTATION_PATIENT, *orientation),
            (tags::PIXEL_SPACING, "1\\1"),
        ] {
            put_str(&mut source, tag, VR::DS, value);
        }
        put_us(&mut source, tags::ROWS, 2);
        put_us(&mut source, tags::COLUMNS, 2);
        source
    });
    (volume, sources.collect())
}

#[test]
fn values_beside_crossing_images_are_not_lost_silently() {
    // As many pixels as voxels, but the two share a line, and two voxels are in none.
    let (volume, sources) = crossing(&[
        ("0\\0\\0", "1\\0\\0\\0\\1\\0"),
        ("1\\0\\0", "0\\1\\0\\0\\0\\1"),
    ]);
    let error = build(&volume, &sources, json!({})).unwrap_err();
    assert!(error.contains("where there is no image"), "{error}");
}

#[test]
fn a_volume_that_contradicts_itself_or_its_images_is_refused() {
    let flat = "1\\0\\0\\0\\1\\0";
    let (volume, sources) = crossing(&[("0\\0\\0", flat), ("0\\0\\1", flat)]);
    assert!(build(&volume, &sources, json!({})).is_ok());
    for (dims, samples) in [
        ([2, 2, 2], 7),
        ([2, 2, 2], 0),
        ([0, 2, 2], 0),
        ([usize::MAX, 2, 2], 8),
    ] {
        let mut wrong = volume.clone();
        wrong.dims = dims;
        wrong.samples = ValueSamples::Float(vec![1.0; samples]);
        let error = build(&wrong, &sources, json!({})).unwrap_err();
        assert!(error.contains("voxels"), "{error}");
    }
    let mut many = sources;
    put_str(&mut many[0], tags::NUMBER_OF_FRAMES, VR::IS, "2147483647");
    let error = build(&volume, &many, json!({})).unwrap_err();
    assert!(error.contains("at most"), "{error}");
}

#[test]
fn a_description_cannot_move_the_values() {
    let flat = "1\\0\\0\\0\\1\\0";
    let (volume, sources) = crossing(&[("0\\0\\0", flat), ("0\\0\\1", flat)]);
    for (key, value) in [
        ("pixelSpacing", json!([2, 2])),
        ("frameOfReferenceUid", json!("1.2.99")),
        ("spacingBetweenSlices", json!(3)),
        ("rows", json!(4)),
        ("layout", json!("slide")),
    ] {
        let error = build(&volume, &sources, json!({ key: value })).unwrap_err();
        assert!(error.contains(key), "{error}");
    }
    // What a description that was read says of the same images is no contradiction.
    let written = build(&volume, &sources, json!({})).unwrap();
    let mut told = read(&written).to_json();
    told["maps"] = json!([{ "name": "Mine" }]);
    told["seriesInstanceUid"] = json!("1.9.2");
    assert!(build(&volume, &sources, told).is_ok());
}

#[test]
fn values_stay_with_their_images_in_any_order_of_the_references() {
    let bytes = write(&slices(3), &headers(3), &[values(0), values(1), values(2)]).unwrap();
    let volume = read(&bytes)
        .read_volume(&mut Cursor::new(&bytes), 0)
        .unwrap();
    let file = as_file("e.nrrd", |path| {
        let samples = VolumeSamples::F32(&volume.samples);
        write_nrrd_samples(samples, volume.dims, &volume.geometry, path).unwrap()
    })
    .unwrap();
    let list = |order: &[usize]| {
        let named = |z: &usize| json!({ "sopInstanceUid": format!("1.2.9.{z}") });
        json!({ "references": order.iter().map(named).collect::<Vec<_>>() })
    };
    let mut turned = list(&[2, 1, 0]);
    turned["references"][0]["sopInstanceUid"] = json!(" 1.2.9.2 ");
    let written = build(&file, &headers(3), turned).unwrap();
    let map = read(&written);
    let back = map.read_volume(&mut Cursor::new(&written), 0).unwrap();
    assert!(same(&back.samples, &volume.samples));
    assert_eq!(back.geometry.origin, volume.geometry.origin);
    let told = map.to_json();
    for at in 0..3 {
        let plane = &told["planes"][told["frames"]["plane"][at].as_u64().unwrap() as usize];
        let z = plane["position"][2].as_f64().unwrap() / 2.0;
        let source = told["frames"]["source"][at].as_u64().unwrap() as usize;
        assert_eq!(
            told["references"][source]["sopInstanceUid"],
            format!("1.2.9.{z}")
        );
    }
    let error = build(&file, &headers(3), list(&[2, 1])).unwrap_err();
    assert!(error.contains("lacks the image 1.2.9.0"), "{error}");
}

#[test]
fn scaled_numbers_that_leave_32_bits_are_kept() {
    let file = |kind: i16, slope: f32, data: &[u8]| {
        let mut bytes = vec![0; 352];
        bytes[..4].copy_from_slice(&348i32.to_le_bytes());
        for (at, value) in [(40, 1i16), (42, 2), (70, kind)] {
            bytes[at..at + 2].copy_from_slice(&value.to_le_bytes());
        }
        for (at, value) in [(108, 352f32), (112, slope)] {
            bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
        }
        bytes[344..348].copy_from_slice(b"n+1\0");
        bytes.extend_from_slice(data);
        as_file(&format!("{kind}-{slope}.nii"), |path| {
            std::fs::write(path, &bytes).unwrap()
        })
        .unwrap()
        .samples
    };
    let floats = [1e30f32, -2.0].map(f32::to_le_bytes).concat();
    let slope = f64::from(1e30f32);
    let wanted = ValueSamples::Double(vec![slope * slope, -2.0 * slope]);
    assert_eq!(file(16, 1e30, &floats), wanted);
    let wanted = ValueSamples::Float(vec![1e30, -2.0]);
    assert_eq!(file(16, 1.0, &floats), wanted);
    let shorts = [3i16, -4].map(i16::to_le_bytes).concat();
    let wanted = ValueSamples::Float(vec![1.5, -2.0]);
    assert_eq!(file(4, 0.5, &shorts), wanted);
    let wanted = ValueSamples::Double(vec![3.0 * f64::from(1e35f32), -4.0 * f64::from(1e35f32)]);
    assert_eq!(file(4, 1e35, &shorts), wanted);
}
