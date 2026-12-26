//! JNI side of the writers of new objects that are described by JSON: `Dcmnorm.writeSegmentation`.

use std::path::PathBuf;

use dcmnorm::dicom_io::{
    build_segmentation_of_bytes, read_source_header, write_new_object, ObjectBuildEnv,
    WrittenObject,
};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use jni::objects::{JByteArray, JClass, JObject, JObjectArray, JString, JValue};
use jni::sys::jobject;
use jni::JNIEnv;
use serde_json::Value as Json;

use crate::{get_string, guarded, throw};

/// What every writer is given: the description, the images' paths and where to write.
struct Request {
    spec_json: String,
    source_paths: Vec<PathBuf>,
    output_path: Option<PathBuf>,
}

impl Request {
    fn read(
        env: &mut JNIEnv,
        spec_json: &JString,
        source_paths: &JObjectArray,
        output_path: &JString,
    ) -> Result<Self, String> {
        let count = env
            .get_array_length(source_paths)
            .map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        for at in 0..count {
            let path = env
                .get_object_array_element(source_paths, at)
                .map_err(|e| e.to_string())?;
            let path = env.auto_local(JString::from(path));
            paths.push(PathBuf::from(get_string(env, &path)?));
        }
        Ok(Self {
            spec_json: get_string(env, spec_json)?,
            source_paths: paths,
            output_path: if output_path.is_null() {
                None
            } else {
                Some(PathBuf::from(get_string(env, output_path)?))
            },
        })
    }

    fn write(
        &self,
        build: impl FnOnce(&Json, &[InMemDicomObject]) -> Result<DefaultDicomObject, String>,
    ) -> Result<WrittenObject, String> {
        guarded(|| {
            let spec: Json = serde_json::from_str(&self.spec_json)
                .map_err(|e| format!("spec is not valid JSON: {e}"))?;
            let sources = self
                .source_paths
                .iter()
                .map(|path| {
                    read_source_header(path).map_err(|e| format!("{}: {e}", path.display()))
                })
                .collect::<Result<Vec<_>, _>>()?;
            let object = build(&spec, &sources)?;
            write_new_object(object, self.output_path.as_deref()).map_err(|e| e.to_string())
        })
    }
}

/// `WrittenObject(sopInstanceUid, seriesInstanceUid, data)`, or the exception.
fn hand_over(env: &mut JNIEnv, result: Result<WrittenObject, String>) -> jobject {
    let result = result.and_then(|written| {
        let mut make = || -> jni::errors::Result<jobject> {
            let sop: JObject = env.new_string(&written.sop_instance_uid)?.into();
            let series: JObject = env.new_string(&written.series_instance_uid)?.into();
            let data: JObject = match &written.data {
                Some(bytes) => env.byte_array_from_slice(bytes)?.into(),
                None => JObject::null(),
            };
            let object = env.new_object(
                "com/pohcee/dcmnorm/WrittenObject",
                "(Ljava/lang/String;Ljava/lang/String;[B)V",
                &[
                    JValue::Object(&sop),
                    JValue::Object(&series),
                    JValue::Object(&data),
                ],
            )?;
            Ok(object.into_raw())
        };
        make().map_err(|e| e.to_string())
    });
    result.unwrap_or_else(|message| throw(env, message))
}

/// Writes a segmentation of `data`, its frames one after the other.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeWriteSegmentation<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    spec_json: JString<'local>,
    source_paths: JObjectArray<'local>,
    data: JByteArray<'local>,
    output_path: JString<'local>,
) -> jobject {
    let result =
        Request::read(&mut env, &spec_json, &source_paths, &output_path).and_then(|request| {
            let data = env.convert_byte_array(&data).map_err(|e| e.to_string())?;
            request.write(|spec, sources| {
                build_segmentation_of_bytes(spec, sources, &ObjectBuildEnv::system(), &data)
                    .map_err(|e| e.to_string())
            })
        });
    hand_over(&mut env, result)
}
