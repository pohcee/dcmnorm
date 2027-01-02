#[cfg(test)]
mod annotation_tests;
pub mod api_error;
mod bulk_data;
mod cad_report;
#[cfg(test)]
mod cad_report_tests;
mod cad_report_write;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod command_set_tests;
mod common;
mod consistency;
pub mod dataset_api;
#[cfg(test)]
mod dataset_conformance_tests;
pub mod dataset_tree;
mod deep_samples;
mod derived_object;
mod dicomdir;
#[cfg(not(target_arch = "wasm32"))]
mod dimse;
mod filter;
mod find_keys;
mod find_matching;
mod flat_json;
mod frame_decoder;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod frame_decoder_tests;
mod frame_index;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod frame_index_tests;
mod grey_look;
mod histogram;
mod io;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod jpeg2000_defect_tests;
mod jpeg2000_openjpeg;
mod jpeg_ls;
mod jpeg_tile;
mod jpeg_xl;
mod json;
mod kakadu;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod large_file_tests;
mod missing_data;
#[cfg(feature = "video-codec")]
mod movie;
#[cfg(all(test, feature = "video-codec", not(target_arch = "wasm32")))]
mod movie_tests;
mod mpeg;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod nesting_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod normalized_tests;
mod parametric_map;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod parametric_map_tests;
#[cfg(not(target_arch = "wasm32"))]
mod parametric_map_volume;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod parametric_map_volume_tests;
mod parametric_map_write;
#[cfg(test)]
mod parametric_map_write_tests;
mod placed_frames;
mod placed_frames_write;
mod redact;
#[cfg(test)]
mod redact_tests;
mod region;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod region_tests;
mod registration;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod registration_tests;
mod render;
#[cfg(test)]
mod rtstruct_tests;
#[cfg(not(target_arch = "wasm32"))]
mod scp;
#[cfg(not(target_arch = "wasm32"))]
mod secondary_capture;
mod segmentation;
#[cfg(test)]
mod segmentation_shape_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod segmentation_tests;
#[cfg(test)]
mod segmentation_write_tests;
mod spatial_registration;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod spatial_registration_tests;
mod standard_json;
#[cfg(not(target_arch = "wasm32"))]
mod streaming_transcode;
#[cfg(test)]
mod surface_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod test_support;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;
mod texture_export;
mod timing;
mod types;
#[cfg(feature = "video-codec")]
mod video;
#[cfg(feature = "video-codec")]
mod video_segments;
#[cfg(all(test, feature = "video-codec", not(target_arch = "wasm32")))]
mod video_segments_tests;
#[cfg(all(test, feature = "video-codec", not(target_arch = "wasm32")))]
mod video_tests;
mod volume;
#[cfg(not(target_arch = "wasm32"))]
mod volume_export;
#[cfg(not(target_arch = "wasm32"))]
mod volume_file;
mod volume_frames;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod volume_frames_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod volume_geometry_tests;
mod volume_render;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod volume_render_tests;
mod wsi;
mod wsi_edit;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod wsi_edit_tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod wsi_layout_tests;

pub use api_error::{catch_api_panic, ApiError, ApiErrorKind};
pub use cad_report::{read_cad_report, MAMMOGRAPHY_CAD_SR_SOP_CLASS_UID};
pub use cad_report_write::build_cad_report;
pub use consistency::{check_dicom_logic, ConsistencyFinding, ConsistencyReport, Severity};
pub use dataset_api::{
    dictionary_vr, document_to_dicom_json, document_to_file_object, frame_warnings_source,
    keyword_for_tag, read_dataset_document, render_source_frame, source_to_dicom_json,
    tag_for_keyword, transcode_source, transcode_source_to_path, write_document,
    write_document_to_path, write_header, DatasetReadOptions, DicomJsonExportOptions, DicomSource,
    WriteDocumentOptions, WriteHeaderOptions,
};
pub use dataset_tree::{
    decode_document, encode_document, BulkDataRef, BulkSource, DatasetDocument, DatasetTree,
    ReadSeek, TreeElement, TreeValue,
};
#[cfg(not(target_arch = "wasm32"))]
pub use derived_object::{read_source_header, write_new_object, WrittenObject};
pub use derived_object::{source_header_from_json, ObjectBuildEnv, PointObjectError};
pub use dicomdir::{
    assign_entry_file_ids, assign_file_ids, build_dicomdir, collect_dicomdir_entries,
    directory_record_type_for_sop_class, file_id_from_relative_path, validate_file_id,
    validate_file_set_id, write_dicomdir, DicomdirEntry, DicomdirError, DicomdirOptions,
    DicomdirReport, DicomdirSynthesized, FileIdInstance, FileIdLayout, PatientFolders,
    MAX_FILE_ID_NUMBER, MEDIA_STORAGE_DIRECTORY_STORAGE,
};
#[cfg(not(target_arch = "wasm32"))]
pub use dimse::{
    echo_scu, find_scu, find_scu_dataset, move_scu, normalized_scu,
    normalized_scu_request_from_json, normalized_scu_response_json, store_scu, CancelMode,
    CancelSignal, DimseError, DimseLogger, EchoScuOptions, FindInformationModel, FindScuOptions,
    MoveScuOptions, MoveScuResult, NormalizedCommand, NormalizedScuOptions, NormalizedScuRequest,
    NormalizedScuResponse, QueryRetrieveLevel, StoreScuOptions, StoreScuResult,
};
pub use filter::{
    apply_filter_to_object, next_tag, parse_filter_requests, read_dcmnorm_bytes_for_filter,
    read_dcmnorm_object_for_filter, FilterRequest,
};
pub use find_keys::{
    find_keys, find_keys_json, find_keys_value, FindKey, FindKeyMatch, FindNegotiation,
};
pub use find_matching::{
    dataset_from_standard_json, dataset_to_standard_json, find_matches, find_matches_json,
    find_query_key_paths, identifier_from_query_keys, identifier_matches, prune_to_requested_keys,
    tag_keyword, FindMatchError, FindMatchJsonError, FindMatchOptions,
};
pub use frame_decoder::{
    frame_decoder_support, single_frame_part10, FrameDecodeError, FrameDecoder, FrameSampleFormat,
};
pub use frame_index::{
    index_frames, FrameIndex, FrameIndexMethod, FrameValues, IndexFramesOptions, PixelFacts,
};
pub use histogram::{
    compute_frame_histogram, compute_instance_histograms, FrameHistogram, HistogramOptions,
};
pub use io::{
    can_encode_transfer_syntax, check_dicom_bytes, detect_jpeg2000_backend_from_search_path,
    jpeg2000_backend, jpeg2000_backend_name, jpeg2000_codec_summary, jpeg2000_engine_name_for,
    kakadu_ffi_enabled, list_transfer_syntax_support, probe_dicom_file_for_sop_class_uid,
    read_dicom_bytes, read_dicom_file, read_dicom_file_deferring_bulk_data,
    transcode_dcmnorm_object, transcode_dcmnorm_object_owned, transcode_dicom_bytes,
    transcode_dicom_file, video_engine_name_for, write_dataset_as_dicom_bytes,
    write_dataset_as_dicom_file, write_dicom_bytes, write_dicom_file, Jpeg2000Backend,
    JPEG2000_CODEC_ENV_FLAG, JPEG2000_DEBUG_ENV_FLAG,
};
pub(crate) use io::{encode_htj2k_frame_for_slide, encode_jpeg2000_frame_for_slide};
pub use json::{
    dicom_file_to_json, parse_json as parse_dicom_json_value, read_dicom_json,
    read_dicom_json_full, read_dicom_json_full_with_source, read_dicom_json_with_options,
    read_dicom_json_with_source, write_dataset_as_dicom_json, write_dataset_as_dicom_json_full,
    write_dataset_as_dicom_json_with_options, write_dicom_json, write_dicom_json_full,
    write_dicom_json_full_with_source, write_dicom_json_owned, write_dicom_json_with_options,
    write_dicom_json_with_source,
};
pub use missing_data::mark_missing_image_data;
#[cfg(feature = "video-codec")]
pub use movie::{
    add_rendered_frame, finish_movie, movie_format_for_path, movie_writer, render_dicom_movie,
    MovieFormat, MovieWriter,
};
#[cfg(all(feature = "video-codec", not(target_arch = "wasm32")))]
pub use movie::{write_dicom_video, write_movie_file};
pub use mpeg::{
    refuse_read_only, video_conversion_note, video_frame_count_note, video_redaction_note,
    VideoFrameClaim,
};
pub use parametric_map::{
    is_parametric_map_sop_class, read_parametric_map, MapInfo, ParametricMap, ParametricMapError,
    StoredPixels, PARAMETRIC_MAP_SOP_CLASS_UID,
};
#[cfg(not(target_arch = "wasm32"))]
pub use parametric_map_volume::{
    build_parametric_map_from_volume, read_value_volume, MapVolume, ValueSamples, ValueVolume,
};
pub use parametric_map_write::{
    build_parametric_map, build_parametric_map_of_values, values_per_frame,
};
pub use placed_frames::{FrameLayout, FramePlane, NamedImage, PlacedFrame, PlacedFrames};
pub use region::{plane_params_for_region, Region};
#[cfg(not(target_arch = "wasm32"))]
pub use registration::register_rigid;
pub use registration::{
    estimate_translation, euler_deg, mat_inverse, mat_mul, register_rigid_monitored,
    registration_memory_bytes, rigid_about, rotation_angle_deg, rotation_matrix, transform_point,
    translation_matrix, Initialization, LevelResult, MaskMode, Mat4, MetricChoice, MetricKind,
    RegistrationError, RegistrationMonitor, RegistrationOptions, RegistrationProgress,
    RegistrationResult, StartResult, StopReason, TranslationEstimate, TranslationOptions,
};
pub use render::{
    frame_warning, frame_warnings, overlay_planes, read_dicom_file_for_frame,
    read_dicom_reader_for_frame, redact_dicom_pixels_to_transfer_syntax, render_all_dicom_frames,
    render_all_dicom_video_frames, render_dicom_frame, render_dicom_frame_pixels,
    render_dicom_frames, render_dicom_to_recompressed_object, try_extract_passthrough_jpeg_frame,
    BoundingBox, BoxLength, FrameWarning, OverlayPlane, OverlaySummary, RenderFrameOutput,
    RenderOutputFormat, RenderPipelineOptions,
};
#[cfg(not(target_arch = "wasm32"))]
pub use scp::{
    association_info_json, find_outcome_from_json, find_page_from_json, find_page_request_json,
    find_request_json, normalized_outcome_from_json, normalized_request_json, start_scp,
    store_refusal_json, AssociationInfo, DicomScp, FindFailure, FindJsonNaming, FindOutcome,
    FindPage, FindPageRequest, FindRequest, FindRequestEnded, NormalizedOutcome, NormalizedRequest,
    ScpError, ScpHandlers, ScpOptions, StoreRefusal, DEFAULT_MAX_NORMALIZED_DATA_SET_BYTES,
    MPPS_SOP_CLASSES, NON_PATIENT_STORAGE_SOP_CLASSES,
};
#[cfg(not(target_arch = "wasm32"))]
pub use secondary_capture::{write_reformatted_dicom_slice, SecondaryCaptureError, SliceGeometry};
pub use segmentation::{
    build_annotations, build_segmentation, build_segmentation_of_bytes, build_structure_set,
    build_surface_segmentation, convert_segmentation, frame_length as segmentation_frame_length,
    is_segmentation_sop_class, read_annotations, read_segmentation, read_structure_set,
    read_surface_segmentation, segmentation_from_structure_set, shapes,
    structure_set_from_segmentation, SegmentInfo, Segmentation, SegmentationError,
    SegmentationKind, SlideAnnotations, StructureSet, SurfaceSegmentation,
    ANNOTATIONS_SOP_CLASS_UID, LABEL_MAP_SEGMENTATION_SOP_CLASS_UID, SEGMENTATION_SOP_CLASS_UID,
    STRUCTURE_SET_SOP_CLASS_UID, SURFACE_SEGMENTATION_SOP_CLASS_UID,
};
#[cfg(not(target_arch = "wasm32"))]
pub use segmentation::{
    build_segmentation_from_mask, read_mask_volume, surface_segmentation_from_segmentation,
    MaskSamples, MaskVolume, SegmentationSamples, SegmentationVolume,
};
#[cfg(not(target_arch = "wasm32"))]
pub use spatial_registration::build_spatial_registration;
pub use spatial_registration::{
    build_spatial_registration_in, format_ds, is_spatial_registration_sop_class,
    read_spatial_registration, validate_spatial_registration, RegistrationBuildEnv,
    SpatialRegistrationError, DEFORMABLE_SPATIAL_REGISTRATION_SOP_CLASS_UID,
    SPATIAL_REGISTRATION_SOP_CLASS_UID,
};
pub use texture_export::{
    pack_dicom_frame_stack_texture, pack_dicom_frame_texture, pack_dicom_rgb_frame_stack_texture,
    pack_dicom_rgb_frame_texture, pack_frame_stack_texture, pack_frame_texture,
    pack_rgb_frame_stack_texture, pack_rgb_frame_texture, pack_volume_texture, quantize_samples,
    resample_frame_2d, resample_rgb_frame_2d, ContentKind, DecodedFrame, DecodedRgbFrame,
    PackedTexture, SampleFormat, TextureCompression, TextureExportError, TextureMeta,
};
pub use timing::{display_frame_rate, frame_time_vector};
pub use types::{
    BulkDataUriBuilder, BulkDataUriRequest, DicomIoError, DicomJsonBulkDataMode, DicomJsonError,
    DicomJsonFormat, DicomJsonKeyStyle, DicomJsonReadOptions, DicomJsonWriteOptions, ReadError,
    RenderError, TranscodeError, TransferSyntaxSupport, WithMetaError, WriteError,
};
#[cfg(feature = "video-codec")]
pub use video_segments::{
    index_video, FrameShape, VideoFileIndex, VideoFrame, VideoSegment, VideoSegmentDecoder,
    VideoSegmentsError,
};
#[cfg(not(target_arch = "wasm32"))]
pub use volume::build_volume;
pub use volume::{
    build_volume_from_bytes, build_volume_from_objects, can_build_volume_from_object,
    canonical_view_basis, reformat_plane, reformat_plane_pixels, reformat_plane_values,
    resample_volume, rotate_basis, Interpolation, PlaneParams, SlabProjection, Volume, VolumeError,
};
#[cfg(not(target_arch = "wasm32"))]
pub use volume_export::{
    generate_uid, write_nifti, write_nifti_samples, write_nrrd, write_nrrd_samples,
    VolumeExportError, VolumeGeometry, VolumeSamples,
};
pub use volume_frames::{
    finish_volume, finished_volume_size, pack_stored_layers, plan_volume_from_geometry,
    plan_volume_from_headers_bytes, plan_volume_of_frames_from_headers_bytes, SliceStackGeometry,
    StoredLayers, VolumeFramePlan,
};
pub use volume_render::{
    orbit_basis, orbit_basis_about, parse_on_off, render_volume, render_volume_pixels,
    render_volume_values, render_volume_views, resolve_turntable_volume_render_params,
    resolve_turntable_volume_render_params_about, resolve_volume_render_params,
    volume_render_preset_names, volume_render_view_basis, OrbitAxis, TransferFunction,
    TransferFunctionPoint, VolumeRenderError, VolumeRenderMode, VolumeRenderOptions,
    VolumeRenderParams, VolumeRenderPixels, MAX_VOLUME_RENDER_OUTPUT_PIXELS,
    MAX_VOLUME_RENDER_SAMPLES_PER_RAY, VOLUME_RENDER_PRESETS,
};
pub use wsi::{
    describe_wsi, describe_wsi_layout, is_whole_slide_object, render_wsi, wsi_layout_json,
    WsiChannelLayout, WsiDimensionOrganization, WsiExtraImage, WsiExtraKind, WsiLevelInfo,
    WsiLevelLayout, WsiOpticalPathInfo, WsiRenderOptions, WsiRenderOutput, WsiSkippedInstance,
    WsiSlideLayout, WsiSparseTile, WsiTileLayout, DEFAULT_WSI_MAX_OUTPUT_PIXELS,
};
#[cfg(not(target_arch = "wasm32"))]
pub use wsi::{
    describe_wsi_files, describe_wsi_layout_files, is_whole_slide_file, render_wsi_files,
};
#[cfg(not(target_arch = "wasm32"))]
pub use wsi_edit::edit_wsi_files;
pub use wsi_edit::{
    edit_wsi_bytes, edit_wsi_instance, plan_wsi_edit, wsi_edit_report_json, EditedWsiBytes,
    WsiEditOptions, WsiEditPlan, WsiEditReport, WsiImageKind,
};
pub mod dicom_edit;
pub use dicom_edit::{
    parse_attribute_override, parse_tag_key, parse_tag_path, remove_attribute,
    remove_attribute_path, remove_private_tags_inplace, set_attribute, set_attribute_path,
    set_attributes, set_attributes_from_map, DicomPathSegment, UnmatchedPath,
};
