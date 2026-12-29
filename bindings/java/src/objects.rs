//! JNI side of the writers of new objects that are described by JSON (`Dcmnorm.writeSegmentation`,
//! `writeParametricMap`, `writeStructureSet`), and of the readers of those that are made of points.

use std::path::PathBuf;

use dcmnorm::dicom_io::{
    build_annotations, build_cad_report, build_parametric_map_of_values,
    build_segmentation_of_bytes, build_structure_set, build_surface_segmentation, read_annotations,
    read_cad_report, read_dicom_file, read_source_header, read_structure_set,
    read_surface_segmentation, write_new_object, ObjectBuildEnv, PointObjectError, WrittenObject,
};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
use jni::objects::{
    JByteArray, JClass, JDoubleArray, JFloatArray, JIntArray, JObject, JObjectArray, JString,
    JValue,
};
use jni::sys::{jobject, jstring};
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

/// Writes a parametric map of `values`, its frames one after the other.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeWriteParametricMap<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    spec_json: JString<'local>,
    source_paths: JObjectArray<'local>,
    values: JDoubleArray<'local>,
    output_path: JString<'local>,
) -> jobject {
    let env = &mut env;
    let result = Request::read(env, &spec_json, &source_paths, &output_path).and_then(|request| {
        let length = env.get_array_length(&values).map_err(|e| e.to_string())?;
        let mut own = vec![0.0; length as usize];
        env.get_double_array_region(&values, 0, &mut own)
            .map_err(|e| e.to_string())?;
        request.write(|spec, sources| {
            let env = ObjectBuildEnv::system();
            build_parametric_map_of_values(spec, sources, &env, own.len(), |at| own[at])
                .map_err(|e| e.to_string())
        })
    });
    hand_over(env, result)
}

/// Describes a CAD report; returns its JSON form.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadCadReport<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
) -> jstring {
    let result = get_string(&mut env, &file_path).and_then(|path| {
        guarded(|| {
            let object = read_dicom_file(PathBuf::from(path)).map_err(|e| e.to_string())?;
            let report = read_cad_report(&object).map_err(|e| e.to_string())?;
            serde_json::to_string(&report).map_err(|e| e.to_string())
        })
    });
    match result.and_then(|text| env.new_string(text).map_err(|e| e.to_string())) {
        Ok(text) => text.into_raw(),
        Err(message) => throw(&mut env, message),
    }
}

/// Writes a CAD report.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeWriteCadReport<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    spec_json: JString<'local>,
    source_paths: JObjectArray<'local>,
    output_path: JString<'local>,
) -> jobject {
    let result =
        Request::read(&mut env, &spec_json, &source_paths, &output_path).and_then(|request| {
            request.write(|spec, sources| {
                build_cad_report(spec, sources, &ObjectBuildEnv::system())
                    .map_err(|e| e.to_string())
            })
        });
    hand_over(&mut env, result)
}

type Points = (Json, Vec<f64>, Vec<u32>);

/// `PointObject(json, points, offsets)` of the file, or the exception.
fn read_points(
    env: &mut JNIEnv,
    file_path: &JString,
    read: impl FnOnce(&DefaultDicomObject) -> Result<Points, PointObjectError>,
) -> jobject {
    let result = get_string(env, file_path).and_then(|path| {
        guarded(|| {
            let object = read_dicom_file(PathBuf::from(path)).map_err(|e| e.to_string())?;
            let (description, points, offsets) = read(&object).map_err(|e| e.to_string())?;
            let json = serde_json::to_string(&description).map_err(|e| e.to_string())?;
            Ok((json, points, offsets))
        })
    });
    let result = result.and_then(|(json, points, offsets)| {
        let offsets: Vec<i32> = offsets.iter().map(|&v| v as i32).collect();
        let mut make = || -> jni::errors::Result<jobject> {
            let json: JObject = env.new_string(&json)?.into();
            let to_points = env.new_double_array(points.len() as i32)?;
            env.set_double_array_region(&to_points, 0, &points)?;
            let to_offsets = env.new_int_array(offsets.len() as i32)?;
            env.set_int_array_region(&to_offsets, 0, &offsets)?;
            let object = env.new_object(
                "com/pohcee/dcmnorm/PointObject",
                "(Ljava/lang/String;[D[I)V",
                &[
                    JValue::Object(&json),
                    JValue::Object(&to_points),
                    JValue::Object(&to_offsets),
                ],
            )?;
            Ok(object.into_raw())
        };
        make().map_err(|e| e.to_string())
    });
    result.unwrap_or_else(|message| throw(env, message))
}

fn doubles_of(env: &mut JNIEnv, array: &JDoubleArray) -> Result<Vec<f64>, String> {
    let length = env.get_array_length(array).map_err(|e| e.to_string())?;
    let mut values = vec![0.0; length as usize];
    env.get_double_array_region(array, 0, &mut values)
        .map_err(|e| e.to_string())?;
    Ok(values)
}

fn wholes_of(env: &mut JNIEnv, array: &JIntArray) -> Result<Vec<u32>, String> {
    let length = env.get_array_length(array).map_err(|e| e.to_string())?;
    let mut values = vec![0; length as usize];
    env.get_int_array_region(array, 0, &mut values)
        .map_err(|e| e.to_string())?;
    // A negative one is too large, which building refuses.
    Ok(values.into_iter().map(|v| v as u32).collect())
}

/// Writes an object of points: `build` makes it.
fn write_points(
    mut env: JNIEnv,
    (spec_json, source_paths, output_path): (&JString, &JObjectArray, &JString),
    (points, offsets): (&JDoubleArray, &JIntArray),
    build: impl FnOnce(
        &Json,
        &[InMemDicomObject],
        &ObjectBuildEnv,
        &[f64],
        &[u32],
    ) -> Result<DefaultDicomObject, PointObjectError>,
) -> jobject {
    let env = &mut env;
    let result = Request::read(env, spec_json, source_paths, output_path).and_then(|request| {
        let (points, offsets) = (doubles_of(env, points)?, wholes_of(env, offsets)?);
        request.write(|spec, sources| {
            build(spec, sources, &ObjectBuildEnv::system(), &points, &offsets)
                .map_err(|e| e.to_string())
        })
    });
    hand_over(env, result)
}

#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadStructureSet<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
) -> jobject {
    read_points(&mut env, &file_path, |object| {
        read_structure_set(object).map(|set| (set.description, set.points, set.offsets))
    })
}

#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeWriteStructureSet<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
    spec_json: JString<'local>,
    source_paths: JObjectArray<'local>,
    points: JDoubleArray<'local>,
    offsets: JIntArray<'local>,
    output_path: JString<'local>,
) -> jobject {
    write_points(
        env,
        (&spec_json, &source_paths, &output_path),
        (&points, &offsets),
        build_structure_set,
    )
}

#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadAnnotations<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
) -> jobject {
    read_points(&mut env, &file_path, |object| {
        read_annotations(object).map(|read| (read.description, read.points, read.offsets))
    })
}

#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeWriteAnnotations<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
    spec_json: JString<'local>,
    source_paths: JObjectArray<'local>,
    points: JDoubleArray<'local>,
    offsets: JIntArray<'local>,
    output_path: JString<'local>,
) -> jobject {
    write_points(
        env,
        (&spec_json, &source_paths, &output_path),
        (&points, &offsets),
        build_annotations,
    )
}

/// `SurfaceObject(json, points, triangles)` of the file, or the exception.
#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeReadSurfaceSegmentation<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    file_path: JString<'local>,
) -> jobject {
    let env = &mut env;
    let result = get_string(env, &file_path).and_then(|path| {
        guarded(|| {
            let object = read_dicom_file(PathBuf::from(path)).map_err(|e| e.to_string())?;
            read_surface_segmentation(&object).map_err(|e| e.to_string())
        })
    });
    let result = result.and_then(|read| {
        let triangles: Vec<i32> = read.triangles.iter().map(|&v| v as i32).collect();
        let mut make = || -> jni::errors::Result<jobject> {
            let json: JObject = env.new_string(read.description.to_string())?.into();
            let to_points = env.new_float_array(read.points.len() as i32)?;
            env.set_float_array_region(&to_points, 0, &read.points)?;
            let to_triangles = env.new_int_array(triangles.len() as i32)?;
            env.set_int_array_region(&to_triangles, 0, &triangles)?;
            let object = env.new_object(
                "com/pohcee/dcmnorm/SurfaceObject",
                "(Ljava/lang/String;[F[I)V",
                &[
                    JValue::Object(&json),
                    JValue::Object(&to_points),
                    JValue::Object(&to_triangles),
                ],
            )?;
            Ok(object.into_raw())
        };
        make().map_err(|e| e.to_string())
    });
    result.unwrap_or_else(|message| throw(env, message))
}

#[no_mangle]
pub extern "system" fn Java_com_pohcee_dcmnorm_Dcmnorm_nativeWriteSurfaceSegmentation<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    spec_json: JString<'local>,
    source_paths: JObjectArray<'local>,
    points: JFloatArray<'local>,
    triangles: JIntArray<'local>,
    output_path: JString<'local>,
) -> jobject {
    let env = &mut env;
    let result = Request::read(env, &spec_json, &source_paths, &output_path).and_then(|request| {
        let length = env.get_array_length(&points).map_err(|e| e.to_string())?;
        let mut own = vec![0.0; length as usize];
        env.get_float_array_region(&points, 0, &mut own)
            .map_err(|e| e.to_string())?;
        let triangles = wholes_of(env, &triangles)?;
        request.write(|spec, sources| {
            let env = ObjectBuildEnv::system();
            build_surface_segmentation(spec, sources, &env, &own, &triangles)
                .map_err(|e| e.to_string())
        })
    });
    hand_over(env, result)
}
