//! The writers of new objects that are described by JSON: `writeSegmentation`.

use std::path::PathBuf;

use dcmnorm::dicom_io::{
    build_segmentation_of_bytes, read_source_header, write_new_object, ObjectBuildEnv,
    WrittenObject as DcmWrittenObject,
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
