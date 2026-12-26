//! The writers of new objects that are described by JSON: `write_segmentation`.

use std::path::PathBuf;

use ::dcmnorm::dicom_io::{
    build_segmentation_of_bytes, read_source_header, write_new_object, ObjectBuildEnv,
};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use pyo3::prelude::*;
use pyo3::pybacked::PyBackedBytes;
use pyo3::types::{PyBytes, PyString};
use serde_json::Value as Json;

use crate::{guarded, to_py_err, DcmnormError};

/// A new object that `write_segmentation` wrote.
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

pub(crate) fn register(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_class::<WrittenObject>()?;
    module.add_function(wrap_pyfunction!(write_segmentation, module)?)?;
    Ok(())
}
