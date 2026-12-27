//! Parametric maps and the volumes of other programs (NIfTI, NRRD): one map as a volume, and a volume of
//! values as a parametric map of the images that it was made on.

use std::io::{Read, Seek};
use std::path::Path;

use dcmnorm_object::DefaultDicomObject;
use serde_json::{json, Value as Json};

use super::derived_object::ObjectBuildEnv;
use super::parametric_map::{ParametricMap, ParametricMapError};
use super::parametric_map_write::build_parametric_map;
use super::placed_frames_write::{geometry_of, name_sources_by_references, put_changes};
use super::spatial_registration::Item;
use super::volume_export::VolumeGeometry;
use super::volume_file::*;

/// The largest volume that is put together, in voxels: 4 GiB.
const MAX_VOXELS: u64 = 1 << 30;

/// One map as a volume of evenly spaced slices, for a file of another format.
#[derive(Clone, Debug)]
pub struct MapVolume {
    /// Columns, rows and slices.
    pub dims: (u32, u32, u32),
    pub geometry: VolumeGeometry,
    /// In the map's unit; NaN: no value.
    pub samples: Vec<f32>,
}

impl ParametricMap {
    /// Map `map` (from 0) as one volume in the patient, from the first slice in the file to the last.
    /// Slices between them that the file leaves out have no values.
    ///
    /// Refused: another layout than planes, slices that aren't parallel, evenly spaced and straight above
    /// each other, and several frames of the map in one place.
    pub fn read_volume<R: Read + Seek + ?Sized>(
        &self,
        source: &mut R,
        map: usize,
    ) -> Result<MapVolume, ParametricMapError> {
        let refuse = |message: String| Err(ParametricMapError::Volume(message));
        if let Some(problem) = &self.problem {
            return refuse(format!("where the map lies isn't known: {problem}"));
        }
        let maps = self.maps.len();
        let info = self
            .maps
            .get(map)
            .ok_or(ParametricMapError::NoSuchMap { map, maps })?;
        let (geometry, slice_of_plane, slices) =
            self.volume_geometry().map_err(ParametricMapError::Volume)?;
        let pixels = usize::from(self.columns) * usize::from(self.rows);
        let voxels = pixels as u64 * u64::from(slices);
        if voxels > MAX_VOXELS {
            return refuse(format!("a volume of {voxels} voxels is too large"));
        }
        let mut samples = Vec::new();
        let mut seen = vec![false; slices as usize];
        for &frame in &info.frames {
            let frame = frame as usize;
            let Some(plane) = self.frames[frame].plane else {
                continue;
            };
            let slice = slice_of_plane[plane as usize] as usize;
            if std::mem::replace(&mut seen[slice], true) {
                return refuse("several frames of the map lie in one place".to_owned());
            }
            let values = self.read_frame(source, map, frame)?;
            // Not before one was read: a damaged file may say that it is far larger than it is.
            samples.resize(voxels as usize, f32::NAN);
            samples[slice * pixels..][..pixels].copy_from_slice(&values);
        }
        if samples.is_empty() {
            return refuse("the map has no frame".to_owned());
        }
        Ok(MapVolume {
            dims: (u32::from(self.columns), u32::from(self.rows), slices),
            geometry,
            samples,
        })
    }
}

/// The voxels of a volume of values, the first axis first. NaN: no value.
#[derive(Clone, Debug, PartialEq)]
pub enum ValueSamples {
    Float(Vec<f32>),
    /// Of a file whose numbers, as it stores or as it scales them, may not fit in 32 bits.
    Double(Vec<f64>),
}

#[derive(Clone, Debug)]
pub struct ValueVolume {
    pub dims: [usize; 3],
    /// As that of [`super::MaskVolume`].
    pub to_patient: Option<[[f64; 4]; 3]>,
    pub samples: ValueSamples,
}

impl ValueVolume {
    fn value(&self, at: usize) -> f64 {
        match &self.samples {
            ValueSamples::Float(values) => f64::from(values[at]),
            ValueSamples::Double(values) => values[at],
        }
    }
}

impl From<VolumeFileError> for ParametricMapError {
    fn from(error: VolumeFileError) -> Self {
        match error {
            VolumeFileError::Read(error) => Self::Read(error),
            VolumeFileError::Volume(message) => Self::Volume(message),
        }
    }
}

/// Reads a volume of values of up to three dimensions from a NIfTI-1 file (`.nii`, `.nii.gz`) or an NRRD
/// file with its data in it (raw or gzip): found out from the content.
pub fn read_value_volume(path: impl AsRef<Path>) -> Result<ValueVolume, ParametricMapError> {
    let take = |source: &mut dyn Read, numbers: Numbers| {
        // Not at once: a file may say that it is far larger than it is.
        if numbers.fit_f32() {
            let mut values = Vec::new();
            numbers.each(source, |value| values.push(value as f32))?;
            Ok(ValueSamples::Float(values))
        } else {
            let mut values = Vec::new();
            numbers.each(source, |value| values.push(value))?;
            Ok(ValueSamples::Double(values))
        }
    };
    let (grid, samples) = read_volume_file(path.as_ref(), take)?;
    Ok(ValueVolume {
        dims: grid.dims,
        to_patient: grid.to_patient,
        samples,
    })
}

/// Makes a parametric map of a volume of values and the images that it was made on. `changes` are members
/// of the description ([`build_parametric_map`]): above all `maps`, of which there can be one, with its
/// `quantity` (or `name`) and its `unit`.
///
/// The volume lies on the images' own pixels, as a mask does ([`super::build_segmentation_from_mask`]).
/// Frames without any value aren't written.
pub fn build_parametric_map_from_volume(
    volume: &ValueVolume,
    sources: &[Item],
    changes: &Json,
    env: &ObjectBuildEnv,
) -> Result<DefaultDicomObject, ParametricMapError> {
    let invalid = ParametricMapError::Invalid;
    let grid = Grid {
        dims: volume.dims,
        to_patient: volume.to_patient,
    };
    let samples = match &volume.samples {
        ValueSamples::Float(values) => values.len(),
        ValueSamples::Double(values) => values.len(),
    };
    grid.check(samples, "map").map_err(invalid)?;
    // Around the images other programs have 0 as well as nothing.
    let holds = |at: usize| {
        let value = volume.value(at);
        value.is_finite() && value != 0.0
    };
    let placed = place_images(&grid, sources, ["map", "values"], holds).map_err(invalid)?;
    let has_values =
        |slice: &Slice| voxels_of(*slice, placed.size).any(|at| volume.value(at).is_finite());
    let slices: Vec<_> = placed
        .slices
        .iter()
        .filter(|(_, _, slice)| has_values(slice))
        .collect();
    if slices.is_empty() {
        return Err(invalid("there is no value in the map".to_owned()));
    }

    let mut spec = json!({});
    put_changes(&mut spec, changes, &geometry_of(sources, placed.layout())).map_err(invalid)?;
    let mut map = match spec.get("maps").and_then(Json::as_array).map(Vec::as_slice) {
        None => json!({}),
        Some([map]) if map.is_object() => map.clone(),
        Some(maps) => {
            return Err(invalid(format!(
                "maps must have one map, for the one volume, not {}",
                maps.len()
            )));
        }
    };
    map["frames"] = Json::Null;
    spec["maps"] = json!([map]);
    spec["layout"] = json!(placed.layout().name());
    spec["rows"] = json!(placed.size[1]);
    spec["columns"] = json!(placed.size[0]);
    spec["planes"] = slices
        .iter()
        .map(|(source, frame, _)| json!({ "source": source, "sourceFrame": frame }))
        .collect();
    spec["frames"] = json!({ "plane": (0..slices.len()).collect::<Vec<_>>() });
    name_sources_by_references(&mut spec, sources).map_err(invalid)?;
    build_parametric_map(&spec, sources, env, |at| {
        Ok(voxels_of(slices[at].2, placed.size)
            .map(|at| Some(volume.value(at)).filter(|value| value.is_finite()))
            .map(|value| value.unwrap_or(f64::NAN))
            .collect())
    })
}
