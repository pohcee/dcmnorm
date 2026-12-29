//! The writers of new objects that are described by JSON (`write_segmentation`, `write_parametric_map`,
//! `write_structure_set`),
//! and the readers of those that are made of points.

use std::path::PathBuf;

use ::dcmnorm::dicom_io::{
    build_annotations, build_cad_report, build_parametric_map_of_values,
    build_segmentation_of_bytes, build_structure_set, build_surface_segmentation,
    read_annotations as dcm_read_annotations, read_cad_report as dcm_read_cad_report,
    read_dicom_file, read_source_header, read_structure_set as dcm_read_structure_set,
    read_surface_segmentation as dcm_read_surface_segmentation, write_new_object, ObjectBuildEnv,
    PointObjectError,
};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use pyo3::prelude::*;
use pyo3::pybacked::PyBackedBytes;
use pyo3::types::{PyBytes, PyString};
use serde_json::Value as Json;

use crate::{guarded, to_py_err, DcmnormError};

/// A new object, such as a segmentation, that was written.
#[pyclass(get_all, module = "dcmnorm")]
pub struct WrittenObject {
    sop_instance_uid: String,
    series_instance_uid: String,
    /// The Part 10 file's bytes, when no `output_path` was given.
    data: Option<Py<PyBytes>>,
}

fn write_object(
    py: Python<'_>,
    spec: &Bound<'_, PyAny>,
    source_paths: Vec<PathBuf>,
    output_path: Option<PathBuf>,
    build: impl FnOnce(&Json, &[InMemDicomObject]) -> PyResult<DefaultDicomObject> + Send,
) -> PyResult<WrittenObject> {
    let spec_json: String = if spec.is_instance_of::<PyString>() {
        spec.extract()?
    } else {
        py.import("json")?
            .call_method1("dumps", (spec,))?
            .extract()?
    };
    let written = py.allow_threads(|| {
        guarded(|| {
            let spec: Json = serde_json::from_str(&spec_json)
                .map_err(|e| DcmnormError::new_err(format!("spec is not valid JSON: {e}")))?;
            let sources = source_paths
                .iter()
                .map(|path| {
                    read_source_header(path)
                        .map_err(|e| DcmnormError::new_err(format!("{}: {e}", path.display())))
                })
                .collect::<PyResult<Vec<_>>>()?;
            let object = build(&spec, &sources)?;
            write_new_object(object, output_path.as_deref()).map_err(to_py_err)
        })
    })?;
    Ok(WrittenObject {
        sop_instance_uid: written.sop_instance_uid,
        series_instance_uid: written.series_instance_uid,
        data: written.data.map(|bytes| PyBytes::new(py, &bytes).unbind()),
    })
}

/// Writes a DICOM segmentation (SEG or label map) to `output_path`, or returns its bytes as `data`
/// without one. `spec` (a JSON string or a dict) says what it is in the words of `read_segmentation`
/// (docs/cli.md, "Write a segmentation"); the patient, the study and the geometry come from the images
/// `source_paths`, of which only the headers are read. `data` is the pixels as
/// `read_segmentation_frames` gives them, one frame after the other. UIDs that the description doesn't
/// have are made up.
#[pyfunction]
#[pyo3(signature = (spec, source_paths, data, output_path=None))]
fn write_segmentation(
    py: Python<'_>,
    spec: &Bound<'_, PyAny>,
    source_paths: Vec<PathBuf>,
    data: PyBackedBytes,
    output_path: Option<PathBuf>,
) -> PyResult<WrittenObject> {
    write_object(py, spec, source_paths, output_path, |spec, sources| {
        build_segmentation_of_bytes(spec, sources, &ObjectBuildEnv::system(), &data)
            .map_err(to_py_err)
    })
}

/// Writes a DICOM parametric map to `output_path`, or returns its bytes as `data` without one. `spec` (a
/// JSON string or a dict) says what it is in the words of `read_parametric_map` (docs/cli.md, "Write a
/// parametric map"); the patient, the study and the geometry come from the images `source_paths`, of which
/// only the headers are read. `values` (a numpy array of 32 or 64 bit floats, an array or a list) is the
/// real values, in the units that the description says, one frame after the other and each row by row; NaN
/// is no value. UIDs that the description doesn't have are made up.
#[pyfunction]
#[pyo3(signature = (spec, source_paths, values, output_path=None))]
fn write_parametric_map(
    py: Python<'_>,
    spec: &Bound<'_, PyAny>,
    source_paths: Vec<PathBuf>,
    values: &Bound<'_, PyAny>,
    output_path: Option<PathBuf>,
) -> PyResult<WrittenObject> {
    let view = py.import("builtins")?.call_method1("memoryview", (values,));
    let format = view.and_then(|view| view.getattr("format")?.extract::<String>());
    // Also with the bytes in the other order: ">f".
    let single = format.is_ok_and(|format| format.trim_start_matches(['<', '>', '=', '@']) == "f");
    let numbers = numbers_of(values, if single { "f" } else { "d" })?;
    write_object(py, spec, source_paths, output_path, |spec, sources| {
        let env = ObjectBuildEnv::system();
        if single {
            let values = numbers.as_chunks::<4>().0;
            build_parametric_map_of_values(spec, sources, &env, values.len(), |at| {
                f64::from(f32::from_ne_bytes(values[at]))
            })
        } else {
            let values = numbers.as_chunks::<8>().0;
            build_parametric_map_of_values(spec, sources, &env, values.len(), |at| {
                f64::from_ne_bytes(values[at])
            })
        }
        .map_err(to_py_err)
    })
}

/// Describes a Mammography CAD report (1.2.840.10008.5.1.4.1.1.88.50) as a JSON string: what an algorithm
/// marked, where, and what it looked for. The same JSON as `dcmnorm --cad-info` (docs/cli.md, "CAD
/// reports"). Raises `DcmnormError` for any other object.
#[pyfunction]
fn read_cad_report(py: Python<'_>, path: PathBuf) -> PyResult<String> {
    py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(&path).map_err(to_py_err)?;
            let report = dcm_read_cad_report(&object).map_err(to_py_err)?;
            serde_json::to_string(&report).map_err(to_py_err)
        })
    })
}

/// Writes a Mammography CAD report to `output_path`, or returns its bytes as `data` without one. `spec` (a
/// JSON string or a dict) says what it is in the words of `read_cad_report` (docs/cli.md, "CAD reports");
/// the patient, the study and what the report says of each image come from the mammograms `source_paths`,
/// of which only the headers are read. UIDs that the description doesn't have are made up.
#[pyfunction]
#[pyo3(signature = (spec, source_paths, output_path=None))]
fn write_cad_report(
    py: Python<'_>,
    spec: &Bound<'_, PyAny>,
    source_paths: Vec<PathBuf>,
    output_path: Option<PathBuf>,
) -> PyResult<WrittenObject> {
    write_object(py, spec, source_paths, output_path, |spec, sources| {
        build_cad_report(spec, sources, &ObjectBuildEnv::system()).map_err(to_py_err)
    })
}

/// An object made of points: its description and all points in one list.
#[pyclass(get_all, module = "dcmnorm")]
pub struct PointObject {
    /// The description, a JSON string.
    json: String,
    /// The coordinates of every point, one after the other: an `array.array` of doubles.
    points: PyObject,
    /// Where each line begins, counted in points, and where the last one ends: an `array.array`.
    offsets: PyObject,
}

/// The numbers of an `array.array`, a numpy array or a list as the bytes of `typecode`'s (`d`, `f` or `I`).
fn numbers_of(values: &Bound<'_, PyAny>, typecode: &str) -> PyResult<PyBackedBytes> {
    let py = values.py();
    let view = py.import("builtins")?.call_method1("memoryview", (values,));
    if let Ok(view) = view {
        if view.getattr("format")?.extract::<String>()? == typecode {
            return view.call_method0("tobytes")?.extract();
        }
    }
    // A numpy array of other numbers, of more dimensions, or with its bytes in the other order. Whole
    // numbers go one by one below, where one that doesn't fit is refused.
    if typecode != "I" && values.hasattr("astype")? {
        let own = values.call_method1("astype", (typecode,))?;
        return own.call_method0("tobytes")?.extract();
    }
    let array = py.import("array")?.call_method1("array", (typecode,))?;
    array.call_method1("extend", (values.try_iter()?,))?;
    array.call_method0("tobytes")?.extract()
}

fn doubles_of(values: &Bound<'_, PyAny>) -> PyResult<Vec<f64>> {
    let bytes = numbers_of(values, "d")?;
    let (values, _) = bytes.as_chunks();
    Ok(values.iter().map(|&v| f64::from_ne_bytes(v)).collect())
}

fn floats_of(values: &Bound<'_, PyAny>) -> PyResult<Vec<f32>> {
    let bytes = numbers_of(values, "f")?;
    let (values, _) = bytes.as_chunks();
    Ok(values.iter().map(|&v| f32::from_ne_bytes(v)).collect())
}

fn wholes_of(values: &Bound<'_, PyAny>) -> PyResult<Vec<u32>> {
    let bytes = numbers_of(values, "I")?;
    let (values, _) = bytes.as_chunks();
    Ok(values.iter().map(|&v| u32::from_ne_bytes(v)).collect())
}

pub(crate) fn array_of(py: Python<'_>, typecode: &str, bytes: Vec<u8>) -> PyResult<PyObject> {
    let array = py.import("array")?.call_method1("array", (typecode,))?;
    array.call_method1("frombytes", (PyBytes::new(py, &bytes),))?;
    Ok(array.unbind())
}

fn read_points(
    py: Python<'_>,
    path: PathBuf,
    read: impl FnOnce(&DefaultDicomObject) -> Result<(Json, Vec<f64>, Vec<u32>), PointObjectError>
        + Send,
) -> PyResult<PointObject> {
    let (json, points, offsets) = py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(&path).map_err(to_py_err)?;
            let (description, points, offsets) = read(&object).map_err(to_py_err)?;
            let json = serde_json::to_string(&description).map_err(to_py_err)?;
            Ok((json, points, offsets))
        })
    })?;
    Ok(PointObject {
        json,
        points: array_of(
            py,
            "d",
            points.iter().flat_map(|v| v.to_ne_bytes()).collect(),
        )?,
        offsets: array_of(
            py,
            "I",
            offsets.iter().flat_map(|v| v.to_ne_bytes()).collect(),
        )?,
    })
}

/// Reads an RT Structure Set (1.2.840.10008.5.1.4.1.1.481.3): `json` is what `dcmnorm --seg-info` prints of
/// it (docs/cli.md, "Structure sets"), `points` the x, y and z of all points of all contours in patient
/// coordinates (millimetres). Raises `DcmnormError` for any other object.
#[pyfunction]
fn read_structure_set(py: Python<'_>, path: PathBuf) -> PyResult<PointObject> {
    read_points(py, path, |object| {
        dcm_read_structure_set(object).map(|set| (set.description, set.points, set.offsets))
    })
}

/// Writes an RT Structure Set to `output_path`, or returns its bytes as `data` without one. `spec` (a JSON
/// string or a dict) says what it is in the words of `read_structure_set` (docs/cli.md, "Structure sets"),
/// `points` and `offsets` are the contours as it gives them (arrays, numpy arrays or lists); the patient,
/// the study and the Frame of Reference come from the images `source_paths`. UIDs that the description
/// doesn't have are made up.
#[pyfunction]
#[pyo3(signature = (spec, source_paths, points, offsets, output_path=None))]
fn write_structure_set(
    py: Python<'_>,
    spec: &Bound<'_, PyAny>,
    source_paths: Vec<PathBuf>,
    points: &Bound<'_, PyAny>,
    offsets: &Bound<'_, PyAny>,
    output_path: Option<PathBuf>,
) -> PyResult<WrittenObject> {
    let (points, offsets) = (doubles_of(points)?, wholes_of(offsets)?);
    write_object(py, spec, source_paths, output_path, |spec, sources| {
        build_structure_set(spec, sources, &ObjectBuildEnv::system(), &points, &offsets)
            .map_err(to_py_err)
    })
}

/// Reads slide annotations (Microscopy Bulk Simple Annotations, 1.2.840.10008.5.1.4.1.1.91.1): `json` is what
/// `dcmnorm --seg-info` prints of them (docs/cli.md, "Slide annotations"), `points` the columns and rows of
/// all points of all shapes, or x, y and z when `dimensions` is 3. Raises `DcmnormError` for any other object.
#[pyfunction]
fn read_annotations(py: Python<'_>, path: PathBuf) -> PyResult<PointObject> {
    read_points(py, path, |object| {
        dcm_read_annotations(object).map(|read| (read.description, read.points, read.offsets))
    })
}

/// Writes slide annotations to `output_path`, or returns their bytes as `data` without one. `spec` (a JSON
/// string or a dict) says what they are in the words of `read_annotations` (docs/cli.md, "Slide
/// annotations"), `points` and `offsets` are the shapes as it gives them (arrays, numpy arrays or lists),
/// `source_paths` the one image that they are on: the base level of the slide. UIDs that the description
/// doesn't have are made up.
#[pyfunction]
#[pyo3(signature = (spec, source_paths, points, offsets, output_path=None))]
fn write_annotations(
    py: Python<'_>,
    spec: &Bound<'_, PyAny>,
    source_paths: Vec<PathBuf>,
    points: &Bound<'_, PyAny>,
    offsets: &Bound<'_, PyAny>,
    output_path: Option<PathBuf>,
) -> PyResult<WrittenObject> {
    let (points, offsets) = (doubles_of(points)?, wholes_of(offsets)?);
    write_object(py, spec, source_paths, output_path, |spec, sources| {
        build_annotations(spec, sources, &ObjectBuildEnv::system(), &points, &offsets)
            .map_err(to_py_err)
    })
}

/// Surfaces of triangles: their description, and all points and triangles in one list each.
#[pyclass(get_all, module = "dcmnorm")]
pub struct SurfaceObject {
    /// The description, a JSON string.
    json: String,
    /// x, y and z of every point: an `array.array` of floats.
    points: PyObject,
    /// Three points for each triangle, counted from 0: an `array.array`.
    triangles: PyObject,
}

/// Reads a surface segmentation (1.2.840.10008.5.1.4.1.1.66.5): `json` is what
/// `dcmnorm --seg-info` prints of it (docs/cli.md, "Surface segmentations"), `points` the x, y and z of all points
/// in patient coordinates (millimetres), `triangles` three points each, counted from 0. Raises
/// `DcmnormError` for any other object.
#[pyfunction]
fn read_surface_segmentation(py: Python<'_>, path: PathBuf) -> PyResult<SurfaceObject> {
    let (json, points, triangles) = py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(&path).map_err(to_py_err)?;
            let read = dcm_read_surface_segmentation(&object).map_err(to_py_err)?;
            let json = serde_json::to_string(&read.description).map_err(to_py_err)?;
            let points = read.points.iter().flat_map(|v| v.to_ne_bytes());
            let triangles = read.triangles.iter().flat_map(|v| v.to_ne_bytes());
            Ok::<(String, Vec<u8>, Vec<u8>), PyErr>((json, points.collect(), triangles.collect()))
        })
    })?;
    Ok(SurfaceObject {
        json,
        points: array_of(py, "f", points)?,
        triangles: array_of(py, "I", triangles)?,
    })
}

/// Writes a surface segmentation to `output_path`, or returns its bytes as `data` without one. `spec` (a
/// JSON string or a dict) says what it is in the words of `read_surface_segmentation` (docs/cli.md, "Surface
/// segmentations"), `points` and `triangles` are the surfaces as it gives them (arrays, flat numpy arrays or
/// lists); the patient, the study and the Frame of Reference come from the images `source_paths`. UIDs that
/// the description doesn't have are made up.
#[pyfunction]
#[pyo3(signature = (spec, source_paths, points, triangles, output_path=None))]
fn write_surface_segmentation(
    py: Python<'_>,
    spec: &Bound<'_, PyAny>,
    source_paths: Vec<PathBuf>,
    points: &Bound<'_, PyAny>,
    triangles: &Bound<'_, PyAny>,
    output_path: Option<PathBuf>,
) -> PyResult<WrittenObject> {
    let (points, triangles) = (floats_of(points)?, wholes_of(triangles)?);
    write_object(py, spec, source_paths, output_path, |spec, sources| {
        build_surface_segmentation(
            spec,
            sources,
            &ObjectBuildEnv::system(),
            &points,
            &triangles,
        )
        .map_err(to_py_err)
    })
}

pub(crate) fn register(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_class::<WrittenObject>()?;
    module.add_class::<PointObject>()?;
    module.add_class::<SurfaceObject>()?;
    module.add_function(wrap_pyfunction!(read_surface_segmentation, module)?)?;
    module.add_function(wrap_pyfunction!(write_surface_segmentation, module)?)?;
    module.add_function(wrap_pyfunction!(write_segmentation, module)?)?;
    module.add_function(wrap_pyfunction!(write_parametric_map, module)?)?;
    module.add_function(wrap_pyfunction!(read_cad_report, module)?)?;
    module.add_function(wrap_pyfunction!(write_cad_report, module)?)?;
    module.add_function(wrap_pyfunction!(read_annotations, module)?)?;
    module.add_function(wrap_pyfunction!(write_annotations, module)?)?;
    module.add_function(wrap_pyfunction!(read_structure_set, module)?)?;
    module.add_function(wrap_pyfunction!(write_structure_set, module)?)?;
    Ok(())
}
