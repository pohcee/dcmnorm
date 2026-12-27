//! A mask from another program (NIfTI or NRRD) as a segmentation of the images that it was made on.

use std::io::Read;
use std::path::Path;

use serde_json::{json, Value as Json};

use super::*;
use crate::dicom_io::derived_object::ObjectBuildEnv;
use crate::dicom_io::placed_frames_write::{geometry_of, name_sources_by_references, put_changes};
use crate::dicom_io::volume_file::*;

/// The voxels of a mask, the first axis first.
#[derive(Clone, Debug, PartialEq)]
pub enum MaskSamples {
    /// Every value is a whole number: 0 for none, else the number of a segment.
    Labels(Vec<u16>),
    /// Shares, 0 to 1.
    Shares(Vec<f32>),
}

#[derive(Clone, Debug)]
pub struct MaskVolume {
    pub dims: [usize; 3],
    /// From a voxel's indices to its centre in the patient (LPS, millimetres), three rows of four
    /// numbers. `None`: the file doesn't say it.
    pub to_patient: Option<[[f64; 4]; 3]>,
    pub samples: MaskSamples,
}

fn samples_of(source: &mut dyn Read, numbers: Numbers) -> Result<MaskSamples, VolumeFileError> {
    let mut labels: Vec<u16> = Vec::new();
    let mut shares: Option<Vec<f32>> = None;
    numbers.each(source, |value| {
        if let Some(shares) = &mut shares {
            shares.push(value as f32);
        } else if value.fract() == 0.0 && (0.0..=65535.0).contains(&value) {
            labels.push(value as u16);
        } else {
            // Something in between: they are all shares.
            let mut all: Vec<f32> = labels.iter().map(|&v| f32::from(v)).collect();
            all.push(value as f32);
            labels = Vec::new();
            shares = Some(all);
        }
    })?;
    let Some(shares) = shares else {
        return Ok(MaskSamples::Labels(labels));
    };
    if let Some(value) = shares.iter().find(|v| !(0.0..=1.0).contains(*v)) {
        return Err(VolumeFileError::Volume(format!(
            "the mask has the value {value}: whole numbers from 0 to 65535 are segments, anything from 0 to 1 a share"
        )));
    }
    Ok(MaskSamples::Shares(shares))
}

impl From<VolumeFileError> for SegmentationError {
    fn from(error: VolumeFileError) -> Self {
        match error {
            VolumeFileError::Read(error) => Self::Read(error),
            VolumeFileError::Volume(message) => Self::Volume(message),
        }
    }
}

/// Reads a mask of up to three dimensions from a NIfTI-1 file (`.nii`, `.nii.gz`) or an NRRD file with its
/// data in it (raw or gzip): found out from the content.
pub fn read_mask_volume(path: impl AsRef<Path>) -> Result<MaskVolume, SegmentationError> {
    let (grid, samples) = read_volume_file(path.as_ref(), samples_of)?;
    Ok(MaskVolume {
        dims: grid.dims,
        to_patient: grid.to_patient,
        samples,
    })
}

/// Makes a segmentation of a mask and the images that it was made on. `changes` are members of the
/// description ([`build_segmentation`]), such as `segments`: those are numbered as in the mask, and
/// written as 1, 2, 3 in a binary segmentation. Without them each number of the mask is "Segment N".
///
/// With positions in the patient, the mask has to say where it lies too, on the images' own pixels in
/// any order and direction. Images without any (X-rays, a cine) are taken in the order of their Instance
/// Numbers, and the mask has their columns, rows and frames. Frames that hold nothing aren't written.
pub fn build_segmentation_from_mask(
    mask: &MaskVolume,
    sources: &[Item],
    kind: SegmentationKind,
    changes: &Json,
    env: &ObjectBuildEnv,
) -> Result<DefaultDicomObject, SegmentationError> {
    let invalid = |message: String| SegmentationError::Invalid(message);
    let grid = Grid {
        dims: mask.dims,
        to_patient: mask.to_patient,
    };
    let samples = match &mask.samples {
        MaskSamples::Labels(labels) => labels.len(),
        MaskSamples::Shares(shares) => shares.len(),
    };
    grid.check(samples, "mask").map_err(invalid)?;
    let holds = |at: usize| mask.value(at) != 0.0;
    let placed = place_images(&grid, sources, ["mask", "segments"], holds).map_err(invalid)?;
    let (slices, size) = (&placed.slices, placed.size);

    // What is on each slice.
    let shares = matches!(mask.samples, MaskSamples::Shares(_));
    if shares && kind != SegmentationKind::Fractional {
        return Err(invalid(format!(
            "the mask holds shares between 0 and 1: write it as fractional, not {}",
            kind.name()
        )));
    }
    let mut on_slice: Vec<Vec<u16>> = Vec::new();
    let mut all = vec![false; 1 << 16];
    for (_, _, slice) in slices {
        let mut present = vec![false; 1 << 16];
        for at in voxels_of(*slice, size) {
            let number = match &mask.samples {
                MaskSamples::Labels(labels) => labels[at],
                MaskSamples::Shares(shares) => u16::from(shares[at] > 0.0),
            };
            present[usize::from(number)] = true;
        }
        let found: Vec<u16> = (1..=65535).filter(|&n| present[usize::from(n)]).collect();
        for &number in &found {
            all[usize::from(number)] = true;
        }
        on_slice.push(found);
    }
    let present: Vec<u16> = (1..=65535).filter(|&n| all[usize::from(n)]).collect();
    if present.is_empty() {
        return Err(invalid("the mask is empty".to_owned()));
    }

    let mut spec = json!({});
    put_changes(&mut spec, changes, &geometry_of(sources, placed.layout())).map_err(invalid)?;
    let given = spec.get("segments").and_then(Json::as_array).cloned();
    let mut segments = given.unwrap_or_else(|| {
        let name = |number| json!({ "number": number, "label": format!("Segment {number}") });
        present.iter().map(name).collect()
    });
    // A label map's description names its background, too.
    segments.retain(|segment| segment.get("number").and_then(Json::as_u64) != Some(0));
    let mut numbers = Vec::new();
    for (at, segment) in segments.iter().enumerate() {
        let number = segment.get("number").and_then(Json::as_u64);
        let number = number
            .and_then(|n| u16::try_from(n).ok())
            .filter(|&n| n > 0);
        numbers.push(number.ok_or_else(|| {
            invalid(format!(
                "segments[{at}].number must be the number in the mask"
            ))
        })?);
    }
    if let Some(number) = present.iter().find(|number| !numbers.contains(number)) {
        return Err(invalid(format!(
            "the mask has the value {number}, which segments doesn't describe"
        )));
    }
    let labels = kind == SegmentationKind::LabelMap;
    if !labels {
        for (at, segment) in segments.iter_mut().enumerate() {
            segment["number"] = json!(at + 1);
        }
    }
    // Slice by slice in a label map, else segment by segment.
    let mut wanted: Vec<(usize, u16)> = Vec::new();
    if labels {
        wanted.extend(
            (0..slices.len())
                .filter(|&at| !on_slice[at].is_empty())
                .map(|at| (at, 0)),
        );
    } else {
        for &number in &numbers {
            let holds = |at: &usize| on_slice[*at].contains(&number);
            wanted.extend((0..slices.len()).filter(holds).map(|at| (at, number)));
        }
    }
    let new_number = |number: u16| {
        numbers
            .iter()
            .position(|&n| n == number)
            .map_or(-1, |at| at as i64 + 1)
    };
    spec["type"] = json!(kind.name());
    spec["layout"] = json!(placed.layout().name());
    spec["segments"] = Json::Array(segments);
    spec["planes"] = slices
        .iter()
        .map(|(source, frame, _)| json!({ "source": source, "sourceFrame": frame }))
        .collect();
    spec["frames"] = json!({
        "segment": wanted.iter().map(|&(_, number)| new_number(number)).collect::<Vec<_>>(),
        "plane": wanted.iter().map(|&(at, _)| at).collect::<Vec<_>>(),
    });
    name_sources_by_references(&mut spec, sources).map_err(invalid)?;
    let wide = labels && numbers.iter().any(|&number| number > 255);
    if labels {
        spec["bytesPerPixel"] = json!(if wide { 2 } else { 1 });
    }
    let max = spec.get("maxFractionalValue").and_then(Json::as_u64);
    let max = max.unwrap_or(255) as f64;
    build_segmentation(&spec, sources, env, |at| {
        let (slice, number) = wanted[at];
        let voxels = voxels_of(slices[slice].2, size);
        Ok(match (&mask.samples, kind) {
            (MaskSamples::Shares(shares), _) => voxels
                .map(|at| (f64::from(shares[at]) * max).round() as u8)
                .collect(),
            (MaskSamples::Labels(values), SegmentationKind::LabelMap) if wide => {
                voxels.flat_map(|at| values[at].to_le_bytes()).collect()
            }
            (MaskSamples::Labels(values), SegmentationKind::LabelMap) => {
                voxels.map(|at| values[at] as u8).collect()
            }
            (MaskSamples::Labels(values), _) => {
                let full = if kind == SegmentationKind::Fractional {
                    max as u8
                } else {
                    1
                };
                voxels
                    .map(|at| if values[at] == number { full } else { 0 })
                    .collect()
            }
        })
    })
}

impl MaskVolume {
    fn value(&self, at: usize) -> f32 {
        match &self.samples {
            MaskSamples::Labels(labels) => f32::from(labels[at]),
            MaskSamples::Shares(shares) => shares[at],
        }
    }
}
