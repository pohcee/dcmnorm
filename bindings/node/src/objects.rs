//! The writers of new objects that are described by JSON (`writeSegmentation`, `writeParametricMap`,
//! `writeStructureSet`), and
//! the readers of those that are made of points.

use std::path::PathBuf;

use dcmnorm::dicom_io::{
    build_annotations, build_cad_report, build_parametric_map_of_values,
    build_segmentation_of_bytes, build_structure_set, build_surface_segmentation,
    read_annotations as dcm_read_annotations, read_cad_report as dcm_read_cad_report,
    read_dicom_file, read_source_header, read_structure_set as dcm_read_structure_set,
    read_surface_segmentation as dcm_read_surface_segmentation, write_new_object, ObjectBuildEnv,
    PointObjectError, SurfaceSegmentation, WrittenObject as DcmWrittenObject,
};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde_json::Value as Json;

use crate::{guarded, to_napi_err};

#[napi(object)]
pub struct WrittenObject {
    pub sop_instance_uid: String,
    pub series_instance_uid: String,
    /// The Part 10 file's bytes, when no `outputPath` was given.
    pub data: Option<Buffer>,
}

type Build = dyn FnMut(&Json, &[InMemDicomObject]) -> Result<DefaultDicomObject> + Send;

pub struct WriteObjectTask {
    spec_json: String,
    source_paths: Vec<PathBuf>,
    output_path: Option<PathBuf>,
    build: Box<Build>,
}

impl WriteObjectTask {
    fn new(
        spec_json: String,
        source_paths: Vec<String>,
        output_path: Option<String>,
        build: impl FnMut(&Json, &[InMemDicomObject]) -> Result<DefaultDicomObject> + Send + 'static,
    ) -> AsyncTask<Self> {
        AsyncTask::new(Self {
            spec_json,
            source_paths: source_paths.into_iter().map(PathBuf::from).collect(),
            output_path: output_path.map(PathBuf::from),
            build: Box::new(build),
        })
    }
}

impl Task for WriteObjectTask {
    type Output = DcmWrittenObject;
    type JsValue = WrittenObject;

    fn compute(&mut self) -> Result<Self::Output> {
        guarded(|| {
            let spec: Json = serde_json::from_str(&self.spec_json)
                .map_err(|e| Error::from_reason(format!("spec is not valid JSON: {e}")))?;
            let sources = self
                .source_paths
                .iter()
                .map(|path| {
                    read_source_header(path)
                        .map_err(|e| Error::from_reason(format!("{}: {e}", path.display())))
                })
                .collect::<Result<Vec<_>>>()?;
            let object = (self.build)(&spec, &sources)?;
            write_new_object(object, self.output_path.as_deref()).map_err(to_napi_err)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(WrittenObject {
            sop_instance_uid: output.sop_instance_uid,
            series_instance_uid: output.series_instance_uid,
            data: output.data.map(Buffer::from),
        })
    }
}

/// Writes a DICOM segmentation (SEG or label map) to `outputPath`, or resolves with its bytes as `data`
/// without one. `specJson` says what it is in the words of `readSegmentation` (docs/cli.md, "Write a
/// segmentation"); the patient, the study and the geometry come from the images `sourcePaths`, of
/// which only the headers are read. `data` is the pixels as `readSegmentationFrames` gives them, one
/// frame after the other. UIDs that the description doesn't have are made up.
#[napi(ts_return_type = "Promise<WrittenObject>")]
pub fn write_segmentation(
    spec_json: String,
    source_paths: Vec<String>,
    data: Buffer,
    output_path: Option<String>,
) -> AsyncTask<WriteObjectTask> {
    WriteObjectTask::new(
        spec_json,
        source_paths,
        output_path,
        move |spec, sources| {
            build_segmentation_of_bytes(spec, sources, &ObjectBuildEnv::system(), &data)
                .map_err(to_napi_err)
        },
    )
}

/// Writes a DICOM parametric map to `outputPath`, or resolves with its bytes as `data` without one.
/// `specJson` says what it is in the words of `readParametricMap` (docs/cli.md, "Write a parametric map");
/// the patient, the study and the geometry come from the images `sourcePaths`, of which only the headers
/// are read. `values` is the real values, in the units that the description says, one frame after the
/// other and each row by row; NaN is no value. UIDs that the description doesn't have are made up.
#[napi(ts_return_type = "Promise<WrittenObject>")]
pub fn write_parametric_map(
    spec_json: String,
    source_paths: Vec<String>,
    values: Either<Float32Array, Float64Array>,
    output_path: Option<String>,
) -> AsyncTask<WriteObjectTask> {
    WriteObjectTask::new(
        spec_json,
        source_paths,
        output_path,
        move |spec, sources| {
            let env = ObjectBuildEnv::system();
            match &values {
                Either::A(values) => {
                    build_parametric_map_of_values(spec, sources, &env, values.len(), |at| {
                        f64::from(values[at])
                    })
                }
                Either::B(values) => {
                    build_parametric_map_of_values(spec, sources, &env, values.len(), |at| {
                        values[at]
                    })
                }
            }
            .map_err(to_napi_err)
        },
    )
}

pub struct ReadCadReportTask {
    file_path: PathBuf,
}

impl Task for ReadCadReportTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        guarded(|| {
            let object = read_dicom_file(&self.file_path).map_err(to_napi_err)?;
            let report = dcm_read_cad_report(&object).map_err(to_napi_err)?;
            serde_json::to_string(&report).map_err(to_napi_err)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Describes a Mammography CAD report (1.2.840.10008.5.1.4.1.1.88.50) as a JSON string: what an algorithm
/// marked, where, and what it looked for. The same JSON as `dcmnorm --cad-info` (docs/cli.md, "CAD
/// reports"). Rejects any other object.
#[napi(ts_return_type = "Promise<string>")]
pub fn read_cad_report(file_path: String) -> AsyncTask<ReadCadReportTask> {
    AsyncTask::new(ReadCadReportTask {
        file_path: PathBuf::from(file_path),
    })
}

/// Writes a Mammography CAD report to `outputPath`, or resolves with its bytes as `data` without one.
/// `specJson` says what it is in the words of `readCadReport` (docs/cli.md, "CAD reports"); the patient, the
/// study and what the report says of each image come from the mammograms `sourcePaths`, of which only the
/// headers are read. UIDs that the description doesn't have are made up.
#[napi(ts_return_type = "Promise<WrittenObject>")]
pub fn write_cad_report(
    spec_json: String,
    source_paths: Vec<String>,
    output_path: Option<String>,
) -> AsyncTask<WriteObjectTask> {
    WriteObjectTask::new(spec_json, source_paths, output_path, |spec, sources| {
        build_cad_report(spec, sources, &ObjectBuildEnv::system()).map_err(to_napi_err)
    })
}

/// An object made of points: its description and all points in one list.
#[napi(object)]
pub struct PointObject {
    /// The description, a JSON string.
    pub json: String,
    /// The coordinates of every point, one after the other.
    pub points: Float64Array,
    /// Where each line begins, counted in points, and where the last one ends.
    pub offsets: Uint32Array,
}

type Points = (Json, Vec<f64>, Vec<u32>);

pub struct ReadPointsTask {
    file_path: PathBuf,
    read: fn(&DefaultDicomObject) -> std::result::Result<Points, PointObjectError>,
}

impl Task for ReadPointsTask {
    type Output = (String, Vec<f64>, Vec<u32>);
    type JsValue = PointObject;

    fn compute(&mut self) -> Result<Self::Output> {
        guarded(|| {
            let object = read_dicom_file(&self.file_path).map_err(to_napi_err)?;
            let (description, points, offsets) = (self.read)(&object).map_err(to_napi_err)?;
            let json = serde_json::to_string(&description).map_err(to_napi_err)?;
            Ok((json, points, offsets))
        })
    }

    fn resolve(&mut self, _env: Env, (json, points, offsets): Self::Output) -> Result<PointObject> {
        Ok(PointObject {
            json,
            points: points.into(),
            offsets: offsets.into(),
        })
    }
}

/// Reads an RT Structure Set (1.2.840.10008.5.1.4.1.1.481.3): `json` is what `dcmnorm --seg-info` prints of
/// it (docs/cli.md, "Structure sets"), `points` the x, y and z of all points of all contours in patient
/// coordinates (millimetres). Rejects any other object.
#[napi(ts_return_type = "Promise<PointObject>")]
pub fn read_structure_set(file_path: String) -> AsyncTask<ReadPointsTask> {
    AsyncTask::new(ReadPointsTask {
        file_path: PathBuf::from(file_path),
        read: |object| {
            dcm_read_structure_set(object).map(|set| (set.description, set.points, set.offsets))
        },
    })
}

/// Writes an RT Structure Set to `outputPath`, or resolves with its bytes as `data` without one.
/// `specJson` says what it is in the words of `readStructureSet` (docs/cli.md, "Structure sets"), `points`
/// and `offsets` are the contours as it gives them; the patient, the study and the Frame of Reference come
/// from the images `sourcePaths`. UIDs that the description doesn't have are made up.
#[napi(ts_return_type = "Promise<WrittenObject>")]
pub fn write_structure_set(
    spec_json: String,
    source_paths: Vec<String>,
    points: Float64Array,
    offsets: Uint32Array,
    output_path: Option<String>,
) -> AsyncTask<WriteObjectTask> {
    WriteObjectTask::new(
        spec_json,
        source_paths,
        output_path,
        move |spec, sources| {
            build_structure_set(spec, sources, &ObjectBuildEnv::system(), &points, &offsets)
                .map_err(to_napi_err)
        },
    )
}

/// Reads slide annotations (Microscopy Bulk Simple Annotations, 1.2.840.10008.5.1.4.1.1.91.1): `json` is what
/// `dcmnorm --seg-info` prints of them (docs/cli.md, "Slide annotations"), `points` the columns and rows of
/// all points of all shapes, or x, y and z when `dimensions` is 3. Rejects any other object.
#[napi(ts_return_type = "Promise<PointObject>")]
pub fn read_annotations(file_path: String) -> AsyncTask<ReadPointsTask> {
    AsyncTask::new(ReadPointsTask {
        file_path: PathBuf::from(file_path),
        read: |object| {
            dcm_read_annotations(object).map(|read| (read.description, read.points, read.offsets))
        },
    })
}

/// Writes slide annotations to `outputPath`, or resolves with their bytes as `data` without one.
/// `specJson` says what they are in the words of `readAnnotations` (docs/cli.md, "Slide annotations"),
/// `points` and `offsets` are the shapes as it gives them, `sourcePaths` the one image that they are on:
/// the base level of the slide. UIDs that the description doesn't have are made up.
#[napi(ts_return_type = "Promise<WrittenObject>")]
pub fn write_annotations(
    spec_json: String,
    source_paths: Vec<String>,
    points: Float64Array,
    offsets: Uint32Array,
    output_path: Option<String>,
) -> AsyncTask<WriteObjectTask> {
    WriteObjectTask::new(
        spec_json,
        source_paths,
        output_path,
        move |spec, sources| {
            build_annotations(spec, sources, &ObjectBuildEnv::system(), &points, &offsets)
                .map_err(to_napi_err)
        },
    )
}

/// Surfaces of triangles: their description, and all points and triangles in one list each.
#[napi(object)]
pub struct SurfaceObject {
    /// The description, a JSON string.
    pub json: String,
    /// x, y and z of every point.
    pub points: Float32Array,
    /// Three points for each triangle, counted from 0.
    pub triangles: Uint32Array,
}

pub struct ReadSurfaceTask {
    file_path: PathBuf,
}

impl Task for ReadSurfaceTask {
    type Output = SurfaceSegmentation;
    type JsValue = SurfaceObject;

    fn compute(&mut self) -> Result<Self::Output> {
        guarded(|| {
            let object = read_dicom_file(&self.file_path).map_err(to_napi_err)?;
            dcm_read_surface_segmentation(&object).map_err(to_napi_err)
        })
    }

    fn resolve(&mut self, _env: Env, read: Self::Output) -> Result<SurfaceObject> {
        Ok(SurfaceObject {
            json: serde_json::to_string(&read.description).map_err(to_napi_err)?,
            points: read.points.into(),
            triangles: read.triangles.into(),
        })
    }
}

/// Reads a surface segmentation (1.2.840.10008.5.1.4.1.1.66.5): `json` is what
/// `dcmnorm --seg-info` prints of it (docs/cli.md, "Surface segmentations"), `points` the x, y and z of all points
/// in patient coordinates (millimetres), `triangles` three points each, counted from 0. Rejects any
/// other object.
#[napi(ts_return_type = "Promise<SurfaceObject>")]
pub fn read_surface_segmentation(file_path: String) -> AsyncTask<ReadSurfaceTask> {
    AsyncTask::new(ReadSurfaceTask {
        file_path: PathBuf::from(file_path),
    })
}

/// Writes a surface segmentation to `outputPath`, or resolves with its bytes as `data` without one.
/// `specJson` says what it is in the words of `readSurfaceSegmentation` (docs/cli.md, "Surface
/// segmentations"), `points` and `triangles` are the surfaces as it gives them; the patient, the study and
/// the Frame of Reference come from the images `sourcePaths`. UIDs that the description doesn't have are
/// made up.
#[napi(ts_return_type = "Promise<WrittenObject>")]
pub fn write_surface_segmentation(
    spec_json: String,
    source_paths: Vec<String>,
    points: Float32Array,
    triangles: Uint32Array,
    output_path: Option<String>,
) -> AsyncTask<WriteObjectTask> {
    WriteObjectTask::new(
        spec_json,
        source_paths,
        output_path,
        move |spec, sources| {
            let env = ObjectBuildEnv::system();
            build_surface_segmentation(spec, sources, &env, &points, &triangles)
                .map_err(to_napi_err)
        },
    )
}
