use std::collections::HashMap;
use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use pyo3::create_exception;
use pyo3::exceptions::PyException;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict};

use ::dcmnorm::dicom_io::{
    apply_filter_to_object, build_volume as dcm_build_volume, dataset_from_standard_json,
    dicom_file_to_json, echo_scu as dcm_echo_scu, find_keys_json as dcm_find_keys_json,
    find_matches_json as dcm_find_matches_json,
    find_outcome_from_json as dcm_find_outcome_from_json,
    find_page_from_json as dcm_find_page_from_json,
    find_page_request_json as dcm_find_page_request_json,
    find_request_json as dcm_find_request_json, find_scu as dcm_find_scu,
    find_scu_dataset as dcm_find_scu_dataset, move_scu as dcm_move_scu,
    normalized_outcome_from_json as dcm_normalized_outcome_from_json,
    normalized_request_json as dcm_normalized_request_json, normalized_scu as dcm_normalized_scu,
    normalized_scu_request_from_json as dcm_normalized_scu_request_from_json,
    normalized_scu_response_json as dcm_normalized_scu_response_json,
    pack_dicom_frame_stack_texture as dcm_pack_dicom_frame_stack_texture,
    pack_dicom_frame_texture as dcm_pack_dicom_frame_texture,
    pack_volume_texture as dcm_pack_volume_texture, parse_filter_requests,
    probe_dicom_file_for_sop_class_uid, read_dcmnorm_object_for_filter, read_dicom_file,
    read_dicom_json_with_options, reformat_plane as dcm_reformat_plane, remove_attribute_path,
    remove_private_tags_inplace, render_dicom_frame as dcm_render_dicom_frame,
    set_attributes_from_map, start_scp as dcm_start_scp,
    store_refusal_json as dcm_store_refusal_json, store_scu as dcm_store_scu, transcode_dicom_file,
    video_conversion_note as dcm_video_conversion_note,
    video_frame_count_note as dcm_video_frame_count_note, write_dicom_file,
    write_dicom_json_with_options, write_dicomdir as dcm_write_dicomdir,
    AssociationInfo as DcmAssociationInfo, CancelMode as DcmCancelMode, CancelSignal,
    DicomJsonBulkDataMode, DicomJsonFormat, DicomJsonKeyStyle, DicomJsonReadOptions,
    DicomJsonWriteOptions, DicomScp, DicomdirEntry as DcmDicomdirEntry,
    DicomdirOptions as DcmDicomdirOptions, DimseLogger, EchoScuOptions as DcmEchoScuOptions,
    FindInformationModel as DcmFindInformationModel, FindJsonNaming as DcmFindJsonNaming,
    FindMatchOptions as DcmFindMatchOptions, FindNegotiation as DcmFindNegotiation,
    FindOutcome as DcmFindOutcome, FindPage as DcmFindPage, FindPageRequest as DcmFindPageRequest,
    FindRequest as DcmFindRequest, FindScuOptions as DcmFindScuOptions,
    Interpolation as DcmInterpolation, MoveScuOptions as DcmMoveScuOptions,
    NormalizedOutcome as DcmNormalizedOutcome, NormalizedRequest as DcmNormalizedRequest,
    NormalizedScuOptions as DcmNormalizedScuOptions, OverlaySummary as DcmOverlaySummary,
    PlaneParams as DcmPlaneParams, QueryRetrieveLevel as DcmQueryRetrieveLevel,
    RenderOutputFormat as DcmRenderOutputFormat, RenderPipelineOptions as DcmRenderPipelineOptions,
    ScpHandlers as DcmScpHandlers, ScpOptions as DcmScpOptions,
    SlabProjection as DcmSlabProjection, StoreRefusal as DcmStoreRefusal,
    StoreScuOptions as DcmStoreScuOptions, TextureCompression as DcmTextureCompression,
    TextureMeta as DcmTextureMeta, Volume as DcmVolume,
};
// Volume rendering (render_volume / render_volume_pixels), kept in its own import list.
use ::dcmnorm::dicom_io::{
    describe_wsi_files as dcm_describe_wsi_files,
    describe_wsi_layout_files as dcm_describe_wsi_layout_files,
    plane_params_for_region as dcm_plane_params_for_region, render_volume as dcm_render_volume,
    render_volume_pixels as dcm_render_volume_pixels, render_wsi_files as dcm_render_wsi_files,
    resolve_volume_render_params as dcm_resolve_volume_render_params,
    wsi_layout_json as dcm_wsi_layout_json, Region as DcmRegion,
    VolumeRenderOptions as DcmVolumeRenderOptions, WsiLevelInfo as DcmWsiLevelInfo,
    WsiRenderOptions as DcmWsiRenderOptions, DEFAULT_WSI_MAX_OUTPUT_PIXELS,
};
#[cfg(feature = "video-codec")]
use ::dcmnorm::dicom_io::{
    render_dicom_movie as dcm_render_dicom_movie, MovieFormat as DcmMovieFormat,
};

create_exception!(dcmnorm, DcmnormError, PyException);

mod dataset;
mod frames;
mod objects;

fn to_py_err(err: impl std::fmt::Display) -> PyErr {
    DcmnormError::new_err(err.to_string())
}

// DICOM files arrive from arbitrary, sometimes-malformed vendor equipment. A subprocess-based
// CLI call fails in isolation when one is bad; an in-process native extension does not get that
// for free, so every entry point runs through catch_unwind and turns a panic into a raised
// DcmnormError instead of taking the whole Python process down with it - mirrors `guarded()` in
// the Node bindings (`bindings/node/src/lib.rs`).
fn guarded<T>(f: impl FnOnce() -> PyResult<T>) -> PyResult<T> {
    match panic::catch_unwind(AssertUnwindSafe(f)) {
        Ok(result) => result,
        Err(payload) => {
            let message = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "dcmnorm panicked while processing this file".to_string());
            Err(DcmnormError::new_err(format!(
                "dcmnorm internal error: {message}"
            )))
        }
    }
}

fn parse_json_format(value: Option<&str>) -> PyResult<DicomJsonFormat> {
    match value {
        None | Some("flat") => Ok(DicomJsonFormat::Flat),
        Some("standard") => Ok(DicomJsonFormat::Standard),
        Some(other) => Err(DcmnormError::new_err(format!(
            "invalid format '{other}'; expected 'flat' or 'standard'"
        ))),
    }
}

fn parse_key_style(value: Option<&str>) -> PyResult<DicomJsonKeyStyle> {
    match value {
        None | Some("name") => Ok(DicomJsonKeyStyle::Name),
        Some("hex") => Ok(DicomJsonKeyStyle::Hex),
        Some(other) => Err(DcmnormError::new_err(format!(
            "invalid key_style '{other}'; expected 'name' or 'hex'"
        ))),
    }
}

// The dcmnorm CLI's --bulk-data flag defaults to Uri (a small "?offset=..&length=.." reference),
// overriding DicomJsonWriteOptions::default()'s InlineBinary at the CLI layer - so callers here
// need the same override, not the library default, or PixelData ends up fully base64-inlined
// (~1000x larger output for a typical image) instead of referenced. Mirrors the Node bindings.
fn parse_bulk_data_mode(value: Option<&str>) -> PyResult<DicomJsonBulkDataMode> {
    match value {
        None | Some("uri") => Ok(DicomJsonBulkDataMode::Uri),
        Some("inline") => Ok(DicomJsonBulkDataMode::InlineBinary),
        Some(other) => Err(DcmnormError::new_err(format!(
            "invalid bulk_data '{other}'; expected 'uri' or 'inline'"
        ))),
    }
}

fn parse_render_output_format(
    value: Option<&str>,
) -> PyResult<(DcmRenderOutputFormat, &'static str)> {
    match value {
        None | Some("jpeg") | Some("jpg") => Ok((DcmRenderOutputFormat::Jpeg, "image/jpeg")),
        Some("png") => Ok((DcmRenderOutputFormat::Png, "image/png")),
        Some(other) => Err(DcmnormError::new_err(format!(
            "invalid format '{other}'; expected 'jpeg' or 'png'"
        ))),
    }
}

/// Parses `"#RRGGBB"` or `"R,G,B"` into an `[R, G, B]` byte triple.
fn parse_render_color(value: &str) -> PyResult<[u8; 3]> {
    let trimmed = value.trim();

    if let Some(hex) = trimmed.strip_prefix('#') {
        if hex.len() != 6 {
            return Err(DcmnormError::new_err(format!(
                "invalid color '{value}'; hex color must be #RRGGBB"
            )));
        }
        // Six ASCII hex digits before slicing: a multi-byte character would otherwise make the
        // byte ranges below split it (a panic), and from_str_radix alone accepts a '+' sign.
        if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(DcmnormError::new_err(format!(
                "invalid color '{value}'; not a valid hex color"
            )));
        }
        let channel = |range: std::ops::Range<usize>| {
            u8::from_str_radix(&hex[range], 16).map_err(|_| {
                DcmnormError::new_err(format!("invalid color '{value}'; not a valid hex color"))
            })
        };
        return Ok([channel(0..2)?, channel(2..4)?, channel(4..6)?]);
    }

    let parts: Vec<&str> = trimmed.split(',').collect();
    if parts.len() != 3 {
        return Err(DcmnormError::new_err(format!(
            "invalid color '{value}'; expected R,G,B (0-255 each) or #RRGGBB"
        )));
    }
    let mut channels = [0u8; 3];
    for (index, part) in parts.iter().enumerate() {
        channels[index] = part.trim().parse::<u8>().map_err(|_| {
            DcmnormError::new_err(format!(
                "invalid color '{value}'; expected R,G,B (0-255 each) or #RRGGBB"
            ))
        })?;
    }
    Ok(channels)
}

fn overlay_pipeline_fields(
    show_overlays: Option<bool>,
    overlay_index: Option<u32>,
    overlay_color: Option<&str>,
) -> PyResult<(bool, Option<usize>, [u8; 3])> {
    let color = overlay_color
        .map(parse_render_color)
        .transpose()?
        .unwrap_or([0, 255, 0]);
    Ok((
        show_overlays.unwrap_or(true),
        overlay_index.map(|value| value as usize),
        color,
    ))
}

fn parse_interpolation(value: Option<&str>) -> PyResult<DcmInterpolation> {
    match value {
        None | Some("trilinear") => Ok(DcmInterpolation::Trilinear),
        Some("nearest") => Ok(DcmInterpolation::Nearest),
        Some(other) => Err(DcmnormError::new_err(format!(
            "invalid interpolation '{other}'; expected 'trilinear' or 'nearest'"
        ))),
    }
}

fn parse_slab_projection(value: Option<&str>) -> PyResult<DcmSlabProjection> {
    match value {
        None | Some("mip") => Ok(DcmSlabProjection::MaximumIntensity),
        Some("minip") => Ok(DcmSlabProjection::MinimumIntensity),
        Some("average") => Ok(DcmSlabProjection::Average),
        Some(other) => Err(DcmnormError::new_err(format!(
            "invalid slab_projection '{other}'; expected 'mip', 'minip', or 'average'"
        ))),
    }
}

fn parse_texture_compression(value: Option<&str>) -> PyResult<DcmTextureCompression> {
    match value {
        None | Some("gzip") => Ok(DcmTextureCompression::Gzip),
        Some("none") => Ok(DcmTextureCompression::None),
        Some(other) => Err(DcmnormError::new_err(format!(
            "invalid compression '{other}'; expected 'gzip' or 'none'"
        ))),
    }
}

/// `region=(x, y, width, height)` (any 4-int sequence) -> `Region`. `x`/`y` may be negative; a
/// region partly outside the image is clamped, an empty or fully outside one raises.
pub(crate) fn parse_region(value: Option<Vec<i64>>) -> PyResult<Option<DcmRegion>> {
    let Some(values) = value else {
        return Ok(None);
    };
    let [x, y, width, height] = values.as_slice() else {
        return Err(DcmnormError::new_err(
            "region must be a sequence of 4 integers (x, y, width, height)",
        ));
    };
    let size = |value: i64, name: &str| {
        u32::try_from(value)
            .ok()
            .filter(|value| *value > 0)
            .ok_or_else(|| {
                DcmnormError::new_err(format!("region {name} must be a positive integer"))
            })
    };
    Ok(Some(DcmRegion::new(
        *x,
        *y,
        size(*width, "width")?,
        size(*height, "height")?,
    )))
}

fn region_tuple(region: DcmRegion) -> (i64, i64, u32, u32) {
    (region.x, region.y, region.width, region.height)
}

fn parse_vec3(values: Vec<f64>, field_name: &'static str) -> PyResult<[f64; 3]> {
    if values.len() != 3 {
        return Err(DcmnormError::new_err(format!(
            "{field_name} must have exactly 3 values (x, y, z)"
        )));
    }
    Ok([values[0], values[1], values[2]])
}

// -------------------------------------------------------------------------------------------
// Core: read_tags / read_json / write_json / edit_tags / transcode / check_dicom
// -------------------------------------------------------------------------------------------

/// Reads only the requested tags from a DICOM file, stopping as soon as the highest one has been
/// parsed. Mirrors `dcmnorm --filter ... --format flat --keys hex`. Keys accept DICOM keywords
/// (`StudyInstanceUID`) or tag expressions (`(0020,000D)`); the returned JSON is keyed by bare
/// hex tag (`"0020000D"`). Returns a JSON string - parse it Python-side (`json.loads`).
#[pyfunction]
fn read_tags(py: Python<'_>, file_path: String, tags: Vec<String>) -> PyResult<String> {
    py.allow_threads(|| {
        guarded(|| {
            let path = PathBuf::from(file_path);
            let requests = parse_filter_requests(&tags).map_err(to_py_err)?;
            let mut object = read_dcmnorm_object_for_filter(&path, &requests).map_err(to_py_err)?;
            apply_filter_to_object(&mut object, &requests);
            write_dicom_json_with_options(
                &object,
                DicomJsonWriteOptions {
                    format: DicomJsonFormat::Flat,
                    key_style: DicomJsonKeyStyle::Hex,
                    bulk_data_mode: DicomJsonBulkDataMode::Uri,
                    ..Default::default()
                },
            )
            .map_err(to_py_err)
        })
    })
}

/// Reads the full DICOM dataset as JSON. Mirrors plain `dcmnorm file.dcm` (flat/name keys, bulk
/// data as a URI reference, by default) or `format="standard", key_style="hex",
/// bulk_data="inline"`. `bulk_data` defaults to `"uri"` (matching the CLI), not the Rust
/// library's own default of inline-embedding - getting this wrong makes a huge difference:
/// `"inline"` base64-embeds elements like `PixelData` directly, ~1000x larger output for a
/// typical image, instead of a small `"?offset=..&length=.."` reference. `omit_keyword_vm=True`
/// drops the non-standard `Keyword` and `VM` members from `format="standard"` output.
#[pyfunction]
#[pyo3(signature = (file_path, format=None, key_style=None, bulk_data=None, omit_keyword_vm=false))]
fn read_json(
    py: Python<'_>,
    file_path: String,
    format: Option<String>,
    key_style: Option<String>,
    bulk_data: Option<String>,
    omit_keyword_vm: bool,
) -> PyResult<String> {
    let format = parse_json_format(format.as_deref())?;
    let key_style = parse_key_style(key_style.as_deref())?;
    let bulk_data_mode = parse_bulk_data_mode(bulk_data.as_deref())?;
    py.allow_threads(|| {
        guarded(|| {
            let path = PathBuf::from(file_path);
            dicom_file_to_json(
                &path,
                DicomJsonWriteOptions {
                    format,
                    key_style,
                    bulk_data_mode,
                    omit_keyword_vm,
                    ..Default::default()
                },
            )
            .map_err(to_py_err)
        })
    })
}

/// Writes a DICOM file from JSON (flat or standard format, auto never guessed - pass the same
/// `format` used to read it). Mirrors `dcmnorm dataset.json out.dcm`. `bulk_data_source_path`
/// resolves `"?offset=..&length=.."` BulkDataURIs (`read_json`'s default `"uri"` bulk_data mode
/// emits these for bulk elements already in the source file) against that file's bytes - mirrors
/// the CLI's `--bulk-data-source`.
#[pyfunction]
#[pyo3(signature = (json, output_path, format=None, bulk_data_source_path=None))]
fn write_json(
    py: Python<'_>,
    json: String,
    output_path: String,
    format: Option<String>,
    bulk_data_source_path: Option<String>,
) -> PyResult<()> {
    let format = parse_json_format(format.as_deref())?;
    py.allow_threads(|| {
        guarded(|| {
            let bulk_data_source = bulk_data_source_path
                .as_ref()
                .map(std::fs::read)
                .transpose()
                .map_err(to_py_err)?;

            let mut object = read_dicom_json_with_options(
                &json,
                DicomJsonReadOptions {
                    format,
                    bulk_data_source: bulk_data_source.as_deref(),
                },
            )
            .map_err(to_py_err)?;

            write_dicom_file(&mut object, PathBuf::from(output_path)).map_err(to_py_err)
        })
    })
}

/// Sets/removes DICOM attributes, optionally stripping private tags. Mirrors `dcmnorm --set
/// KEY=VALUE --remove KEY --remove-private-tags`. Writes back to `file_path` in place unless
/// `output_path` is given. `set` is a dict of `{key: value}`; a key is a keyword, a tag or a path
/// into sequences (`Seq.Keyword`, `Seq[0].Keyword`).
#[pyfunction]
#[pyo3(signature = (file_path, output_path=None, set=None, remove=None, remove_private_tags=None))]
fn edit_tags(
    py: Python<'_>,
    file_path: String,
    output_path: Option<String>,
    set: Option<HashMap<String, String>>,
    remove: Option<Vec<String>>,
    remove_private_tags: Option<bool>,
) -> PyResult<()> {
    let output_path = output_path.unwrap_or_else(|| file_path.clone());
    let sets = set.unwrap_or_default();
    let removes = remove.unwrap_or_default();
    let remove_private_tags = remove_private_tags.unwrap_or(false);

    py.allow_threads(|| {
        guarded(|| {
            let mut object = read_dicom_file(PathBuf::from(&file_path)).map_err(to_py_err)?;

            set_attributes_from_map(&mut object, &sets).map_err(to_py_err)?;

            for key in &removes {
                remove_attribute_path(&mut object, key).map_err(to_py_err)?;
            }

            if remove_private_tags {
                remove_private_tags_inplace(&mut object);
            }

            write_dicom_file(&mut object, PathBuf::from(&output_path)).map_err(to_py_err)
        })
    })
}

/// Transcodes a DICOM file to the given transfer syntax UID. Mirrors `dcmnorm --transfer-syntax
/// UID in.dcm out.dcm`.
#[pyfunction]
fn transcode(
    py: Python<'_>,
    file_path: String,
    output_path: String,
    transfer_syntax_uid: String,
) -> PyResult<()> {
    py.allow_threads(|| {
        guarded(|| {
            transcode_dicom_file(
                PathBuf::from(file_path),
                PathBuf::from(output_path),
                &transfer_syntax_uid,
            )
            .map_err(to_py_err)
        })
    })
}

/// Reports whether a file looks like valid DICOM. Mirrors `dcmnorm --check-dicom`.
#[pyfunction]
fn check_dicom(py: Python<'_>, file_path: String) -> bool {
    py.allow_threads(|| {
        panic::catch_unwind(AssertUnwindSafe(|| {
            probe_dicom_file_for_sop_class_uid(PathBuf::from(file_path))
        }))
        .ok()
        .and_then(|result| result.ok())
        .unwrap_or(false)
    })
}

/// What to know before relying on the frames of a video file: that NumberOfFrames is not the number
/// of frames the video stream holds (the number that counts when the video is converted or
/// rendered), that per-frame attributes describe another number, that only one view of a stereo
/// video is read or each frame holds both, or that the video is incomplete. Returns the text, or
/// `None` if there is nothing to say, the file is no video, or its video stream can't be read. An
/// unreadable file raises `DcmnormError`.
///
/// The frames are counted without decoding them.
#[pyfunction]
fn video_frame_count_note(py: Python<'_>, file_path: String) -> PyResult<Option<String>> {
    py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(PathBuf::from(file_path)).map_err(to_py_err)?;
            Ok(dcm_video_frame_count_note(&object))
        })
    })
}

/// What converting a file to `transfer_syntax_uid` changes for good: H.264 (`.102`, `.104`) makes
/// colour of grey video, with the file's window fixed in or, if it shows next to nothing, ignored,
/// and an odd Rows or Columns grows by one. Also says if the SOP Class allows grey only, so that
/// strict readers may refuse the result.
/// Returns the text, or `None` if there is nothing of the kind to say; whether the conversion works
/// is told by doing it. An unreadable file raises `DcmnormError`.
///
/// Only grey video with a window has to be decoded for this.
#[pyfunction]
fn video_conversion_note(
    py: Python<'_>,
    file_path: String,
    transfer_syntax_uid: String,
) -> PyResult<Option<String>> {
    py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(PathBuf::from(file_path)).map_err(to_py_err)?;
            Ok(dcm_video_conversion_note(&object, &transfer_syntax_uid))
        })
    })
}

// -------------------------------------------------------------------------------------------
// DICOMDIR: write_dicomdir
// -------------------------------------------------------------------------------------------

/// One file of the File-set for `write_dicomdir`: its File ID plus its header, either as DICOM
/// JSON (`json`) or a file to read it from (`path`; pixel data isn't loaded). Give exactly one of
/// `json` and `path`. `write_dicomdir` also accepts a plain dict with these keys.
#[pyclass(get_all)]
#[derive(Clone)]
struct DicomdirEntry {
    /// File ID components, e.g. `["DICOM", "ST000001", "SE000001", "IM000001"]`: 1-8 components
    /// of 1-8 characters from A-Z, 0-9 and _ (PS3.10 8.2).
    file_id: Vec<String>,
    /// The referenced file's DICOM JSON (what `read_json` returns; BulkDataURI elements are
    /// ignored).
    json: Option<String>,
    /// 'flat' (default, `read_json`'s default) or 'standard', for `json`.
    format: Option<String>,
    /// A DICOM file to read the header from instead of `json`.
    path: Option<String>,
    /// The referenced file's transfer syntax. With `json`, defaults to the JSON's
    /// TransferSyntaxUID (0002,0010), else Explicit VR Little Endian; with `path`, the file's.
    transfer_syntax_uid: Option<String>,
}

#[pymethods]
impl DicomdirEntry {
    #[new]
    #[pyo3(signature = (file_id, json=None, format=None, path=None, transfer_syntax_uid=None))]
    fn new(
        file_id: Vec<String>,
        json: Option<String>,
        format: Option<String>,
        path: Option<String>,
        transfer_syntax_uid: Option<String>,
    ) -> Self {
        DicomdirEntry {
            file_id,
            json,
            format,
            path,
            transfer_syntax_uid,
        }
    }

    fn __repr__(&self) -> String {
        let source = match (&self.path, &self.json) {
            (Some(path), _) => format!("path={path:?}"),
            (None, Some(_)) => "json=...".to_owned(),
            (None, None) => "no source".to_owned(),
        };
        format!("DicomdirEntry(file_id={:?}, {source})", self.file_id)
    }
}

/// Lets `write_dicomdir` take `DicomdirEntry` objects or plain dicts with the same keys.
struct DicomdirEntryArg(DicomdirEntry);

impl<'py> FromPyObject<'py> for DicomdirEntryArg {
    fn extract_bound(value: &Bound<'py, PyAny>) -> PyResult<Self> {
        if let Ok(entry) = value.downcast::<DicomdirEntry>() {
            return Ok(DicomdirEntryArg(entry.borrow().clone()));
        }
        let dict = value.downcast::<PyDict>().map_err(|_| {
            pyo3::exceptions::PyTypeError::new_err(
                "DICOMDIR entries must be DicomdirEntry objects or dicts",
            )
        })?;
        const KEYS: [&str; 5] = ["file_id", "json", "format", "path", "transfer_syntax_uid"];
        for key in dict.keys() {
            let key: String = key.extract()?;
            if !KEYS.contains(&key.as_str()) {
                return Err(DcmnormError::new_err(format!(
                    "unknown DICOMDIR entry key '{key}'; expected one of {}",
                    KEYS.join(", ")
                )));
            }
        }
        let optional = |key: &str| -> PyResult<Option<String>> {
            match dict.get_item(key)? {
                Some(item) if !item.is_none() => Ok(Some(item.extract()?)),
                _ => Ok(None),
            }
        };
        let file_id: Vec<String> = match dict.get_item("file_id")? {
            Some(item) => item.extract()?,
            None => return Err(DcmnormError::new_err("DICOMDIR entry is missing 'file_id'")),
        };
        Ok(DicomdirEntryArg(DicomdirEntry {
            file_id,
            json: optional("json")?,
            format: optional("format")?,
            path: optional("path")?,
            transfer_syntax_uid: optional("transfer_syntax_uid")?,
        }))
    }
}

#[pyclass(get_all)]
#[derive(Clone)]
struct DicomdirRecordCount {
    /// Directory Record Type, e.g. "IMAGE".
    record_type: String,
    count: u32,
}

#[pymethods]
impl DicomdirRecordCount {
    fn __repr__(&self) -> String {
        format!(
            "DicomdirRecordCount(record_type={:?}, count={})",
            self.record_type, self.count
        )
    }
}

/// A value `write_dicomdir` made up (or copied from another attribute) for a Type 1 key the
/// instances lacked (IHE RAD TF-2 Table 4.47.4-1).
#[pyclass(get_all)]
#[derive(Clone)]
struct DicomdirSynthesized {
    /// e.g. "STUDY".
    record_type: String,
    /// The Study/Series/SOP Instance UID; for PATIENT the patient's name, or "patient of study
    /// <UID>" when the patient has no name either.
    entity: String,
    /// Attribute keyword, e.g. "StudyID".
    attribute: String,
    value: String,
    /// Keyword of the instance attribute it was copied from, if any (e.g. "SeriesDate").
    source: Option<String>,
}

#[pymethods]
impl DicomdirSynthesized {
    fn __repr__(&self) -> String {
        format!(
            "DicomdirSynthesized(record_type={:?}, entity={:?}, attribute={:?}, value={:?}, source={:?})",
            self.record_type, self.entity, self.attribute, self.value, self.source
        )
    }
}

#[pyclass(get_all)]
struct WriteDicomdirResult {
    /// Total Directory Records written.
    records: u32,
    /// Records per Directory Record Type, in first-seen order.
    record_types: Vec<DicomdirRecordCount>,
    synthesized: Vec<DicomdirSynthesized>,
    warnings: Vec<String>,
}

#[pymethods]
impl WriteDicomdirResult {
    /// `record_types` as a `{record_type: count}` dict (insertion order = first-seen order).
    fn record_counts<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        let dict = PyDict::new(py);
        for count in &self.record_types {
            dict.set_item(&count.record_type, count.count)?;
        }
        Ok(dict)
    }

    fn __repr__(&self) -> String {
        format!(
            "WriteDicomdirResult(records={}, record_types={:?}, synthesized={}, warnings={})",
            self.records,
            self.record_types
                .iter()
                .map(|c| (c.record_type.as_str(), c.count))
                .collect::<Vec<_>>(),
            self.synthesized.len(),
            self.warnings.len()
        )
    }
}

/// Writes a DICOMDIR (Media Storage Directory, Explicit VR Little Endian) for a File-set to
/// `output_path`: PATIENT > STUDY > SERIES > one record per entry, its type from the SOP Class
/// (IMAGE, SR DOCUMENT, KEY OBJECT DOC, PRESENTATION, ENCAP DOC, ...; PS3.3 F.5). `entries` are
/// `DicomdirEntry` objects or dicts with the same keys. Type 1 keys the instances lack are
/// synthesized and reported in `synthesized`. Raises `DcmnormError` for bad File IDs / File-set
/// IDs, a Patient ID shared by two patients, a study under two patients, a series in two
/// studies, duplicate files or SOP Instance UIDs. Mirrors `dcmnorm dicomdir ROOT`, which scans a
/// directory instead of taking entries.
#[pyfunction]
#[pyo3(signature = (entries, output_path, file_set_id=None, sop_instance_uid=None))]
fn write_dicomdir(
    py: Python<'_>,
    entries: Vec<DicomdirEntryArg>,
    output_path: String,
    file_set_id: Option<String>,
    sop_instance_uid: Option<String>,
) -> PyResult<WriteDicomdirResult> {
    let entries: Vec<DicomdirEntry> = entries.into_iter().map(|entry| entry.0).collect();
    let formats = entries
        .iter()
        .map(|entry| parse_json_format(entry.format.as_deref()))
        .collect::<PyResult<Vec<_>>>()?;
    let options = DcmDicomdirOptions {
        file_set_id: file_set_id.unwrap_or_default(),
        sop_instance_uid,
        creation_date: None,
    };
    let report = py.allow_threads(|| {
        guarded(|| {
            let mut built = Vec::with_capacity(entries.len());
            for (entry, format) in entries.iter().zip(formats) {
                let file_id = entry.file_id.clone();
                let one = match (&entry.json, &entry.path) {
                    (Some(json), None) => DcmDicomdirEntry::from_json(
                        file_id,
                        json,
                        format,
                        entry.transfer_syntax_uid.as_deref(),
                    )
                    .map_err(to_py_err)?,
                    (None, Some(path)) => {
                        let mut one =
                            DcmDicomdirEntry::from_file(file_id, path).map_err(to_py_err)?;
                        if let Some(ts) = entry
                            .transfer_syntax_uid
                            .as_deref()
                            .filter(|ts| !ts.is_empty())
                        {
                            one.transfer_syntax_uid = ts.to_owned();
                        }
                        one
                    }
                    _ => {
                        return Err(DcmnormError::new_err(format!(
                            "DICOMDIR entry {}: give exactly one of json and path",
                            entry.file_id.join("\\")
                        )))
                    }
                };
                built.push(one);
            }
            dcm_write_dicomdir(&built, PathBuf::from(&output_path), &options).map_err(to_py_err)
        })
    })?;
    Ok(WriteDicomdirResult {
        records: report.record_count as u32,
        record_types: report
            .record_types
            .into_iter()
            .map(|(record_type, count)| DicomdirRecordCount {
                record_type,
                count: count as u32,
            })
            .collect(),
        synthesized: report
            .synthesized
            .into_iter()
            .map(|s| DicomdirSynthesized {
                record_type: s.record_type,
                entity: s.entity,
                attribute: s.attribute,
                value: s.value,
                source: s.source,
            })
            .collect(),
        warnings: report.warnings,
    })
}

// -------------------------------------------------------------------------------------------
// DIMSE: echo_scu / store_scu / find_scu / move_scu
// -------------------------------------------------------------------------------------------

/// Bridges dcmnorm's `DimseLogger` trait onto a Python callable. Unlike the Node bindings (which
/// need a `ThreadsafeFunction`/Promise-based bridge because a JS callback is inherently async),
/// a Python callable is invoked synchronously by acquiring the GIL on whichever thread the log
/// event originates from - the calling thread itself for a blocking `*_scu` call, or the
/// call's own background thread for a `start_*_scu` handle.
struct PyDimseLogger {
    callback: Py<PyAny>,
}

impl DimseLogger for PyDimseLogger {
    fn log(&self, message: String) {
        Python::with_gil(|py| {
            let _ = self.callback.call1(py, (message,));
        });
    }
}

fn dimse_logger(on_log: Option<Py<PyAny>>) -> Option<Box<dyn DimseLogger>> {
    on_log.map(|callback| Box::new(PyDimseLogger { callback }) as Box<dyn DimseLogger>)
}

fn dimse_logger_arc(on_log: Option<Py<PyAny>>) -> Option<Arc<dyn DimseLogger>> {
    on_log.map(|callback| Arc::new(PyDimseLogger { callback }) as Arc<dyn DimseLogger>)
}

// ---------------------------------------------------------------------------------------------
// Shared SCU call/handle machinery - see the Node bindings' own doc comment on `ScuCallState` for
// the full rationale (a `start_*_scu` call runs on its own `std::thread::spawn`, not a shared
// pool, so a long-running `move` can't starve an unrelated concurrent `abort()`/`release()`).
// Ported to PyO3: `result()`/`release()`/`abort()` block the calling Python thread on a Condvar,
// with the GIL released for the duration via `py.allow_threads`, instead of Node's
// AsyncTask-per-poll approach - Python has no libuv threadpool to avoid occupying.
// ---------------------------------------------------------------------------------------------

struct ScuCallState<T> {
    // The error side is a `String`, not `dcmnorm::DimseError` - the latter wraps foreign
    // non-`Clone` types, and every waiter here needs its own owned copy of whichever outcome was
    // recorded first.
    result: Mutex<Option<std::result::Result<T, String>>>,
    condvar: Condvar,
}

impl<T: Clone + Send + 'static> ScuCallState<T> {
    fn spawn(work: impl FnOnce() -> std::result::Result<T, String> + Send + 'static) -> Arc<Self> {
        let state = Arc::new(Self {
            result: Mutex::new(None),
            condvar: Condvar::new(),
        });
        let state_thread = state.clone();
        std::thread::spawn(move || {
            let outcome = panic::catch_unwind(AssertUnwindSafe(work)).unwrap_or_else(|payload| {
                let message = payload
                    .downcast_ref::<&str>()
                    .map(|s| s.to_string())
                    .or_else(|| payload.downcast_ref::<String>().cloned())
                    .unwrap_or_else(|| "dcmnorm panicked while processing this call".to_string());
                Err(format!("dcmnorm internal error: {message}"))
            });
            *state_thread.result.lock().unwrap() = Some(outcome);
            state_thread.condvar.notify_all();
        });
        state
    }

    /// Blocks the CURRENT thread until `work` above has finished. Idempotent: any number of
    /// callers just observe the same result. Callers are expected to have already released the
    /// GIL (`py.allow_threads`) before calling this.
    fn block_until_done(&self) -> std::result::Result<T, String> {
        let mut guard = self.result.lock().unwrap();
        while guard.is_none() {
            guard = self.condvar.wait(guard).unwrap();
        }
        guard.clone().unwrap()
    }
}

fn wait_scu<T: Clone + Send + 'static>(
    py: Python<'_>,
    state: &Arc<ScuCallState<T>>,
    request_cancel: Option<(&Arc<CancelSignal>, DcmCancelMode)>,
) -> PyResult<T> {
    if let Some((signal, mode)) = request_cancel {
        signal.request(mode);
    }
    let state = state.clone();
    py.allow_threads(|| state.block_until_done())
        .map_err(DcmnormError::new_err)
}

#[pyclass]
struct EchoScuHandle {
    cancel: Arc<CancelSignal>,
    state: Arc<ScuCallState<u16>>,
}

#[pymethods]
impl EchoScuHandle {
    /// The eventual Status code (0 = success), without requesting cancellation.
    fn result(&self, py: Python<'_>) -> PyResult<u16> {
        wait_scu(py, &self.state, None)
    }

    /// Requests a graceful A-RELEASE and returns once the association has genuinely closed - real
    /// acknowledgement, not a fire-and-forget signal. Idempotent.
    fn release(&self, py: Python<'_>) -> PyResult<u16> {
        wait_scu(
            py,
            &self.state,
            Some((&self.cancel, DcmCancelMode::Release)),
        )
    }

    /// Requests an immediate A-ABORT (no wait on the peer at all) and returns once the
    /// association has genuinely closed. Idempotent.
    fn abort(&self, py: Python<'_>) -> PyResult<u16> {
        wait_scu(py, &self.state, Some((&self.cancel, DcmCancelMode::Abort)))
    }
}

/// Performs a C-ECHO (DICOM Verification) against `destination` ("host:port"). Returns the
/// response Status code (0 = success); raises `DcmnormError` only if the association itself
/// could not be established (unreachable host, no accepted presentation context, etc). `on_log`,
/// if given, is called (synchronously, no return value expected) with a debug line for each
/// notable DIMSE event - association open/close, the request sent, the response received.
#[pyfunction]
#[pyo3(signature = (destination, calling_ae_title=None, called_ae_title=None, timeout_ms=None, on_log=None))]
fn echo_scu(
    py: Python<'_>,
    destination: String,
    calling_ae_title: Option<String>,
    called_ae_title: Option<String>,
    timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
) -> PyResult<u16> {
    py.allow_threads(|| {
        guarded(|| {
            dcm_echo_scu(
                &destination,
                DcmEchoScuOptions {
                    calling_ae_title: calling_ae_title.unwrap_or_else(|| "DCMNORM".to_owned()),
                    called_ae_title,
                    timeout: timeout_ms.map(|ms| Duration::from_millis(ms as u64)),
                    on_log: dimse_logger(on_log),
                    cancel: None,
                },
            )
            .map_err(to_py_err)
        })
    })
}

/// Same as `echo_scu`, but returns immediately with a handle instead of blocking until the C-ECHO
/// completes - lets a caller `abort()`/`release()` it early. See `EchoScuHandle`.
#[pyfunction]
#[pyo3(signature = (destination, calling_ae_title=None, called_ae_title=None, timeout_ms=None, on_log=None))]
fn start_echo_scu(
    destination: String,
    calling_ae_title: Option<String>,
    called_ae_title: Option<String>,
    timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
) -> EchoScuHandle {
    let cancel = CancelSignal::new();
    let cancel_for_call = cancel.clone();
    let calling_ae_title = calling_ae_title.unwrap_or_else(|| "DCMNORM".to_owned());
    let timeout = timeout_ms.map(|ms| Duration::from_millis(ms as u64));
    let logger = dimse_logger(on_log);

    let state = ScuCallState::spawn(move || {
        dcm_echo_scu(
            &destination,
            DcmEchoScuOptions {
                calling_ae_title,
                called_ae_title,
                timeout,
                on_log: logger,
                cancel: Some(cancel_for_call),
            },
        )
        .map_err(|error| error.to_string())
    });

    EchoScuHandle { cancel, state }
}

#[pyclass(get_all)]
#[derive(Clone)]
struct StoreScuResult {
    sop_instance_uid: String,
    status: u16,
    /// Why the file was not sent at all (`status` is 0x0110 then), although the others were.
    error: Option<String>,
}

#[pyclass]
struct StoreScuHandle {
    cancel: Arc<CancelSignal>,
    state: Arc<ScuCallState<Vec<StoreScuResult>>>,
}

#[pymethods]
impl StoreScuHandle {
    /// The eventual per-file results, without requesting cancellation.
    fn result(&self, py: Python<'_>) -> PyResult<Vec<StoreScuResult>> {
        wait_scu(py, &self.state, None)
    }

    /// Requests a graceful A-RELEASE and returns once the association has genuinely closed - real
    /// acknowledgement, not a fire-and-forget signal. Idempotent.
    fn release(&self, py: Python<'_>) -> PyResult<Vec<StoreScuResult>> {
        wait_scu(
            py,
            &self.state,
            Some((&self.cancel, DcmCancelMode::Release)),
        )
    }

    /// Requests an immediate A-ABORT (no wait on the peer at all) and returns once the
    /// association has genuinely closed. Idempotent.
    fn abort(&self, py: Python<'_>) -> PyResult<Vec<StoreScuResult>> {
        wait_scu(py, &self.state, Some((&self.cancel, DcmCancelMode::Abort)))
    }
}

fn map_store_results(results: Vec<::dcmnorm::dicom_io::StoreScuResult>) -> Vec<StoreScuResult> {
    results
        .into_iter()
        .map(|result| StoreScuResult {
            sop_instance_uid: result.sop_instance_uid,
            status: result.status,
            error: result.error,
        })
        .collect()
}

/// Sends each of `files` via C-STORE to `destination` ("host:port"). Returns one `StoreScuResult`
/// per file that could be read and sent - a non-zero status is just data in the result (the peer
/// rejected that instance), not a raised error; this raises if the association itself fails, or
/// none of `files` could be read as DICOM at all. A file whose beginning does not read as DICOM
/// is left out and gets no result, so fewer results than files means there were some. A file that
/// turns out to be unreadable only later (cut off, say) raises an error, and the files after it
/// are not sent; only a video then gets a result with an `error`, and the others still go out.
/// `on_log`, if given, is called (synchronously) with a debug
/// line for each notable DIMSE event.
#[pyfunction]
#[pyo3(signature = (destination, files, calling_ae_title=None, called_ae_title=None, max_pdu_length=None, never_transcode=None, timeout_ms=None, on_log=None))]
#[allow(clippy::too_many_arguments)]
fn store_scu(
    py: Python<'_>,
    destination: String,
    files: Vec<String>,
    calling_ae_title: Option<String>,
    called_ae_title: Option<String>,
    max_pdu_length: Option<u32>,
    never_transcode: Option<bool>,
    timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
) -> PyResult<Vec<StoreScuResult>> {
    let files: Vec<PathBuf> = files.into_iter().map(PathBuf::from).collect();
    py.allow_threads(|| {
        guarded(|| {
            let results = dcm_store_scu(
                &destination,
                &files,
                DcmStoreScuOptions {
                    calling_ae_title: calling_ae_title.unwrap_or_else(|| "DCMNORM".to_owned()),
                    called_ae_title,
                    max_pdu_length: max_pdu_length.unwrap_or(16384),
                    never_transcode: never_transcode.unwrap_or(false),
                    timeout: timeout_ms.map(|ms| Duration::from_millis(ms as u64)),
                    on_log: dimse_logger(on_log),
                    cancel: None,
                },
            )
            .map_err(to_py_err)?;
            Ok(map_store_results(results))
        })
    })
}

/// Same as `store_scu`, but returns immediately with a handle instead of blocking until every
/// file has been sent - lets a caller `abort()`/`release()` it early. See `StoreScuHandle`.
#[pyfunction]
#[pyo3(signature = (destination, files, calling_ae_title=None, called_ae_title=None, max_pdu_length=None, never_transcode=None, timeout_ms=None, on_log=None))]
#[allow(clippy::too_many_arguments)]
fn start_store_scu(
    destination: String,
    files: Vec<String>,
    calling_ae_title: Option<String>,
    called_ae_title: Option<String>,
    max_pdu_length: Option<u32>,
    never_transcode: Option<bool>,
    timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
) -> StoreScuHandle {
    let files: Vec<PathBuf> = files.into_iter().map(PathBuf::from).collect();
    let cancel = CancelSignal::new();
    let cancel_for_call = cancel.clone();
    let calling_ae_title = calling_ae_title.unwrap_or_else(|| "DCMNORM".to_owned());
    let max_pdu_length = max_pdu_length.unwrap_or(16384);
    let never_transcode = never_transcode.unwrap_or(false);
    let timeout = timeout_ms.map(|ms| Duration::from_millis(ms as u64));
    let logger = dimse_logger(on_log);

    let state = ScuCallState::spawn(move || {
        dcm_store_scu(
            &destination,
            &files,
            DcmStoreScuOptions {
                calling_ae_title,
                called_ae_title,
                max_pdu_length,
                never_transcode,
                timeout,
                on_log: logger,
                cancel: Some(cancel_for_call),
            },
        )
        .map(map_store_results)
        .map_err(|error| error.to_string())
    });

    StoreScuHandle { cancel, state }
}

#[pyclass]
struct FindScuHandle {
    cancel: Arc<CancelSignal>,
    state: Arc<ScuCallState<Vec<String>>>,
}

#[pymethods]
impl FindScuHandle {
    /// The eventual matched Identifiers (one DICOM JSON string per match: flat/hex-keyed for a
    /// Study Root query, standard DICOM JSON for a dataset C-FIND), without
    /// requesting cancellation.
    fn result(&self, py: Python<'_>) -> PyResult<Vec<String>> {
        wait_scu(py, &self.state, None)
    }

    /// Requests a graceful A-RELEASE and returns once the association has genuinely closed - real
    /// acknowledgement, not a fire-and-forget signal. Idempotent.
    fn release(&self, py: Python<'_>) -> PyResult<Vec<String>> {
        wait_scu(
            py,
            &self.state,
            Some((&self.cancel, DcmCancelMode::Release)),
        )
    }

    /// Requests an immediate A-ABORT (no wait on the peer at all) and returns once the
    /// association has genuinely closed. Idempotent.
    fn abort(&self, py: Python<'_>) -> PyResult<Vec<String>> {
        wait_scu(py, &self.state, Some((&self.cancel, DcmCancelMode::Abort)))
    }
}

/// The Identifier and information model of a dataset C-FIND (`identifier_json`, or an
/// `information_model` other than `"study"`), or `None` for a Study Root key/value query.
fn dataset_find_target(
    information_model: Option<&str>,
    identifier_json: Option<&str>,
) -> PyResult<Option<(dcmnorm_object::InMemDicomObject, DcmFindInformationModel)>> {
    let model = match information_model {
        Some(name) => name.parse::<DcmFindInformationModel>().map_err(to_py_err)?,
        None => DcmFindInformationModel::StudyRoot,
    };
    if identifier_json.is_none() && model == DcmFindInformationModel::StudyRoot {
        return Ok(None);
    }
    let identifier_json = identifier_json.ok_or_else(|| {
        to_py_err("find_scu: an information_model other than \"study\" needs identifier_json")
    })?;
    let identifier = dataset_from_standard_json(identifier_json)
        .map_err(|e| to_py_err(format!("find_scu: identifier_json: {e}")))?;
    Ok(Some((identifier, model)))
}

fn find_negotiation(names: Option<Vec<String>>) -> PyResult<DcmFindNegotiation> {
    DcmFindNegotiation::from_names(&names.unwrap_or_default()).map_err(to_py_err)
}

/// Runs the key/value Study Root query, or the dataset C-FIND `target` names.
fn run_find_scu(
    destination: &str,
    query: &HashMap<String, String>,
    target: Option<(dcmnorm_object::InMemDicomObject, DcmFindInformationModel)>,
    options: DcmFindScuOptions,
) -> std::result::Result<Vec<String>, ::dcmnorm::dicom_io::DimseError> {
    match target {
        Some((identifier, model)) => dcm_find_scu_dataset(destination, &identifier, model, options),
        None => dcm_find_scu(destination, query, options),
    }
}

/// Performs a C-FIND against `destination` ("host:port"). By default this is a Study Root
/// Query/Retrieve query built from `query`: an empty string value is a universal-match "return
/// key" (mirrors findscu's bare `-k TAG`), a non-empty one constrains the match (mirrors
/// `-k TAG=value`); `QueryRetrieveLevel` defaults to `"STUDY"` if not given. Returns one
/// flat/hex-keyed DICOM JSON string per match (parse Python-side, same shape as
/// `read_json(format="flat", key_style="hex")`).
///
/// `information_model` - `"study"` (default), `"patient"` or `"worklist"` (Modality Worklist) -
/// and `identifier_json`, the whole Identifier as standard DICOM JSON (PS3.18 F.2, hex keys,
/// sequences included), make it a dataset C-FIND instead: `query` is ignored, anything but
/// `"study"` needs `identifier_json`, and each match comes back as standard (not flat) DICOM JSON.
///
/// `on_log`, if given, is called (synchronously) with a debug line for each notable DIMSE event -
/// association open/close, and each C-FIND-RQ/RSP (query values are not logged, only the tag keys
/// queried, since the Identifier commonly carries PHI). It also says when the peer didn't support every key
/// (status 0xFF01), and the matches may be more than was asked for. `timeout_ms` bounds the whole exchange,
/// association release included.
///
/// A value may be a wildcard (`SMI*`), a list (`1.2\\1.3`) or a date or time range (`20261201-20261203`, `20261201-`,
/// `-20261203`). `negotiation` lists options to propose to the peer (SOP Class Extended Negotiation, PS3.4 C.5.1.1),
/// for `"study"` and `"patient"`: `"relational"`, `"combined_date_time"`, `"fuzzy_names"`, `"timezone"`,
/// `"enhanced_multi_frame"`, `"empty_value"`, `"multiple_value"`. `on_log` says which ones the peer didn't agree to; the
/// query is then matched without.
#[pyfunction]
#[pyo3(signature = (destination, query, calling_ae_title=None, called_ae_title=None, max_pdu_length=None, timeout_ms=None, on_log=None, information_model=None, identifier_json=None, negotiation=None))]
#[allow(clippy::too_many_arguments)]
fn find_scu(
    py: Python<'_>,
    destination: String,
    query: HashMap<String, String>,
    calling_ae_title: Option<String>,
    called_ae_title: Option<String>,
    max_pdu_length: Option<u32>,
    timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
    information_model: Option<String>,
    identifier_json: Option<String>,
    negotiation: Option<Vec<String>>,
) -> PyResult<Vec<String>> {
    let negotiation = find_negotiation(negotiation)?;
    let target = dataset_find_target(information_model.as_deref(), identifier_json.as_deref())?;
    py.allow_threads(|| {
        guarded(|| {
            run_find_scu(
                &destination,
                &query,
                target,
                DcmFindScuOptions {
                    calling_ae_title: calling_ae_title.unwrap_or_else(|| "DCMNORM".to_owned()),
                    called_ae_title,
                    max_pdu_length: max_pdu_length.unwrap_or(16384),
                    timeout: timeout_ms.map(|ms| Duration::from_millis(ms as u64)),
                    on_log: dimse_logger(on_log),
                    negotiation,
                    ..Default::default()
                },
            )
            .map_err(to_py_err)
        })
    })
}

/// Same as `find_scu`, but returns immediately with a handle instead of blocking until the
/// C-FIND completes - lets a caller `abort()`/`release()` it early. See `FindScuHandle`.
#[pyfunction]
#[pyo3(signature = (destination, query, calling_ae_title=None, called_ae_title=None, max_pdu_length=None, timeout_ms=None, on_log=None, information_model=None, identifier_json=None, negotiation=None))]
#[allow(clippy::too_many_arguments)]
fn start_find_scu(
    destination: String,
    query: HashMap<String, String>,
    calling_ae_title: Option<String>,
    called_ae_title: Option<String>,
    max_pdu_length: Option<u32>,
    timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
    information_model: Option<String>,
    identifier_json: Option<String>,
    negotiation: Option<Vec<String>>,
) -> PyResult<FindScuHandle> {
    let negotiation = find_negotiation(negotiation)?;
    let target = dataset_find_target(information_model.as_deref(), identifier_json.as_deref())?;
    let cancel = CancelSignal::new();
    let cancel_for_call = cancel.clone();
    let calling_ae_title = calling_ae_title.unwrap_or_else(|| "DCMNORM".to_owned());
    let max_pdu_length = max_pdu_length.unwrap_or(16384);
    let timeout = timeout_ms.map(|ms| Duration::from_millis(ms as u64));
    let logger = dimse_logger(on_log);

    let state = ScuCallState::spawn(move || {
        run_find_scu(
            &destination,
            &query,
            target,
            DcmFindScuOptions {
                calling_ae_title,
                called_ae_title,
                max_pdu_length,
                timeout,
                on_log: logger,
                cancel: Some(cancel_for_call),
                negotiation,
                ..Default::default()
            },
        )
        .map_err(|error| error.to_string())
    });

    Ok(FindScuHandle { cancel, state })
}

/// C-FIND matching for an SCP that keeps its own records (PS3.4 C.2.2.2): returns each of
/// `candidates` that matches `identifier_json`, pruned to the keys the Identifier asked for, as
/// standard DICOM JSON (hex keys). Handles single values, UID lists, `*`/`?` wildcards, date/time
/// ranges, and sequence matching. The Identifier and
/// each candidate are standard DICOM JSON strings. PN keys match case-insensitively unless
/// `case_insensitive_person_names=False`; other text keys only with `case_insensitive_text=True`.
/// A StudyDate and a StudyTime range (and the like) match separately, or as one range of date-times with
/// `combined_date_time=True`, for where that was negotiated (PS3.4 C.2.2.2.5.4); a worklist's
/// ScheduledProcedureStepStartDate and Time are combined either way. For other negotiated options: with
/// `empty_value=True` a key of two quotation marks matches what has no value, with `multiple_value=True` each value of
/// a list must match, not any. With `match_missing_values=True` a candidate without a value for a key matches it, as
/// PS3.4 C.2.2.1.2 has it for Required keys.
/// Raises `DcmnormError` on JSON that isn't DICOM JSON, or on an invalid key (the message names
/// it, e.g. `ScheduledProcedureStepSequence>ScheduledProcedureStepStartDate`) - answer that
/// `0xA900`.
#[pyfunction]
#[pyo3(signature = (identifier_json, candidates, case_insensitive_person_names=None, case_insensitive_text=None, combined_date_time=false, empty_value=false, multiple_value=false, match_missing_values=false))]
#[allow(clippy::too_many_arguments)]
fn find_matches(
    py: Python<'_>,
    identifier_json: String,
    candidates: Vec<String>,
    case_insensitive_person_names: Option<bool>,
    case_insensitive_text: Option<bool>,
    combined_date_time: bool,
    empty_value: bool,
    multiple_value: bool,
    match_missing_values: bool,
) -> PyResult<Vec<String>> {
    let defaults = DcmFindMatchOptions::default();
    let options = DcmFindMatchOptions {
        case_insensitive_person_names: case_insensitive_person_names
            .unwrap_or(defaults.case_insensitive_person_names),
        case_insensitive_text: case_insensitive_text.unwrap_or(defaults.case_insensitive_text),
        combined_date_time,
        empty_value,
        multiple_value,
        match_missing_values,
    };
    py.allow_threads(|| {
        guarded(|| {
            dcm_find_matches_json(&identifier_json, &candidates, &options).map_err(to_py_err)
        })
    })
}

/// The keys of a C-FIND Identifier (standard DICOM JSON, a string or a dict, as `on_find_dataset` gets it) taken apart,
/// as `on_find_page` gets them: a list of dicts, see `start_dicom_server`. `negotiated`: the names of the options agreed
/// on.
#[pyfunction]
#[pyo3(signature = (identifier_json, negotiated=None))]
fn find_keys(
    py: Python<'_>,
    identifier_json: Py<PyAny>,
    negotiated: Option<Vec<String>>,
) -> PyResult<Py<PyAny>> {
    let json = py.import("json")?;
    let identifier_json = match identifier_json.extract::<String>(py) {
        Ok(text) => text,
        Err(_) => json
            .call_method1("dumps", (identifier_json,))?
            .extract::<String>()?,
    };
    let negotiated = find_negotiation(negotiated)?;
    let keys = guarded(|| dcm_find_keys_json(&identifier_json, &negotiated).map_err(to_py_err))?;
    Ok(json.call_method1("loads", (keys,))?.unbind())
}

/// Whether this build's `start_dicom_server` gives a study C-FIND handler every key, and has `keys`,
/// `unsupported_keys` and `find_negotiation`. Always `True` here.
#[pyfunction]
fn supports_find_keys() -> bool {
    true
}

#[pyclass(get_all)]
#[derive(Clone)]
struct MoveScuResult {
    status: u16,
    completed: u16,
    failed: u16,
    warning: u16,
    remaining: u16,
    cancelled: bool,
    /// `"release"`/`"abort"` when `cancelled` is true, indicating which teardown verb actually
    /// produced it - `None` for a real terminal C-MOVE-RSP.
    cancelled_via: Option<String>,
}

#[pyclass]
struct MoveScuHandle {
    cancel: Arc<CancelSignal>,
    state: Arc<ScuCallState<MoveScuResult>>,
}

#[pymethods]
impl MoveScuHandle {
    /// The eventual terminal `MoveScuResult`, without requesting cancellation - for a caller
    /// that just wants to wait for completion.
    fn result(&self, py: Python<'_>) -> PyResult<MoveScuResult> {
        wait_scu(py, &self.state, None)
    }

    /// Requests a graceful A-RELEASE and returns once the association has genuinely closed - real
    /// acknowledgement, not a fire-and-forget signal that might land seconds later (or never, if
    /// missed). Idempotent: a second call just observes the same outcome.
    fn release(&self, py: Python<'_>) -> PyResult<MoveScuResult> {
        wait_scu(
            py,
            &self.state,
            Some((&self.cancel, DcmCancelMode::Release)),
        )
    }

    /// Requests an immediate A-ABORT (no wait on the peer at all) and returns once the
    /// association has genuinely closed. Idempotent.
    fn abort(&self, py: Python<'_>) -> PyResult<MoveScuResult> {
        wait_scu(py, &self.state, Some((&self.cancel, DcmCancelMode::Abort)))
    }
}

/// Performs a C-MOVE (Study Root Query/Retrieve), asking `destination` ("host:port") to push
/// `study_instance_uid` - or, with `query_retrieve_level="SERIES"`/`"IMAGE"`, the series
/// `series_instance_uid` / the instances `sop_instance_uids` of it - to `move_destination_ae` (an AE title `destination` already knows how to
/// reach, not a socket address). Returns a handle immediately - the retrieve itself runs on its
/// own background thread - rather than blocking until it reaches a terminal status; call
/// `.result()` to wait for that terminal status and sub-operation counts (regardless of
/// success/warning/failure), or `.release()`/`.abort()` to close it early once some other signal
/// (e.g. the study already being confirmed fully received via a separate channel) makes further
/// waiting pointless. See `MoveScuHandle`.
///
/// `on_log`, if given, is called (synchronously) with a debug line for each notable DIMSE event -
/// association open/close, and each C-MOVE-RQ/RSP (including every pending response, so a slow
/// multi-instance move is visible sub-operation by sub-operation).
#[pyfunction]
#[pyo3(signature = (
    destination, move_destination_ae, study_instance_uid,
    calling_ae_title=None, called_ae_title=None, max_pdu_length=None, timeout_ms=None,
    watch_path=None, stale_data_timeout_ms=None, on_log=None,
    query_retrieve_level=None, series_instance_uid=None, sop_instance_uids=None,
))]
#[allow(clippy::too_many_arguments)]
fn move_scu(
    destination: String,
    move_destination_ae: String,
    study_instance_uid: String,
    calling_ae_title: Option<String>,
    called_ae_title: Option<String>,
    max_pdu_length: Option<u32>,
    timeout_ms: Option<u32>,
    watch_path: Option<String>,
    stale_data_timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
    query_retrieve_level: Option<String>,
    series_instance_uid: Option<String>,
    sop_instance_uids: Option<Vec<String>>,
) -> MoveScuHandle {
    let cancel = CancelSignal::new();
    let cancel_for_call = cancel.clone();
    let calling_ae_title = calling_ae_title.unwrap_or_else(|| "DCMNORM".to_owned());
    let max_pdu_length = max_pdu_length.unwrap_or(16384);
    let timeout = timeout_ms.map(|ms| Duration::from_millis(ms as u64));
    let stale_data_path = watch_path.map(PathBuf::from);
    let stale_data_timeout = stale_data_timeout_ms.map(|ms| Duration::from_millis(ms as u64));
    let sop_instance_uids = sop_instance_uids.unwrap_or_default();
    let logger = dimse_logger(on_log);

    let state = ScuCallState::spawn(move || {
        let query_retrieve_level = query_retrieve_level
            .map(|level| {
                level
                    .parse::<DcmQueryRetrieveLevel>()
                    .map_err(|error| error.to_string())
            })
            .transpose()?;
        dcm_move_scu(
            &destination,
            &move_destination_ae,
            &study_instance_uid,
            DcmMoveScuOptions {
                calling_ae_title,
                called_ae_title,
                max_pdu_length,
                timeout,
                stale_data_path,
                stale_data_timeout,
                on_log: logger,
                cancel: Some(cancel_for_call),
                query_retrieve_level,
                series_instance_uid,
                sop_instance_uids,
            },
        )
        .map(|result| MoveScuResult {
            status: result.status,
            completed: result.completed,
            failed: result.failed,
            warning: result.warning,
            remaining: result.remaining,
            cancelled: result.cancelled,
            cancelled_via: result.cancelled_via.map(|mode| match mode {
                DcmCancelMode::Release => "release".to_owned(),
                DcmCancelMode::Abort => "abort".to_owned(),
            }),
        })
        .map_err(|error| error.to_string())
    });

    MoveScuHandle { cancel, state }
}

// ---------------------------------------------------------------------------------------------
// Rendering: render_frame / render_movie
// ---------------------------------------------------------------------------------------------

#[pyclass(get_all)]
#[derive(Clone)]
struct OverlaySummary {
    index: u32,
    group: u32,
    rows: u32,
    columns: u32,
    overlay_type: Option<String>,
    label: Option<String>,
}

impl From<DcmOverlaySummary> for OverlaySummary {
    fn from(value: DcmOverlaySummary) -> Self {
        OverlaySummary {
            index: value.index as u32,
            group: value.group as u32,
            rows: value.rows as u32,
            columns: value.columns as u32,
            overlay_type: value.overlay_type,
            label: value.label,
        }
    }
}

#[pyclass(get_all)]
struct RenderedFrame {
    mime_type: String,
    width: u32,
    height: u32,
    data: Py<PyBytes>,
    /// All overlay planes present on the source instance, regardless of whether one was rendered
    /// into `data`.
    overlays: Vec<OverlaySummary>,
    /// Which overlay (by `OverlaySummary.index`) was actually composited into `data`, if any.
    selected_overlay_index: Option<u32>,
    /// What was wrong with the source frame, which was decoded nevertheless, as `FrameDecoder.warning`; of a plane or a
    /// view of a volume, the volume's. None if nothing was.
    warning: Option<&'static str>,
}

/// Renders a single frame of a DICOM file to JPEG or PNG. Mirrors `dcmnorm --output-width ...
/// --output-height ... --window-center ... --window-width ... --render-frame ... file.dcm
/// out.jpg`. If the instance has one or more DICOM overlay planes (group `60xx`), the first
/// available overlay composites onto the image by default; `overlay_index` selects a different
/// one (0-based, by `OverlaySummary.index`, matching the CLI's `--overlay-index`),
/// `show_overlays=False` disables overlay rendering, and `overlay_color` (`"R,G,B"` or
/// `"#RRGGBB"`, default green) sets the fill color. `overlays` in the result always lists every
/// overlay present on the instance (even when none was rendered); `selected_overlay_index` says
/// which one (if any) is actually in `data`. `region=(x, y, width, height)` renders only that
/// rectangle of the frame (source pixels), before `output_width`/`output_height` scaling (one of
/// them alone keeps the clamped region's aspect ratio); a
/// region partly outside the frame is clamped, one entirely outside raises.
#[pyfunction]
#[pyo3(signature = (
    file_path, format=None, output_width=None, output_height=None, window_center=None, window_width=None,
    frame_index=None, jpeg_quality=None, show_overlays=None, overlay_index=None, overlay_color=None,
    region=None,
))]
#[allow(clippy::too_many_arguments)]
fn render_frame(
    py: Python<'_>,
    file_path: String,
    format: Option<String>,
    output_width: Option<u32>,
    output_height: Option<u32>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    frame_index: Option<u32>,
    jpeg_quality: Option<u32>,
    show_overlays: Option<bool>,
    overlay_index: Option<u32>,
    overlay_color: Option<String>,
    region: Option<Vec<i64>>,
) -> PyResult<RenderedFrame> {
    let (render_format, mime_type) = parse_render_output_format(format.as_deref())?;
    let (show_overlays, overlay_index_usize, overlay_color) =
        overlay_pipeline_fields(show_overlays, overlay_index, overlay_color.as_deref())?;
    let region = parse_region(region)?;

    let rendered = py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(PathBuf::from(&file_path)).map_err(to_py_err)?;
            let pipeline_options = DcmRenderPipelineOptions {
                frame_index: frame_index.unwrap_or(0) as usize,
                window_center,
                window_width,
                output_width,
                output_height,
                jpeg_quality: jpeg_quality.unwrap_or(90) as u8,
                show_overlays,
                overlay_index: overlay_index_usize,
                overlay_color,
                region,
                ..Default::default()
            };
            dcm_render_dicom_frame(&object, render_format, &pipeline_options).map_err(to_py_err)
        })
    })?;

    Ok(RenderedFrame {
        mime_type: mime_type.to_owned(),
        width: rendered.width as u32,
        height: rendered.height as u32,
        data: PyBytes::new(py, &rendered.bytes).unbind(),
        overlays: rendered
            .overlays
            .into_iter()
            .map(OverlaySummary::from)
            .collect(),
        selected_overlay_index: rendered.selected_overlay_index.map(|value| value as u32),
        warning: rendered.warning,
    })
}

#[cfg(feature = "video-codec")]
#[pyclass(get_all)]
struct RenderedMovie {
    mime_type: String,
    data: Py<PyBytes>,
}

/// Renders every frame of a multi-frame DICOM file to an H.264 MP4. Mirrors
/// `dcmnorm --render-fps ... --output-width ... file.dcm out.mp4`.
///
/// `region` crops every frame, as in `render_frame`. The overlay options of `render_frame` are not
/// supported here.
#[cfg(feature = "video-codec")]
#[pyfunction]
#[pyo3(signature = (file_path, output_width=None, output_height=None, window_center=None, window_width=None, fps=None, region=None))]
#[allow(clippy::too_many_arguments)]
fn render_movie(
    py: Python<'_>,
    file_path: String,
    output_width: Option<u32>,
    output_height: Option<u32>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    fps: Option<f64>,
    region: Option<Vec<i64>>,
) -> PyResult<RenderedMovie> {
    let region = parse_region(region)?;
    let bytes = py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(PathBuf::from(&file_path)).map_err(to_py_err)?;
            let pipeline_options = DcmRenderPipelineOptions {
                window_center,
                window_width,
                output_width,
                output_height,
                region,
                ..Default::default()
            };
            let fps = fps.unwrap_or(24.0);

            dcm_render_dicom_movie(&object, DcmMovieFormat::Mp4, &pipeline_options, fps)
                .map_err(to_py_err)
        })
    })?;

    Ok(RenderedMovie {
        mime_type: DcmMovieFormat::Mp4.mime_type().to_owned(),
        data: PyBytes::new(py, &bytes).unbind(),
    })
}

// ---------------------------------------------------------------------------------------------
// Whole slide images (VL Whole Slide Microscopy): describe_wsi / render_wsi
// ---------------------------------------------------------------------------------------------

/// One pyramid level (one WSI instance), described from its header. Mirrors
/// `dcmnorm::dicom_io::WsiLevelInfo`.
#[pyclass(get_all)]
#[derive(Clone)]
struct WsiLevel {
    /// 0 is the base (largest) level.
    index: usize,
    /// Position of this file in the `file_paths` given.
    input_index: usize,
    total_columns: u32,
    total_rows: u32,
    tile_columns: u32,
    tile_rows: u32,
    number_of_frames: usize,
    /// `"TILED_FULL"` or `"TILED_SPARSE"`.
    dimension_organization: String,
    focal_planes: usize,
    optical_paths: usize,
    samples_per_pixel: u16,
    photometric_interpretation: String,
    transfer_syntax_uid: String,
    image_type: Vec<String>,
    sop_instance_uid: Option<String>,
    series_instance_uid: Option<String>,
    /// `(row spacing, column spacing)` in mm, when the shared functional groups carry it.
    pixel_spacing_mm: Option<(f64, f64)>,
    /// Base level columns / this level's columns.
    downsample: f64,
}

impl From<DcmWsiLevelInfo> for WsiLevel {
    fn from(value: DcmWsiLevelInfo) -> Self {
        WsiLevel {
            index: value.index,
            input_index: value.input_index,
            total_columns: value.total_columns,
            total_rows: value.total_rows,
            tile_columns: value.tile_columns,
            tile_rows: value.tile_rows,
            number_of_frames: value.number_of_frames,
            dimension_organization: value.dimension_organization.as_str().to_owned(),
            focal_planes: value.focal_planes,
            optical_paths: value.optical_paths,
            samples_per_pixel: value.samples_per_pixel,
            photometric_interpretation: value.photometric_interpretation,
            transfer_syntax_uid: value.transfer_syntax_uid,
            image_type: value.image_type,
            sop_instance_uid: value.sop_instance_uid,
            series_instance_uid: value.series_instance_uid,
            pixel_spacing_mm: value.pixel_spacing_mm.map(|[row, column]| (row, column)),
            downsample: value.downsample,
        }
    }
}

#[pyclass(get_all)]
struct RenderedWsi {
    mime_type: String,
    width: u32,
    height: u32,
    data: Py<PyBytes>,
    /// The pyramid level the pixels came from.
    level: WsiLevel,
    /// The rendered region in base level pixels, after clamping: `(x, y, width, height)`.
    region: (i64, i64, u32, u32),
    /// The same region in the chosen level's pixels.
    level_region: (i64, i64, u32, u32),
    /// How many tiles (frames) were decoded.
    tiles_decoded: usize,
}

/// Describes the pyramid formed by `file_paths` (one VL Whole Slide Microscopy file per level,
/// one series; only headers are read): levels sorted base (largest) first. LABEL/OVERVIEW
/// images among several inputs are skipped.
#[pyfunction]
fn describe_wsi(py: Python<'_>, file_paths: Vec<String>) -> PyResult<Vec<WsiLevel>> {
    let paths: Vec<PathBuf> = file_paths.into_iter().map(PathBuf::from).collect();
    let levels =
        py.allow_threads(|| guarded(|| dcm_describe_wsi_files(&paths).map_err(to_py_err)))?;
    Ok(levels.into_iter().map(WsiLevel::from).collect())
}

/// The tile layout of a whole slide image from `file_paths` (any of its instances, in any order:
/// pyramid levels, LABEL, OVERVIEW; only headers are read), as a dict with camelCase keys - the
/// JSON of the wasm and Node `describeWsiLayout` and `dcmnorm --wsi-layout`:
/// `{"levels": [{"level", "tiles"}], "extras", "skipped", "opticalPaths"}`. A level's `tiles` is
/// `{"kind": "full", "tilesAcross", "tilesDown", "frameOrder"}` (TILED_FULL) or
/// `{"kind": "sparse", "frames": [{"frame", "columnPx", "rowPx", "focalPlane", "opticalPath"}]}`
/// (TILED_SPARSE). See docs/cli.md (`--wsi-layout`) for the rules.
#[pyfunction]
fn describe_wsi_layout(py: Python<'_>, file_paths: Vec<String>) -> PyResult<PyObject> {
    let paths: Vec<PathBuf> = file_paths.into_iter().map(PathBuf::from).collect();
    let json = py.allow_threads(|| {
        guarded(|| {
            let layout = dcm_describe_wsi_layout_files(&paths).map_err(to_py_err)?;
            Ok(dcm_wsi_layout_json(&layout).to_string())
        })
    })?;
    Ok(py.import("json")?.call_method1("loads", (json,))?.unbind())
}

/// The layout of a vendor slide file (Aperio SVS, tiled pyramidal TIFF, OME-TIFF, Philips TIFF,
/// Leica SCN, Ventana BIF, Hamamatsu NDPI) as a dict: `describe_wsi_layout`'s shape plus `"vendor"` (format,
/// scanner, mppX/mppY, objectivePower, properties). Reads the file's directories only.
#[pyfunction]
fn describe_slide_file(py: Python<'_>, path: String) -> PyResult<PyObject> {
    let json = py.allow_threads(|| {
        guarded(|| {
            let slide = ::dcmnorm::slide::open_slide_file(&path).map_err(to_py_err)?;
            Ok(::dcmnorm::slide::slide_layout_json(&slide).to_string())
        })
    })?;
    Ok(py.import("json")?.call_method1("loads", (json,))?.unbind())
}

/// Writes the DICOM files of one slide (its levels, label, overview, thumbnail) to `output_dir`,
/// under the same names, with the changes asked for; `dcmnorm wsi edit`. `redact` is a list of
/// `{"x", "y", "width", "height"}` in pixels of the base level (negative x / y count from the right
/// / bottom, width / height may be text like "25%"), painted with `redact_color` ("#RRGGBB",
/// "R,G,B" or a list) on every magnification level that shows them: give all the levels then. Only
/// the tiles they touch are encoded again. `drop` leaves out images of the kinds "LABEL",
/// "OVERVIEW" and "THUMBNAIL". `set` is a dict of keyword, tag or path into sequences to value ("" empties it,
/// a sequence too), `remove` a list of them. The inputs are never changed, and on an error nothing
/// is written. Returns `{"files": [{"input", "output", "kind", "dropped", "tilesRedacted", ...}]}`.
#[pyfunction]
#[pyo3(signature = (file_paths, output_dir, redact=None, redact_color=None, drop=None, set=None, remove=None, remove_private_tags=false))]
#[allow(clippy::too_many_arguments)]
fn edit_wsi(
    py: Python<'_>,
    file_paths: Vec<String>,
    output_dir: String,
    redact: Option<&Bound<'_, PyAny>>,
    redact_color: Option<&Bound<'_, PyAny>>,
    drop: Option<&Bound<'_, PyAny>>,
    set: Option<&Bound<'_, PyAny>>,
    remove: Option<&Bound<'_, PyAny>>,
    remove_private_tags: bool,
) -> PyResult<PyObject> {
    let json_module = py.import("json")?;
    let options = PyDict::new(py);
    options.set_item("redact", redact)?;
    options.set_item("redactColor", redact_color)?;
    options.set_item("drop", drop)?;
    options.set_item("set", set)?;
    options.set_item("remove", remove)?;
    options.set_item("removePrivateTags", remove_private_tags)?;
    let options: String = json_module.call_method1("dumps", (options,))?.extract()?;
    let json = py.allow_threads(|| {
        guarded(|| {
            use ::dcmnorm::dicom_io::{edit_wsi_files, wsi_edit_report_json, WsiEditOptions};
            let options = WsiEditOptions::from_json(&options).map_err(to_py_err)?;
            let reports = edit_wsi_files(&file_paths, &output_dir, &options).map_err(to_py_err)?;
            Ok(wsi_edit_report_json(&reports).to_string())
        })
    })?;
    Ok(json_module.call_method1("loads", (json,))?.unbind())
}

/// Converts a vendor slide file to DICOM VL Whole Slide Microscopy Image files in `output_dir`
/// (level-0.dcm ..., label.dcm, overview.dcm, thumbnail.dcm), copying JPEG / JPEG 2000 tiles
/// without recompressing them. `attrs` is a dict (or JSON text) of DICOM attributes for every
/// instance (keyword, tag or path to value); `raw_encoding` is "native" (default), "jpeg2000" or
/// "htj2k" for tiles stored uncompressed / LZW / deflate. Returns
/// `{"format", "instances": [{"path", "sopInstanceUid", "kind", ...}]}`.
#[pyfunction]
#[pyo3(signature = (path, output_dir, attrs=None, raw_encoding=None, include_extras=true))]
fn convert_slide_file(
    py: Python<'_>,
    path: String,
    output_dir: String,
    attrs: Option<&Bound<'_, PyAny>>,
    raw_encoding: Option<String>,
    include_extras: bool,
) -> PyResult<PyObject> {
    let json_module = py.import("json")?;
    let attrs_json: Option<String> = match attrs {
        None => None,
        Some(value) if value.is_instance_of::<pyo3::types::PyString>() => Some(value.extract()?),
        Some(value) => Some(json_module.call_method1("dumps", (value,))?.extract()?),
    };
    let json = py.allow_threads(|| {
        guarded(|| {
            use ::dcmnorm::slide::{
                convert::attributes_from_json, convert_slide, open_slide_file, DirectorySink,
                RawTileEncoding, SlideConvertOptions,
            };
            let encoding = match raw_encoding.as_deref() {
                None => RawTileEncoding::Native,
                Some(text) => RawTileEncoding::parse(text).ok_or_else(|| {
                    DcmnormError::new_err(format!(
                        "raw_encoding {text:?}: expected native, jpeg2000 or htj2k"
                    ))
                })?,
            };
            let slide = open_slide_file(&path).map_err(to_py_err)?;
            let mut sink = DirectorySink::new(&output_dir).map_err(to_py_err)?;
            let new_uid = ::dcmnorm::dicom_io::generate_uid;
            let mut options = SlideConvertOptions::new(&new_uid);
            options.attributes =
                attributes_from_json(attrs_json.as_deref().unwrap_or("")).map_err(to_py_err)?;
            options.raw_encoding = encoding;
            options.include_extras = include_extras;
            let written = convert_slide(&slide, &options, &mut sink).map_err(to_py_err)?;
            let instances: Vec<serde_json::Value> = written
                .iter()
                .zip(&sink.files)
                .map(|(instance, path)| {
                    serde_json::json!({
                        "path": path.display().to_string(),
                        "sopInstanceUid": instance.info.sop_instance_uid,
                        "kind": instance.info.kind,
                        "levelIndex": instance.info.level_index,
                        "extraIndex": instance.info.extra_index,
                        "transferSyntaxUid": instance.info.transfer_syntax_uid,
                        "numberOfFrames": instance.info.number_of_frames,
                        "bytesWritten": instance.bytes_written,
                    })
                })
                .collect();
            Ok(
                serde_json::json!({ "format": slide.format.as_str(), "instances": instances })
                    .to_string(),
            )
        })
    })?;
    Ok(json_module.call_method1("loads", (json,))?.unbind())
}

/// Stitches the tiles of a whole slide image into one JPEG/PNG: the whole slide, or
/// `region=(x, y, width, height)` in BASE level pixels (clamped to the slide). `file_paths` are
/// the pyramid levels of one slide (one file works too); the coarsest level that still covers
/// the requested output resolution (`output_width`/`output_height`/`scale_max_size`) is used,
/// unless `level` (0 = base) forces one, and only that file is read in full - and only the
/// tiles intersecting the region are decoded. TILED_FULL and TILED_SPARSE are supported;
/// positions no tile covers are `background_color` (`"R,G,B"`/`"#RRGGBB"`, default white).
/// `focal_plane`/`optical_path` select among several (0-based). Outputs over
/// `max_output_pixels` (default 100 megapixels) raise. Mirrors `dcmnorm --wsi ... --region ...`.
#[pyfunction]
#[pyo3(signature = (
    file_paths, format=None, jpeg_quality=None, region=None, output_width=None, output_height=None,
    scale_max_size=None, background_color=None, level=None, focal_plane=None, optical_path=None,
    max_output_pixels=None, window_center=None, window_width=None,
))]
#[allow(clippy::too_many_arguments)]
fn render_wsi(
    py: Python<'_>,
    file_paths: Vec<String>,
    format: Option<String>,
    jpeg_quality: Option<u32>,
    region: Option<Vec<i64>>,
    output_width: Option<u32>,
    output_height: Option<u32>,
    scale_max_size: Option<u32>,
    background_color: Option<String>,
    level: Option<usize>,
    focal_plane: Option<usize>,
    optical_path: Option<usize>,
    max_output_pixels: Option<u64>,
    window_center: Option<f64>,
    window_width: Option<f64>,
) -> PyResult<RenderedWsi> {
    let (render_format, mime_type) = parse_render_output_format(format.as_deref())?;
    let background_color = background_color
        .as_deref()
        .map(parse_render_color)
        .transpose()?
        .unwrap_or([255, 255, 255]);
    let options = DcmWsiRenderOptions {
        render: DcmRenderPipelineOptions {
            region: parse_region(region)?,
            output_width,
            output_height,
            scale_max_size,
            window_center,
            window_width,
            jpeg_quality: jpeg_quality.unwrap_or(90) as u8,
            ..Default::default()
        },
        background_color,
        level,
        focal_plane_index: focal_plane.unwrap_or(0),
        optical_path_index: optical_path.unwrap_or(0),
        max_output_pixels: max_output_pixels.unwrap_or(DEFAULT_WSI_MAX_OUTPUT_PIXELS),
    };
    let paths: Vec<PathBuf> = file_paths.into_iter().map(PathBuf::from).collect();
    let rendered = py.allow_threads(|| {
        guarded(|| dcm_render_wsi_files(&paths, render_format, &options).map_err(to_py_err))
    })?;
    Ok(RenderedWsi {
        mime_type: mime_type.to_owned(),
        width: u32::from(rendered.frame.width),
        height: u32::from(rendered.frame.height),
        data: PyBytes::new(py, &rendered.frame.bytes).unbind(),
        level: WsiLevel::from(rendered.level),
        region: region_tuple(rendered.region),
        level_region: region_tuple(rendered.level_region),
        tiles_decoded: rendered.tiles_decoded,
    })
}

// ---------------------------------------------------------------------------------------------
// MPR (Multiplanar Reformation): build_volume / DicomVolumeHandle.reformat
// ---------------------------------------------------------------------------------------------
//
// build_volume is the expensive step (reads + decodes every slice in a series), so it's exposed
// as its own call returning an opaque, reusable `DicomVolumeHandle` - the caller builds a volume
// once per series and keeps the handle resident (e.g. its own volume cache) so every subsequent
// `reformat()` call for a rotate/scroll/window-level change is cheap. `DicomVolumeHandle` wraps
// an `Arc<DcmVolume>`, which is read-only after `build_volume` returns, so concurrent
// `reformat()` calls need no locking.

/// Builds a 3D volume from a parallel stack of DICOM slice files (e.g. every image instance in
/// one CT/MR/PT series) sharing consistent `ImageOrientationPatient`. Slices are spatially
/// re-sorted internally by `ImagePositionPatient`, regardless of `file_paths`' own order. Returns
/// a `DicomVolumeHandle` for repeated `reformat()` calls. Raises (rather than silently
/// mis-rendering) for fewer than 2 files, mismatched Rows/Columns, or a
/// non-parallel stack. Enhanced multi-frame files and gantry-tilted (desheared) stacks are handled.
#[pyfunction]
fn build_volume(py: Python<'_>, file_paths: Vec<String>) -> PyResult<DicomVolumeHandle> {
    let paths: Vec<PathBuf> = file_paths.into_iter().map(PathBuf::from).collect();
    py.allow_threads(|| guarded(|| dcm_build_volume(&paths).map_err(to_py_err)))
        .map(|volume| DicomVolumeHandle {
            volume: Arc::new(volume),
        })
}

#[pyclass]
struct DicomVolumeHandle {
    volume: Arc<DcmVolume>,
}

#[pymethods]
impl DicomVolumeHandle {
    /// Rows in the source slices (image height).
    #[getter]
    fn rows(&self) -> u32 {
        self.volume.rows
    }
    /// Columns in the source slices (image width).
    #[getter]
    fn cols(&self) -> u32 {
        self.volume.cols
    }
    /// Number of slices in the built volume.
    #[getter]
    fn num_slices(&self) -> u32 {
        self.volume.num_slices
    }

    /// The volume's own acquisition-native orientation, for seeding an "axial" reformat -
    /// `[row_dir(3), col_dir(3)]`.
    #[getter]
    fn native_basis(&self) -> Vec<f64> {
        let mut basis = Vec::with_capacity(6);
        basis.extend_from_slice(&self.volume.row_vector);
        basis.extend_from_slice(&self.volume.col_vector);
        basis
    }

    /// The volume's own physical center, in patient/LPS mm - a reasonable default reformat
    /// origin.
    #[getter]
    fn center(&self) -> Vec<f64> {
        self.volume.center().to_vec()
    }

    /// The volume's own smallest voxel dimension, in mm - a reasonable default output spacing.
    #[getter]
    fn min_spacing_mm(&self) -> f64 {
        self.volume.min_spacing_mm()
    }

    /// Resamples one plane through this volume and encodes it exactly like a normal 2D render
    /// (same `RenderedFrame` shape `render_frame` returns), so callers can reuse their existing
    /// image-display code path unchanged. `interpolation` defaults to `"trilinear"`; use
    /// `"nearest"` (faster) for a live-drag preview frame. `slab_thickness_mm` (default 0, an
    /// infinitely-thin plane) turns on a thick-slab reformat centered on `origin`, combined per
    /// `slab_projection` (default `"mip"`). `region=(x, y, width, height)` reformats only that
    /// sub-rectangle of the `output_width` x `output_height` plane (clamped to it); the result is
    /// `width` x `height`.
    #[pyo3(signature = (
        origin, row_dir, col_dir, output_width, output_height, spacing_mm,
        window_center=None, window_width=None, format=None, jpeg_quality=None,
        interpolation=None, slab_thickness_mm=None, slab_projection=None, region=None,
    ))]
    #[allow(clippy::too_many_arguments)]
    fn reformat(
        &self,
        py: Python<'_>,
        origin: Vec<f64>,
        row_dir: Vec<f64>,
        col_dir: Vec<f64>,
        output_width: u32,
        output_height: u32,
        spacing_mm: f64,
        window_center: Option<f64>,
        window_width: Option<f64>,
        format: Option<String>,
        jpeg_quality: Option<u32>,
        interpolation: Option<String>,
        slab_thickness_mm: Option<f64>,
        slab_projection: Option<String>,
        region: Option<Vec<i64>>,
    ) -> PyResult<RenderedFrame> {
        let (render_format, mime_type) = parse_render_output_format(format.as_deref())?;
        let region = parse_region(region)?;
        let params = DcmPlaneParams {
            origin: parse_vec3(origin, "origin")?,
            row_dir: parse_vec3(row_dir, "row_dir")?,
            col_dir: parse_vec3(col_dir, "col_dir")?,
            output_width,
            output_height,
            spacing_mm,
            window_center,
            window_width,
            interpolation: parse_interpolation(interpolation.as_deref())?,
            slab_thickness_mm: slab_thickness_mm.unwrap_or(0.0),
            slab_projection: parse_slab_projection(slab_projection.as_deref())?,
        };
        // `region` is a sub-rectangle of the output_width x output_height plane grid: only its
        // pixels are sampled (same spacing/orientation, moved center).
        let params = match region {
            Some(region) => dcm_plane_params_for_region(&params, &region).map_err(to_py_err)?,
            None => params,
        };
        let jpeg_quality = jpeg_quality.unwrap_or(90) as u8;
        let volume = self.volume.clone();

        let rendered = py.allow_threads(|| {
            guarded(|| {
                dcm_reformat_plane(&volume, &params, render_format, jpeg_quality).map_err(to_py_err)
            })
        })?;

        Ok(RenderedFrame {
            mime_type: mime_type.to_owned(),
            width: u32::from(rendered.width),
            height: u32::from(rendered.height),
            data: PyBytes::new(py, &rendered.bytes).unbind(),
            overlays: Vec::new(),
            selected_overlay_index: None,
            warning: rendered.warning,
        })
    }

    /// Packs this volume's own NATIVE voxel lattice - not a resampled oblique plane, see
    /// `export_frame_texture`'s own doc - as a lossless GPU-upload-ready texture payload (16-bit
    /// samples, row-major, optionally gzip-compressed). Unlike `reformat()`, this is a one-shot
    /// call per volume, not one per interaction: ship the returned `data` once and do all further
    /// rotate/scroll/window-level manipulation client-side in a WebGL2 shader.
    #[pyo3(signature = (target_max_dim=None, compression=None, window_center=None, window_width=None))]
    fn export_texture(
        &self,
        py: Python<'_>,
        target_max_dim: Option<u32>,
        compression: Option<String>,
        window_center: Option<f64>,
        window_width: Option<f64>,
    ) -> PyResult<TextureExportResult> {
        let compression = parse_texture_compression(compression.as_deref())?;
        let default_window = match (window_center, window_width) {
            (Some(center), Some(width)) => Some((center, width)),
            _ => None,
        };
        let volume = self.volume.clone();

        let packed = py.allow_threads(|| {
            guarded(|| {
                dcm_pack_volume_texture(&volume, target_max_dim, default_window, compression)
                    .map_err(to_py_err)
            })
        })?;

        Ok(texture_export_result(py, &packed.meta, packed.payload))
    }

    /// Volume-renders this volume (3D ray casting) and encodes it like a normal 2D render (same
    /// `RenderedFrame` shape as `reformat()`). `mode` is `"composite"` (default: color direct
    /// volume rendering through a transfer function - a `preset` or a custom
    /// `transfer_function` `"VALUE:R,G,B,A;..."` - composited over `background`), `"mip"`,
    /// `"minip"` or `"average"` (grayscale whole-volume projections, windowed by
    /// `window_center`/`window_width`). `view` is where the viewer stands (`"anterior"` by
    /// default: patient's right on the image left, head up); `rotation_deg` adds
    /// `[yaw, pitch, roll]` and `orbit_deg` a turntable angle. Every argument is optional - the
    /// default frames the whole volume at native resolution. `format` is `"jpeg"` (default),
    /// `"png"` or `"raw"`.
    #[pyo3(signature = (
        mode=None, view=None, rotation_deg=None, orbit_deg=None, center=None, spacing_mm=None,
        zoom=None, output_width=None, output_height=None, max_dim=None, step_mm=None, preset=None,
        transfer_function=None, shading=None, perspective_fov_deg=None, crop_voxels=None,
        crop_mm=None, window_center=None, window_width=None, background=None, interpolation=None,
        format=None, jpeg_quality=None,
    ))]
    #[allow(clippy::too_many_arguments)]
    fn render_volume(
        &self,
        py: Python<'_>,
        mode: Option<String>,
        view: Option<String>,
        rotation_deg: Option<Vec<f64>>,
        orbit_deg: Option<f64>,
        center: Option<Vec<f64>>,
        spacing_mm: Option<f64>,
        zoom: Option<f64>,
        output_width: Option<u32>,
        output_height: Option<u32>,
        max_dim: Option<u32>,
        step_mm: Option<f64>,
        preset: Option<String>,
        transfer_function: Option<String>,
        shading: Option<bool>,
        perspective_fov_deg: Option<f64>,
        crop_voxels: Option<Vec<f64>>,
        crop_mm: Option<Vec<f64>>,
        window_center: Option<f64>,
        window_width: Option<f64>,
        background: Option<String>,
        interpolation: Option<String>,
        format: Option<String>,
        jpeg_quality: Option<u32>,
    ) -> PyResult<RenderedFrame> {
        let (render_format, mime_type) = match format.as_deref() {
            Some("raw") => (DcmRenderOutputFormat::Raw, "application/octet-stream"),
            other => parse_render_output_format(other)?,
        };
        let options = volume_render_options(
            mode,
            view,
            rotation_deg,
            orbit_deg,
            center,
            spacing_mm,
            zoom,
            output_width,
            output_height,
            max_dim,
            step_mm,
            preset,
            transfer_function,
            shading,
            perspective_fov_deg,
            crop_voxels,
            crop_mm,
            window_center,
            window_width,
            background,
            interpolation,
        )?;
        let jpeg_quality = jpeg_quality.unwrap_or(90).min(100) as u8;
        let volume = self.volume.clone();
        let rendered = py.allow_threads(|| {
            guarded(|| {
                let params =
                    dcm_resolve_volume_render_params(&volume, &options).map_err(to_py_err)?;
                dcm_render_volume(&volume, &params, render_format, jpeg_quality).map_err(to_py_err)
            })
        })?;
        Ok(RenderedFrame {
            mime_type: mime_type.to_owned(),
            width: u32::from(rendered.width),
            height: u32::from(rendered.height),
            data: PyBytes::new(py, &rendered.bytes).unbind(),
            overlays: Vec::new(),
            selected_overlay_index: None,
            warning: rendered.warning,
        })
    }

    /// Like `render_volume()` but returns unencoded 8-bit pixels: grayscale
    /// (`samples_per_pixel` 1) for the projections, straight-alpha RGBA (`samples_per_pixel` 4,
    /// transparent where rays miss) for `"composite"` - e.g. for `numpy.frombuffer`.
    #[pyo3(signature = (
        mode=None, view=None, rotation_deg=None, orbit_deg=None, center=None, spacing_mm=None,
        zoom=None, output_width=None, output_height=None, max_dim=None, step_mm=None, preset=None,
        transfer_function=None, shading=None, perspective_fov_deg=None, crop_voxels=None,
        crop_mm=None, window_center=None, window_width=None, interpolation=None,
    ))]
    #[allow(clippy::too_many_arguments)]
    fn render_volume_pixels(
        &self,
        py: Python<'_>,
        mode: Option<String>,
        view: Option<String>,
        rotation_deg: Option<Vec<f64>>,
        orbit_deg: Option<f64>,
        center: Option<Vec<f64>>,
        spacing_mm: Option<f64>,
        zoom: Option<f64>,
        output_width: Option<u32>,
        output_height: Option<u32>,
        max_dim: Option<u32>,
        step_mm: Option<f64>,
        preset: Option<String>,
        transfer_function: Option<String>,
        shading: Option<bool>,
        perspective_fov_deg: Option<f64>,
        crop_voxels: Option<Vec<f64>>,
        crop_mm: Option<Vec<f64>>,
        window_center: Option<f64>,
        window_width: Option<f64>,
        interpolation: Option<String>,
    ) -> PyResult<RenderedVolumePixels> {
        let options = volume_render_options(
            mode,
            view,
            rotation_deg,
            orbit_deg,
            center,
            spacing_mm,
            zoom,
            output_width,
            output_height,
            max_dim,
            step_mm,
            preset,
            transfer_function,
            shading,
            perspective_fov_deg,
            crop_voxels,
            crop_mm,
            window_center,
            window_width,
            None,
            interpolation,
        )?;
        let volume = self.volume.clone();
        let rendered = py.allow_threads(|| {
            guarded(|| {
                let params =
                    dcm_resolve_volume_render_params(&volume, &options).map_err(to_py_err)?;
                dcm_render_volume_pixels(&volume, &params).map_err(to_py_err)
            })
        })?;
        Ok(RenderedVolumePixels {
            width: rendered.width,
            height: rendered.height,
            samples_per_pixel: u32::from(rendered.samples_per_pixel),
            data: PyBytes::new(py, &rendered.pixels).unbind(),
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Volume rendering (3D): DicomVolumeHandle.render_volume / render_volume_pixels
// ---------------------------------------------------------------------------------------------
//
// Arguments map one-to-one onto dcmnorm's shared `VolumeRenderOptions`, so defaults and
// validation are identical to the CLI's `--vr` flags and every other binding.

/// Unencoded volume rendering pixels (see `DicomVolumeHandle.render_volume_pixels`).
#[pyclass(get_all)]
struct RenderedVolumePixels {
    width: u32,
    height: u32,
    /// 1 (grayscale, the projection modes) or 4 (straight-alpha RGBA, composite).
    samples_per_pixel: u32,
    data: Py<PyBytes>,
}

fn fixed_array<const N: usize>(values: Option<Vec<f64>>, name: &str) -> PyResult<Option<[f64; N]>> {
    values
        .map(|values| {
            <[f64; N]>::try_from(values.as_slice())
                .map_err(|_| DcmnormError::new_err(format!("{name} must have exactly {N} numbers")))
        })
        .transpose()
}

#[allow(clippy::too_many_arguments)]
fn volume_render_options(
    mode: Option<String>,
    view: Option<String>,
    rotation_deg: Option<Vec<f64>>,
    orbit_deg: Option<f64>,
    center: Option<Vec<f64>>,
    spacing_mm: Option<f64>,
    zoom: Option<f64>,
    output_width: Option<u32>,
    output_height: Option<u32>,
    max_dim: Option<u32>,
    step_mm: Option<f64>,
    preset: Option<String>,
    transfer_function: Option<String>,
    shading: Option<bool>,
    perspective_fov_deg: Option<f64>,
    crop_voxels: Option<Vec<f64>>,
    crop_mm: Option<Vec<f64>>,
    window_center: Option<f64>,
    window_width: Option<f64>,
    background: Option<String>,
    interpolation: Option<String>,
) -> PyResult<DcmVolumeRenderOptions> {
    Ok(DcmVolumeRenderOptions {
        mode,
        view,
        rotation_deg: fixed_array(rotation_deg, "rotation_deg")?,
        orbit_deg,
        center: fixed_array(center, "center")?,
        spacing_mm,
        zoom,
        output_width,
        output_height,
        max_dim,
        step_mm,
        preset,
        transfer_function,
        shading,
        perspective_fov_deg,
        crop_voxels: fixed_array(crop_voxels, "crop_voxels")?,
        crop_mm: fixed_array(crop_mm, "crop_mm")?,
        window_center,
        window_width,
        background: background.as_deref().map(parse_render_color).transpose()?,
        interpolation,
    })
}

// ---------------------------------------------------------------------------------------------
// Texture export: DicomVolumeHandle.export_texture / export_frame_texture / export_frame_stack_texture
// ---------------------------------------------------------------------------------------------
//
// See dcmnorm::dicom_io::texture_export's own module doc for the format contract (metadata + raw
// row-major int16/uint16 payload, optionally gzip-compressed).

#[pyclass(get_all)]
struct TextureExportResult {
    /// 'volume', 'image2d', or 'framestack'.
    content_kind: String,
    /// 'int16' or 'uint16'.
    sample_format: String,
    /// 'none' or 'gzip' - matches how `data` below is actually encoded.
    compression: String,
    /// `False` means `data` is a bounded-error quantization (see `rescale_slope`/
    /// `rescale_intercept`), not an exact round-trip of the source samples.
    lossless: bool,
    width: u32,
    height: u32,
    /// Always 1 for `content_kind: 'image2d'`.
    depth: u32,
    /// `texel * rescale_slope + rescale_intercept` recovers the physical value (e.g. HU).
    rescale_slope: f64,
    rescale_intercept: f64,
    row_spacing_mm: f64,
    col_spacing_mm: f64,
    /// `0` for `content_kind: 'image2d'`.
    slice_spacing_mm: f64,
    /// `[x, y, z]`, LPS mm, center of voxel (0,0,0).
    origin: Vec<f64>,
    row_dir: Vec<f64>,
    col_dir: Vec<f64>,
    normal_dir: Vec<f64>,
    default_window_center: Option<f64>,
    default_window_width: Option<f64>,
    /// Whether the default window is the range of the values (neither the object nor the caller gave
    /// one). Such a window narrower than 1 is `LINEAR_EXACT`: black at center - width / 2, white at
    /// center + width / 2.
    default_window_from_range: bool,
    /// Whether the client shader should display `1.0 - windowed_intensity` rather than
    /// `windowed_intensity` - the invert decision `dcmnorm::dicom_io::render::resolve_grayscale_invert`
    /// makes (PresentationLUTShape overriding PhotometricInterpretation's MONOCHROME1/2-derived
    /// default). Always `False` for `content_kind: 'volume'` - see `TextureMeta::invert`'s own doc.
    invert: bool,
    /// `framestack` only (empty otherwise): each layer's own default window and invert decision,
    /// index-aligned with the layers - see `TextureMeta::layer_default_windows`. Prefer these over
    /// the stack-wide `default_window_*`/`invert` whenever present.
    layer_window_centers: Vec<f64>,
    layer_window_widths: Vec<f64>,
    layer_window_from_range: Vec<bool>,
    layer_invert: Vec<bool>,
    /// What was wrong with a source frame that was decoded nevertheless, as `FrameDecoder.warning` (the worst, if there
    /// are several: 'image_data_missing', 'completeness_unknown', 'color_order_uncertain', 'bit_depth_uncertain', 'end_marker_missing'). None if nothing.
    warning: Option<String>,
    /// `framestack` only: `warning` of each layer. Empty if none has one.
    layer_warnings: Vec<Option<String>>,
    native_width: u32,
    native_height: u32,
    native_depth: u32,
    downsampled: bool,
    /// Uncompressed byte length of `data`'s content.
    payload_bytes_raw: u64,
    /// `len(data)` - included on the result too (not just derivable from `data` Python-side) so
    /// a caller can log/cap transfer size without touching the buffer itself.
    payload_bytes_stored: u64,
    data: Py<PyBytes>,
}

fn texture_export_result(
    py: Python<'_>,
    meta: &DcmTextureMeta,
    payload: Vec<u8>,
) -> TextureExportResult {
    let (content_kind, sample_format, compression) = (
        match meta.content_kind {
            ::dcmnorm::dicom_io::ContentKind::Volume => "volume",
            ::dcmnorm::dicom_io::ContentKind::Image2D => "image2d",
            ::dcmnorm::dicom_io::ContentKind::FrameStack => "framestack",
        },
        match meta.sample_format {
            ::dcmnorm::dicom_io::SampleFormat::Int16 => "int16",
            ::dcmnorm::dicom_io::SampleFormat::Uint16 => "uint16",
            ::dcmnorm::dicom_io::SampleFormat::Rgb8 => "rgb8",
        },
        match meta.compression {
            DcmTextureCompression::None => "none",
            DcmTextureCompression::Gzip => "gzip",
        },
    );
    TextureExportResult {
        content_kind: content_kind.to_owned(),
        sample_format: sample_format.to_owned(),
        compression: compression.to_owned(),
        lossless: meta.lossless,
        width: meta.width,
        height: meta.height,
        depth: meta.depth,
        rescale_slope: meta.rescale_slope,
        rescale_intercept: meta.rescale_intercept,
        row_spacing_mm: meta.row_spacing_mm,
        col_spacing_mm: meta.col_spacing_mm,
        slice_spacing_mm: meta.slice_spacing_mm,
        origin: meta.origin.to_vec(),
        row_dir: meta.row_dir.to_vec(),
        col_dir: meta.col_dir.to_vec(),
        normal_dir: meta.normal_dir.to_vec(),
        default_window_center: meta.default_window_center,
        default_window_width: meta.default_window_width,
        default_window_from_range: meta.default_window_from_range,
        invert: meta.invert,
        layer_window_centers: meta
            .layer_default_windows
            .iter()
            .map(|(center, _)| *center)
            .collect(),
        layer_window_widths: meta
            .layer_default_windows
            .iter()
            .map(|(_, width)| *width)
            .collect(),
        layer_window_from_range: meta.layer_window_from_range.clone(),
        layer_invert: meta.layer_invert.clone(),
        warning: meta.warning.map(str::to_owned),
        layer_warnings: meta
            .layer_warnings
            .iter()
            .map(|warning| warning.map(str::to_owned))
            .collect(),
        native_width: meta.native_dims.0,
        native_height: meta.native_dims.1,
        native_depth: meta.native_dims.2,
        downsampled: meta.downsampled,
        payload_bytes_raw: meta.payload_bytes_raw,
        payload_bytes_stored: meta.payload_bytes_stored,
        data: PyBytes::new(py, &payload).unbind(),
    }
}

/// Packs a single frame's raw (unwindowed) physical values as a depth-1 "1-slice volume" texture
/// - lets a large diagnostic 2D image (e.g. DX/CR/mammography) reuse the exact same client GPU
/// texture/shader pipeline as an MPR volume, instead of the lossy zoomed-JPEG path `render_frame`
/// produces. Mirrors `dcmnorm --render-frame ... --output-type texture file.dcm out.gputex`.
/// `frame_index` defaults to 0.
#[pyfunction]
#[pyo3(signature = (file_path, frame_index=None, target_max_dim=None, compression=None, window_center=None, window_width=None))]
fn export_frame_texture(
    py: Python<'_>,
    file_path: String,
    frame_index: Option<u32>,
    target_max_dim: Option<u32>,
    compression: Option<String>,
    window_center: Option<f64>,
    window_width: Option<f64>,
) -> PyResult<TextureExportResult> {
    let compression = parse_texture_compression(compression.as_deref())?;
    let default_window = match (window_center, window_width) {
        (Some(center), Some(width)) => Some((center, width)),
        _ => None,
    };

    let packed = py.allow_threads(|| {
        guarded(|| {
            let object = read_dicom_file(PathBuf::from(&file_path)).map_err(to_py_err)?;
            dcm_pack_dicom_frame_texture(
                &object,
                frame_index.unwrap_or(0) as usize,
                target_max_dim,
                default_window,
                compression,
            )
            .map_err(to_py_err)
        })
    })?;

    Ok(texture_export_result(py, &packed.meta, packed.payload))
}

/// One source file (and, for a cine/multiframe instance, the specific frames within it) to pack
/// into a frame-stack texture - see `export_frame_stack_texture`.
#[pyclass(get_all)]
#[derive(Clone)]
struct FrameStackSource {
    file_path: String,
    frame_indices: Option<Vec<u32>>,
}

#[pymethods]
impl FrameStackSource {
    /// `frame_indices` defaults to `[0]` if not given.
    #[new]
    #[pyo3(signature = (file_path, frame_indices=None))]
    fn new(file_path: String, frame_indices: Option<Vec<u32>>) -> Self {
        FrameStackSource {
            file_path,
            frame_indices,
        }
    }
}

/// Packs several independent frames (from one or more files) as one texture-array upload - see
/// `dcmnorm::dicom_io::pack_frame_stack_texture`'s own doc for the full contract (no resampling,
/// no cross-layer interpolation, no physical geometry). Mirrors `export_frame_texture`'s
/// options/result shape, generalized to many sources. One entry per source FILE, not per frame -
/// a cine/multiframe instance uses ONE source with several `frame_indices` (its file is parsed
/// once, however many of its frames end up in the stack), while a multi-image series uses one
/// source per instance file (`frame_indices` defaulting to `[0]`). The result's layer order is
/// the flattened source order followed by each source's own `frame_indices` order - callers must
/// supply sources in the exact order the client's own frame/instance index expects.
#[pyfunction]
#[pyo3(signature = (sources, compression=None, window_center=None, window_width=None))]
fn export_frame_stack_texture(
    py: Python<'_>,
    sources: Vec<FrameStackSource>,
    compression: Option<String>,
    window_center: Option<f64>,
    window_width: Option<f64>,
) -> PyResult<TextureExportResult> {
    let compression = parse_texture_compression(compression.as_deref())?;
    let default_window = match (window_center, window_width) {
        (Some(center), Some(width)) => Some((center, width)),
        _ => None,
    };

    let packed = py.allow_threads(|| {
        guarded(|| {
            // Read each distinct source file exactly once, regardless of how many frame indices
            // it contributes - avoids re-parsing the same multi-MB file per frame for a cine loop.
            let objects = sources
                .iter()
                .map(|source| read_dicom_file(PathBuf::from(&source.file_path)).map_err(to_py_err))
                .collect::<PyResult<Vec<_>>>()?;

            let mut frame_refs: Vec<(&dcmnorm_object::DefaultDicomObject, usize)> = Vec::new();
            for (source, object) in sources.iter().zip(objects.iter()) {
                let indices = source.frame_indices.clone().unwrap_or_else(|| vec![0]);
                for index in indices {
                    frame_refs.push((object, index as usize));
                }
            }

            dcm_pack_dicom_frame_stack_texture(&frame_refs, default_window, compression)
                .map_err(to_py_err)
        })
    })?;

    Ok(texture_export_result(py, &packed.meta, packed.payload))
}

// ---------------------------------------------------------------------------------------------
// DICOM SCP: start_dicom_server
// ---------------------------------------------------------------------------------------------
//
// C-FIND/C-MOVE/"association complete" business logic is delegated to Python via plain callables,
// invoked synchronously (GIL acquired via `Python::with_gil`) from each connection's own OS
// thread (spawned inside dcmnorm's start_scp) - dcmnorm's `ScpHandlers` trait itself is
// synchronous, so unlike the Node bindings (whose JS callbacks are inherently async and need a
// ThreadsafeFunction/Promise/oneshot-channel bridge), a Python callable's return value is used
// directly, no bridging required.

struct PyScpHandlers {
    on_find: Py<PyAny>,
    on_move: Py<PyAny>,
    on_association_complete: Py<PyAny>,
    on_find_dataset: Option<Py<PyAny>>,
    on_normalized_request: Option<Py<PyAny>>,
    on_find_page: Option<Py<PyAny>>,
    on_store_refused: Option<Py<PyAny>>,
    /// Whether `on_find`, `on_move` and `on_association_complete` get the association as a last argument
    /// (`start_dicom_server(..., with_association=True)`).
    with_association: bool,
}

/// An association as the dict `on_find`/`on_move`/`on_association_complete` get with `with_association=True`.
fn association_dict<'py>(
    py: Python<'py>,
    association: &DcmAssociationInfo<'_>,
) -> PyResult<Bound<'py, PyDict>> {
    let dict = PyDict::new(py);
    dict.set_item("calling_ae_title", association.calling_ae_title)?;
    dict.set_item("called_ae_title", association.called_ae_title)?;
    dict.set_item("peer", association.peer)?;
    Ok(dict)
}

impl PyScpHandlers {
    fn find(
        &self,
        association: Option<&DcmAssociationInfo<'_>>,
        filter: &HashMap<String, String>,
    ) -> std::result::Result<Vec<HashMap<String, String>>, String> {
        Python::with_gil(|py| {
            let result = match association.filter(|_| self.with_association) {
                Some(association) => {
                    let association =
                        association_dict(py, association).map_err(|error| error.to_string())?;
                    self.on_find.call1(py, (filter.clone(), association))
                }
                None => self.on_find.call1(py, (filter.clone(),)),
            }
            .map_err(|error| error.to_string())?;
            result
                .extract::<Vec<HashMap<String, String>>>(py)
                .map_err(|error| error.to_string())
        })
    }

    fn move_study(
        &self,
        association: Option<&DcmAssociationInfo<'_>>,
        study_instance_uid: &str,
        move_destination_ae: &str,
    ) -> std::result::Result<bool, String> {
        Python::with_gil(|py| {
            let result = match association.filter(|_| self.with_association) {
                Some(association) => {
                    let association =
                        association_dict(py, association).map_err(|error| error.to_string())?;
                    self.on_move
                        .call1(py, (study_instance_uid, move_destination_ae, association))
                }
                None => self
                    .on_move
                    .call1(py, (study_instance_uid, move_destination_ae)),
            }
            .map_err(|error| error.to_string())?;
            result
                .extract::<bool>(py)
                .map_err(|error| error.to_string())
        })
    }

    fn association_complete(
        &self,
        association: Option<&DcmAssociationInfo<'_>>,
        stored_instances_by_study: &HashMap<String, Vec<String>>,
    ) {
        Python::with_gil(|py| {
            let _ = match association.filter(|_| self.with_association) {
                Some(association) => association_dict(py, association).and_then(|association| {
                    self.on_association_complete
                        .call1(py, (stored_instances_by_study.clone(), association))
                }),
                None => self
                    .on_association_complete
                    .call1(py, (stored_instances_by_study.clone(),)),
            };
        });
    }
}

impl DcmScpHandlers for PyScpHandlers {
    fn on_find(
        &self,
        filter: &HashMap<String, String>,
    ) -> std::result::Result<Vec<HashMap<String, String>>, String> {
        self.find(None, filter)
    }

    /// As before this existed, the SOP class is not passed to `on_find`.
    fn on_find_from(
        &self,
        association: &DcmAssociationInfo<'_>,
        _sop_class_uid: &str,
        filter: &HashMap<String, String>,
    ) -> std::result::Result<Vec<HashMap<String, String>>, String> {
        self.find(Some(association), filter)
    }

    fn on_find_page(
        &self,
        request: &DcmFindPageRequest<'_>,
    ) -> std::result::Result<DcmFindPage, String> {
        let Some(callback) = &self.on_find_page else {
            return self
                .on_find_from(request.association, request.sop_class_uid, request.filter)
                .map(|matches| DcmFindPage {
                    matches,
                    ..DcmFindPage::default()
                });
        };
        let request_json = dcm_find_page_request_json(request, DcmFindJsonNaming::SnakeCase);
        let response = Python::with_gil(|py| -> PyResult<String> {
            let json = py.import("json")?;
            let request = json.call_method1("loads", (request_json,))?;
            let result = callback.call1(py, (request,))?;
            json.call_method1("dumps", (result,))?.extract::<String>()
        })
        .map_err(|error| format!("on_find_page: {error}"))?;
        dcm_find_page_from_json(&response, "on_find_page")
    }

    fn on_find_dataset(
        &self,
        request: &DcmFindRequest<'_>,
    ) -> std::result::Result<DcmFindOutcome, String> {
        let callback = self
            .on_find_dataset
            .as_ref()
            .ok_or_else(|| "no on_find_dataset callback was given".to_owned())?;
        let request_json = dcm_find_request_json(request, DcmFindJsonNaming::SnakeCase)?;
        let response = Python::with_gil(|py| -> PyResult<String> {
            let json = py.import("json")?;
            let request = json.call_method1("loads", (request_json,))?;
            let result = callback.call1(py, (request,))?;
            json.call_method1("dumps", (result,))?.extract::<String>()
        })
        .map_err(|error| format!("on_find_dataset: {error}"))?;
        dcm_find_outcome_from_json(&response, "on_find_dataset")
    }

    fn on_normalized(
        &self,
        request: &DcmNormalizedRequest<'_>,
    ) -> std::result::Result<DcmNormalizedOutcome, String> {
        let callback = self
            .on_normalized_request
            .as_ref()
            .ok_or_else(|| "no on_normalized_request callback was given".to_owned())?;
        let request_json = dcm_normalized_request_json(request, DcmFindJsonNaming::SnakeCase)?;
        let response = Python::with_gil(|py| -> PyResult<String> {
            let json = py.import("json")?;
            let request = json.call_method1("loads", (request_json,))?;
            let result = callback.call1(py, (request,))?;
            json.call_method1("dumps", (result,))?.extract::<String>()
        })
        .map_err(|error| format!("on_normalized_request: {error}"))?;
        dcm_normalized_outcome_from_json(&response, "on_normalized_request")
    }

    fn on_move(
        &self,
        study_instance_uid: &str,
        move_destination_ae: &str,
    ) -> std::result::Result<bool, String> {
        self.move_study(None, study_instance_uid, move_destination_ae)
    }

    fn on_move_from(
        &self,
        association: &DcmAssociationInfo<'_>,
        study_instance_uid: &str,
        move_destination_ae: &str,
    ) -> std::result::Result<bool, String> {
        self.move_study(Some(association), study_instance_uid, move_destination_ae)
    }

    fn on_association_complete(&self, stored_instances_by_study: &HashMap<String, Vec<String>>) {
        self.association_complete(None, stored_instances_by_study);
    }

    fn on_association_complete_from(
        &self,
        association: &DcmAssociationInfo<'_>,
        stored_instances_by_study: &HashMap<String, Vec<String>>,
    ) {
        self.association_complete(Some(association), stored_instances_by_study);
    }

    fn on_store_refused(&self, refusal: &DcmStoreRefusal<'_>) {
        let Some(callback) = &self.on_store_refused else {
            return;
        };
        let refusal = dcm_store_refusal_json(refusal, DcmFindJsonNaming::SnakeCase);
        let _ = Python::with_gil(|py| -> PyResult<()> {
            let refusal = py.import("json")?.call_method1("loads", (refusal,))?;
            callback.call1(py, (refusal,)).map(drop)
        });
    }
}

#[pyclass]
struct DicomServerHandle {
    inner: Mutex<Option<DicomScp>>,
    local_port: u16,
}

#[pymethods]
impl DicomServerHandle {
    #[getter]
    fn local_port(&self) -> u32 {
        self.local_port as u32
    }

    /// Stops accepting new associations and waits for the listener to shut down. Associations
    /// already in progress finish independently (or hit their own idle timeout) - this does not
    /// interrupt them. Safe to call more than once.
    fn close(&self, py: Python<'_>) {
        let scp = self.inner.lock().unwrap().take();
        if let Some(scp) = scp {
            py.allow_threads(|| scp.stop());
        }
    }
}

/// Starts a DICOM SCP (association acceptor) on `port` (0 picks an ephemeral port - see the
/// returned handle's `local_port`), answering C-ECHO, C-STORE, C-FIND, and C-MOVE. C-ECHO and
/// C-STORE are handled entirely natively (C-STORE writes each received instance under
/// `cache_path` as `S_<StudyInstanceUID>/<Modality>_<SOPInstanceUID>.dcm`, characters that aren't
/// file-name safe replaced by `_` and a changed UID suffixed with a short hash); C-FIND, C-MOVE, and
/// "association complete" (fired once per association that stored at least one instance) are
/// delegated to the given Python callables:
///
/// - `on_find(filter: dict) -> list[dict]` - `filter` has every key of the request's Identifier that has a value, by
///   DICOM keyword (`(gggg,eeee)` for a private or unknown tag), as it was sent: `{"StudyDate": "20261201-",
///   "PatientName": "SMI*", "ModalitiesInStudy": "CT\\PT"}`; `find_keys` and `on_find_page` take them apart. Don't
///   ignore a key you don't know in silence: the answer then has more than was asked for. (Not in it: sequences,
///   Query/Retrieve Level, Specific Character Set and Timezone Offset From UTC.) Must return a list of matched-study
///   dicts, values by DICOM keyword, all strings. StudyInstanceUID, AccessionNumber, PatientID, IssuerOfPatientID,
///   PatientName, PatientBirthDate, StudyDate, StudyTime, StudyDescription, ModalitiesInStudy,
///   NumberOfStudyRelatedSeries and NumberOfStudyRelatedInstances are always sent, any other attribute (StudyID,
///   PatientSex, ...) if the request asks for it. The server adds the Query/Retrieve Level and, if the match has none,
///   its own AE title as RetrieveAETitle.
/// - `on_move(study_instance_uid: str, move_destination_ae: str) -> bool` - whether the move was
///   successfully queued.
/// - `on_association_complete(stored_instances_by_study: dict[str, list[str]])` - maps each
///   StudyInstanceUID to the on-disk paths of every instance C-STORE'd for it during that
///   association. Return value is ignored.
///
/// With `with_association=True`, each of these three also gets, as a last argument, the association the request came
/// on: a dict with `calling_ae_title`, `called_ae_title` and `peer` (the requestor's `"ip:port"`), so an application
/// can log which association a request came from: `on_find(filter, association)`, `on_move(study_instance_uid,
/// move_destination_ae, association)`, `on_association_complete(stored_instances_by_study, association)`. Off by
/// default, so callables written for the shorter signatures keep working unchanged.
///
/// `on_log`, if given, is called (from whichever connection thread is handling the association at
/// the time) with a debug-detail line per association accept/negotiation, each request/response,
/// and release/abort - the SCP-side counterpart of `on_log` on `echo_scu`/`store_scu`/
/// `find_scu`/`move_scu`.
///
/// `on_find_dataset(request: dict) -> dict`, if given, answers C-FIND for the SOP classes in
/// `dataset_find_sop_classes` (default: Modality Worklist, `1.2.840.10008.5.1.4.31`) with whole
/// datasets, sequences included. `request` has `sop_class_uid`, `calling_ae_title`,
/// `called_ae_title`, `peer`, `negotiated` and `identifier`, the request's Identifier as standard DICOM JSON
/// (hex keys). It must return `{"status": 0, "matches": [...]}` (each match a standard DICOM JSON
/// dict, already matched and pruned - `find_matches` does both; an optional `"pending_status":
/// 0xFF01` when some optional keys weren't supported) or `{"status": 0xC000, "error_comment":
/// "..."}` for a failure status. An exception, or a return value that isn't that shape, answers
/// 0xC000. Other C-FINDs still go to `on_find`.
///
/// `on_normalized_request(request: dict) -> dict`, if given, answers N-CREATE, N-SET, N-ACTION and
/// N-EVENT-REPORT (DIMSE-N) for the SOP classes in `normalized_sop_classes` (default: Modality
/// Performed Procedure Step, `1.2.840.10008.3.1.2.3.3`; Storage Commitment Push Model,
/// `1.2.840.10008.1.20.1`, has to be listed), which are then accepted at association negotiation,
/// with the SCP/SCU roles the requestor proposes. `request` has `command`, `action_type_id` (an
/// N-ACTION) or `event_type_id` (an N-EVENT-REPORT), `sop_class_uid`, `sop_instance_uid` (generated as
/// `2.25.<decimal>` for an N-CREATE without one, and returned in the response),
/// `calling_ae_title`, `called_ae_title`, `peer` and `dataset` (standard DICOM JSON, `{}` if none).
/// It must return `{"status": 0, "sop_instance_uid"?: ..., "dataset"?: {...}, "error_comment"?:
/// ...}`; an exception, or a return value that isn't that shape, answers 0x0110. The MPPS
/// and storage commitment SOP classes are refused at negotiation unless listed; an N-CREATE/N-SET
/// for an unlisted SOP class, or a request on a presentation context not accepted for its SOP
/// class, is answered 0x0122, one with a data set over 4 MiB 0x0213, and N-GET, N-DELETE, an
/// N-ACTION/N-EVENT-REPORT for an unlisted SOP class and an operation the SOP class doesn't have
/// 0x0211 (a data set the callback won't get is dropped as it arrives). The callback decides who may change a step: a UID
/// is no authority (remember who created it, check that at N-SET).
///
/// `on_find_page(request: dict) -> dict`, if given, answers study-level C-FINDs instead of `on_find`, a page at a
/// time, each page sent to the requestor as soon as it is there: for searches that can match so many studies that
/// collecting them all first would keep the requestor waiting too long. `request` has `filter` (as `on_find` gets it),
/// `level` (the Query/Retrieve Level, `""` if none was sent), `cursor` (`None` for the first page), `sop_class_uid`,
/// `calling_ae_title`, `called_ae_title`, `peer`, and `keys`, `negotiated` and `timezone_offset`, see below. It must
/// return `{"matches": [...], "next"?: "..."}`, `matches` as
/// `on_find`'s; while there is a `next` (any string but the page's own cursor), it is called again with it as `cursor`,
/// but not once the requestor has cancelled the C-FIND or gone away. An exception, or a return value of another shape,
/// answers 0xC000, also after earlier pages.
///
/// `keys` has each key of the request, the ones without a value and sequences too, as a dict of `keyword`, `tag`, `vr`
/// and `match`, and those of `value`, `values`, `from`, `to`, `keys` and `problem` that apply. `match` is the type of
/// matching (PS3.4 C.2.2.2): `universal` (no value or `*`: matches everything, the requestor wants the attribute back),
/// `single`, `wildcard` (`*` and `?`), `range` (of dates or times), `list` (`values`, any of them), `sequence` (`keys`
/// are its item's), `invalid` (`problem` says why) and, if negotiated, `empty` (matches what has no value) and `all`
/// (`values`, each of them). A date or time key, also a single one, has the first and last moment it covers in `from`
/// and `to`, inclusive and in full (`YYYYMMDD`, `HHMMSS.FFFFFF`, `YYYYMMDDHHMMSS.FFFFFF`); an open end has none.
///
/// A page may also have `"unsupported_keys": ["StudyID"]`, the keywords (or tags) that its matches were not matched on.
/// If the request has any of them its matches go out with status 0xFF01, which tells the requestor that they may be more
/// than it asked for. Instead of a page, `{"status": 0xA900, "error_comment"?: "..."}` ends the C-FIND with a failure:
/// 0xA900 for a key that can't be matched, 0xA700 out of resources, 0xC000 unable to process.
///
/// A Patient Root C-FIND at PATIENT level is answered with each patient (Patient ID, within `IssuerOfPatientID` if the
/// matches have one) once, in the order given, whichever callable gives the studies. An `on_find_page` that decides
/// itself what is one patient adds `"as_given": True` to its page, and its matches are sent as they are (give each a
/// `QueryRetrieveLevel` then).
///
/// `find_negotiation` lists what the callables do of the options that a requestor can propose (SOP Class Extended
/// Negotiation, PS3.4 C.5.1.1): `relational`, `combined_date_time` (a date and a time range are one range of
/// date-times), `fuzzy_names`, `timezone`, `enhanced_multi_frame`, `empty_value` (a key of `""` in quotation marks
/// matches what has no value) and `multiple_value` (each value of a list must match). `negotiated` in a request says
/// which were agreed on. Default none, and a proposal is left unanswered.
///
/// `required_store_attributes` lists the attributes that a C-STORE's data set must have, by DICOM keyword (or tag). One that lacks
/// any, or has it without a value, is not stored but answered 0xC000, the Error Comment and Offending Element naming what
/// is missing. By default these are StudyInstanceUID, SeriesInstanceUID and SOPInstanceUID, but only SOPInstanceUID for
/// the SOP classes of objects that belong to no patient (Non-Patient Object Storage, PS3.4 GG.3: hanging protocols,
/// color palettes, implant templates, ...). A list goes for every SOP class; an empty one stores whatever comes. A sender
/// that hears success may delete its copy, so list all that the application can't do without.
///
/// `on_store_refused(refusal: dict)`, if given, is told of every C-STORE that was answered with a failure, so an
/// application can show it: `{"status": 0xC000, "error": "missing attribute: StudyInstanceUID", "missing_attributes":
/// ["StudyInstanceUID"], "sop_class_uid", "sop_instance_uid", "study_instance_uid", "series_instance_uid",
/// "calling_ae_title", "called_ae_title", "peer"}`. `missing_attributes` is empty if it failed for another reason (it
/// disagrees with its request, can't be read or written), and the study and series UID are `None` if not known. `error`
/// never has a value of the data set; `on_log` has more detail. The answer has gone out by then, so the callable can
/// neither delay nor change it, and an exception is ignored; the association's next message waits for it to return. It is
/// always called before the `on_log` line for the end of the association and before `on_association_complete`.
///
/// Accepts every proposed presentation context regardless of abstract syntax (but the MPPS and
/// storage commitment SOP classes, unless listed in `normalized_sop_classes`) - this is a permissive "accept anything a
/// real sender proposes" SCP, not a curated allow-list. A C-CANCEL-RQ during a C-FIND stops the
/// matches and answers 0xFE00.
#[pyfunction]
#[pyo3(signature = (
    port, cache_path, ae_title, on_find, on_move, on_association_complete,
    max_pdu_length=None, idle_timeout_ms=None, on_log=None,
    on_find_dataset=None, dataset_find_sop_classes=None,
    on_normalized_request=None, normalized_sop_classes=None, with_association=false,
    on_find_page=None, find_negotiation=None, on_store_refused=None, required_store_attributes=None,
))]
#[allow(clippy::too_many_arguments)]
fn start_dicom_server(
    py: Python<'_>,
    port: u16,
    cache_path: String,
    ae_title: String,
    on_find: Py<PyAny>,
    on_move: Py<PyAny>,
    on_association_complete: Py<PyAny>,
    max_pdu_length: Option<u32>,
    idle_timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
    on_find_dataset: Option<Py<PyAny>>,
    dataset_find_sop_classes: Option<Vec<String>>,
    on_normalized_request: Option<Py<PyAny>>,
    normalized_sop_classes: Option<Vec<String>>,
    with_association: bool,
    on_find_page: Option<Py<PyAny>>,
    find_negotiation: Option<Vec<String>>,
    on_store_refused: Option<Py<PyAny>>,
    required_store_attributes: Option<Vec<String>>,
) -> PyResult<DicomServerHandle> {
    let find_negotiation = self::find_negotiation(find_negotiation)?;
    let dataset_find_sop_classes = match (&on_find_dataset, dataset_find_sop_classes) {
        (None, _) => Vec::new(),
        (Some(_), Some(classes)) => classes,
        (Some(_), None) => vec![MODALITY_WORKLIST_FIND.to_owned()],
    };
    let normalized_sop_classes = match (&on_normalized_request, normalized_sop_classes) {
        (None, _) => Vec::new(),
        (Some(_), Some(classes)) => classes,
        (Some(_), None) => vec![MODALITY_PERFORMED_PROCEDURE_STEP.to_owned()],
    };
    let handlers: Arc<dyn DcmScpHandlers> = Arc::new(PyScpHandlers {
        on_find,
        on_move,
        on_association_complete,
        on_find_dataset,
        on_normalized_request,
        on_find_page,
        on_store_refused,
        with_association,
    });
    let options = DcmScpOptions {
        ae_title,
        // 256 KiB, matching ScpOptions::default() - see that struct's doc comment for why this
        // ceiling has to be generous rather than per-requestor.
        max_pdu_length: max_pdu_length.unwrap_or(262_144),
        idle_timeout: Duration::from_millis(u64::from(idle_timeout_ms.unwrap_or(300_000))),
        on_log: dimse_logger_arc(on_log),
        dataset_find_sop_classes,
        find_negotiation,
        normalized_sop_classes,
        required_store_attributes,
        ..Default::default()
    };

    let scp = py
        .allow_threads(|| dcm_start_scp(port, PathBuf::from(cache_path), handlers, options))
        .map_err(to_py_err)?;
    let local_port = scp.local_port();

    Ok(DicomServerHandle {
        inner: Mutex::new(Some(scp)),
        local_port,
    })
}

/// Modality Worklist Information Model - FIND.
const MODALITY_WORKLIST_FIND: &str = "1.2.840.10008.5.1.4.31";

/// Modality Performed Procedure Step SOP Class.
const MODALITY_PERFORMED_PROCEDURE_STEP: &str = "1.2.840.10008.3.1.2.3.3";

/// Whether this build's `start_dicom_server` answers N-CREATE/N-SET (`on_normalized_request`) and
/// has `normalized_scu`. Always `True` here.
#[pyfunction]
fn supports_normalized_services() -> bool {
    true
}

/// Whether this build's `start_dicom_server` refuses a C-STORE without its UIDs and takes `on_store_refused` and
/// `required_store_attributes`. Always `True` here.
#[pyfunction]
fn supports_store_refusals() -> bool {
    true
}

/// Whether this build's `start_dicom_server` takes `on_find_page`. Always `True` here.
#[pyfunction]
fn supports_find_pages() -> bool {
    true
}

/// Whether this build takes and sends N-ACTION and N-EVENT-REPORT (`on_normalized_request`,
/// `normalized_scu`), as storage commitment needs. Always `True` here.
#[pyfunction]
fn supports_storage_commitment() -> bool {
    true
}

/// Sends one DIMSE-N request - N-CREATE or N-SET, e.g. a Modality Performed Procedure Step created
/// IN PROGRESS and later set COMPLETED, or N-ACTION or N-EVENT-REPORT, e.g. a storage commitment
/// request or result - to `destination` ("host:port") on an association of its own. `request` is a
/// dict (or its JSON string): `{"command": "N-CREATE" | "N-SET" | "N-ACTION" | "N-EVENT-REPORT",
/// "sop_class_uid": "1.2.840.10008.3.1.2.3.3", "sop_instance_uid"?: ..., "action_type_id"?: 1,
/// "event_type_id"?: 1, "dataset"?: {...}}` (`dataset` standard DICOM JSON; absent or `None` sends
/// no data set; an N-CREATE without `sop_instance_uid` lets the SCP assign one, the others need it;
/// an N-ACTION needs `action_type_id`, an N-EVENT-REPORT `event_type_id`). An N-EVENT-REPORT
/// proposes the SCP role for this side, and raises if the peer refuses it. Returns `{"status",
/// "sop_instance_uid", "dataset", "error_comment"}`: every status is a result (check `status`),
/// `dataset` is `{}` when the response had none, `sop_instance_uid` the request's when the
/// response leaves it out. Raises `DcmnormError` for a bad request, a failed exchange (no
/// association, the SOP class not accepted, a timeout) or a response about another SOP class or
/// instance (or a successful N-CREATE without the UID of the instance it created); a late or
/// failed release after the response is only logged.
#[pyfunction]
#[pyo3(signature = (destination, request, calling_ae_title=None, called_ae_title=None, max_pdu_length=None, timeout_ms=None, on_log=None, transfer_syntaxes=None))]
#[allow(clippy::too_many_arguments)]
fn normalized_scu(
    py: Python<'_>,
    destination: String,
    request: Py<PyAny>,
    calling_ae_title: Option<String>,
    called_ae_title: Option<String>,
    max_pdu_length: Option<u32>,
    timeout_ms: Option<u32>,
    on_log: Option<Py<PyAny>>,
    transfer_syntaxes: Option<Vec<String>>,
) -> PyResult<Py<PyAny>> {
    let json = py.import("json")?;
    let request_json = match request.extract::<String>(py) {
        Ok(text) => text,
        Err(_) => json
            .call_method1("dumps", (request,))?
            .extract::<String>()?,
    };
    let request = dcm_normalized_scu_request_from_json(&request_json)
        .map_err(|e| to_py_err(format!("normalized_scu: {e}")))?;
    let response = py.allow_threads(|| {
        guarded(|| {
            let response = dcm_normalized_scu(
                &destination,
                &request,
                DcmNormalizedScuOptions {
                    calling_ae_title: calling_ae_title.unwrap_or_else(|| "DCMNORM".to_owned()),
                    called_ae_title,
                    max_pdu_length: max_pdu_length.unwrap_or(16384),
                    timeout: timeout_ms.map(|ms| Duration::from_millis(ms as u64)),
                    on_log: dimse_logger(on_log),
                    cancel: None,
                    transfer_syntaxes: transfer_syntaxes.unwrap_or_default(),
                },
            )
            .map_err(to_py_err)?;
            dcm_normalized_scu_response_json(&response, true).map_err(to_py_err)
        })
    })?;
    Ok(json.call_method1("loads", (response,))?.unbind())
}

#[pymodule]
fn dcmnorm(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add("DcmnormError", module.py().get_type::<DcmnormError>())?;

    module.add_function(wrap_pyfunction!(read_tags, module)?)?;
    module.add_function(wrap_pyfunction!(read_json, module)?)?;
    module.add_function(wrap_pyfunction!(write_json, module)?)?;
    module.add_function(wrap_pyfunction!(edit_tags, module)?)?;
    module.add_function(wrap_pyfunction!(transcode, module)?)?;
    module.add_function(wrap_pyfunction!(check_dicom, module)?)?;
    module.add_function(wrap_pyfunction!(video_frame_count_note, module)?)?;
    module.add_function(wrap_pyfunction!(video_conversion_note, module)?)?;

    module.add_function(wrap_pyfunction!(write_dicomdir, module)?)?;
    module.add_class::<DicomdirEntry>()?;
    module.add_class::<DicomdirRecordCount>()?;
    module.add_class::<DicomdirSynthesized>()?;
    module.add_class::<WriteDicomdirResult>()?;

    module.add_function(wrap_pyfunction!(echo_scu, module)?)?;
    module.add_function(wrap_pyfunction!(start_echo_scu, module)?)?;
    module.add_function(wrap_pyfunction!(store_scu, module)?)?;
    module.add_function(wrap_pyfunction!(start_store_scu, module)?)?;
    module.add_function(wrap_pyfunction!(find_scu, module)?)?;
    module.add_function(wrap_pyfunction!(start_find_scu, module)?)?;
    module.add_function(wrap_pyfunction!(find_matches, module)?)?;
    module.add_function(wrap_pyfunction!(find_keys, module)?)?;
    module.add_function(wrap_pyfunction!(supports_find_keys, module)?)?;
    module.add_function(wrap_pyfunction!(normalized_scu, module)?)?;
    module.add_function(wrap_pyfunction!(supports_normalized_services, module)?)?;
    module.add_function(wrap_pyfunction!(supports_storage_commitment, module)?)?;
    module.add_function(wrap_pyfunction!(supports_find_pages, module)?)?;
    module.add_function(wrap_pyfunction!(supports_store_refusals, module)?)?;
    module.add_function(wrap_pyfunction!(move_scu, module)?)?;
    module.add_class::<EchoScuHandle>()?;
    module.add_class::<StoreScuHandle>()?;
    module.add_class::<StoreScuResult>()?;
    module.add_class::<FindScuHandle>()?;
    module.add_class::<MoveScuHandle>()?;
    module.add_class::<MoveScuResult>()?;

    module.add_function(wrap_pyfunction!(render_frame, module)?)?;
    #[cfg(feature = "video-codec")]
    module.add_function(wrap_pyfunction!(render_movie, module)?)?;
    module.add_class::<RenderedFrame>()?;
    #[cfg(feature = "video-codec")]
    module.add_class::<RenderedMovie>()?;
    module.add_class::<OverlaySummary>()?;

    module.add_function(wrap_pyfunction!(describe_wsi, module)?)?;
    module.add_function(wrap_pyfunction!(describe_wsi_layout, module)?)?;
    module.add_function(wrap_pyfunction!(describe_slide_file, module)?)?;
    module.add_function(wrap_pyfunction!(convert_slide_file, module)?)?;
    module.add_function(wrap_pyfunction!(edit_wsi, module)?)?;
    module.add_function(wrap_pyfunction!(render_wsi, module)?)?;
    module.add_class::<WsiLevel>()?;
    module.add_class::<RenderedWsi>()?;

    module.add_function(wrap_pyfunction!(build_volume, module)?)?;
    module.add_class::<DicomVolumeHandle>()?;
    module.add_class::<RenderedVolumePixels>()?;

    module.add_function(wrap_pyfunction!(export_frame_texture, module)?)?;
    module.add_function(wrap_pyfunction!(export_frame_stack_texture, module)?)?;
    module.add_class::<FrameStackSource>()?;
    module.add_class::<TextureExportResult>()?;

    module.add_function(wrap_pyfunction!(start_dicom_server, module)?)?;
    module.add_class::<DicomServerHandle>()?;

    dataset::register(module)?;
    frames::register(module)?;
    objects::register(module)?;

    Ok(())
}
