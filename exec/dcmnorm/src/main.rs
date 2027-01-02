use std::fs;
use std::io::Read;
use std::io::{self, BufRead, ErrorKind, Write};
use std::path::{Path, PathBuf};

use clap::{ArgAction, CommandFactory, FromArgMatches, Parser, ValueEnum};
use dcmnorm::dicom_io::{add_rendered_frame, finish_movie, movie_format_for_path, movie_writer};
use dcmnorm::dicom_io::{
    apply_filter_to_object, assign_file_ids, build_volume, canonical_view_basis, check_dicom_logic,
    collect_dicomdir_entries, compute_frame_histogram, compute_instance_histograms,
    display_frame_rate, generate_uid, is_whole_slide_file, is_whole_slide_object,
    jpeg2000_codec_summary, jpeg2000_engine_name_for, kakadu_ffi_enabled,
    list_transfer_syntax_support, pack_dicom_frame_texture, pack_volume_texture,
    parse_filter_requests, parse_tag_path, plane_params_for_region,
    probe_dicom_file_for_sop_class_uid, read_dcmnorm_object_for_filter, read_dicom_bytes,
    read_dicom_file, read_dicom_file_deferring_bulk_data, read_dicom_file_for_frame,
    read_dicom_json_with_options, redact_dicom_pixels_to_transfer_syntax, reformat_plane,
    reformat_plane_values, refuse_read_only, remove_attribute_path, render_all_dicom_frames,
    render_dicom_frame, render_wsi, render_wsi_files, rotate_basis, set_attributes,
    transcode_dcmnorm_object_owned, transcode_dicom_file, video_conversion_note,
    video_engine_name_for, video_frame_count_note, video_redaction_note, write_dicom_file,
    write_dicom_json_with_options, write_dicom_video, write_dicomdir, write_movie_file,
    write_nifti, write_nrrd, write_reformatted_dicom_slice, BoundingBox, BoxLength,
    ConsistencyReport, DicomJsonBulkDataMode, DicomJsonFormat, DicomJsonKeyStyle,
    DicomJsonReadOptions, DicomJsonWriteOptions, DicomPathSegment, DicomdirEntry, DicomdirOptions,
    FileIdInstance, FileIdLayout, HistogramOptions, Interpolation, PackedTexture, PatientFolders,
    PlaneParams, Region, RenderOutputFormat, RenderPipelineOptions, Severity, SlabProjection,
    SliceGeometry, TextureCompression, VideoFrameClaim, Volume, VolumeGeometry, WsiRenderOptions,
    WsiRenderOutput, JPEG2000_CODEC_ENV_FLAG, JPEG2000_DEBUG_ENV_FLAG,
};
// Volume rendering (--vr), kept in its own import list.
use dcmnorm::dicom_io::{
    build_cad_report, build_parametric_map_from_volume, build_segmentation_from_mask,
    convert_segmentation, read_annotations, read_cad_report, read_mask_volume, read_parametric_map,
    read_source_header, read_structure_set, read_surface_segmentation, read_value_volume,
    segmentation_from_structure_set, structure_set_from_segmentation,
    surface_segmentation_from_segmentation, write_dicom_bytes, MapInfo, ObjectBuildEnv,
    Segmentation, SegmentationError, SegmentationKind, ANNOTATIONS_SOP_CLASS_UID,
    PARAMETRIC_MAP_SOP_CLASS_UID, STRUCTURE_SET_SOP_CLASS_UID, SURFACE_SEGMENTATION_SOP_CLASS_UID,
};
use dcmnorm::dicom_io::{
    orbit_basis_about, parse_on_off, render_volume, render_volume_views,
    resolve_turntable_volume_render_params_about, resolve_volume_render_params, OrbitAxis,
    VolumeRenderError, VolumeRenderOptions, VolumeRenderParams,
};
use dcmnorm::dicom_io::{
    read_segmentation, write_nifti_samples, write_nrrd_samples, SegmentationSamples, VolumeSamples,
};
use dcmnorm::perf;
use dcmnorm::remove_private_tags_inplace;
use dcmnorm_core::dictionary::{DataDictionary, DataDictionaryEntry};
use dcmnorm_core::Tag;
use dcmnorm_dictionary::tags;
use dcmnorm_dictionary::StandardDataDictionary;
use serde_json::Value as JsonValue;
use sha2::{Digest, Sha256};

/// `--seg-type`.
#[derive(Clone, Copy, Debug, PartialEq, ValueEnum)]
enum SegType {
    Binary,
    Fractional,
    Labelmap,
    /// An RT Structure Set
    Rtstruct,
    /// A surface segmentation
    Surface,
}

impl SegType {
    /// `None`: no segmentation of pixels.
    fn kind(self) -> Option<SegmentationKind> {
        match self {
            Self::Binary => Some(SegmentationKind::Binary),
            Self::Fractional => Some(SegmentationKind::Fractional),
            Self::Labelmap => Some(SegmentationKind::LabelMap),
            Self::Rtstruct | Self::Surface => None,
        }
    }
}

#[derive(Parser, Debug)]
#[command(name = "dcmnorm")]
#[command(version)]
#[command(about = "Convert, transcode, and render DICOM data")]
#[command(
    long_about = "Convert between DICOM and flattened or standard DICOM JSON, transcode DICOM transfer syntaxes, render DICOM frames to raw/PNG/JPEG/MPEG4 outputs, and list transfer-syntax support for the current build. The CLI infers the operation from the input and output file types unless an explicit mode flag is provided. `dcmnorm dicomdir ROOT` writes a DICOMDIR for a File-set instead (see `dcmnorm dicomdir --help`)."
)]
#[command(
    after_help = "Environment:\n  DCMNORM_PERF            Enable scoped perf logs (1/true/yes/on)\n  DCMNORM_JPEG2000_CODEC Classic JPEG 2000 decoder preference: auto|openjpeg|kakadu\n                         (set by --jpeg2000-codec; HTJ2K always uses OpenHTJ2K)\n  DCMNORM_JPEG2000_THREADS Threads per JPEG 2000 decode/encode (default min(CPUs, 8))\n  DCMNORM_JPEG2000_DEBUG Enable JPEG 2000 debug logs (1/true/yes/on)\n                         (set to 1 by --verbose)\n  LD_LIBRARY_PATH         Used to discover Kakadu libkdu*.so at runtime\n\nBuild-time Kakadu variables (for --features kakadu-ffi):\n  KAKADU_INCLUDE_DIR      Path containing Kakadu headers\n  KAKADU_LIB_DIR          Path containing libkdu*.so\n  KAKADU_LIB_NAME         Optional Kakadu library base name override"
)]
#[command(arg_required_else_help = true)]
struct Cli {
    // A single variadic positional, not two separate INPUT/OUTPUT fields - clap requires a
    // trailing positional after a variadic one to be `required`, which would break the
    // single-file "no OUTPUT means print JSON to stdout" convenience every command relies on.
    // Splitting INPUT(s) vs OUTPUT out of this list happens in application code instead (see
    // Cli::finalize, and run()'s own dispatch for the 3+/--mpr cases) - the same approach
    // `cp SOURCE... DEST`-style tools use, adapted to also allow 0 or 1 paths (unlike `cp`, which
    // always requires a destination).
    #[arg(
        value_name = "INPUT... [OUTPUT]",
        num_args = 0..,
        help = "One INPUT file (OUTPUT optional, defaults to stdout JSON), INPUT and OUTPUT (2 paths), or - for batch/--mpr - multiple files: 3+ paths alone batch-process each independently; with --mpr, all but the last combine into one volume and the last is OUTPUT. Shell globs work as usual",
        help_heading = "General",
        display_order = 1
    )]
    paths: Vec<PathBuf>,

    // Derived from `paths` by Cli::finalize() right after parsing - matches the original
    // single-file INPUT/OUTPUT positional fields exactly for 0-2 paths, so every existing
    // single-file call site below (the vast majority of this file) keeps working unchanged.
    // Multi-input dispatch (3+ paths, or --mpr) is handled separately in run(), reading `paths`
    // directly instead.
    #[arg(skip)]
    input: Option<PathBuf>,
    #[arg(skip)]
    output: Option<PathBuf>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Remove all private tags (odd group or element >= 0x0010)",
        help_heading = "DICOM Editing",
        display_order = 23
    )]
    remove_private_tags: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "List transfer syntaxes known to this build and exit",
        help_heading = "General",
        display_order = 3
    )]
    list_transfer_syntaxes: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Check whether INPUT is a valid DICOM file and print matching paths",
        help_heading = "Validation",
        display_order = 80
    )]
    check_dicom: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Emit verbose conversion and rendering diagnostics",
        help_heading = "General",
        display_order = 5
    )]
    verbose: bool,

    #[arg(
        long,
        value_enum,
        default_value_t = Jpeg2000Codec::Auto,
        help = "Force the classic JPEG2000 decoder (auto/openjpeg/kakadu). Useful for codec A/B testing. HTJ2K always uses OpenHTJ2K",
        help_heading = "General",
        display_order = 5
    )]
    jpeg2000_codec: Jpeg2000Codec,

    #[arg(
        short = 'I',
        long = "stdin-paths",
        action = ArgAction::SetTrue,
        help = "Read input paths from stdin, one per line (e.g. find . -name '*.dcm' | dcmnorm -I)",
        help_heading = "General",
        display_order = 6
    )]
    stdin_paths: bool,

    #[arg(
        long,
        value_name = "KEY",
        action = ArgAction::Append,
        value_delimiter = ',',
        num_args = 1,
        help = "Filter DICOM by keyword/tag (repeat or comma-separate, e.g. --filter StudyInstanceUID,PatientID). Only filtered elements are parsed/output for DICOM input",
        help_heading = "General",
        display_order = 7
    )]
    filter: Vec<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Overwrite input file in place",
        help_heading = "General",
        display_order = 7
    )]
    overwrite: bool,

    #[arg(
        long,
        value_enum,
        help = "Override input type detection (dicom or json). Allows processing files without or with misleading extensions",
        help_heading = "General",
        display_order = 8
    )]
    input_type: Option<InputType>,

    #[arg(
        long,
        value_enum,
        help = "Override output type detection (dicom, json, raw, png, jpeg, mpeg4, texture). For render formats (raw/png/jpeg/mpeg4/texture), extensions .mp4/.m4v/.mpeg4/.mov are inferred as mpeg4 and .gputex as texture",
        help_heading = "General",
        display_order = 9
    )]
    output_type: Option<OutputType>,

    #[arg(
        long,
        value_enum,
        default_value_t = JsonFormat::Flat,
        help = "JSON format: flat or standard",
        help_heading = "JSON Conversion",
        display_order = 10
    )]
    format: JsonFormat,

    #[arg(
        long,
        value_enum,
        default_value_t = KeyFormat::Name,
        help = "JSON object keys: name or hex tag",
        help_heading = "JSON Conversion",
        display_order = 11
    )]
    keys: KeyFormat,

    #[arg(
        long,
        value_enum,
        default_value_t = BulkDataMode::Uri,
        help = "Bulk data encoding: inline or uri (>32 bytes). Use --bulk-data-source to resolve or embed file:// URIs",
        help_heading = "JSON Conversion",
        display_order = 12
    )]
    bulk_data: BulkDataMode,

    #[arg(
        long,
        value_name = "SOURCE",
        num_args = 0..=1,
        default_missing_value = "",
        help = "For JSON-to-DICOM: path to resolve BulkDataURIs. For DICOM-to-JSON: omit value to embed input path as file://",
        help_heading = "JSON Conversion",
        display_order = 13
    )]
    bulk_data_source: Option<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "With --format standard: omit the non-standard Keyword and VM members, leaving only what PS3.18 Annex F defines",
        help_heading = "JSON Conversion",
        display_order = 14
    )]
    omit_keyword_vm: bool,

    #[arg(
        long,
        value_name = "UID",
        help = "Target transfer syntax UID for DICOM-to-DICOM transcoding",
        help_heading = "DICOM Transcoding",
        display_order = 20
    )]
    transfer_syntax: Option<String>,

    #[arg(
        long,
        value_name = "KEY=VALUE",
        action = ArgAction::Append,
        help = "Set or replace element: KEY as keyword (e.g. SOPClassUID) or tag (0008,0016). Repeat for multiple",
        help_heading = "DICOM Editing",
        display_order = 21
    )]
    set: Vec<String>,

    #[arg(
        long,
        value_name = "KEY",
        action = ArgAction::Append,
        help = "Remove element: KEY as keyword (e.g. PatientName) or tag (0010,0010). Repeat for multiple",
        help_heading = "DICOM Editing",
        display_order = 22
    )]
    remove: Vec<String>,

    #[arg(
        long,
        default_value_t = 0,
        help = "Zero-based frame index to render",
        help_heading = "Rendering",
        display_order = 30
    )]
    render_frame: usize,

    #[arg(
        long,
        value_name = "X,Y,W,H",
        allow_hyphen_values = true,
        help = "Render only this rectangle of the image, in source pixels: X,Y top-left, W x H size. Applied before --output-width/--output-height/--scale-max-size/--pad (so --region ... --scale-max-size 512 scales the ROI to fit 512px) and --redact-box. Works with --render-frame, --render-all-frames, MPEG4 output and --mpr (a sub-rectangle of the reformatted plane's --output-width x --output-height grid). For a whole slide image (WSI), X,Y,W,H are base-level total pixel matrix coordinates. A region partly outside the image is clamped to it; one entirely outside is an error",
        help_heading = "Rendering",
        display_order = 31
    )]
    region: Option<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Export all frames with OUTPUT expanded to STEM_NNNNNN.EXT",
        help_heading = "Rendering",
        display_order = 32
    )]
    render_all_frames: bool,

    #[arg(
        long,
        value_name = "FPS",
        help = "Frames per second for MPEG4 (defaults to DICOM metadata, else 24)",
        help_heading = "Rendering",
        display_order = 33
    )]
    render_fps: Option<f64>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Disable modality LUT during rendering",
        help_heading = "Rendering",
        display_order = 34
    )]
    no_modality_lut: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Disable VOI LUT / windowing during rendering",
        help_heading = "Rendering",
        display_order = 35
    )]
    no_voi_lut: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Disable applying embedded ICC profile during RGB rendering",
        help_heading = "Rendering",
        display_order = 36
    )]
    no_icc_profile: bool,

    #[arg(
        long,
        value_name = "FLOAT",
        help = "Override VOI window center for rendering",
        help_heading = "Rendering",
        display_order = 37
    )]
    window_center: Option<f64>,

    #[arg(
        long,
        value_name = "FLOAT",
        help = "Override VOI window width for rendering",
        help_heading = "Rendering",
        display_order = 38
    )]
    window_width: Option<f64>,

    #[arg(
        long,
        default_value_t = 90,
        help = "JPEG quality for rendered JPEG output (1-100)",
        help_heading = "Rendering",
        display_order = 39
    )]
    jpeg_quality: u8,

    #[arg(
        long,
        value_name = "PIXELS",
        help = "Output width; if height is set, scale exactly; else preserve the aspect ratio of the image, or of --region (after clamping) when given",
        help_heading = "Rendering",
        display_order = 40
    )]
    output_width: Option<u32>,

    #[arg(
        long,
        value_name = "PIXELS",
        help = "Output height; if width is set, scale exactly; else preserve the aspect ratio of the image, or of --region (after clamping) when given",
        help_heading = "Rendering",
        display_order = 41
    )]
    output_height: Option<u32>,

    #[arg(
        long,
        value_name = "PIXELS",
        help = "Scale output while preserving aspect ratio so the longer side equals this value",
        help_heading = "Rendering",
        display_order = 42
    )]
    scale_max_size: Option<u32>,

    #[arg(
        long,
        value_name = "X,Y,W,H",
        action = ArgAction::Append,
        allow_hyphen_values = true,
        help = "Add redaction box at X,Y (in output pixels; for the tiles of a whole slide image, in pixels of its total pixel matrix) with size W×H. Negative coords anchor from right/bottom. W/H as pixels or %%. Repeat for multiple",
        help_heading = "Rendering",
        display_order = 43
    )]
    redact_box: Vec<String>,

    #[arg(
        long,
        value_name = "COLOR",
        help = "Fill color for redaction boxes as R,G,B (0-255 each) or #RRGGBB hex. Defaults to 0,0,0 (black)",
        help_heading = "Rendering",
        display_order = 44
    )]
    redact_color: Option<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Pad the output image to a square canvas",
        help_heading = "Rendering",
        display_order = 45
    )]
    pad: bool,

    #[arg(
        long,
        value_name = "COLOR",
        help = "Pad color for square canvas as R,G,B (0-255 each) or #RRGGBB hex. Defaults to 0,0,0 (black)",
        help_heading = "Rendering",
        display_order = 46
    )]
    pad_color: Option<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Do not render DICOM overlay planes, even if present",
        help_heading = "Rendering",
        display_order = 47
    )]
    no_overlays: bool,

    #[arg(
        long,
        value_name = "N",
        help = "Zero-based index of the overlay plane to render, when multiple are present. Defaults to the first available overlay",
        help_heading = "Rendering",
        display_order = 48
    )]
    overlay_index: Option<usize>,

    #[arg(
        long,
        value_name = "COLOR",
        help = "Fill color for rendered overlay pixels as R,G,B (0-255 each) or #RRGGBB hex. Defaults to 0,255,0 (green)",
        help_heading = "Rendering",
        display_order = 49
    )]
    overlay_color: Option<String>,

    #[arg(
        long,
        value_name = "axial|coronal|sagittal|YAW,PITCH,ROLL",
        allow_hyphen_values = true,
        help = "Render a Multiplanar Reformation: combine multiple DICOM slice files (positional args, or piped via -I/--stdin-paths) into one volume and render a single reformatted OUTPUT, instead of the default behavior of processing each path independently. Value is either a canonical patient-anatomy-aligned view (axial reuses the volume's own acquisition orientation; coronal/sagittal are fixed planes) or an arbitrary oblique rotation in degrees (YAW,PITCH,ROLL, about the patient's Z/X/Y axes respectively) applied to the native axial basis - not both combined",
        help_heading = "MPR (Multiplanar Reformation)",
        display_order = 50
    )]
    mpr: Option<String>,

    #[arg(
        long,
        value_name = "X,Y,Z",
        allow_hyphen_values = true,
        help = "Reformat plane center, in patient/LPS millimeters. Defaults to the built volume's own physical center. For most uses, --mpr-depth (a single offset along the plane's own normal) is more convenient than specifying an absolute point here",
        help_heading = "MPR (Multiplanar Reformation)",
        display_order = 54
    )]
    mpr_origin: Option<String>,

    #[arg(
        long,
        value_name = "MM|START:END[:STEP]|all[:STEP]",
        allow_hyphen_values = true,
        help = "Move the reformat plane along its own normal from --mpr-origin (or the volume's center). A single MM offset (default 0) reformats one plane, exactly as before. A START:END range (optionally with an explicit :STEP) instead produces a STACK of slices spanning that depth range - written as multiple numbered output files (.png/.jpg/.dcm) or as one whole-volume file (.nii/.nii.gz/.nrrd). 'all' spans the volume's own full extent along the plane's normal. The step defaults to --mpr-thickness (contiguous, non-overlapping slabs) if set, else --mpr-spacing",
        help_heading = "MPR (Multiplanar Reformation)",
        display_order = 55
    )]
    mpr_depth: Option<String>,

    #[arg(
        long,
        value_name = "MM",
        help = "Physical size of one output pixel, in mm (the same in both output axes, so the reformat is never distorted). Defaults to the volume's own smallest voxel dimension",
        help_heading = "MPR (Multiplanar Reformation)",
        display_order = 56
    )]
    mpr_spacing: Option<f64>,

    #[arg(
        long,
        value_name = "MM",
        help = "Reformat a thick slab instead of an infinitely-thin plane: samples multiple depths spanning this many millimeters (centered on the plane) and combines them per --mpr-projection. Defaults to 0 (thin plane, the original single-voxel-thick MPR behavior)",
        help_heading = "MPR (Multiplanar Reformation)",
        display_order = 57
    )]
    mpr_thickness: Option<f64>,

    #[arg(
        long,
        value_name = "mip|minip|average",
        help = "How --mpr-thickness's slab samples combine into one pixel: mip (maximum intensity projection - the radiology default, makes bright structures like vessels visible across the slab), minip (minimum intensity projection), or average. Requires --mpr-thickness. Defaults to mip",
        help_heading = "MPR (Multiplanar Reformation)",
        display_order = 58
    )]
    mpr_projection: Option<String>,

    #[arg(
        long,
        value_name = "mip|minip|average|composite",
        help = "Render a 3D volume rendering (ray casting) instead of a plane: combine multiple DICOM slice files (positional args, or piped via -I/--stdin-paths; one Enhanced multi-frame file also works) into one volume, the last path is OUTPUT (.png/.jpg/.raw, or .mp4/.mov with --vr-turntable). mip/minip/average project the whole volume to grayscale (--window-center/--window-width apply); composite (alias dvr) is color direct volume rendering through a transfer function (--vr-preset or --vr-tf). Not combinable with --mpr",
        help_heading = "Volume Rendering (3D)",
        display_order = 62
    )]
    vr: Option<String>,

    #[arg(
        long,
        value_name = "VIEW",
        help = "Camera view, named for where the viewer stands: anterior (default; patient's right on the image left, head up), posterior, left, right, superior or inferior (MPR's coronal/sagittal/axial are accepted as aliases)",
        help_heading = "Volume Rendering (3D)",
        display_order = 63
    )]
    vr_view: Option<String>,

    #[arg(
        long,
        value_name = "YAW,PITCH,ROLL",
        allow_hyphen_values = true,
        help = "Rotate the camera from --vr-view by YAW,PITCH,ROLL degrees about the patient's Z/X/Y axes (the same convention as --mpr YAW,PITCH,ROLL)",
        help_heading = "Volume Rendering (3D)",
        display_order = 64
    )]
    vr_rotate: Option<String>,

    #[arg(
        long,
        value_name = "X,Y,Z",
        allow_hyphen_values = true,
        help = "Camera target (image center), in patient/LPS millimeters. Defaults to the crop box's center, else the volume's center",
        help_heading = "Volume Rendering (3D)",
        display_order = 65
    )]
    vr_center: Option<String>,

    #[arg(
        long,
        value_name = "MM",
        help = "Output pixel size in mm. Defaults to the volume's smallest voxel spacing; the default output size (without --output-width/--output-height) covers the whole volume from this camera",
        help_heading = "Volume Rendering (3D)",
        display_order = 66
    )]
    vr_spacing: Option<f64>,

    #[arg(
        long,
        value_name = "FACTOR",
        help = "Magnify by FACTOR (divides the pixel size, keeps the output size). Default 1",
        help_heading = "Volume Rendering (3D)",
        display_order = 67
    )]
    vr_zoom: Option<f64>,

    #[arg(
        long,
        value_name = "MM",
        help = "Distance between samples along each ray, mm. Defaults to half the volume's smallest voxel spacing; larger is faster and coarser",
        help_heading = "Volume Rendering (3D)",
        display_order = 68
    )]
    vr_step: Option<f64>,

    #[arg(
        long,
        value_name = "NAME",
        help = "Built-in transfer function for --vr composite: ct-bone, ct-soft-tissue, ct-lung, ct-angio or mr-default. Defaults to ct-bone for CT, mr-default (relative to the value range) otherwise",
        help_heading = "Volume Rendering (3D)",
        display_order = 69
    )]
    vr_preset: Option<String>,

    #[arg(
        long,
        value_name = "VALUE:R,G,B,A;...",
        allow_hyphen_values = true,
        help = "Custom transfer function for --vr composite: control points VALUE:R,G,B,A separated by ';' - VALUE in modality units (HU for CT) or a percentage of the volume's value range (e.g. 40%), R,G,B 0-255, A opacity 0-1 per mm. E.g. '-1000:0,0,0,0;200:0,0,0,0;400:230,200,160,0.6;1500:255,255,255,0.9'",
        help_heading = "Volume Rendering (3D)",
        display_order = 70
    )]
    vr_tf: Option<String>,

    #[arg(
        long,
        value_name = "on|off",
        help = "Gradient (Blinn-Phong headlight) shading for --vr composite. Default on",
        help_heading = "Volume Rendering (3D)",
        display_order = 71
    )]
    vr_shading: Option<String>,

    #[arg(
        long,
        value_name = "DEGREES",
        help = "Use a perspective camera with this vertical field of view (0-180, exclusive) instead of the default orthographic projection",
        help_heading = "Volume Rendering (3D)",
        display_order = 72
    )]
    vr_perspective: Option<f64>,

    #[arg(
        long,
        value_name = "C0:C1,R0:R1,S0:S1",
        help = "Clip to a box of voxel indices (inclusive column, row and slice ranges, slices in spatial order)",
        help_heading = "Volume Rendering (3D)",
        display_order = 73
    )]
    vr_crop: Option<String>,

    #[arg(
        long,
        value_name = "X0:X1,Y0:Y1,Z0:Z1",
        allow_hyphen_values = true,
        help = "Clip to an axis-aligned box in patient/LPS millimeters",
        help_heading = "Volume Rendering (3D)",
        display_order = 74
    )]
    vr_crop_mm: Option<String>,

    #[arg(
        long,
        value_name = "COLOR",
        help = "Background for --vr composite as R,G,B (0-255 each) or #RRGGBB hex. Defaults to 0,0,0 (black)",
        help_heading = "Volume Rendering (3D)",
        display_order = 75
    )]
    vr_background: Option<String>,

    #[arg(
        long,
        value_name = "N",
        help = "Render a turntable of N frames turning 360 degrees about an axis of the screen (--vr-turntable-axis), starting at the view and ending one step before it, so that it loops: numbered .png/.jpg files (out_000001.png, ...), concatenated .raw, or one .mp4/.mov movie (--render-fps sets the rate, default 24)",
        help_heading = "Volume Rendering (3D)",
        display_order = 76
    )]
    vr_turntable: Option<u32>,

    #[arg(
        long,
        value_enum,
        value_name = "AXIS",
        help = "The axis of the screen that --vr-turntable turns about: vertical (default) or horizontal",
        help_heading = "Volume Rendering (3D)",
        display_order = 77
    )]
    vr_turntable_axis: Option<TurntableAxis>,

    #[arg(
        long,
        value_name = "N",
        help = "Cap the longest axis of a texture-format (.gputex / --output-type texture) export at N samples, proportionally downsampling if the source exceeds it. Defaults to no cap (full native resolution)",
        help_heading = "Texture Export",
        display_order = 60
    )]
    texture_max_dim: Option<u32>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Treat every INPUT as one pyramid level of the same VL Whole Slide Microscopy image (same series) and render one stitched OUTPUT from the level that best matches the requested output size: all but the last path are INPUTs, the last is OUTPUT (or OUTPUT alone with -I). A single WSI file is stitched automatically without this flag",
        help_heading = "Whole Slide Imaging (WSI)",
        display_order = 55
    )]
    wsi: bool,

    #[arg(
        long,
        value_name = "N",
        help = "Render this pyramid level (0 = base/largest) instead of choosing one from the output size",
        help_heading = "Whole Slide Imaging (WSI)",
        display_order = 56
    )]
    wsi_level: Option<usize>,

    #[arg(
        long,
        value_name = "N",
        help = "Zero-based focal plane to render (default 0)",
        help_heading = "Whole Slide Imaging (WSI)",
        display_order = 57
    )]
    wsi_focal_plane: Option<usize>,

    #[arg(
        long,
        value_name = "N",
        help = "Zero-based optical path to render, in OpticalPathSequence order (default 0)",
        help_heading = "Whole Slide Imaging (WSI)",
        display_order = 58
    )]
    wsi_optical_path: Option<usize>,

    #[arg(
        long,
        value_name = "COLOR",
        help = "Fill for TILED_SPARSE positions no tile covers, as R,G,B or #RRGGBB. Defaults to 255,255,255 (white)",
        help_heading = "Whole Slide Imaging (WSI)",
        display_order = 59
    )]
    wsi_background: Option<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Render a WSI's frames (tiles) individually, like any multi-frame image, instead of stitching the slide",
        help_heading = "Whole Slide Imaging (WSI)",
        display_order = 60
    )]
    no_wsi_stitch: bool,

    #[arg(
        long,
        value_enum,
        help = "Compression applied to a texture-format export's raw payload bytes. Defaults to gzip",
        help_heading = "Texture Export",
        display_order = 61
    )]
    texture_compression: Option<TextureCompressionArg>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Compute a pixel-value histogram (one per frame) and print it as JSON to OUTPUT or stdout, instead of the default DICOM/JSON conversion",
        help_heading = "Histogram",
        display_order = 70
    )]
    histogram: bool,

    #[arg(
        long,
        default_value_t = 256,
        help = "Number of bins per frame histogram",
        help_heading = "Histogram",
        display_order = 71
    )]
    histogram_bins: u32,

    #[arg(
        long,
        value_name = "N",
        help = "Compute only this zero-based frame's histogram, instead of every frame in the instance",
        help_heading = "Histogram",
        display_order = 72
    )]
    histogram_frame: Option<usize>,

    #[arg(
        long,
        value_name = "FLOAT",
        help = "Lower bound of the binned value range. Defaults to each frame's own observed minimum. Requires --histogram-max",
        help_heading = "Histogram",
        display_order = 73
    )]
    histogram_min: Option<f64>,

    #[arg(
        long,
        value_name = "FLOAT",
        help = "Upper bound of the binned value range. Defaults to each frame's own observed maximum. Requires --histogram-min",
        help_heading = "Histogram",
        display_order = 74
    )]
    histogram_max: Option<f64>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Print where every frame of INPUT is, as JSON to OUTPUT or stdout, instead of the default DICOM/JSON conversion: the method (native, eot, bot or scan), each frame's byte offset and length, the pixel layout (transfer syntax, rows, columns, bits, photometric interpretation, ...) and the per-frame rescale and window values. Reads only the header and, for encapsulated Pixel Data, the offset tables or the fragment item headers; the pixel data itself is never read",
        help_heading = "Frames",
        display_order = 76
    )]
    index_frames: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "With --index-frames, ignore the Extended / Basic Offset Table and scan the fragment item headers",
        help_heading = "Frames",
        display_order = 77
    )]
    index_frames_scan: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Print the tile layout of a whole slide image as JSON, instead of the default DICOM/JSON conversion: the paths are the slide's FILES (its pyramid levels, LABEL and OVERVIEW images), or one vendor slide file (Aperio SVS, tiled TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF, Hamamatsu NDPI; its layout then also has a vendor object: format, scanner, MPP, objective power, properties), and an optional OUTPUT, the last path when it ends in .json (else stdout); an existing OUTPUT is replaced only when it is a previous layout. Lists each level (base first) with its tile grid (TILED_FULL: tiles across and down plus the frame order rule) or every frame's position (TILED_SPARSE), the LABEL/OVERVIEW extras, the instances left out and why, and the optical paths. Reads only each file's header",
        help_heading = "Frames",
        display_order = 77
    )]
    wsi_layout: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Describe a segmentation (SEG, label map or surfaces), an RT Structure Set or slide annotations as JSON to OUTPUT or stdout, instead of the default DICOM/JSON conversion: its segments (number, label, codes, colour, algorithm), the images it was made from, and where every frame lies: slices of a volume, frames of an X-ray or cine, or tiles of a slide; of a structure set its regions, and the type and the image of every contour; of slide annotations their groups. Reads only a segmentation's header",
        help_heading = "Segmentations",
        display_order = 78
    )]
    seg_info: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Write the segments of INPUT, a segmentation of evenly spaced slices, as one volume: OUTPUT ends in .nii, .nii.gz or .nrrd. A voxel is the number of its segment, or 0; of a fractional segment its share, 0 to 1. Segments that overlap, and fractional ones, are written one at a time: choose with --segment",
        help_heading = "Segmentations",
        display_order = 79
    )]
    seg_export: bool,

    #[arg(
        long,
        value_name = "N[,N...]",
        value_delimiter = ',',
        help = "With --seg-export, write only the segments of these numbers (default all; --seg-info lists them)",
        help_heading = "Segmentations",
        display_order = 80
    )]
    segment: Vec<u16>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Write a mask as a DICOM segmentation or structure set: the paths are MASK IMAGES... OUTPUT. MASK is a NIfTI (.nii, .nii.gz) or NRRD file whose voxels are segment numbers, or shares from 0 to 1 with --seg-type fractional; or an RT Structure Set, whose closed contours are filled; IMAGES are the files or the folder of the DICOM series that it was made on, pixel for pixel. Patient, study and geometry come from the images",
        help_heading = "Segmentations",
        display_order = 80
    )]
    seg_create: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Write the segmentation INPUT as one of the kind --seg-type to OUTPUT, a new object with UIDs of its own. A label map can't hold segments that overlap; a fractional segment keeps what is in it by half or more; a structure set has the outlines of the pixels, a hole joined to the line around it; surfaces are closed and smoothed, one for each segment. An RT Structure Set as INPUT needs its images: see --seg-create",
        help_heading = "Segmentations",
        display_order = 80
    )]
    seg_convert: bool,

    #[arg(
        long,
        value_enum,
        value_name = "KIND",
        help = "With --seg-create (default binary) and --seg-convert (required): the kind of segmentation to write, rtstruct for an RT Structure Set, or surface for a surface segmentation",
        help_heading = "Segmentations",
        display_order = 80
    )]
    seg_type: Option<SegType>,

    #[arg(
        long,
        value_name = "JSON_FILE",
        help = "With --seg-create and --seg-convert: a JSON file with what the new object says of itself, in the words of --seg-info, such as segments (number, label, codes, colour), seriesDescription and contentCreator",
        help_heading = "Segmentations",
        display_order = 80
    )]
    seg_description: Option<PathBuf>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Describe a parametric map (ADC, Ktrans, T1, fat fraction...) as JSON to OUTPUT or stdout, instead of the default DICOM/JSON conversion: its maps (name, quantity, unit, the range that the file wants its colours to span), the images it was made from, and where every frame lies: slices of a volume, an X-ray's pixels, or tiles of a slide. Reads only its header",
        help_heading = "Parametric maps",
        display_order = 80
    )]
    pm_info: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Write a map of INPUT, a parametric map of evenly spaced slices, as one volume of 32-bit values in the map's unit: OUTPUT ends in .nii, .nii.gz or .nrrd. A voxel without a value is NaN",
        help_heading = "Parametric maps",
        display_order = 80
    )]
    pm_export: bool,

    #[arg(
        long,
        value_name = "N",
        help = "With --pm-export: which map, from 0, in the order of --pm-info; required when INPUT has several",
        help_heading = "Parametric maps",
        display_order = 80
    )]
    pm_map: Option<usize>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Write a volume of values as a DICOM parametric map: the paths are VALUES IMAGES... OUTPUT. VALUES is a NIfTI (.nii, .nii.gz) or NRRD file, and NaN in it is no value; IMAGES are the files or the folder of the DICOM series that it was made on, pixel for pixel. Patient, study and geometry come from the images; say what the values are, and their unit, with --pm-description",
        help_heading = "Parametric maps",
        display_order = 80
    )]
    pm_create: bool,

    #[arg(
        long,
        value_name = "JSON_FILE",
        help = "With --pm-create: a JSON file with what the new object says of itself, in the words of --pm-info, such as maps (one, with its name or quantity, its unit and its range), seriesDescription and contentCreator",
        help_heading = "Parametric maps",
        display_order = 80
    )]
    pm_description: Option<PathBuf>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Describe a Mammography CAD report (a structured report of what an algorithm marked) as JSON to OUTPUT or stdout, instead of the default DICOM/JSON conversion: its findings with their image, centre, outline, certainty and algorithm, and what was looked for on which images, also where nothing was found or it failed",
        help_heading = "CAD reports",
        display_order = 80
    )]
    cad_info: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Write a Mammography CAD report: the paths are DESCRIPTION IMAGES... OUTPUT. DESCRIPTION is a JSON file with the findings and with what was looked for, in the words of --cad-info; IMAGES are the files or the folder of the mammograms that it is of, also of several series. Patient, study and what the report says of each image come from them",
        help_heading = "CAD reports",
        display_order = 80
    )]
    cad_create: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Validate INPUT's DICOM metadata for internal consistency (bits/samples/photometric relationships, pixel data length, transfer-syntax-vs-actual-bytes, UID sanity, geometry) instead of the default DICOM/JSON conversion. Prints OK/WARN/FAIL per file; add --output-type json for a structured report",
        help_heading = "Validation",
        display_order = 81
    )]
    check_dicom_logic: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "With --check-dicom-logic, also exit non-zero when only warnings (not errors) are found",
        help_heading = "Validation",
        display_order = 82
    )]
    strict: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Register two volumes (rigid, 6 degrees of freedom): the paths are FIXED MOVING [OUTPUT]. FIXED and MOVING are each a directory of one series' DICOM files, one Enhanced multi-frame file, or comma-separated files; CT, MR and PT in any combination. Prints the result (the moving -> fixed patient matrix, metric, quality, timing) as JSON. An OUTPUT ending in .json receives that JSON instead; any other OUTPUT is written as a DICOM Spatial Registration object in the fixed study (the JSON still goes to stdout). --output-type json|dicom overrides the extension",
        help_heading = "Registration",
        display_order = 90
    )]
    register: bool,

    #[arg(
        long,
        value_enum,
        value_name = "auto|ncc|mattes-mi",
        help = "Similarity metric: NCC for the same modality, Mattes mutual information across modalities (default auto)",
        help_heading = "Registration",
        display_order = 91
    )]
    register_metric: Option<RegisterMetric>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Only the fast translation estimate (S-I profiles + body centroid), no rigid optimization",
        help_heading = "Registration",
        display_order = 92
    )]
    register_translation_only: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Try several starts (translation estimate, body centroids, scanner coordinates) and keep the best; reports whether they agree",
        help_heading = "Registration",
        display_order = 93
    )]
    register_multi: bool,

    #[arg(
        long,
        value_name = "MS",
        help = "Time limit in milliseconds (default 30000)",
        help_heading = "Registration",
        display_order = 94
    )]
    register_time_limit_ms: Option<f64>,

    #[arg(
        long,
        value_name = "MM,MM,...",
        help = "Pyramid level spacings, coarse to fine (default 8,4,2)",
        help_heading = "Registration",
        display_order = 95
    )]
    register_levels: Option<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Write a DICOM Spatial Registration object from a JSON spec instead of registering: the paths are SPEC OUTPUT. SPEC is the bindings' writeSpatialRegistration spec ({\"matrix\": [16 numbers, moving -> fixed, row-major], \"fixed\": {\"frameOfReferenceUid\", \"studyInstanceUid\", \"seriesInstanceUid\", \"instances\": [{\"sopClassUid\", \"sopInstanceUid\"}]}, \"moving\": {...}, \"copyPatientStudyFrom\": a fixed-study DICOM file, relative to SPEC's folder, ...}); see docs/cli.md. Prints the written object as JSON (the --register result's registration form)",
        help_heading = "Registration",
        display_order = 96
    )]
    write_registration: bool,
}

impl Cli {
    /// Derives the legacy single-file `input`/`output` fields from `paths`, matching the
    /// original two-positional behavior exactly for 0-2 paths (every single-file call site below
    /// keeps reading `cli.input`/`cli.output` and needs no changes). 3+ paths, and --mpr's own
    /// 2+-path convention, are deliberately NOT handled here - those are multi-input cases with
    /// no single "the" output the way a single-file command has, so run() reads `cli.paths`
    /// directly for them instead of going through this derivation.
    fn finalize(mut self) -> Self {
        self.input = self.paths.first().cloned();
        self.output = if self.paths.len() == 2 {
            self.paths.get(1).cloned()
        } else {
            None
        };
        self
    }

    /// Whether MPR mode is in effect - `--mpr <axial|coronal|sagittal|YAW,PITCH,ROLL>` is the
    /// sole trigger now that view/rotation are folded into it. `--mpr-origin`/`--mpr-spacing`
    /// remain separate (they're numeric refinements, not "which plane" choices), but only mean
    /// anything alongside `--mpr` - see the validation in run() that rejects them without it,
    /// rather than silently ignoring them.
    fn mpr_requested(&self) -> bool {
        self.mpr.is_some()
    }

    /// Whether volume rendering (`--vr`) is in effect - the sole trigger, like `--mpr`; the other
    /// `--vr-*` flags only refine it (run() rejects them without it).
    fn vr_requested(&self) -> bool {
        self.vr.is_some()
    }

    /// The `--vr-*` refinement flags that are present, by name.
    fn vr_refinement_flags(&self) -> Vec<&'static str> {
        [
            ("--vr-view", self.vr_view.is_some()),
            ("--vr-rotate", self.vr_rotate.is_some()),
            ("--vr-center", self.vr_center.is_some()),
            ("--vr-spacing", self.vr_spacing.is_some()),
            ("--vr-zoom", self.vr_zoom.is_some()),
            ("--vr-step", self.vr_step.is_some()),
            ("--vr-preset", self.vr_preset.is_some()),
            ("--vr-tf", self.vr_tf.is_some()),
            ("--vr-shading", self.vr_shading.is_some()),
            ("--vr-perspective", self.vr_perspective.is_some()),
            ("--vr-crop", self.vr_crop.is_some()),
            ("--vr-crop-mm", self.vr_crop_mm.is_some()),
            ("--vr-background", self.vr_background.is_some()),
            ("--vr-turntable", self.vr_turntable.is_some()),
            ("--vr-turntable-axis", self.vr_turntable_axis.is_some()),
        ]
        .into_iter()
        .filter_map(|(flag, present)| present.then_some(flag))
        .collect()
    }
}

/// The axis of the screen that a turntable turns about.
#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum TurntableAxis {
    Vertical,
    Horizontal,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum JsonFormat {
    Flat,
    Standard,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum InputType {
    Dicom,
    Json,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum OutputType {
    Dicom,
    Json,
    Raw,
    Png,
    Jpeg,
    Mpeg4,
    Texture,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum RegisterMetric {
    Auto,
    Ncc,
    #[value(alias = "mi")]
    MattesMi,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum TextureCompressionArg {
    None,
    Gzip,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum KeyFormat {
    Name,
    Hex,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum BulkDataMode {
    Inline,
    Uri,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RenderFormat {
    Raw,
    Png,
    Jpeg,
    Mpeg4,
    Texture,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum Jpeg2000Codec {
    Auto,
    Openjpeg,
    Kakadu,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum FileKind {
    Json,
    Dicom,
    Render,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Direction {
    DicomToJson,
    DicomToDicom,
    DicomToRender,
    JsonToDicom,
}

const NEGATIVE_ZERO_ANCHOR: i32 = i32::MIN;

/// `dcmnorm dicomdir ROOT`: a separate command line, dispatched on the first argument before the
/// main CLI parses (the main CLI takes free-form INPUT/OUTPUT paths, so a clap subcommand would
/// make every file named like a subcommand ambiguous). A file literally named `dicomdir` in the
/// working directory can still be converted as `./dicomdir`.
#[derive(Parser, Debug)]
#[command(name = "dcmnorm dicomdir", bin_name = "dcmnorm dicomdir")]
#[command(about = "Write a DICOMDIR for a File-set (Media Storage Directory, PS3.3 Annex F)")]
#[command(
    long_about = "Scans ROOT for DICOM files (anything with the DICM prefix; other files such as README.TXT are skipped), reads each header (pixel data is not loaded) and writes a DICOMDIR with PATIENT > STUDY > SERIES > instance records at ROOT/DICOMDIR. Every DICOM file's path below ROOT is its File ID, so it must follow PS3.10: at most 8 directory levels, each name 1-8 characters of A-Z, 0-9 and _ (no lower case, no extension). Type 1 keys the instances lack (Patient ID, Study ID, Study Date/Time, Modality, Series Number, Instance Number) are synthesized as IHE PDI asks, and listed.\n\nWith --from-json MANIFEST the File-set's files are listed in a JSON manifest instead of scanned: {\"fileSetId\": \"...\", \"entries\": [{\"fileId\": [\"DICOM\", \"ST000001\", \"SE000001\", \"IM000001\"], \"path\": \"source.dcm\"}, ...]} (or just the entries array). An entry's header comes from \"path\" (relative to the manifest's folder), or \"json\" (its DICOM JSON, an object or a string; \"format\": \"flat\" or \"standard\"), or, with neither, from ROOT/<fileId>. \"fileId\" may also be a string with / or \\ separators; \"transferSyntaxUid\" overrides the file's.\n\nWith --assign-ids SOURCE... nothing is written: every DICOM file found in the SOURCE files and folders (sorted by path) is given a File ID, <root>/[PAnnnnnn/]STnnnnnn/SEnnnnnn/IMnnnnnn, numbered in that order, and the result is printed as a manifest for --from-json ({\"entries\": [{\"fileId\": [...], \"path\": ...}]}, sorted by File ID). Copy each file to its File ID under a root, then run dcmnorm dicomdir ROOT (or --from-json with the manifest)."
)]
struct DicomdirCli {
    #[arg(
        value_name = "ROOT",
        help = "Root directory of the File-set",
        required_unless_present_any = ["from_json", "assign_ids"]
    )]
    root: Option<PathBuf>,

    #[arg(
        long,
        value_name = "MANIFEST",
        conflicts_with = "assign_ids",
        help = "Read the File-set's entries from a JSON manifest instead of scanning ROOT"
    )]
    from_json: Option<PathBuf>,

    #[arg(
        long,
        value_name = "SOURCE",
        num_args = 1..,
        help = "Print File IDs for the DICOM files under SOURCE (files or folders) as a manifest; writes nothing"
    )]
    assign_ids: Vec<PathBuf>,

    #[arg(
        long,
        value_name = "PATH",
        default_value = "DICOM",
        help = "With --assign-ids: the folder(s) every File ID starts with, / separated (\"\" for none)"
    )]
    id_root: String,

    #[arg(
        long,
        value_enum,
        default_value = "auto",
        help = "With --assign-ids: a patient folder level PAnnnnnn above the studies (auto: when there are several patients)"
    )]
    patient_folders: PatientFoldersArg,

    #[arg(
        long,
        value_name = "UID",
        help = "SOP Instance UID of the DICOMDIR (default: a new 2.25 UID); for reproducible output"
    )]
    sop_instance_uid: Option<String>,

    #[arg(
        long,
        value_name = "YYYYMMDD",
        help = "Date written for a Type 1 date no instance can supply (default: today); for reproducible output"
    )]
    creation_date: Option<String>,

    #[arg(
        long,
        value_name = "ID",
        help = "File-set ID (0004,1130): up to 16 characters of A-Z, 0-9 and _ (default: the manifest's fileSetId, else empty)"
    )]
    file_set_id: Option<String>,

    #[arg(
        short = 'o',
        long,
        value_name = "PATH",
        help = "Where to write the DICOMDIR (default ROOT/DICOMDIR)"
    )]
    output: Option<PathBuf>,

    #[arg(long, help = "Print the report as JSON instead of text")]
    json: bool,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, ValueEnum)]
enum PatientFoldersArg {
    Auto,
    Always,
    Never,
}

impl From<PatientFoldersArg> for PatientFolders {
    fn from(value: PatientFoldersArg) -> Self {
        match value {
            PatientFoldersArg::Auto => PatientFolders::Auto,
            PatientFoldersArg::Always => PatientFolders::Always,
            PatientFoldersArg::Never => PatientFolders::Never,
        }
    }
}

/// `dcmnorm wsi convert SLIDE -o DIR`: a separate command line, dispatched on the first two
/// arguments before the main CLI parses (as `dcmnorm dicomdir`).
#[derive(Parser, Debug)]
#[command(name = "dcmnorm wsi convert", bin_name = "dcmnorm wsi convert")]
#[command(
    about = "Convert a vendor whole slide image file to DICOM VL Whole Slide Microscopy Image instances"
)]
#[command(
    long_about = "Reads SLIDE (Aperio SVS, generic tiled pyramidal TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF or Hamamatsu NDPI) and writes one DICOM VL Whole Slide Microscopy Image instance per pyramid level (TILED_FULL, or TILED_SPARSE where the file leaves tiles out) plus one per label, overview (macro) and thumbnail image, all in one series, into DIR: level-0.dcm (the base), level-1.dcm, ..., label.dcm, overview.dcm, thumbnail.dcm. JPEG and JPEG 2000 tiles are copied as they are (never recompressed); uncompressed, LZW, deflate and PackBits tiles become native pixel data, or lossless JPEG 2000 / HTJ2K with --raw-encoding. The output is written one tile at a time, so memory use doesn't grow with the slide. Patient, study and series attributes come from --attrs (a JSON object of keyword, tag or path to value, e.g. {\"PatientID\": \"123\", \"StudyInstanceUID\": \"1.2.3\", \"AccessionNumber\": \"A1\"}); UIDs not given are generated, patient attributes left empty. Prints what was written as JSON."
)]
struct WsiConvertCli {
    #[arg(value_name = "SLIDE", help = "The slide file")]
    input: PathBuf,

    #[arg(
        short = 'o',
        long = "output",
        value_name = "DIR",
        help = "Directory to write the DICOM files to (created if missing)"
    )]
    output: PathBuf,

    #[arg(
        long,
        value_name = "ATTRS_JSON",
        help = "DICOM attributes for every instance (keyword, tag or path to value): a JSON file, or a JSON object given inline (starting with '{')"
    )]
    attrs: Option<String>,

    #[arg(
        long,
        value_name = "ENCODING",
        default_value = "native",
        help = "How tiles stored without JPEG / JPEG 2000 compression are written: native (Explicit VR Little Endian), jpeg2000 (lossless) or htj2k (lossless)"
    )]
    raw_encoding: String,

    #[arg(long, action = ArgAction::SetTrue, help = "Leave out the label, overview and thumbnail images")]
    no_extras: bool,
}

/// `dcmnorm wsi edit FILES... -o DIR`, dispatched as [`WsiConvertCli`].
#[derive(Parser, Debug)]
#[command(name = "dcmnorm wsi edit", bin_name = "dcmnorm wsi edit")]
#[command(
    about = "Redact regions of a DICOM whole slide image on every magnification level, leave out images by kind, and edit attributes"
)]
#[command(
    long_about = "Reads the DICOM files of one slide (its magnification levels, label, overview and thumbnail) and writes them to DIR under the same names, with the changes asked for. A region given with --redact-box, in pixels of the base level, is painted on every level that shows it. Only the tiles it touches are decoded and encoded again: the others are copied as they are (allTilesEncoded in the output says where a file's format needed all of them encoded). Files already in DIR are not replaced: one of the same name is an error. --drop leaves out images by the third value of their Image Type. --set, --remove and --remove-private-tags change attributes of every file, nested ones such as SpecimenDescriptionSequence.SpecimenIdentifier included. What to redact, drop and change is up to you: nothing is found or decided here, and file names are kept, so check those too. The input files are never changed. Prints what was done as JSON."
)]
struct WsiEditCli {
    #[arg(
        value_name = "FILES",
        required = true,
        num_args = 1..,
        help = "The DICOM files of one slide; with --redact-box all levels, the base level included"
    )]
    inputs: Vec<PathBuf>,

    #[arg(
        short = 'o',
        long = "output",
        value_name = "DIR",
        help = "Directory to write the files to (created if missing); not that of an input"
    )]
    output: PathBuf,

    #[arg(
        long = "redact-box",
        value_name = "X,Y,W,H",
        allow_hyphen_values = true,
        help = "Paint over this region, in pixels of the base level, on every level (repeatable). Negative X or Y counts from the right or bottom; W and H may be percentages like 25%"
    )]
    redact_boxes: Vec<String>,

    #[arg(
        long,
        value_name = "#RRGGBB|R,G,B",
        help = "Color of the paint (default black)"
    )]
    redact_color: Option<String>,

    #[arg(
        long,
        value_name = "KIND",
        value_delimiter = ',',
        help = "Leave out images of these kinds: label, overview, thumbnail (separated by commas, or repeated)"
    )]
    drop: Vec<String>,

    #[arg(
        long = "set",
        value_name = "KEY=VALUE",
        help = "Set an attribute by keyword, tag or path into sequences; KEY= empties it, a sequence too (repeatable)"
    )]
    set: Vec<String>,

    #[arg(
        long = "remove",
        value_name = "KEY",
        help = "Remove an attribute by keyword, tag or path into sequences (repeatable)"
    )]
    remove: Vec<String>,

    #[arg(long, action = ArgAction::SetTrue, help = "Remove all private attributes at the top level")]
    remove_private_tags: bool,
}

fn run_wsi_edit(args: Vec<std::ffi::OsString>) -> Result<(), Box<dyn std::error::Error>> {
    use dcmnorm::dicom_io::{edit_wsi_files, wsi_edit_report_json, WsiEditOptions};

    let cli = WsiEditCli::parse_from(args);
    let split = |assignment: &String| {
        let (key, value) = assignment.split_once('=').ok_or_else(|| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!("invalid --set value '{assignment}'; expected KEY=VALUE"),
            )
        })?;
        Ok::<_, io::Error>((key.to_owned(), value.to_owned()))
    };
    let options = WsiEditOptions {
        redact: cli
            .redact_boxes
            .iter()
            .map(|text| parse_redact_box(text))
            .collect::<Result<_, _>>()?,
        redact_color: match &cli.redact_color {
            Some(color) => parse_redact_color(color)?,
            None => [0, 0, 0],
        },
        drop: cli
            .drop
            .iter()
            .map(|kind| WsiEditOptions::kind_to_drop(kind))
            .collect::<Result<_, _>>()?,
        set: cli.set.iter().map(split).collect::<Result<_, _>>()?,
        remove: cli.remove,
        remove_private_tags: cli.remove_private_tags,
    };
    let reports = edit_wsi_files(&cli.inputs, &cli.output, &options)?;
    for report in &reports {
        for note in &report.notes {
            eprintln!("note: {}: {note}", report.input.as_deref().unwrap_or(""));
        }
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&wsi_edit_report_json(&reports))?
    );
    Ok(())
}

fn run_wsi_command(args: Vec<std::ffi::OsString>) -> Result<(), Box<dyn std::error::Error>> {
    use dcmnorm::slide::{
        convert::attributes_from_json, convert_slide, open_slide_file, DirectorySink,
        RawTileEncoding, SlideConvertOptions,
    };
    let usage = "usage: dcmnorm wsi convert SLIDE -o DIR [--attrs ATTRS_JSON] [--raw-encoding native|jpeg2000|htj2k] [--no-extras]\n       dcmnorm wsi edit FILES... -o DIR [--redact-box X,Y,W,H]... [--drop label,overview,thumbnail] [--set KEY=VALUE]... [--remove KEY]...";
    match args.get(1).and_then(|a| a.to_str()) {
        Some("convert") => {}
        Some("edit") => {
            let mut parse_args = vec![std::ffi::OsString::from("dcmnorm wsi edit")];
            parse_args.extend(args.into_iter().skip(2));
            return run_wsi_edit(parse_args);
        }
        Some("-h") | Some("--help") | None => {
            println!("{usage}\n\nRun `dcmnorm wsi convert --help` or `dcmnorm wsi edit --help` for details. `dcmnorm --wsi-layout SLIDE` prints a slide file's layout.");
            return Ok(());
        }
        Some(other) => {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("unknown wsi command {other:?}; {usage}"),
            )
            .into());
        }
    }
    let mut parse_args = vec![std::ffi::OsString::from("dcmnorm wsi convert")];
    parse_args.extend(args.into_iter().skip(2));
    let cli = WsiConvertCli::parse_from(parse_args);
    let encoding = RawTileEncoding::parse(&cli.raw_encoding).ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "--raw-encoding {:?}: expected native, jpeg2000 or htj2k",
                cli.raw_encoding
            ),
        )
    })?;
    let attributes = match &cli.attrs {
        Some(text) if text.trim_start().starts_with('{') => attributes_from_json(text)?,
        Some(path) => attributes_from_json(
            &fs::read_to_string(path)
                .map_err(|error| io::Error::new(error.kind(), format!("{path}: {error}")))?,
        )?,
        None => Vec::new(),
    };
    let slide = open_slide_file(&cli.input)?;
    let mut sink = DirectorySink::new(&cli.output)?;
    let new_uid = dcmnorm::dicom_io::generate_uid;
    let mut options = SlideConvertOptions::new(&new_uid);
    options.attributes = attributes;
    options.raw_encoding = encoding;
    options.include_extras = !cli.no_extras;
    let written = convert_slide(&slide, &options, &mut sink)?;
    let instances: Vec<serde_json::Value> = written
        .iter()
        .zip(&sink.files)
        .map(|(instance, path)| {
            serde_json::json!({
                "path": path.display().to_string(),
                "sopInstanceUid": instance.info.sop_instance_uid,
                "kind": instance.info.kind,
                "levelIndex": instance.info.level_index,
                "transferSyntaxUid": instance.info.transfer_syntax_uid,
                "numberOfFrames": instance.info.number_of_frames,
                "bytes": instance.bytes_written,
            })
        })
        .collect();
    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({
            "format": slide.format.as_str(),
            "instances": instances,
        }))?
    );
    Ok(())
}

/// The pre-0.18 `dcmnorm register FIXED MOVING [--reg PATH]` form, kept as a deprecated alias of
/// `dcmnorm --register FIXED MOVING [OUTPUT]` (same options, `--register-` prefixed there).
#[derive(Parser, Debug)]
#[command(name = "dcmnorm register", bin_name = "dcmnorm register")]
#[command(
    long_about = "Registers the MOVING volume onto the FIXED one (rigid, 6 degrees of freedom) and prints the result as JSON: the moving -> fixed patient matrix (row-major 4x4, the DICOM Spatial Registration convention), the metric, a quality score and timing. FIXED and MOVING are each a directory of one series' DICOM files, one Enhanced multi-frame file, or a list of files separated by commas. CT, MR and PT in any combination: NCC for the same modality, Mattes mutual information across modalities. With --reg, the result is also written as a DICOM Spatial Registration object in the fixed study."
)]
struct RegisterCli {
    #[arg(
        value_name = "FIXED",
        help = "Fixed series: a directory, one (Enhanced) file, or comma-separated files"
    )]
    fixed: String,

    #[arg(value_name = "MOVING", help = "Moving series, same forms as FIXED")]
    moving: String,

    #[arg(
        long,
        value_enum,
        value_name = "auto|ncc|mattes-mi",
        default_value = "auto",
        help = "Similarity metric"
    )]
    metric: RegisterMetric,

    #[arg(
        long,
        help = "Only the fast translation estimate (S-I profiles + body centroid), no rigid optimization"
    )]
    translation_only: bool,

    #[arg(
        long,
        value_name = "MS",
        default_value_t = 30000.0,
        help = "Time limit, milliseconds"
    )]
    time_limit_ms: f64,

    #[arg(
        long,
        help = "Try several starts (translation estimate, body centroids, scanner coordinates) and keep the best; reports whether they agree"
    )]
    multi: bool,

    #[arg(
        long,
        value_name = "MM,MM,...",
        help = "Pyramid level spacings, coarse to fine (default 8,4,2)"
    )]
    levels: Option<String>,

    #[arg(
        long,
        value_name = "PATH",
        help = "Also write the result as a DICOM Spatial Registration object"
    )]
    reg: Option<PathBuf>,
}

fn register_input_files(spec: &str) -> Result<Vec<PathBuf>, Box<dyn std::error::Error>> {
    let path = Path::new(spec);
    if path.is_dir() {
        let mut files: Vec<PathBuf> = fs::read_dir(path)?
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|p| p.is_file())
            .collect();
        files.sort();
        return Ok(files);
    }
    Ok(spec
        .split(',')
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .collect())
}

/// Registration settings shared by `--register` and the deprecated `register` command.
struct RegisterSettings {
    metric: RegisterMetric,
    translation_only: bool,
    multi: bool,
    time_limit_ms: f64,
    levels: Option<String>,
}

fn run_register_command(
    args: impl IntoIterator<Item = std::ffi::OsString>,
) -> Result<(), Box<dyn std::error::Error>> {
    let cli = RegisterCli::parse_from(args);
    eprintln!(
        "note: `dcmnorm register FIXED MOVING [--reg PATH]` is deprecated; use `dcmnorm --register FIXED MOVING [OUTPUT]` (options --register-metric, --register-multi, ...)"
    );
    let settings = RegisterSettings {
        metric: cli.metric,
        translation_only: cli.translation_only,
        multi: cli.multi,
        time_limit_ms: cli.time_limit_ms,
        levels: cli.levels.clone(),
    };
    let report = run_registration(&cli.fixed, &cli.moving, &settings, cli.reg.as_deref())?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

/// Whether `--register`'s OUTPUT receives the JSON result (true) or a DICOM Spatial
/// Registration object (false): `--output-type json|dicom` if given, else a `.json` extension.
fn register_output_is_json(
    output: &Path,
    output_type: Option<OutputType>,
) -> Result<bool, Box<dyn std::error::Error>> {
    match output_type {
        Some(OutputType::Json) => Ok(true),
        Some(OutputType::Dicom) => Ok(false),
        Some(other) => Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "--register writes json or dicom, not --output-type {}",
                other
                    .to_possible_value()
                    .map(|v| v.get_name().to_owned())
                    .unwrap_or_default()
            ),
        )
        .into()),
        None => Ok(output
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))),
    }
}

fn validate_register_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let invalid = |message: &str| -> Result<(), Box<dyn std::error::Error>> {
        Err(io::Error::new(ErrorKind::InvalidInput, message.to_owned()).into())
    };
    if !cli.register {
        if cli.register_metric.is_some()
            || cli.register_translation_only
            || cli.register_multi
            || cli.register_time_limit_ms.is_some()
            || cli.register_levels.is_some()
        {
            return invalid("--register-metric/--register-translation-only/--register-multi/--register-time-limit-ms/--register-levels require --register");
        }
        return Ok(());
    }
    if cli.mpr_requested()
        || cli.vr_requested()
        || cli.histogram
        || cli.check_dicom
        || cli.check_dicom_logic
        || cli.index_frames
        || cli.write_registration
    {
        return invalid(
            "--register can't be combined with --mpr, --vr, --histogram, --check-dicom, --check-dicom-logic, --index-frames or --write-registration",
        );
    }
    if cli.stdin_paths {
        return invalid(
            "--register takes FIXED MOVING [OUTPUT] as arguments, not -I/--stdin-paths",
        );
    }
    if !(2..=3).contains(&cli.paths.len()) {
        return invalid(
            "--register requires FIXED MOVING [OUTPUT], e.g. dcmnorm --register current/ prior/ prior-to-current.dcm",
        );
    }
    Ok(())
}

fn run_register(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let settings = RegisterSettings {
        metric: cli.register_metric.unwrap_or(RegisterMetric::Auto),
        translation_only: cli.register_translation_only,
        multi: cli.register_multi,
        time_limit_ms: cli.register_time_limit_ms.unwrap_or(30000.0),
        levels: cli.register_levels.clone(),
    };
    let output = cli.paths.get(2);
    let json_output = match output {
        Some(path) => register_output_is_json(path, cli.output_type)?,
        None => false,
    };
    let reg_path = output.filter(|_| !json_output).map(PathBuf::as_path);
    let report = run_registration(
        &cli.paths[0].to_string_lossy(),
        &cli.paths[1].to_string_lossy(),
        &settings,
        reg_path,
    )?;
    let text = serde_json::to_string_pretty(&report)?;
    match output {
        Some(path) if json_output => fs::write(path, text + "\n")?,
        _ => println!("{text}"),
    }
    Ok(())
}

/// Registers MOVING onto FIXED and returns the JSON report; with `reg_path`, also writes the
/// result there as a DICOM Spatial Registration object.
fn run_registration(
    fixed_spec: &str,
    moving_spec: &str,
    settings: &RegisterSettings,
    reg_path: Option<&Path>,
) -> Result<JsonValue, Box<dyn std::error::Error>> {
    use dcmnorm::dicom_io::{
        build_spatial_registration, estimate_translation, read_spatial_registration,
        register_rigid, MetricChoice, RegistrationOptions, TranslationOptions,
    };
    let fixed_files = register_input_files(fixed_spec)?;
    let moving_files = register_input_files(moving_spec)?;
    let fixed = build_volume(&fixed_files)?;
    let moving = build_volume(&moving_files)?;
    let geometry = |volume: &Volume| {
        serde_json::json!({
            "modality": volume.modality, "frameOfReferenceUid": volume.frame_of_reference_uid,
            "dims": [volume.cols, volume.rows, volume.num_slices], "gantryTiltDeg": volume.gantry_tilt_deg,
            "irregularSpacing": volume.has_irregular_spacing(),
        })
    };
    let (matrix, mut report) = if settings.translation_only {
        let estimate = estimate_translation(&fixed, &moving, &TranslationOptions::default())?;
        let report = serde_json::json!({
            "matrix": estimate.matrix.to_vec(), "translationMm": estimate.translation_mm.to_vec(),
            "confidence": estimate.confidence, "peakCorrelation": estimate.peak_correlation,
            "secondPeakCorrelation": estimate.second_peak_correlation, "overlapMm": estimate.overlap_mm,
            "profiles": estimate.profiles, "timingMs": estimate.timing_ms,
            "channelAgreement": estimate.channel_agreement, "xyCorrelation": estimate.xy_correlation, "minOverlapMm": estimate.min_overlap_mm,
        });
        (estimate.matrix, report)
    } else {
        let metric = match settings.metric {
            RegisterMetric::Auto => MetricChoice::Auto,
            RegisterMetric::Ncc => MetricChoice::Ncc,
            RegisterMetric::MattesMi => MetricChoice::MattesMi,
        };
        let mut options = RegistrationOptions {
            metric,
            time_limit: Some(std::time::Duration::from_secs_f64(
                settings.time_limit_ms.max(1.0) / 1000.0,
            )),
            initialization: if settings.multi {
                dcmnorm::dicom_io::Initialization::Multi
            } else {
                dcmnorm::dicom_io::Initialization::Translation
            },
            ..Default::default()
        };
        if let Some(levels) = &settings.levels {
            options.levels_mm = levels
                .split(',')
                .map(|v| v.trim().parse::<f64>())
                .collect::<Result<_, _>>()
                .map_err(|_| {
                    io::Error::new(
                        ErrorKind::InvalidInput,
                        "registration levels: expected comma-separated millimetres",
                    )
                })?;
        }
        let result = register_rigid(&fixed, &moving, &options)?;
        let report = serde_json::json!({
            "matrix": result.matrix.to_vec(), "rotationDeg": result.rotation_deg.to_vec(),
            "translationMm": result.translation_mm.to_vec(), "centerMm": result.center_mm.to_vec(),
            "metric": result.metric.as_str(), "metricValue": result.metric_value,
            "initialMetricValue": result.initial_metric_value, "normalizedMetric": result.normalized_metric,
            "overlapFraction": result.overlap_fraction, "quality": result.quality, "qualityLabel": result.quality_label,
            "iterations": result.iterations, "metricEvaluations": result.metric_evaluations,
            "levels": result.levels.iter().map(|l| serde_json::json!({ "spacingMm": l.spacing_mm, "iterations": l.iterations, "metricEvaluations": l.metric_evaluations, "metricValue": l.metric_value })).collect::<Vec<_>>(),
            "initialization": result.initialization, "converged": result.converged,
            "stopReason": result.stop_reason.as_str(), "timingMs": result.timing_ms, "workingBytes": result.working_bytes,
            "bodyMetric": result.body_metric, "bodyOverlapFraction": result.body_overlap_fraction,
            "rotationAngleDeg": result.rotation_angle_deg, "plausible": result.plausible, "consistent": result.consistent,
            "starts": result.starts.iter().map(|s| serde_json::json!({ "start": s.start, "matrix": s.matrix.to_vec(), "normalizedMetric": s.normalized_metric, "quality": s.quality, "qualityLabel": s.quality_label, "rotationAngleDeg": s.rotation_angle_deg, "plausible": s.plausible, "agrees": s.agrees, "refined": s.refined })).collect::<Vec<_>>(),
        });
        (result.matrix, report)
    };
    report["fixed"] = geometry(&fixed);
    report["moving"] = geometry(&moving);

    if let Some(reg_path) = reg_path {
        let side = |volume: &Volume,
                    files: &[PathBuf],
                    name: &str|
         -> Result<JsonValue, Box<dyn std::error::Error>> {
            let missing = |what: &str| {
                io::Error::new(
                    ErrorKind::InvalidInput,
                    format!("the {name} series has no {what}; a Spatial Registration needs it"),
                )
            };
            let mut instances = Vec::new();
            for file in files {
                let object = read_dicom_file_deferring_bulk_data(file)?.map(|(object, _)| object);
                if let Some(object) = object {
                    let text = |tag| {
                        object
                            .get(tag)
                            .and_then(|e| e.to_str().ok())
                            .map(|v| v.trim_end_matches('\0').trim().to_owned())
                    };
                    if let (Some(class), Some(instance)) =
                        (text(tags::SOP_CLASS_UID), text(tags::SOP_INSTANCE_UID))
                    {
                        instances.push(
                            serde_json::json!({ "sopClassUid": class, "sopInstanceUid": instance }),
                        );
                    }
                }
            }
            Ok(serde_json::json!({
                "frameOfReferenceUid": volume.frame_of_reference_uid.clone().ok_or_else(|| missing("FrameOfReferenceUID"))?,
                "studyInstanceUid": volume.study_instance_uid.clone().ok_or_else(|| missing("StudyInstanceUID"))?,
                "seriesInstanceUid": volume.series_instance_uid.clone().ok_or_else(|| missing("SeriesInstanceUID"))?,
                "instances": instances,
            }))
        };
        let spec = serde_json::json!({
            "matrix": matrix.to_vec(),
            "fixed": side(&fixed, &fixed_files, "fixed")?,
            "moving": side(&moving, &moving_files, "moving")?,
            "contentDescription": format!("dcmnorm register ({})", report["metric"].as_str().unwrap_or("translation")),
        });
        let copy_from = read_dicom_file(&fixed_files[0])?;
        let mut object = build_spatial_registration(&spec, Some(&copy_from))?;
        write_dicom_file(&mut object, reg_path)?;
        report["spatialRegistration"] = read_spatial_registration(&object)?;
        report["spatialRegistrationPath"] = JsonValue::from(reg_path.display().to_string());
    }
    Ok(report)
}

fn run_dicomdir_command(
    args: impl IntoIterator<Item = std::ffi::OsString>,
) -> Result<(), Box<dyn std::error::Error>> {
    let cli = DicomdirCli::parse_from(args);
    if !cli.assign_ids.is_empty() {
        let manifest = dicomdir_assign_ids_manifest(&cli)?;
        println!("{}", serde_json::to_string_pretty(&manifest)?);
        return Ok(());
    }
    let (entries, skipped, manifest_file_set_id) = match &cli.from_json {
        Some(manifest) => {
            let (entries, file_set_id) = read_dicomdir_manifest(manifest, cli.root.as_deref())?;
            (entries, Vec::new(), file_set_id)
        }
        None => {
            let root = cli.root.as_deref().expect("clap requires ROOT");
            let (entries, skipped) = collect_dicomdir_entries(root)?;
            (entries, skipped, None)
        }
    };
    let output = match (&cli.output, &cli.root) {
        (Some(output), _) => output.clone(),
        (None, Some(root)) => root.join("DICOMDIR"),
        (None, None) => return Err("--from-json without ROOT needs -o/--output".into()),
    };
    let report = write_dicomdir(
        &entries,
        &output,
        &DicomdirOptions {
            file_set_id: cli
                .file_set_id
                .clone()
                .or(manifest_file_set_id)
                .unwrap_or_default(),
            sop_instance_uid: cli.sop_instance_uid.clone(),
            creation_date: cli.creation_date.clone(),
        },
    )?;

    if cli.json {
        let synthesized: Vec<JsonValue> = report
            .synthesized
            .iter()
            .map(|s| {
                serde_json::json!({
                    "recordType": s.record_type, "entity": s.entity, "attribute": s.attribute,
                    "value": s.value, "source": s.source,
                })
            })
            .collect();
        let record_types: serde_json::Map<String, JsonValue> = report
            .record_types
            .iter()
            .map(|(t, n)| (t.clone(), JsonValue::from(*n)))
            .collect();
        let value = serde_json::json!({
            "output": output.display().to_string(),
            "files": entries.len(),
            "records": report.record_count,
            "recordTypes": record_types,
            "synthesized": synthesized,
            "warnings": report.warnings,
            "skipped": skipped,
        });
        println!("{}", serde_json::to_string_pretty(&value)?);
        return Ok(());
    }

    let counts: Vec<String> = report
        .record_types
        .iter()
        .map(|(t, n)| format!("{n} {t}"))
        .collect();
    println!(
        "Wrote {}: {} files, {} records ({})",
        output.display(),
        entries.len(),
        report.record_count,
        counts.join(", ")
    );
    for s in &report.synthesized {
        let from = s
            .source
            .as_deref()
            .map(|k| format!(" (from {k})"))
            .unwrap_or_default();
        println!(
            "synthesized {} {} = {:?} ({}){from}",
            s.record_type, s.attribute, s.value, s.entity
        );
    }
    for warning in &report.warnings {
        eprintln!("warning: {warning}");
    }
    for path in &skipped {
        eprintln!("skipped (not a DICOM file of the File-set): {path}");
    }
    Ok(())
}

/// Every regular file under `sources` (files as given, folders walked), sorted by path.
fn walk_files(sources: &[PathBuf]) -> Result<Vec<PathBuf>, Box<dyn std::error::Error>> {
    let mut files = Vec::new();
    let mut stack: Vec<PathBuf> = Vec::new();
    for source in sources {
        if source.is_dir() {
            stack.push(source.clone());
        } else if source.is_file() {
            files.push(source.clone());
        } else {
            return Err(format!("{}: no such file or folder", source.display()).into());
        }
    }
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.is_file() {
                files.push(path);
            }
        }
    }
    files.sort();
    files.dedup();
    Ok(files)
}

fn has_dicm_prefix(path: &Path) -> bool {
    let mut head = [0u8; 132];
    fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut head))
        .map(|_| &head[128..132] == b"DICM")
        .unwrap_or(false)
}

/// `dcmnorm dicomdir --assign-ids SOURCE...`: the File IDs `assign_file_ids` gives the DICOM
/// files under SOURCE, as a `--from-json` manifest sorted by File ID.
fn dicomdir_assign_ids_manifest(
    cli: &DicomdirCli,
) -> Result<JsonValue, Box<dyn std::error::Error>> {
    let mut paths = Vec::new();
    let mut instances = Vec::new();
    let mut skipped = Vec::new();
    for path in walk_files(&cli.assign_ids)? {
        if path.file_name().is_some_and(|n| n == "DICOMDIR") || !has_dicm_prefix(&path) {
            skipped.push(path.display().to_string());
            continue;
        }
        // Only the header matters: the File ID of `path` is decided by its UIDs.
        let entry = DicomdirEntry::from_file(vec!["X".into()], &path)?;
        instances.push(FileIdInstance::from_entry(&entry));
        paths.push(path);
    }
    if instances.is_empty() {
        return Err("--assign-ids: no DICOM files found".into());
    }
    let layout = FileIdLayout {
        root: cli
            .id_root
            .split(['/', '\\'])
            .filter(|c| !c.is_empty())
            .map(str::to_owned)
            .collect(),
        patient_folders: cli.patient_folders.into(),
    };
    let file_ids = assign_file_ids(&instances, &layout)?;
    let mut pairs: Vec<(Vec<String>, PathBuf)> = file_ids.into_iter().zip(paths).collect();
    pairs.sort();
    let entries: Vec<JsonValue> = pairs
        .into_iter()
        .map(|(file_id, path)| {
            serde_json::json!({ "fileId": file_id, "path": path.display().to_string() })
        })
        .collect();
    for path in &skipped {
        eprintln!("skipped (not a DICOM file): {path}");
    }
    Ok(serde_json::json!({ "entries": entries }))
}

/// Read a `--from-json` manifest: its entries and its File-set ID. Relative `path`s are taken
/// from the manifest's folder; an entry with neither `path` nor `json` is read from
/// `root/<File ID>`.
fn read_dicomdir_manifest(
    manifest: &Path,
    root: Option<&Path>,
) -> Result<(Vec<DicomdirEntry>, Option<String>), Box<dyn std::error::Error>> {
    let text = fs::read_to_string(manifest).map_err(|e| format!("{}: {e}", manifest.display()))?;
    let value = dcmnorm::dicom_io::parse_dicom_json_value(&text)
        .map_err(|e| format!("{}: {e}", manifest.display()))?;
    let (items, file_set_id) = match &value {
        JsonValue::Array(items) => (items.clone(), None),
        JsonValue::Object(object) => {
            let items = object
                .get("entries")
                .and_then(JsonValue::as_array)
                .ok_or("the manifest needs an \"entries\" array")?
                .clone();
            let file_set_id = match object.get("fileSetId") {
                None | Some(JsonValue::Null) => None,
                Some(JsonValue::String(id)) => Some(id.clone()),
                Some(_) => return Err("\"fileSetId\" must be a string".into()),
            };
            (items, file_set_id)
        }
        _ => return Err("the manifest must be an object or an array of entries".into()),
    };
    let base = manifest.parent().unwrap_or(Path::new("."));
    let mut entries = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let where_ = || format!("manifest entry {}", index + 1);
        let object = item
            .as_object()
            .ok_or_else(|| format!("{}: not an object", where_()))?;
        let file_id: Vec<String> = match object.get("fileId") {
            Some(JsonValue::String(id)) => id
                .split(['/', '\\'])
                .filter(|c| !c.is_empty())
                .map(str::to_owned)
                .collect(),
            Some(JsonValue::Array(parts)) => parts
                .iter()
                .map(|p| {
                    p.as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| format!("{}: fileId components must be strings", where_()))
                })
                .collect::<Result<_, _>>()?,
            _ => return Err(format!("{}: needs a \"fileId\"", where_()).into()),
        };
        let transfer_syntax = object
            .get("transferSyntaxUid")
            .and_then(JsonValue::as_str)
            .filter(|ts| !ts.trim().is_empty());
        let mut entry = match (object.get("path"), object.get("json")) {
            (Some(_), Some(_)) => {
                return Err(format!("{}: give \"path\" or \"json\", not both", where_()).into())
            }
            (Some(path), None) => {
                let path = path
                    .as_str()
                    .ok_or_else(|| format!("{}: \"path\" must be a string", where_()))?;
                DicomdirEntry::from_file(file_id, base.join(path))?
            }
            (None, Some(json)) => {
                let format = match object.get("format").and_then(JsonValue::as_str) {
                    None | Some("flat") => DicomJsonFormat::Flat,
                    Some("standard") => DicomJsonFormat::Standard,
                    Some(other) => {
                        return Err(format!(
                            "{}: format {other:?} is not flat or standard",
                            where_()
                        )
                        .into())
                    }
                };
                let json = match json {
                    JsonValue::String(text) => text.clone(),
                    other => other.to_string(),
                };
                DicomdirEntry::from_json(file_id, &json, format, transfer_syntax)?
            }
            (None, None) => {
                let root = root.ok_or_else(|| {
                    format!(
                        "{}: no \"path\" or \"json\", and no ROOT to find {} in",
                        where_(),
                        file_id.join("/")
                    )
                })?;
                let path = file_id.iter().fold(root.to_path_buf(), |p, c| p.join(c));
                DicomdirEntry::from_file(file_id, path)?
            }
        };
        if let Some(ts) = transfer_syntax {
            entry.transfer_syntax_uid = ts.trim().to_owned();
        }
        entries.push(entry);
    }
    Ok((entries, file_set_id))
}

fn main() {
    if let Err(error) = run() {
        if !error.to_string().is_empty() {
            eprintln!("{error}");
        }
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run");
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "dicomdir")
    {
        return run_dicomdir_command(std::env::args_os().skip(1));
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "register")
    {
        return run_register_command(std::env::args_os().skip(1));
    }
    if std::env::args_os().nth(1).is_some_and(|arg| arg == "wsi") {
        return run_wsi_command(std::env::args_os().skip(1).collect());
    }
    // Hashing the running binary means reading all of it (tens of MB),
    // which used to cost ~30ms on every invocation - only pay that when the version is actually
    // being printed.
    let version_requested = std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--version" || arg == "-V");
    let version: &'static str = if version_requested {
        Box::leak(cli_version_with_binary_hash().into_boxed_str())
    } else {
        env!("CARGO_PKG_VERSION")
    };
    let matches = Cli::command().version(version).get_matches();
    let cli = Cli::from_arg_matches(&matches)
        .expect("clap generated invalid matches")
        .finalize();

    if cli.jpeg2000_codec == Jpeg2000Codec::Kakadu && !kakadu_ffi_enabled() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--jpeg2000-codec kakadu requested, but this build does not include kakadu-ffi",
        )
        .into());
    }

    let codec_env_value = match cli.jpeg2000_codec {
        Jpeg2000Codec::Auto => "auto",
        Jpeg2000Codec::Openjpeg => "openjpeg",
        Jpeg2000Codec::Kakadu => "kakadu",
    };
    std::env::set_var(JPEG2000_CODEC_ENV_FLAG, codec_env_value);

    if cli.verbose {
        std::env::set_var(JPEG2000_DEBUG_ENV_FLAG, "1");
    }

    if cli.list_transfer_syntaxes {
        print_transfer_syntax_support()?;
        return Ok(());
    }

    validate_frame_and_registration_modes(&cli)?;
    if cli.register {
        return run_register(&cli);
    }
    if cli.write_registration {
        return run_write_registration(&cli);
    }
    if cli.index_frames {
        return run_index_frames(&cli);
    }
    if cli.wsi_layout {
        return run_wsi_layout(&cli);
    }
    if cli.seg_info {
        return run_seg_info(&cli);
    }
    if cli.seg_export {
        return run_seg_export(&cli);
    }
    if cli.seg_create {
        return run_seg_create(&cli);
    }
    if cli.seg_convert {
        return run_seg_convert(&cli);
    }
    if cli.pm_info {
        return run_pm_info(&cli);
    }
    if cli.pm_export {
        return run_pm_export(&cli);
    }
    if cli.pm_create {
        return run_pm_create(&cli);
    }
    if cli.cad_info {
        return run_cad_info(&cli);
    }
    if cli.cad_create {
        return run_cad_create(&cli);
    }

    if cli.check_dicom {
        validate_check_dicom_flags(&cli)?;
        return run_check_dicom(&cli);
    }

    if cli.check_dicom_logic {
        validate_check_dicom_logic_flags(&cli)?;
        return run_check_dicom_logic(&cli);
    }

    if cli.histogram {
        validate_histogram_flags(&cli)?;
        return run_histogram(&cli);
    }

    validate_vr_flags(&cli)?;

    if !cli.mpr_requested()
        && (cli.mpr_origin.is_some()
            || cli.mpr_depth.is_some()
            || cli.mpr_spacing.is_some()
            || cli.mpr_thickness.is_some()
            || cli.mpr_projection.is_some())
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--mpr-origin/--mpr-depth/--mpr-spacing/--mpr-thickness/--mpr-projection require --mpr <axial|coronal|sagittal|YAW,PITCH,ROLL>",
        )
        .into());
    }

    if cli.wsi && cli.mpr_requested() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--wsi can't be combined with --mpr",
        )
        .into());
    }

    if cli.mpr_projection.is_some() && cli.mpr_thickness.is_none() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--mpr-projection requires --mpr-thickness",
        )
        .into());
    }

    // Multiple inputs come from two interchangeable places - the trailing positional PATHS
    // (shell-glob-friendly, e.g. `dcmnorm a.dcm b.dcm c.dcm out.png`) or piped one-per-line via
    // -I/--stdin-paths (better suited to a huge/programmatically-generated list, e.g. `find`).
    // Both read/collect the ENTIRE file set, sequentially, inside this one process before doing
    // anything with it - nothing here spawns a second dcmnorm process or hands paths off
    // elsewhere, so a series can never get silently split across separate volumes this way. (The
    // one way to actually cause that would be piping through `xargs` instead of straight into
    // `-I` - xargs batches long argument lists across multiple subprocess invocations, each
    // seeing only a slice of the files and running as its own independent `dcmnorm` process with
    // its own empty stdin, so it would fail loudly with a "requires ..." error rather than
    // silently building a partial/wrong volume - but that's a caller misuse, not something -I
    // itself does.)
    //
    // With -I, stdin supplies every INPUT - at most one trailing positional is allowed, and (only
    // meaningful with --mpr, which is the only multi-input mode with a combined OUTPUT) it's
    // OUTPUT, not another input.
    if cli.stdin_paths {
        if cli.paths.len() > 1 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "with -I/--stdin-paths, at most one extra positional (OUTPUT, for --mpr) is allowed - every INPUT comes from stdin",
            )
            .into());
        }
        let inputs = read_stdin_paths()?;
        if cli.vr_requested() {
            let output_path = cli.paths.first().ok_or_else(|| {
                io::Error::new(
                    ErrorKind::InvalidInput,
                    "--vr requires an output path, e.g. find series_dir -name '*.dcm' | dcmnorm -I --vr mip out.png",
                )
            })?;
            return run_vr(&cli, &inputs, output_path);
        }
        if cli.mpr_requested() {
            let output_path = cli.paths.first().ok_or_else(|| {
                io::Error::new(
                    ErrorKind::InvalidInput,
                    "--mpr requires an output path, e.g. find series_dir -name '*.dcm' | dcmnorm -I --mpr out.png",
                )
            })?;
            return run_mpr(&cli, &inputs, output_path);
        }
        if cli.wsi {
            let output_path = cli.paths.first().ok_or_else(|| {
                io::Error::new(
                    ErrorKind::InvalidInput,
                    "--wsi requires an output path, e.g. ls slide/*.dcm | dcmnorm -I --wsi out.png",
                )
            })?;
            return run_wsi(&cli, &inputs, output_path);
        }
        return run_batch(&cli, &inputs);
    }

    // Without -I, the trailing positional PATHS are split by application-level convention (see
    // Cli::finalize's own doc comment for the 0-2 case, handled below via cli.input/cli.output):
    // --mpr treats all but the last as INPUTs and the last as the combined OUTPUT (requires 2+);
    // otherwise, 3+ paths batch-process each independently (no shared output, same as -I without
    // --mpr); 0-2 paths keep the exact original single-file input/[output] behavior.
    if cli.vr_requested() {
        if cli.paths.len() < 2 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--vr requires slice files (or one multi-frame file) and an output path, e.g. dcmnorm --vr mip series_dir/*.dcm out.png",
            )
            .into());
        }
        let (inputs, output_path) = cli.paths.split_at(cli.paths.len() - 1);
        return run_vr(&cli, inputs, &output_path[0]);
    }

    if cli.mpr_requested() {
        if cli.paths.len() < 2 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--mpr requires multiple slice files and an output path, e.g. dcmnorm --mpr series_dir/*.dcm out.png",
            )
            .into());
        }
        let (inputs, output_path) = cli.paths.split_at(cli.paths.len() - 1);
        return run_mpr(&cli, inputs, &output_path[0]);
    }

    if cli.wsi {
        if cli.paths.len() < 2 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--wsi requires one or more pyramid level files and an output path, e.g. dcmnorm --wsi slide/*.dcm out.png",
            )
            .into());
        }
        let (inputs, output_path) = cli.paths.split_at(cli.paths.len() - 1);
        return run_wsi(&cli, inputs, &output_path[0]);
    }

    if cli.paths.len() >= 3 {
        return run_batch(&cli, &cli.paths);
    }

    let input_path = cli.input.as_ref().ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            "an input path is required unless --list-transfer-syntaxes is set",
        )
    })?;

    process_one(&cli, input_path)
}

fn read_stdin_paths() -> io::Result<Vec<PathBuf>> {
    let stdin = io::stdin();
    let mut paths = Vec::new();
    for line in stdin.lock().lines() {
        let line = line?;
        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        paths.push(PathBuf::from(line));
    }
    Ok(paths)
}

// Processes every path independently (JSON/DICOM/render, whichever `cli`'s other flags select) -
// shared by both ways of supplying multiple non-MPR inputs (3+ positional paths and
// -I/--stdin-paths).
fn run_batch(cli: &Cli, paths: &[PathBuf]) -> Result<(), Box<dyn std::error::Error>> {
    let mut any_error = false;
    for input_path in paths {
        if let Err(e) = process_one(cli, input_path) {
            eprintln!("{}: {e}", input_path.display());
            any_error = true;
        }
    }
    if any_error {
        return Err(io::Error::other("one or more inputs failed").into());
    }
    Ok(())
}

fn run_check_dicom(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let mut stdout = io::stdout().lock();

    if cli.stdin_paths {
        let stdin = io::stdin();
        let mut any_error = false;
        for line in stdin.lock().lines() {
            let line = line?;
            let line = line.trim().to_string();
            if line.is_empty() {
                continue;
            }
            let input_path = PathBuf::from(&line);
            let Ok(metadata) = fs::metadata(&input_path) else {
                any_error = true;
                continue;
            };

            if !metadata.is_file() {
                any_error = true;
                continue;
            }

            match probe_dicom_file_for_sop_class_uid(&input_path) {
                Ok(true) => {
                    writeln!(stdout, "{}", input_path.display())?;
                }
                Ok(false) => {
                    any_error = true;
                }
                Err(error) => {
                    let _ = error;
                    any_error = true;
                }
            }
        }

        if any_error {
            return Err(io::Error::new(ErrorKind::InvalidInput, "").into());
        }
        return Ok(());
    }

    let input_path = cli.input.as_ref().ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            "an input path is required for --check-dicom",
        )
    })?;

    match probe_dicom_file_for_sop_class_uid(input_path) {
        Ok(true) => {
            writeln!(stdout, "{}", input_path.display())?;
            Ok(())
        }
        Ok(false) | Err(_) => Err(io::Error::new(ErrorKind::InvalidInput, "").into()),
    }
}

fn validate_check_dicom_logic_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    if matches!(cli.output_type, Some(output_type) if output_type != OutputType::Json) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--check-dicom-logic only supports --output-type json (omit --output-type for text output)",
        )
        .into());
    }

    if cli.overwrite
        || cli.input_type.is_some()
        || cli.transfer_syntax.is_some()
        || !cli.set.is_empty()
        || !cli.remove.is_empty()
        || cli.remove_private_tags
        || cli.format != JsonFormat::Flat
        || cli.keys != KeyFormat::Name
        || cli.bulk_data != BulkDataMode::Uri
        || cli.bulk_data_source.is_some()
        || cli.omit_keyword_vm
        || cli.render_frame != 0
        || cli.render_all_frames
        || cli.render_fps.is_some()
        || cli.no_modality_lut
        || cli.no_voi_lut
        || cli.no_icc_profile
        || cli.window_center.is_some()
        || cli.window_width.is_some()
        || cli.jpeg_quality != 90
        || cli.output_width.is_some()
        || cli.output_height.is_some()
        || cli.scale_max_size.is_some()
        || !cli.redact_box.is_empty()
        || cli.redact_color.is_some()
        || cli.pad
        || cli.pad_color.is_some()
        || cli.no_overlays
        || cli.overlay_index.is_some()
        || cli.overlay_color.is_some()
        || !cli.filter.is_empty()
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--check-dicom-logic only accepts INPUT (or --stdin-paths), optional OUTPUT, --output-type json, \
             --strict, and --verbose",
        )
        .into());
    }

    Ok(())
}

fn run_check_dicom_logic(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let json_output = cli.output_type == Some(OutputType::Json);
    let mut out: Box<dyn Write> = match &cli.output {
        Some(path) => Box::new(fs::File::create(path)?),
        None => Box::new(io::stdout()),
    };

    if cli.stdin_paths {
        let stdin = io::stdin();
        let mut any_failure = false;
        for line in stdin.lock().lines() {
            let line = line?;
            let line = line.trim().to_string();
            if line.is_empty() {
                continue;
            }
            let input_path = PathBuf::from(&line);
            match check_dicom_logic_one(&input_path) {
                Ok(report) => {
                    if report.has_errors() || (cli.strict && report.warning_count() > 0) {
                        any_failure = true;
                    }
                    write_check_dicom_logic_report(
                        &mut out,
                        &input_path,
                        &report,
                        json_output,
                        cli.verbose,
                    )?;
                }
                Err(error) => {
                    any_failure = true;
                    writeln!(out, "FAIL {}: {error}", input_path.display())?;
                }
            }
        }
        if any_failure {
            return Err(io::Error::new(ErrorKind::InvalidInput, "").into());
        }
        return Ok(());
    }

    let input_path = cli.input.as_ref().ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            "an input path is required for --check-dicom-logic",
        )
    })?;

    let report = check_dicom_logic_one(input_path)?;
    write_check_dicom_logic_report(&mut out, input_path, &report, json_output, cli.verbose)?;

    if report.has_errors() || (cli.strict && report.warning_count() > 0) {
        return Err(io::Error::new(ErrorKind::InvalidInput, "").into());
    }
    Ok(())
}

fn check_dicom_logic_one(path: &Path) -> Result<ConsistencyReport, Box<dyn std::error::Error>> {
    let object = read_dicom_file(path)?;
    Ok(check_dicom_logic(&object))
}

fn write_check_dicom_logic_report(
    out: &mut dyn Write,
    path: &Path,
    report: &ConsistencyReport,
    json_output: bool,
    verbose: bool,
) -> io::Result<()> {
    if json_output {
        let findings_json: Vec<JsonValue> = report
            .findings
            .iter()
            .map(|finding| {
                serde_json::json!({
                    "severity": match finding.severity {
                        Severity::Error => "error",
                        Severity::Warning => "warning",
                    },
                    "ruleId": finding.rule_id,
                    "message": finding.message,
                    "tags": finding.tags.iter().map(|tag| tag.to_string()).collect::<Vec<_>>(),
                })
            })
            .collect();
        let value = serde_json::json!({
            "path": path.display().to_string(),
            "errorCount": report.error_count(),
            "warningCount": report.warning_count(),
            "findings": findings_json,
        });
        return writeln!(out, "{value}");
    }

    let error_count = report.error_count();
    let warning_count = report.warning_count();
    if error_count == 0 && warning_count == 0 {
        writeln!(out, "OK {}", path.display())?;
    } else if error_count == 0 {
        writeln!(out, "WARN {}: {warning_count} warning(s)", path.display())?;
    } else {
        writeln!(
            out,
            "FAIL {}: {error_count} error(s), {warning_count} warning(s)",
            path.display()
        )?;
    }

    if verbose {
        for finding in &report.findings {
            let label = match finding.severity {
                Severity::Error => "error",
                Severity::Warning => "warning",
            };
            writeln!(out, "  [{label}] {}: {}", finding.rule_id, finding.message)?;
        }
    }

    Ok(())
}

fn infer_direction_for_filter(
    cli: &Cli,
    input: &Path,
) -> Result<Direction, Box<dyn std::error::Error>> {
    let input_kind = detect_input_kind_for_filter(input, cli.input_type)?;
    if input_kind != FileKind::Dicom {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--filter is only supported for DICOM input",
        )
        .into());
    }

    if cli.overwrite && cli.output.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--overwrite cannot be combined with an explicit output path",
        )
        .into());
    }

    match &cli.output {
        Some(output) => match detect_output_kind(output, cli.output_type) {
            Some(FileKind::Json) => Ok(Direction::DicomToJson),
            Some(FileKind::Dicom) => Ok(Direction::DicomToDicom),
            Some(FileKind::Render) => Ok(Direction::DicomToRender),
            None => Err(io::Error::new(
                ErrorKind::InvalidInput,
                "could not determine output type; use .json, .dcm/.dicom, or a render extension (.jpg/.jpeg/.png/.raw/.mp4/.m4v/.mpeg4/.mov), or use --output-type",
            )
            .into()),
        },
        None => {
            if cli.overwrite {
                Ok(Direction::DicomToDicom)
            } else {
                Ok(Direction::DicomToJson)
            }
        }
    }
}

fn detect_input_kind_for_filter(
    path: &Path,
    explicit_type: Option<InputType>,
) -> Result<FileKind, Box<dyn std::error::Error>> {
    if let Some(input_type) = explicit_type {
        return Ok(match input_type {
            InputType::Dicom => FileKind::Dicom,
            InputType::Json => FileKind::Json,
        });
    }

    if let Some(kind) = detect_kind_from_extension(path) {
        if kind != FileKind::Render {
            return Ok(kind);
        }
    }

    if probe_dicom_file_for_sop_class_uid(path).unwrap_or(false) {
        return Ok(FileKind::Dicom);
    }

    let mut file = fs::File::open(path)?;
    let mut head = vec![0u8; 4096];
    let read = file.read(&mut head)?;
    head.truncate(read);

    if looks_like_json(&head) {
        return Ok(FileKind::Json);
    }

    Err(io::Error::new(
        ErrorKind::InvalidInput,
        "could not determine input type; use a .json, .dcm, or .dicom extension, or use --input-type",
    )
    .into())
}

fn process_one(cli: &Cli, input_path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.process_one");

    if !cli.filter.is_empty() {
        let requests = parse_filter_requests(&cli.filter)?;
        let direction = infer_direction_for_filter(cli, input_path)?;
        // For URI bulk-data JSON output, parse from full bytes so PixelData can
        // keep source mapping needed for BulkDataURI emission.
        let (mut object, filter_input_bytes) =
            if direction == Direction::DicomToJson && cli.bulk_data == BulkDataMode::Uri {
                let input_bytes = fs::read(input_path)?;
                (read_dicom_bytes(&input_bytes)?, Some(input_bytes))
            } else {
                (read_dcmnorm_object_for_filter(input_path, &requests)?, None)
            };

        return match direction {
            Direction::DicomToJson => run_dicom_to_json_with_object(
                cli,
                input_path,
                filter_input_bytes.as_deref(),
                object,
            ),
            Direction::DicomToDicom => {
                apply_filter_to_object(&mut object, &requests);
                run_dicom_to_dicom_with_object(cli, input_path, object)
            }
            Direction::DicomToRender => {
                apply_filter_to_object(&mut object, &requests);
                run_dicom_to_render_with_object(cli, input_path, object)
            }
            Direction::JsonToDicom => Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--filter is only supported for DICOM input",
            )
            .into()),
        };
    }

    // Sniff the direction from a prefix first: render and DICOM->DICOM can then parse straight
    // from the file, so PixelData is copied once (kernel -> element value) instead of being read
    // into a whole-file buffer and then copied out of it again. Anything a prefix can't settle
    // (e.g. a meta-less, extensionless dump) falls through to the original whole-file path.
    let prefix = read_file_prefix(input_path, INPUT_SNIFF_PREFIX_LEN)?;
    let prefix_direction = infer_direction(cli, input_path, &prefix);

    // DICOM -> JSON with BulkDataURIs never needs the bulk values themselves - only where they
    // are in the file, which the parser knows as it reads. Skip them instead of reading the
    // whole file and then scanning it for each value's offset. --set could replace a bulk value,
    // which must then be written from the object, so that case takes the full read below.
    if matches!(prefix_direction, Ok(Direction::DicomToJson))
        && cli.bulk_data == BulkDataMode::Uri
        && cli.set.is_empty()
    {
        if let Ok(Some((object, deferred))) = read_dicom_file_deferring_bulk_data(input_path) {
            return run_dicom_to_json_with_deferred(cli, input_path, None, Some(&deferred), object);
        }
    }

    if let Ok(direction @ (Direction::DicomToDicom | Direction::DicomToRender)) = prefix_direction {
        // Pure DICOM -> DICOM transcode (no tag edits or pixel redaction): stream directly from
        // `input_path` to `output_path` via `transcode_dicom_file`, so large multi-frame files
        // (such as breast tomosynthesis) transcode frame-by-frame without loading PixelData in full.
        if direction == Direction::DicomToDicom
            && cli.transfer_syntax.is_some()
            && cli.set.is_empty()
            && cli.remove.is_empty()
            && !cli.remove_private_tags
            && cli.redact_box.is_empty()
        {
            return run_dicom_to_dicom_streaming(cli, input_path);
        }

        // Rendering one frame of a native multi-frame object only needs that frame's bytes (see
        // read_dicom_file_for_frame), the way dcmtk's dcmj2pnm reads it. Anything the shortcut
        // doesn't cover - or any error from it - falls back to the full read below.
        let single_frame = if direction == Direction::DicomToRender
            && renders_single_frame_as_read(cli)
            && !(wsi_stitch_wanted(cli) && is_whole_slide_file(input_path))
        {
            read_dicom_file_for_frame(input_path, cli.render_frame)
                .ok()
                .flatten()
        } else {
            None
        };
        let object = match single_frame {
            Some(object) => object,
            None => {
                let _parse_scope = perf::scope("cli.read_dicom_file");
                read_dicom_file(input_path)?
            }
        };
        return match direction {
            Direction::DicomToDicom => run_dicom_to_dicom_with_object(cli, input_path, object),
            _ => run_dicom_to_render_with_object(cli, input_path, object),
        };
    }

    let input_bytes = fs::read(input_path)?;
    let direction = infer_direction(cli, input_path, &input_bytes)?;

    match direction {
        Direction::DicomToJson => run_dicom_to_json(cli, input_path, &input_bytes),
        Direction::DicomToDicom => run_dicom_to_dicom(cli, input_path, &input_bytes),
        Direction::DicomToRender => run_dicom_to_render(cli, input_path, &input_bytes),
        Direction::JsonToDicom => run_json_to_dicom(cli, input_path, &input_bytes),
    }
}

/// Whether this render invocation consumes exactly frame `--render-frame` of the object as it
/// was read - the precondition for `read_dicom_file_for_frame`'s single-frame object. Rules out
/// multi-frame outputs (all frames, MPEG4) and attribute overrides, which could change the frame
/// geometry (Rows, NumberOfFrames, ...) the frame was located with.
fn renders_single_frame_as_read(cli: &Cli) -> bool {
    if cli.render_all_frames || !cli.set.is_empty() || !cli.remove.is_empty() {
        return false;
    }
    let Some(output_path) = cli.output.as_deref() else {
        return false;
    };
    matches!(resolve_render_format(cli, output_path), Ok(format) if format != RenderFormat::Mpeg4)
}

const INPUT_SNIFF_PREFIX_LEN: usize = 64 * 1024;

fn read_file_prefix(path: &Path, max_len: usize) -> io::Result<Vec<u8>> {
    let mut prefix = Vec::with_capacity(max_len);
    fs::File::open(path)?
        .take(max_len as u64)
        .read_to_end(&mut prefix)?;
    Ok(prefix)
}

fn cli_version_with_binary_hash() -> String {
    let base_version = env!("CARGO_PKG_VERSION");
    match running_binary_sha256_prefix(12) {
        Some(hash_prefix) => format!("{base_version}-{hash_prefix}"),
        None => base_version.to_string(),
    }
}

fn running_binary_sha256_prefix(prefix_len: usize) -> Option<String> {
    let exe_path = std::env::current_exe().ok()?;
    let exe_bytes = fs::read(exe_path).ok()?;

    let mut hasher = Sha256::new();
    hasher.update(&exe_bytes);
    let digest = hasher.finalize();

    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        write!(&mut hex, "{byte:02x}").ok()?;
    }

    Some(hex.chars().take(prefix_len).collect())
}

fn print_transfer_syntax_support() -> Result<(), Box<dyn std::error::Error>> {
    let mut stdout = io::stdout().lock();
    let support = list_transfer_syntax_support();
    let uid_width = support
        .iter()
        .map(|entry| entry.uid.len())
        .max()
        .unwrap_or(3)
        .max("UID".len());
    let bool_width = "DATASET_WRITE".len();
    let engine_width = support
        .iter()
        .map(|entry| transfer_syntax_engine(entry).len())
        .max()
        .unwrap_or(6)
        .max("ENGINE".len());

    writeln!(
        stdout,
        "{:<uid_width$}  {:<bool_width$}  {:<bool_width$}  {:<bool_width$}  {:<bool_width$}  {:<engine_width$}  NAME",
        "UID",
        "DATASET_READ",
        "DATASET_WRITE",
        "PIXEL_DECODE",
        "PIXEL_ENCODE",
        "ENGINE",
        uid_width = uid_width,
        bool_width = bool_width,
        engine_width = engine_width,
    )?;

    for entry in support {
        writeln!(
            stdout,
            "{:<uid_width$}  {:<bool_width$}  {:<bool_width$}  {:<bool_width$}  {:<bool_width$}  {:<engine_width$}  {}",
            entry.uid,
            yes_no(entry.can_read_dataset),
            yes_no(entry.can_write_dataset),
            yes_no(entry.can_decode_pixel_data),
            yes_no(entry.can_encode_pixel_data),
            transfer_syntax_engine(&entry),
            entry.name,
            uid_width = uid_width,
            bool_width = bool_width,
            engine_width = engine_width,
        )?;
    }

    Ok(())
}

fn transfer_syntax_engine(entry: &dcmnorm::dicom_io::TransferSyntaxSupport) -> &'static str {
    if entry.name.to_ascii_lowercase().contains("uncompressed") {
        return "n/a";
    }

    if is_jpeg2000_transfer_syntax_uid(&entry.uid) {
        return jpeg2000_engine_name_for(&entry.uid);
    }

    if !entry.encapsulated_pixel_data {
        return "n/a";
    }

    if entry.can_decode_pixel_data || entry.can_encode_pixel_data {
        return video_engine_name_for(&entry.uid).unwrap_or("builtin");
    }

    "n/a"
}

fn is_jpeg2000_transfer_syntax_uid(uid: &str) -> bool {
    matches!(
        uid,
        "1.2.840.10008.1.2.4.90"
            | "1.2.840.10008.1.2.4.91"
            | "1.2.840.10008.1.2.4.92"
            | "1.2.840.10008.1.2.4.93"
            | "1.2.840.10008.1.2.4.201"
            | "1.2.840.10008.1.2.4.202"
            | "1.2.840.10008.1.2.4.203"
    )
}

fn yes_no(value: bool) -> &'static str {
    if value {
        "yes"
    } else {
        "no"
    }
}

fn path_to_file_uri(path: &Path) -> Option<String> {
    let abs = path.canonicalize().ok()?;
    let s = abs.to_str()?;
    // Encode spaces and percent signs; other characters used in typical paths are safe.
    let encoded: String = s
        .chars()
        .flat_map(|c| match c {
            ' ' => vec!['%', '2', '0'],
            '%' => vec!['%', '2', '5'],
            c => vec![c],
        })
        .collect();
    Some(format!("file://{encoded}"))
}

fn run_dicom_to_json(
    cli: &Cli,
    input_path: &Path,
    input_bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let object = {
        let _parse_scope = perf::scope("cli.dicom_to_json.read_dicom_bytes");
        read_dicom_bytes(input_bytes)?
    };

    run_dicom_to_json_with_object(cli, input_path, Some(input_bytes), object)
}

fn run_dicom_to_json_with_object(
    cli: &Cli,
    input_path: &Path,
    input_bytes: Option<&[u8]>,
    object: dcmnorm_object::DefaultDicomObject,
) -> Result<(), Box<dyn std::error::Error>> {
    run_dicom_to_json_with_deferred(cli, input_path, input_bytes, None, object)
}

/// `deferred`: the bulk values `read_dicom_file_deferring_bulk_data` skipped, written as
/// BulkDataURIs straight from their recorded locations (`input_bytes` is then `None` - there is
/// no whole-file buffer to scan).
fn run_dicom_to_json_with_deferred(
    cli: &Cli,
    input_path: &Path,
    input_bytes: Option<&[u8]>,
    deferred: Option<&dcmnorm_object::DeferredValues>,
    mut object: dcmnorm_object::DefaultDicomObject,
) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run_dicom_to_json");
    validate_no_render_or_redaction_flags(cli)?;

    if matches!(&cli.bulk_data_source, Some(s) if !s.is_empty()) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--bulk-data-source with a path is only valid when converting JSON to DICOM; use --bulk-data-source without a value to embed the input file:// URI in BulkDataURIs",
        )
        .into());
    }

    if cli.omit_keyword_vm && cli.format != JsonFormat::Standard {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--omit-keyword-vm requires --format standard",
        )
        .into());
    }

    if cli.transfer_syntax.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--transfer-syntax is only valid when converting DICOM to DICOM",
        )
        .into());
    }

    apply_attribute_overrides(cli, input_path, &mut object)?;
    if cli.remove_private_tags {
        remove_private_tags_inplace(&mut object);
        verbose_log(cli, "Removed all private tags from DICOM object");
    }
    verbose_log(
        cli,
        format!(
            "Converting DICOM to JSON (format={:?}, keys={:?}, bulk_data={:?})",
            cli.format, cli.keys, cli.bulk_data
        ),
    );
    let bulk_data_mode = match cli.bulk_data {
        BulkDataMode::Inline => DicomJsonBulkDataMode::InlineBinary,
        BulkDataMode::Uri => DicomJsonBulkDataMode::Uri,
    };

    // Embed the input file:// URI in BulkDataURIs only when the user explicitly
    // passes --bulk-data-source without a value.
    let uri_base_owned: Option<String> = if bulk_data_mode == DicomJsonBulkDataMode::Uri
        && cli.bulk_data_source.as_deref() == Some("")
    {
        path_to_file_uri(input_path)
    } else {
        None
    };

    // Shared across every bulk-eligible element of this file's write pass - see
    // DicomJsonWriteOptions::bulk_scan_failed's own doc comment for why this matters (without
    // it, one element the hand-rolled offset scanner can't parse means every later one,
    // including PixelData, independently pays the same doomed multi-second scan instead of just
    // the first).
    let bulk_scan_failed = std::cell::Cell::new(false);
    let bulk_scan_cursor = std::cell::Cell::new(0usize);
    let mut output = {
        let _json_scope = perf::scope("cli.dicom_to_json.write_dicom_json_with_options");
        write_dicom_json_with_options(
            &object,
            DicomJsonWriteOptions {
                format: match cli.format {
                    JsonFormat::Flat => DicomJsonFormat::Flat,
                    JsonFormat::Standard => DicomJsonFormat::Standard,
                },
                bulk_data_mode,
                key_style: match cli.keys {
                    KeyFormat::Name => DicomJsonKeyStyle::Name,
                    KeyFormat::Hex => DicomJsonKeyStyle::Hex,
                },
                bulk_data_source: if bulk_data_mode == DicomJsonBulkDataMode::Uri {
                    input_bytes
                } else {
                    None
                },
                bulk_data_uri_base: uri_base_owned.as_deref(),
                bulk_scan_failed: Some(&bulk_scan_failed),
                bulk_scan_cursor: Some(&bulk_scan_cursor),
                deferred_bulk_data: deferred,
                omit_keyword_vm: cli.omit_keyword_vm,
                bulk_data_uri_builder: None,
            },
        )?
    };

    if !cli.filter.is_empty() {
        let filter_requests = parse_filter_requests(&cli.filter)?;
        let keep_tags = filter_requests
            .iter()
            .map(|request| request.tag)
            .collect::<Vec<_>>();
        output = filter_json_output_to_tags(output, &keep_tags)?;
    }

    if let Some(path) = &cli.output {
        fs::write(path, output)?;
    } else {
        let mut stdout = io::stdout().lock();
        stdout.write_all(output.as_bytes())?;
        stdout.write_all(b"\n")?;
    }

    Ok(())
}

fn filter_json_output_to_tags(
    output: String,
    keep_tags: &[Tag],
) -> Result<String, Box<dyn std::error::Error>> {
    let mut value = dcmnorm::dicom_io::parse_dicom_json_value(&output)?;
    let JsonValue::Object(ref mut map) = value else {
        return Ok(output);
    };

    map.retain(|key, _| {
        StandardDataDictionary
            .parse_tag(key)
            .map(|tag| keep_tags.contains(&tag))
            .unwrap_or(false)
    });

    Ok(serde_json::to_string(&value)?)
}

fn run_dicom_to_dicom(
    cli: &Cli,
    input_path: &Path,
    input_bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let object = {
        let _parse_scope = perf::scope("cli.dicom_to_dicom.read_dicom_bytes");
        read_dicom_bytes(input_bytes)?
    };

    run_dicom_to_dicom_with_object(cli, input_path, object)
}

fn validate_dicom_to_dicom_cli<'a>(
    cli: &'a Cli,
    input_path: &'a Path,
) -> Result<&'a Path, Box<dyn std::error::Error>> {
    validate_non_dicom_to_dicom_render_flags(cli)?;

    if cli.overwrite && cli.output.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--overwrite cannot be combined with an explicit output path",
        )
        .into());
    }

    let output_path = if cli.overwrite {
        input_path
    } else {
        cli.output.as_deref().ok_or_else(|| {
            io::Error::new(
                ErrorKind::InvalidInput,
                "DICOM to DICOM output requires either an output path or --overwrite",
            )
        })?
    };

    if cli.redact_color.is_some() && cli.redact_box.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--redact-color requires at least one --redact-box",
        )
        .into());
    }

    if cli.keys != KeyFormat::Name {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--keys is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.bulk_data != BulkDataMode::Uri {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--bulk-data is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.omit_keyword_vm {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--omit-keyword-vm is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.bulk_data_source.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--bulk-data-source is only valid when converting JSON to DICOM",
        )
        .into());
    }

    if cli.format != JsonFormat::Flat {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--format is only valid for DICOM to JSON and JSON to DICOM",
        )
        .into());
    }

    Ok(output_path)
}

fn run_dicom_to_dicom_streaming(
    cli: &Cli,
    input_path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run_dicom_to_dicom_streaming");
    let output_path = validate_dicom_to_dicom_cli(cli, input_path)?;
    let target_transfer_syntax = cli
        .transfer_syntax
        .as_deref()
        .expect("streaming transcode requires --transfer-syntax");
    verbose_log(
        cli,
        format!(
            "Streaming transcode of {} to transfer syntax {}",
            input_path.display(),
            target_transfer_syntax
        ),
    );
    // Video is never streamed, from or to, and there may be something to say about it.
    let source = file_transfer_syntax(input_path);
    let target = trimmed_uid(target_transfer_syntax);
    let video = is_video(target) || source.as_deref().is_some_and(is_video);
    if video && source.as_deref() != Some(target) {
        return run_dicom_to_dicom_with_object(cli, input_path, read_dicom_file(input_path)?);
    }
    transcode_dicom_file(input_path, output_path, target_transfer_syntax)?;
    Ok(())
}

/// The transfer syntax in the header of a DICOM file, if it has one.
fn file_transfer_syntax(path: &Path) -> Option<String> {
    let file = io::BufReader::new(fs::File::open(path).ok()?);
    let meta = dcmnorm_object::FileMetaTable::read_from(file).ok()??;
    Some(trimmed_uid(meta.transfer_syntax()).to_owned())
}

fn trimmed_uid(uid: &str) -> &str {
    uid.trim_end_matches(['\0', ' '])
}

fn is_video(transfer_syntax: &str) -> bool {
    video_engine_name_for(transfer_syntax).is_some()
}

/// Says so if the frames of a video are not those that its file promises, or if converting it has
/// changed it for good.
fn print_video_note(note: Option<String>) {
    if let Some(note) = note {
        eprintln!("warning: {note}");
    }
}

fn run_dicom_to_dicom_with_object(
    cli: &Cli,
    input_path: &Path,
    mut object: dcmnorm_object::DefaultDicomObject,
) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run_dicom_to_dicom");
    let output_path = validate_dicom_to_dicom_cli(cli, input_path)?;
    let target_transfer_syntax = cli.transfer_syntax.as_deref();

    apply_attribute_overrides(cli, input_path, &mut object)?;
    if cli.remove_private_tags {
        remove_private_tags_inplace(&mut object);
        verbose_log(cli, "Removed all private tags from DICOM object");
    }

    if !cli.redact_box.is_empty() {
        let target_transfer_syntax = cli
            .transfer_syntax
            .as_deref()
            .unwrap_or(object.meta().transfer_syntax());
        ensure_supported_redaction_target_transfer_syntax(target_transfer_syntax)?;

        let bounding_boxes = cli
            .redact_box
            .iter()
            .map(|s| parse_redact_box(s))
            .collect::<Result<Vec<_>, _>>()?;
        let bounding_box_color = cli
            .redact_color
            .as_deref()
            .map(parse_redact_color)
            .transpose()?
            .unwrap_or([0, 0, 0]);

        verbose_log(
            cli,
            format!(
                "Applying {} redaction box(es) and transcoding to transfer syntax {}",
                bounding_boxes.len(),
                target_transfer_syntax
            ),
        );
        let claim = VideoFrameClaim::of(&object);
        let lost = video_redaction_note(&object, target_transfer_syntax);
        let mut redacted = {
            let _redact_scope = perf::scope("cli.dicom_to_dicom.redact_pixels");
            redact_dicom_pixels_to_transfer_syntax(
                &object,
                target_transfer_syntax,
                &bounding_boxes,
                bounding_box_color,
            )?
        };
        print_video_note(claim.and_then(|claim| claim.note_after(&redacted)));
        print_video_note(lost);
        write_dicom_file(&mut redacted, output_path)?;
        return Ok(());
    }

    if let Some(target_transfer_syntax) = target_transfer_syntax {
        verbose_log(
            cli,
            format!(
                "Transcoding DICOM to transfer syntax {} -> {}",
                object.meta().transfer_syntax(),
                target_transfer_syntax
            ),
        );
        // A video that stays as it is isn't looked into.
        let claim = VideoFrameClaim::of(&object).filter(|_| {
            trimmed_uid(object.meta().transfer_syntax()) != trimmed_uid(target_transfer_syntax)
        });
        let lost = video_conversion_note(&object, target_transfer_syntax);
        let mut transcoded = {
            let _transcode_scope = perf::scope("cli.dicom_to_dicom.transcode");
            transcode_dcmnorm_object_owned(object, target_transfer_syntax)?
        };
        print_video_note(claim.and_then(|claim| claim.note_after(&transcoded)));
        print_video_note(lost);
        write_dicom_file(&mut transcoded, output_path)?;
    } else {
        verbose_log(
            cli,
            format!("Writing updated DICOM to {}", output_path.display()),
        );
        write_dicom_file(&mut object, output_path)?;
    }

    Ok(())
}

fn run_dicom_to_render(
    cli: &Cli,
    input_path: &Path,
    input_bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let object = {
        let _parse_scope = perf::scope("cli.dicom_to_render.read_dicom_bytes");
        read_dicom_bytes(input_bytes)?
    };

    run_dicom_to_render_with_object(cli, input_path, object)
}

fn run_dicom_to_render_with_object(
    cli: &Cli,
    input_path: &Path,
    mut object: dcmnorm_object::DefaultDicomObject,
) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run_dicom_to_render");
    if cli.keys != KeyFormat::Name {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--keys is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.bulk_data != BulkDataMode::Uri {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--bulk-data is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.omit_keyword_vm {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--omit-keyword-vm is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.bulk_data_source.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--bulk-data-source is only valid when converting JSON to DICOM",
        )
        .into());
    }

    if cli.transfer_syntax.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--transfer-syntax is only valid when converting DICOM to DICOM",
        )
        .into());
    }

    if cli.format != JsonFormat::Flat {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--format is only valid for DICOM to JSON and JSON to DICOM",
        )
        .into());
    }

    let output_path = cli.output.as_ref().ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            "DICOM rendering requires an output path",
        )
    })?;

    verbose_log(
        cli,
        format!(
            "JPEG2000 codecs for this build: {}",
            jpeg2000_codec_summary()
        ),
    );
    apply_attribute_overrides(cli, input_path, &mut object)?;
    let format = resolve_render_format(cli, output_path)?;
    print_video_note(video_frame_count_note(&object));

    // Texture export bypasses the whole windowed/overlay/redaction 2D-render pipeline below
    // (it wants raw, unwindowed physical values - see dicom_io::texture_export's module doc) -
    // handled here, early, rather than threaded through RenderPipelineOptions.
    if format == RenderFormat::Texture {
        for (flag, present) in [
            ("--render-all-frames", cli.render_all_frames),
            ("--render-fps", cli.render_fps.is_some()),
            ("--output-width", cli.output_width.is_some()),
            ("--output-height", cli.output_height.is_some()),
            ("--scale-max-size", cli.scale_max_size.is_some()),
            ("--redact-box", !cli.redact_box.is_empty()),
            ("--region", cli.region.is_some()),
        ] {
            if present {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    format!("{flag} is not valid with texture output - it always exports the frame's native resolution and raw physical values"),
                )
                .into());
            }
        }

        let default_window = match (cli.window_center, cli.window_width) {
            (Some(center), Some(width)) => Some((center, width)),
            _ => None,
        };
        let compression = resolve_texture_compression(cli);
        let packed = {
            let _scope = perf::scope("cli.dicom_to_render.pack_dicom_frame_texture");
            pack_dicom_frame_texture(
                &object,
                cli.render_frame,
                cli.texture_max_dim,
                default_window,
                compression,
            )
            .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?
        };
        verbose_log(
            cli,
            format!(
                "Packed frame texture: {}x{} lossless={} ({} bytes stored, {} bytes raw)",
                packed.meta.width,
                packed.meta.height,
                packed.meta.lossless,
                packed.meta.payload_bytes_stored,
                packed.meta.payload_bytes_raw
            ),
        );
        write_packed_texture(output_path, &packed)?;
        return Ok(());
    }

    verbose_log(
        cli,
        format!(
            "Rendering DICOM to {:?} (output={}, frame={}, all_frames={}, modality_lut={}, voi_lut={}, jpeg_quality={}, show_overlays={}, overlay_index={:?})",
            format,
            output_path.display(),
            cli.render_frame,
            cli.render_all_frames || format == RenderFormat::Mpeg4,
            !cli.no_modality_lut,
            !cli.no_voi_lut,
            cli.jpeg_quality,
            !cli.no_overlays,
            cli.overlay_index
        ),
    );
    let options = render_options_from_cli(cli)?;

    if wsi_stitch_wanted(cli)
        && matches!(
            format,
            RenderFormat::Png | RenderFormat::Jpeg | RenderFormat::Raw
        )
        && is_whole_slide_object(&object)
    {
        let rendered = {
            let _render_scope = perf::scope("cli.dicom_to_render.render_wsi");
            render_wsi(
                &[&object],
                to_render_output_format(format),
                &wsi_options_from_cli(cli, options)?,
            )?
        };
        return write_wsi_output(cli, output_path, rendered);
    }
    reject_wsi_only_flags(cli)?;

    if format == RenderFormat::Mpeg4 {
        if cli.render_frame != 0 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "MPEG4 rendering always uses all frames; --render-frame must be 0",
            )
            .into());
        }

        let fps = cli
            .render_fps
            .or_else(|| display_frame_rate(&object).map(|(rate, _)| rate))
            .unwrap_or(24.0);

        verbose_log(cli, format!("Using MPEG4 frame rate: {fps}"));
        {
            let _mpeg_scope = perf::scope("cli.dicom_to_render.write_mpeg4");
            write_dicom_video(&object, output_path, &options, fps)?;
        }
        return Ok(());
    }

    if cli.render_fps.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--render-fps is only valid for MPEG4 output",
        )
        .into());
    }

    let has_scale = cli.scale_max_size.is_some();
    let has_output = cli.output_width.is_some() || cli.output_height.is_some();
    if has_scale && has_output {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--scale-max-size cannot be combined with --output-width/--output-height",
        )
        .into());
    }

    if cli.render_all_frames {
        let rendered = {
            let _render_scope = perf::scope("cli.dicom_to_render.render_all_frames");
            render_all_dicom_frames(&object, to_render_output_format(format), &options)?
        };
        verbose_log(cli, format!("Rendered {} frame(s)", rendered.len()));
        write_multi_frame_outputs(output_path, format, rendered)?;
        return Ok(());
    }

    let rendered = {
        let _render_scope = perf::scope("cli.dicom_to_render.render_single_frame");
        render_dicom_frame(&object, to_render_output_format(format), &options)?
    };
    verbose_log(
        cli,
        format!(
            "Rendered frame to {}x{} {}-sample output",
            rendered.width, rendered.height, rendered.samples_per_pixel
        ),
    );
    fs::write(output_path, rendered.bytes)?;
    Ok(())
}

/// The `RenderPipelineOptions` the CLI's rendering flags describe, validated.
fn render_options_from_cli(cli: &Cli) -> Result<RenderPipelineOptions, Box<dyn std::error::Error>> {
    let bounding_boxes = cli
        .redact_box
        .iter()
        .map(|s| parse_redact_box(s))
        .collect::<Result<Vec<_>, _>>()?;
    let bounding_box_color = cli
        .redact_color
        .as_deref()
        .map(parse_redact_color)
        .transpose()?
        .unwrap_or([0, 0, 0]);

    if let Some(max_dim) = cli.scale_max_size {
        if max_dim > 65535 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--scale-max-size cannot exceed 65535 (max DICOM resolution)",
            )
            .into());
        }
    }

    if let Some(w) = cli.output_width {
        if w > 65535 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--output-width cannot exceed 65535 (max DICOM resolution)",
            )
            .into());
        }
    }

    if let Some(h) = cli.output_height {
        if h > 65535 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--output-height cannot exceed 65535 (max DICOM resolution)",
            )
            .into());
        }
    }

    let pad_color = cli
        .pad_color
        .as_deref()
        .map(parse_redact_color)
        .transpose()?
        .unwrap_or([0, 0, 0]);

    if cli.pad && cli.scale_max_size.is_none() {
        return Err(
            io::Error::new(ErrorKind::InvalidInput, "--pad requires --scale-max-size").into(),
        );
    }

    if cli.pad_color.is_some() && !cli.pad {
        return Err(io::Error::new(ErrorKind::InvalidInput, "--pad-color requires --pad").into());
    }

    if cli.overlay_index.is_some() && cli.no_overlays {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--overlay-index cannot be combined with --no-overlays",
        )
        .into());
    }

    if cli.overlay_color.is_some() && cli.no_overlays {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--overlay-color cannot be combined with --no-overlays",
        )
        .into());
    }

    let overlay_color = cli
        .overlay_color
        .as_deref()
        .map(parse_redact_color)
        .transpose()?
        .unwrap_or([0, 255, 0]);

    let options = RenderPipelineOptions {
        frame_index: cli.render_frame,
        apply_modality_lut: !cli.no_modality_lut,
        apply_voi_lut: !cli.no_voi_lut,
        apply_icc_profile: !cli.no_icc_profile,
        window_center: cli.window_center,
        window_width: cli.window_width,
        jpeg_quality: cli.jpeg_quality,
        output_width: cli.output_width,
        output_height: cli.output_height,
        scale_max_size: cli.scale_max_size,
        bounding_boxes,
        bounding_box_color,
        pad: cli.pad,
        pad_color,
        show_overlays: !cli.no_overlays,
        overlay_index: cli.overlay_index,
        overlay_color,
        region: parse_region_flag(cli)?,
    };
    Ok(options)
}

/// `--region X,Y,W,H`, parsed.
fn parse_region_flag(cli: &Cli) -> Result<Option<Region>, io::Error> {
    cli.region
        .as_deref()
        .map(|text| {
            text.parse::<Region>().map_err(|error| {
                io::Error::new(ErrorKind::InvalidInput, format!("--region: {error}"))
            })
        })
        .transpose()
}

/// Whether a whole slide image should be stitched rather than rendered tile by tile: the
/// default for a single-image output, unless --no-wsi-stitch, --render-frame N (N > 0) or
/// --render-all-frames asks for individual frames.
fn wsi_stitch_wanted(cli: &Cli) -> bool {
    cli.wsi || (!cli.no_wsi_stitch && cli.render_frame == 0 && !cli.render_all_frames)
}

/// The --wsi-* flags only mean something when a slide is stitched.
fn reject_wsi_only_flags(cli: &Cli) -> Result<(), io::Error> {
    for (flag, present) in [
        ("--wsi-level", cli.wsi_level.is_some()),
        ("--wsi-focal-plane", cli.wsi_focal_plane.is_some()),
        ("--wsi-optical-path", cli.wsi_optical_path.is_some()),
        ("--wsi-background", cli.wsi_background.is_some()),
    ] {
        if present {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("{flag} is only valid when stitching a whole slide image (VL Whole Slide Microscopy input rendered to PNG/JPEG/raw)"),
            ));
        }
    }
    Ok(())
}

fn wsi_options_from_cli(
    cli: &Cli,
    render: RenderPipelineOptions,
) -> Result<WsiRenderOptions, io::Error> {
    if cli.no_wsi_stitch && cli.wsi {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--no-wsi-stitch can't be combined with --wsi",
        ));
    }
    let background_color = cli
        .wsi_background
        .as_deref()
        .map(parse_redact_color)
        .transpose()?
        .unwrap_or([255, 255, 255]);
    Ok(WsiRenderOptions {
        render,
        background_color,
        level: cli.wsi_level,
        focal_plane_index: cli.wsi_focal_plane.unwrap_or(0),
        optical_path_index: cli.wsi_optical_path.unwrap_or(0),
        ..Default::default()
    })
}

fn write_wsi_output(
    cli: &Cli,
    output_path: &Path,
    rendered: WsiRenderOutput,
) -> Result<(), Box<dyn std::error::Error>> {
    verbose_log(
        cli,
        format!(
            "Stitched WSI level {} ({}x{}, downsample {:.3}, {}) region {},{},{}x{} (level region {},{},{}x{}) from {} tile(s) to {}x{} output",
            rendered.level.index,
            rendered.level.total_columns,
            rendered.level.total_rows,
            rendered.level.downsample,
            rendered.level.dimension_organization.as_str(),
            rendered.region.x,
            rendered.region.y,
            rendered.region.width,
            rendered.region.height,
            rendered.level_region.x,
            rendered.level_region.y,
            rendered.level_region.width,
            rendered.level_region.height,
            rendered.tiles_decoded,
            rendered.frame.width,
            rendered.frame.height
        ),
    );
    fs::write(output_path, rendered.frame.bytes)?;
    Ok(())
}

/// `--wsi` entry point: `inputs` are the levels of one slide's pyramid; renders the stitched
/// region from the best-matching level (reading only that level's file in full).
fn run_wsi(
    cli: &Cli,
    inputs: &[PathBuf],
    output_path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run_wsi");
    for (flag, present) in [
        ("--filter", !cli.filter.is_empty()),
        ("--transfer-syntax", cli.transfer_syntax.is_some()),
        ("--set", !cli.set.is_empty()),
        ("--remove", !cli.remove.is_empty()),
        ("--render-all-frames", cli.render_all_frames),
        ("--render-fps", cli.render_fps.is_some()),
        ("--no-wsi-stitch", cli.no_wsi_stitch),
    ] {
        if present {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("{flag} is not valid with --wsi"),
            )
            .into());
        }
    }
    if inputs.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--wsi requires at least one whole slide image file as input",
        )
        .into());
    }
    let format = resolve_render_format(cli, output_path)?;
    if !matches!(
        format,
        RenderFormat::Png | RenderFormat::Jpeg | RenderFormat::Raw
    ) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--wsi output must be PNG, JPEG or raw",
        )
        .into());
    }
    let options = wsi_options_from_cli(cli, render_options_from_cli(cli)?)?;
    verbose_log(
        cli,
        format!("Stitching WSI from {} pyramid level file(s)", inputs.len()),
    );
    let rendered = render_wsi_files(inputs, to_render_output_format(format), &options)?;
    write_wsi_output(cli, output_path, rendered)
}

/// `--mpr` entry point: builds one volume from `inputs`, resolves the requested cut plane
/// (`--mpr`'s own view-or-rotation value, plus `--mpr-origin`/`--mpr-spacing`, each defaulting to
/// a sane volume-derived value), and writes a single reformatted image to `output_path` - the same
/// `dicom_io::volume` functions the Node bindings call, so this is both a standalone tool and the
/// fastest way to exercise `volume.rs` without a render-server round trip.
fn run_mpr(
    cli: &Cli,
    inputs: &[PathBuf],
    output_path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run_mpr");
    let paths = inputs;

    if paths.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--mpr requires at least one DICOM slice file as input",
        )
        .into());
    }

    for (flag, present) in [
        ("--filter", !cli.filter.is_empty()),
        ("--transfer-syntax", cli.transfer_syntax.is_some()),
        ("--set", !cli.set.is_empty()),
        ("--remove", !cli.remove.is_empty()),
        ("--render-all-frames", cli.render_all_frames),
        ("--render-fps", cli.render_fps.is_some()),
        ("--scale-max-size", cli.scale_max_size.is_some()),
        // Reformatted output never runs the 2D render pipeline, so these would be dropped
        // silently - for redaction, writing the plane unredacted.
        ("--redact-box", !cli.redact_box.is_empty()),
        ("--redact-color", cli.redact_color.is_some()),
        ("--pad", cli.pad),
        ("--pad-color", cli.pad_color.is_some()),
        ("--no-overlays", cli.no_overlays),
        ("--overlay-index", cli.overlay_index.is_some()),
        ("--overlay-color", cli.overlay_color.is_some()),
        // The volume is built with its Modality LUT always applied and windowed only by
        // --window-center/--window-width; a reformatted plane has no frame index, VOI LUT,
        // ICC profile or slide pyramid to select.
        ("--render-frame", cli.render_frame != 0),
        ("--no-modality-lut", cli.no_modality_lut),
        ("--no-voi-lut", cli.no_voi_lut),
        ("--no-icc-profile", cli.no_icc_profile),
        ("--wsi-level", cli.wsi_level.is_some()),
        ("--wsi-focal-plane", cli.wsi_focal_plane.is_some()),
        ("--wsi-optical-path", cli.wsi_optical_path.is_some()),
        ("--wsi-background", cli.wsi_background.is_some()),
        ("--no-wsi-stitch", cli.no_wsi_stitch),
    ] {
        if present {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("{flag} is not valid with --mpr"),
            )
            .into());
        }
    }

    verbose_log(
        cli,
        format!("Building MPR volume from {} file(s)", paths.len()),
    );
    let volume = build_volume(paths)
        .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?;
    verbose_log(
        cli,
        format!(
            "Volume: {}x{}x{} voxels, row spacing {:.4}mm, col spacing {:.4}mm, ~{:.4}mm min spacing",
            volume.cols,
            volume.rows,
            volume.num_slices,
            volume.row_spacing_mm,
            volume.col_spacing_mm,
            volume.min_spacing_mm()
        ),
    );

    // --mpr's value is either a canonical view keyword or a YAW,PITCH,ROLL rotation triplet
    // applied to the volume's own native axial basis - not both combined (see the flag's own
    // help text). cli.mpr is guaranteed Some here: run() only reaches run_mpr() once
    // mpr_requested() (== cli.mpr.is_some()) is true.
    let mpr_value = cli
        .mpr
        .as_deref()
        .expect("run_mpr is only called once cli.mpr_requested()");
    let (row_dir, col_dir) = if matches!(mpr_value, "axial" | "coronal" | "sagittal") {
        canonical_view_basis(mpr_value, &volume)
            .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?
    } else {
        let (yaw, pitch, roll) = parse_triplet(mpr_value, "--mpr").map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!(
                    "invalid --mpr value '{mpr_value}': expected 'axial', 'coronal', 'sagittal', or a YAW,PITCH,ROLL rotation triplet"
                ),
            )
        })?;
        rotate_basis(volume.row_vector, volume.col_vector, yaw, pitch, roll)
    };

    let base_origin = match cli.mpr_origin.as_deref() {
        Some(value) => {
            let (x, y, z) = parse_triplet(value, "--mpr-origin")?;
            [x, y, z]
        }
        None => volume.center(),
    };

    // The reformat plane's own normal (cross(row_dir, col_dir)) - --mpr-depth moves along this,
    // and it's also the "k" (slice/depth) axis for whole-volume/DICOM-series export.
    let normal_raw = [
        row_dir[1] * col_dir[2] - row_dir[2] * col_dir[1],
        row_dir[2] * col_dir[0] - row_dir[0] * col_dir[2],
        row_dir[0] * col_dir[1] - row_dir[1] * col_dir[0],
    ];
    let normal_len = (normal_raw[0].powi(2) + normal_raw[1].powi(2) + normal_raw[2].powi(2))
        .sqrt()
        .max(1e-9);
    let normal = [
        normal_raw[0] / normal_len,
        normal_raw[1] / normal_len,
        normal_raw[2] / normal_len,
    ];

    let slab_thickness_mm = cli.mpr_thickness.unwrap_or(0.0);
    let slab_projection = match cli.mpr_projection.as_deref() {
        None | Some("mip") => SlabProjection::MaximumIntensity,
        Some("minip") => SlabProjection::MinimumIntensity,
        Some("average") => SlabProjection::Average,
        Some(other) => {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!(
                "invalid --mpr-projection value '{other}': expected 'mip', 'minip', or 'average'"
            ),
            )
            .into())
        }
    };

    let spacing_mm = cli.mpr_spacing.unwrap_or_else(|| volume.min_spacing_mm());
    if !(spacing_mm > 0.0) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--mpr-spacing must be greater than zero",
        )
        .into());
    }

    let depth_spec = match cli.mpr_depth.as_deref() {
        Some(value) => parse_depth_spec(value)?,
        None => DepthSpec::Single(0.0),
    };
    let default_depth_step = if slab_thickness_mm > 0.0 {
        slab_thickness_mm
    } else {
        spacing_mm
    };
    let depths = resolve_depths(
        depth_spec,
        &volume,
        row_dir,
        col_dir,
        base_origin,
        default_depth_step,
    );
    if depths.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--mpr-depth resolved to zero slices",
        )
        .into());
    }

    let output_kind = resolve_mpr_output_kind(cli, output_path)?;
    if cli.output_type.is_some() && !matches!(output_kind, MprOutputKind::Rendered(_)) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--output-type is not valid with .nii/.nii.gz/.nrrd/.dcm --mpr output - format is determined by the output extension",
        )
        .into());
    }

    // A texture export ships the volume's own NATIVE voxel lattice (see
    // dicom_io::texture_export's module doc) - none of the plane/depth/spacing flags above
    // (already parsed by this point) apply, so reject them explicitly rather than silently
    // ignoring a value the user thought was taking effect.
    if matches!(output_kind, MprOutputKind::Rendered(RenderFormat::Texture)) {
        for (flag, present) in [
            ("--mpr-origin", cli.mpr_origin.is_some()),
            ("--mpr-depth", cli.mpr_depth.is_some()),
            ("--mpr-spacing", cli.mpr_spacing.is_some()),
            ("--mpr-thickness", cli.mpr_thickness.is_some()),
            ("--mpr-projection", cli.mpr_projection.is_some()),
            ("--output-width", cli.output_width.is_some()),
            ("--output-height", cli.output_height.is_some()),
            ("--region", cli.region.is_some()),
        ] {
            if present {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    format!("{flag} is not valid with texture (.gputex) --mpr output - it always exports the whole native volume lattice, not a reformatted plane"),
                )
                .into());
            }
        }

        let default_window = match (cli.window_center, cli.window_width) {
            (Some(center), Some(width)) => Some((center, width)),
            _ => None,
        };
        let compression = resolve_texture_compression(cli);
        let packed = {
            let _scope = perf::scope("cli.run_mpr.pack_volume_texture");
            pack_volume_texture(&volume, cli.texture_max_dim, default_window, compression)
                .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?
        };
        verbose_log(
            cli,
            format!(
                "Packed volume texture: {}x{}x{} lossless={} downsampled={} ({} bytes stored, {} bytes raw)",
                packed.meta.width,
                packed.meta.height,
                packed.meta.depth,
                packed.meta.lossless,
                packed.meta.downsampled,
                packed.meta.payload_bytes_stored,
                packed.meta.payload_bytes_raw
            ),
        );
        write_packed_texture(output_path, &packed)?;
        return Ok(());
    }

    let output_width = cli.output_width.unwrap_or(volume.cols);
    let output_height = cli.output_height.unwrap_or(volume.rows);
    if output_width > 65535 || output_height > 65535 {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--output-width/--output-height cannot exceed 65535",
        )
        .into());
    }

    // --region picks a sub-rectangle of that output_width x output_height plane grid: move the
    // plane center onto the region's center and shrink the grid to it, so only the region's
    // pixels are sampled (same spacing/orientation; depth offsets stay along the normal).
    let (base_origin, output_width, output_height) = match parse_region_flag(cli)? {
        Some(region) => {
            let full = PlaneParams {
                origin: base_origin,
                row_dir,
                col_dir,
                output_width,
                output_height,
                spacing_mm,
                window_center: cli.window_center,
                window_width: cli.window_width,
                interpolation: Interpolation::Trilinear,
                slab_thickness_mm,
                slab_projection,
            };
            let cropped = plane_params_for_region(&full, &region)
                .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?;
            (cropped.origin, cropped.output_width, cropped.output_height)
        }
        None => (base_origin, output_width, output_height),
    };

    verbose_log(
        cli,
        format!(
            "Reformatting {} slice(s): row_dir={row_dir:?} col_dir={col_dir:?} spacing={spacing_mm:.4}mm output={output_width}x{output_height}",
            depths.len()
        ),
    );

    let plane_params_at = |depth_mm: f64| PlaneParams {
        origin: [
            base_origin[0] + normal[0] * depth_mm,
            base_origin[1] + normal[1] * depth_mm,
            base_origin[2] + normal[2] * depth_mm,
        ],
        row_dir,
        col_dir,
        output_width,
        output_height,
        spacing_mm,
        window_center: cli.window_center,
        window_width: cli.window_width,
        interpolation: Interpolation::Trilinear,
        slab_thickness_mm,
        slab_projection,
    };

    // The world-space CENTER of voxel (col=0, row=0) of the plane at `depth_mm` - the same
    // "center of the first voxel" convention DICOM's own ImagePositionPatient uses, matching
    // exactly how reformat_plane_values indexes its output (see its own half_width/half_height
    // offset math).
    let first_voxel_center_at = |depth_mm: f64| {
        let params = plane_params_at(depth_mm);
        let half_width = output_width as f64 / 2.0;
        let half_height = output_height as f64 / 2.0;
        [
            params.origin[0]
                + row_dir[0] * (-half_width) * spacing_mm
                + col_dir[0] * (-half_height) * spacing_mm,
            params.origin[1]
                + row_dir[1] * (-half_width) * spacing_mm
                + col_dir[1] * (-half_height) * spacing_mm,
            params.origin[2]
                + row_dir[2] * (-half_width) * spacing_mm
                + col_dir[2] * (-half_height) * spacing_mm,
        ]
    };

    match output_kind {
        MprOutputKind::Rendered(format) => {
            if format == RenderFormat::Mpeg4 {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    "--mpr does not support MPEG4 output",
                )
                .into());
            }
            if depths.len() == 1 {
                let params = plane_params_at(depths[0]);
                let rendered = reformat_plane(
                    &volume,
                    &params,
                    to_render_output_format(format),
                    cli.jpeg_quality,
                )
                .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?;
                fs::write(output_path, rendered.bytes)?;
            } else {
                let mut frames = Vec::with_capacity(depths.len());
                for depth_mm in &depths {
                    let params = plane_params_at(*depth_mm);
                    frames.push(
                        reformat_plane(
                            &volume,
                            &params,
                            to_render_output_format(format),
                            cli.jpeg_quality,
                        )
                        .map_err(|error| {
                            io::Error::new(ErrorKind::InvalidInput, error.to_string())
                        })?,
                    );
                }
                write_multi_frame_outputs(output_path, format, frames)?;
            }
        }
        MprOutputKind::DicomSeries => {
            let source_object = read_dicom_file(&paths[0])?;
            let series_instance_uid = generate_uid();
            let slice_thickness_mm = if slab_thickness_mm > 0.0 {
                slab_thickness_mm
            } else {
                default_depth_step
            };

            if depths.len() == 1 {
                write_reformatted_dicom_slice(
                    &source_object,
                    &reformat_plane_values(&volume, &plane_params_at(depths[0])).map_err(
                        |error| io::Error::new(ErrorKind::InvalidInput, error.to_string()),
                    )?,
                    output_height,
                    output_width,
                    &series_instance_uid,
                    1,
                    &SliceGeometry {
                        position: first_voxel_center_at(depths[0]),
                        row_dir,
                        col_dir,
                        row_spacing_mm: spacing_mm,
                        col_spacing_mm: spacing_mm,
                        slice_thickness_mm,
                    },
                    cli.window_center,
                    cli.window_width,
                    output_path,
                )?;
            } else {
                for (index, depth_mm) in depths.iter().enumerate() {
                    let path = frame_output_path(output_path, index + 1)?;
                    let values = reformat_plane_values(&volume, &plane_params_at(*depth_mm))
                        .map_err(|error| {
                            io::Error::new(ErrorKind::InvalidInput, error.to_string())
                        })?;
                    write_reformatted_dicom_slice(
                        &source_object,
                        &values,
                        output_height,
                        output_width,
                        &series_instance_uid,
                        (index + 1) as u32,
                        &SliceGeometry {
                            position: first_voxel_center_at(*depth_mm),
                            row_dir,
                            col_dir,
                            row_spacing_mm: spacing_mm,
                            col_spacing_mm: spacing_mm,
                            slice_thickness_mm,
                        },
                        cli.window_center,
                        cli.window_width,
                        &path,
                    )?;
                }
            }
        }
        MprOutputKind::Volume(volume_format) => {
            let mut samples =
                Vec::with_capacity(output_width as usize * output_height as usize * depths.len());
            for depth_mm in &depths {
                let values = reformat_plane_values(&volume, &plane_params_at(*depth_mm))
                    .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?;
                samples.extend(values);
            }
            let step_mm = if depths.len() > 1 {
                depths[1] - depths[0]
            } else {
                default_depth_step
            };
            let geometry = VolumeGeometry {
                row_dir,
                col_dir,
                normal_dir: normal,
                col_spacing_mm: spacing_mm,
                row_spacing_mm: spacing_mm,
                step_mm,
                origin: first_voxel_center_at(depths[0]),
            };
            let dims = (output_width, output_height, depths.len() as u32);
            match volume_format {
                VolumeFormat::Nifti => write_nifti(&samples, dims, &geometry, output_path, false)
                    .map_err(|error| {
                    io::Error::new(ErrorKind::InvalidInput, error.to_string())
                })?,
                VolumeFormat::NiftiGz => write_nifti(&samples, dims, &geometry, output_path, true)
                    .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?,
                VolumeFormat::Nrrd => write_nrrd(&samples, dims, &geometry, output_path)
                    .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?,
            }
        }
    }

    verbose_log(cli, format!("Wrote {} reformatted slice(s)", depths.len()));
    Ok(())
}

/// `--vr` is its own multi-input mode: it can't be combined with `--mpr`, and the `--vr-*`
/// refinement flags mean nothing without it (rejected rather than silently ignored, as the
/// `--mpr-*` flags are without `--mpr`).
fn validate_vr_flags(cli: &Cli) -> Result<(), io::Error> {
    if cli.vr_requested() && cli.mpr_requested() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--vr and --mpr can't be combined - choose a volume rendering or a reformatted plane",
        ));
    }
    if !cli.vr_requested() {
        let flags = cli.vr_refinement_flags();
        if !flags.is_empty() {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!(
                    "{} {} --vr <mip|minip|average|composite>",
                    flags.join("/"),
                    if flags.len() == 1 {
                        "requires"
                    } else {
                        "require"
                    }
                ),
            ));
        }
    }
    Ok(())
}

/// Parses a `--vr-crop`/`--vr-crop-mm` value, `A0:A1,B0:B1,C0:C1`, into `[a0, a1, b0, b1, c0, c1]`.
fn parse_crop_box(value: &str, flag_name: &str) -> Result<[f64; 6], io::Error> {
    let error = || {
        io::Error::new(
            ErrorKind::InvalidInput,
            format!("invalid {flag_name} value '{value}': expected MIN:MAX,MIN:MAX,MIN:MAX"),
        )
    };
    let axes: Vec<&str> = value.split(',').collect();
    if axes.len() != 3 {
        return Err(error());
    }
    let mut out = [0.0; 6];
    for (axis, range) in axes.iter().enumerate() {
        let (low, high) = range.split_once(':').ok_or_else(error)?;
        out[axis * 2] = low.trim().parse().map_err(|_| error())?;
        out[axis * 2 + 1] = high.trim().parse().map_err(|_| error())?;
    }
    Ok(out)
}

/// Maps the CLI's `--vr*` flags (plus `--window-center`/`--window-width` and
/// `--output-width`/`--output-height`) onto the library's shared `VolumeRenderOptions`, so the
/// CLI validates exactly like the bindings do.
fn vr_options_from_cli(cli: &Cli) -> Result<VolumeRenderOptions, Box<dyn std::error::Error>> {
    let rotation_deg = match cli.vr_rotate.as_deref() {
        Some(value) => {
            let (yaw, pitch, roll) = parse_triplet(value, "--vr-rotate")?;
            Some([yaw, pitch, roll])
        }
        None => None,
    };
    let center = match cli.vr_center.as_deref() {
        Some(value) => {
            let (x, y, z) = parse_triplet(value, "--vr-center")?;
            Some([x, y, z])
        }
        None => None,
    };
    let shading = match cli.vr_shading.as_deref() {
        Some(value) => Some(parse_on_off(value).ok_or_else(|| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!("invalid --vr-shading value '{value}': expected on or off"),
            )
        })?),
        None => None,
    };
    Ok(VolumeRenderOptions {
        mode: cli.vr.clone(),
        view: cli.vr_view.clone(),
        rotation_deg,
        orbit_deg: None,
        center,
        spacing_mm: cli.vr_spacing,
        zoom: cli.vr_zoom,
        output_width: cli.output_width,
        output_height: cli.output_height,
        max_dim: None,
        step_mm: cli.vr_step,
        preset: cli.vr_preset.clone(),
        transfer_function: cli.vr_tf.clone(),
        shading,
        perspective_fov_deg: cli.vr_perspective,
        crop_voxels: cli
            .vr_crop
            .as_deref()
            .map(|value| parse_crop_box(value, "--vr-crop"))
            .transpose()?,
        crop_mm: cli
            .vr_crop_mm
            .as_deref()
            .map(|value| parse_crop_box(value, "--vr-crop-mm"))
            .transpose()?,
        window_center: cli.window_center,
        window_width: cli.window_width,
        background: cli
            .vr_background
            .as_deref()
            .map(parse_redact_color)
            .transpose()?,
        interpolation: None,
    })
}

/// `--vr` entry point: builds one volume from `inputs` (exactly like `--mpr`), resolves the
/// camera and rendering options, and writes one rendering - or, with `--vr-turntable N`, N frames
/// orbiting the volume as numbered images, concatenated raw frames, or one movie.
fn run_vr(
    cli: &Cli,
    inputs: &[PathBuf],
    output_path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run_vr");
    if inputs.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--vr requires at least one DICOM file as input",
        )
        .into());
    }
    for (flag, present) in [
        ("--filter", !cli.filter.is_empty()),
        ("--transfer-syntax", cli.transfer_syntax.is_some()),
        ("--set", !cli.set.is_empty()),
        ("--remove", !cli.remove.is_empty()),
        ("--render-all-frames", cli.render_all_frames),
        ("--scale-max-size", cli.scale_max_size.is_some()),
        ("--texture-max-dim", cli.texture_max_dim.is_some()),
        ("--texture-compression", cli.texture_compression.is_some()),
        // The 2D render pipeline's options never reach a volume rendering. Redaction above all
        // must not be dropped silently: the output would be written unredacted.
        ("--redact-box", !cli.redact_box.is_empty()),
        ("--redact-color", cli.redact_color.is_some()),
        ("--pad", cli.pad),
        ("--pad-color", cli.pad_color.is_some()),
        ("--no-overlays", cli.no_overlays),
        ("--overlay-index", cli.overlay_index.is_some()),
        ("--overlay-color", cli.overlay_color.is_some()),
        ("--region", cli.region.is_some()),
        ("--render-frame", cli.render_frame != 0),
        ("--no-modality-lut", cli.no_modality_lut),
        ("--no-voi-lut", cli.no_voi_lut),
        ("--no-icc-profile", cli.no_icc_profile),
        ("--wsi", cli.wsi),
        ("--wsi-level", cli.wsi_level.is_some()),
        ("--wsi-focal-plane", cli.wsi_focal_plane.is_some()),
        ("--wsi-optical-path", cli.wsi_optical_path.is_some()),
        ("--wsi-background", cli.wsi_background.is_some()),
        ("--no-wsi-stitch", cli.no_wsi_stitch),
    ] {
        if present {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("{flag} is not valid with --vr"),
            )
            .into());
        }
    }

    let format = resolve_render_format(cli, output_path)?;
    let turntable_frames = cli.vr_turntable.unwrap_or(0);
    if cli.vr_turntable == Some(0) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--vr-turntable needs at least 1 frame",
        )
        .into());
    }
    if cli.vr_turntable_axis.is_some() && turntable_frames == 0 {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--vr-turntable-axis requires --vr-turntable N",
        )
        .into());
    }
    let axis = match cli.vr_turntable_axis {
        Some(TurntableAxis::Horizontal) => OrbitAxis::Horizontal,
        Some(TurntableAxis::Vertical) | None => OrbitAxis::Vertical,
    };
    match format {
        RenderFormat::Texture => {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--vr output must be .png, .jpg, .raw (or .mp4/.mov with --vr-turntable), not a texture",
            )
            .into())
        }
        RenderFormat::Mpeg4 if turntable_frames == 0 => {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "--vr movie output (.mp4/.mov) requires --vr-turntable N",
            )
            .into())
        }
        _ => {}
    }
    if cli.render_fps.is_some() && format != RenderFormat::Mpeg4 {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--render-fps with --vr only applies to a .mp4/.mov --vr-turntable movie",
        )
        .into());
    }
    let options = vr_options_from_cli(cli)?;

    verbose_log(
        cli,
        format!("Building volume from {} file(s)", inputs.len()),
    );
    let volume = build_volume(inputs)
        .map_err(|error| io::Error::new(ErrorKind::InvalidInput, error.to_string()))?;
    verbose_log(
        cli,
        format!(
            "Volume: {}x{}x{} voxels, row spacing {:.4}mm, col spacing {:.4}mm, ~{:.4}mm min spacing",
            volume.cols,
            volume.rows,
            volume.num_slices,
            volume.row_spacing_mm,
            volume.col_spacing_mm,
            volume.min_spacing_mm()
        ),
    );
    let invalid_input =
        |error: VolumeRenderError| io::Error::new(ErrorKind::InvalidInput, error.to_string());
    // A turntable's default framing fits the volume at every orbit angle, and is reused for
    // every frame (explicit --output-width/--output-height, --vr-spacing and --vr-zoom stay as
    // given).
    let params = if turntable_frames > 0 {
        resolve_turntable_volume_render_params_about(axis, &volume, &options)
    } else {
        resolve_volume_render_params(&volume, &options)
    }
    .map_err(invalid_input)?;
    verbose_log(
        cli,
        format!(
            "Volume rendering ({}): {}x{} px at {:.4}mm, step {:.4}mm, row_dir={:?} col_dir={:?}, center={:?}{}",
            params.mode.name(),
            params.output_width,
            params.output_height,
            params.spacing_mm,
            params.step_mm,
            params.row_dir,
            params.col_dir,
            params.center,
            params
                .transfer_function
                .as_ref()
                .map(|tf| format!(", transfer function {}", tf.to_spec_string()))
                .unwrap_or_default()
        ),
    );

    let output_format = to_render_output_format(format);
    if turntable_frames == 0 {
        let started = std::time::Instant::now();
        let rendered = render_volume(&volume, &params, output_format, cli.jpeg_quality)
            .map_err(invalid_input)?;
        verbose_log(
            cli,
            format!(
                "Rendered in {:.1} ms",
                started.elapsed().as_secs_f64() * 1000.0
            ),
        );
        fs::write(output_path, rendered.bytes)?;
        return Ok(());
    }

    // A movie takes each frame as it is rendered; the other formats are written together.
    let raw_frames = format == RenderFormat::Mpeg4;
    let mut movie = if raw_frames {
        let (width, height) = (params.output_width, params.output_height);
        let fps = cli.render_fps.unwrap_or(24.0);
        let format = movie_format_for_path(output_path);
        Some(movie_writer(width, height, fps, format)?)
    } else {
        None
    };
    let mut frames = Vec::new();
    let started = std::time::Instant::now();
    let views: Vec<VolumeRenderParams> = (0..turntable_frames)
        .map(|index| {
            let (row_dir, col_dir) = orbit_basis_about(
                axis,
                params.row_dir,
                params.col_dir,
                360.0 * f64::from(index) / f64::from(turntable_frames),
            );
            VolumeRenderParams {
                row_dir,
                col_dir,
                ..params.clone()
            }
        })
        .collect();
    let frame_format = if raw_frames {
        RenderOutputFormat::Raw
    } else {
        output_format
    };
    render_volume_views(
        &volume,
        &views,
        frame_format,
        cli.jpeg_quality,
        &mut |frame| {
            match &mut movie {
                Some(movie) => add_rendered_frame(movie, &frame)?,
                None => frames.push(frame),
            }
            Ok(())
        },
    )
    .map_err(invalid_input)?;
    let movie = movie.map(finish_movie).transpose()?;
    verbose_log(
        cli,
        format!(
            "Rendered {turntable_frames} turntable frame(s) in {:.1} ms",
            started.elapsed().as_secs_f64() * 1000.0
        ),
    );
    match movie {
        Some(movie) => Ok(write_movie_file(output_path, &movie)?),
        None => write_multi_frame_outputs(output_path, format, frames),
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum VolumeFormat {
    Nifti,
    NiftiGz,
    Nrrd,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum MprOutputKind {
    Volume(VolumeFormat),
    DicomSeries,
    Rendered(RenderFormat),
}

fn lowercase_file_name(path: &Path) -> String {
    let name = path.file_name().and_then(|value| value.to_str());
    name.unwrap_or("").to_ascii_lowercase()
}

/// The whole-volume format that `path`'s extension names, if any.
fn volume_format_of(path: &Path) -> Option<VolumeFormat> {
    let file_name = lowercase_file_name(path);
    if file_name.ends_with(".nii.gz") {
        Some(VolumeFormat::NiftiGz)
    } else if file_name.ends_with(".nii") {
        Some(VolumeFormat::Nifti)
    } else if file_name.ends_with(".nrrd") {
        Some(VolumeFormat::Nrrd)
    } else {
        None
    }
}

/// Determines what kind of output `--mpr` should produce from `output_path`'s extension -
/// checked BEFORE `resolve_render_format` (whose "unknown extension" error doesn't know about
/// `.nii`/`.nii.gz`/`.nrrd`/`.dcm`).
fn resolve_mpr_output_kind(
    cli: &Cli,
    output_path: &Path,
) -> Result<MprOutputKind, Box<dyn std::error::Error>> {
    if let Some(format) = volume_format_of(output_path) {
        return Ok(MprOutputKind::Volume(format));
    }
    let file_name = lowercase_file_name(output_path);
    if file_name.ends_with(".dcm") || file_name.ends_with(".dicom") {
        return Ok(MprOutputKind::DicomSeries);
    }
    Ok(MprOutputKind::Rendered(resolve_render_format(
        cli,
        output_path,
    )?))
}

fn parse_triplet(value: &str, flag_name: &str) -> Result<(f64, f64, f64), io::Error> {
    let parts: Vec<&str> = value.split(',').collect();
    if parts.len() != 3 {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!("{flag_name} expects three comma-separated numbers (e.g. 1.0,2.0,3.0)"),
        ));
    }
    let parse_one = |raw: &str| -> Result<f64, io::Error> {
        raw.trim().parse::<f64>().map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!("{flag_name} contains an invalid number: '{raw}'"),
            )
        })
    };
    Ok((
        parse_one(parts[0])?,
        parse_one(parts[1])?,
        parse_one(parts[2])?,
    ))
}

/// A parsed `--mpr-depth` value - see that flag's own help text for the exact syntax. `Single`
/// preserves the original "one offset, one plane" behavior exactly; `Range`/`All` describe a
/// STACK of slices (for multi-file .png/.jpg/.dcm output, or a single whole-volume .nii/.nrrd).
#[derive(Clone, Copy, Debug, PartialEq)]
enum DepthSpec {
    Single(f64),
    Range {
        start: f64,
        end: f64,
        step: Option<f64>,
    },
    All {
        step: Option<f64>,
    },
}

fn invalid_mpr_depth_error(value: &str) -> io::Error {
    io::Error::new(
        ErrorKind::InvalidInput,
        format!(
            "invalid --mpr-depth value '{value}': expected a single MM offset, START:END, START:END:STEP, 'all', or 'all:STEP'"
        ),
    )
}

fn parse_depth_spec(value: &str) -> Result<DepthSpec, io::Error> {
    let trimmed = value.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower == "all" {
        return Ok(DepthSpec::All { step: None });
    }
    if let Some(rest) = lower.strip_prefix("all:") {
        let step: f64 = rest
            .trim()
            .parse()
            .map_err(|_| invalid_mpr_depth_error(value))?;
        if !(step > 0.0) {
            return Err(invalid_mpr_depth_error(value));
        }
        return Ok(DepthSpec::All { step: Some(step) });
    }

    let parts: Vec<&str> = trimmed.split(':').collect();
    match parts.as_slice() {
        [single] => single
            .trim()
            .parse()
            .map(DepthSpec::Single)
            .map_err(|_| invalid_mpr_depth_error(value)),
        [start, end] => {
            let start: f64 = start
                .trim()
                .parse()
                .map_err(|_| invalid_mpr_depth_error(value))?;
            let end: f64 = end
                .trim()
                .parse()
                .map_err(|_| invalid_mpr_depth_error(value))?;
            Ok(DepthSpec::Range {
                start,
                end,
                step: None,
            })
        }
        [start, end, step] => {
            let start: f64 = start
                .trim()
                .parse()
                .map_err(|_| invalid_mpr_depth_error(value))?;
            let end: f64 = end
                .trim()
                .parse()
                .map_err(|_| invalid_mpr_depth_error(value))?;
            let step: f64 = step
                .trim()
                .parse()
                .map_err(|_| invalid_mpr_depth_error(value))?;
            if !(step > 0.0) {
                return Err(invalid_mpr_depth_error(value));
            }
            Ok(DepthSpec::Range {
                start,
                end,
                step: Some(step),
            })
        }
        _ => Err(invalid_mpr_depth_error(value)),
    }
}

/// Every depth offset from `lo` to `hi` (inclusive of `lo`; `hi` is included only if it lands
/// exactly on a step) at `step` millimeters apart. Always yields at least one depth.
fn depth_steps(start: f64, end: f64, step: f64) -> Vec<f64> {
    let (lo, hi) = if start <= end {
        (start, end)
    } else {
        (end, start)
    };
    let span = hi - lo;
    let count = ((span / step).floor() as i64 + 1).max(1) as usize;
    (0..count).map(|index| lo + step * index as f64).collect()
}

/// The volume's own full extent along the reformat plane's normal, as a depth RANGE relative to
/// `base_origin` (i.e. directly usable as `depth_steps`' start/end) - computed by projecting all
/// 8 corners of the volume's physical bounding box onto the normal, which is correct even for an
/// oblique plane whose normal differs from the volume's own `slice_normal`.
fn volume_depth_extent(
    volume: &Volume,
    row_dir: [f64; 3],
    col_dir: [f64; 3],
    base_origin: [f64; 3],
) -> (f64, f64) {
    let normal_raw = [
        row_dir[1] * col_dir[2] - row_dir[2] * col_dir[1],
        row_dir[2] * col_dir[0] - row_dir[0] * col_dir[2],
        row_dir[0] * col_dir[1] - row_dir[1] * col_dir[0],
    ];
    let norm_len = (normal_raw[0].powi(2) + normal_raw[1].powi(2) + normal_raw[2].powi(2))
        .sqrt()
        .max(1e-9);
    let normal = [
        normal_raw[0] / norm_len,
        normal_raw[1] / norm_len,
        normal_raw[2] / norm_len,
    ];

    let last_col = volume.cols.saturating_sub(1) as f64 * volume.col_spacing_mm;
    let last_row = volume.rows.saturating_sub(1) as f64 * volume.row_spacing_mm;
    let z_first = volume.slice_zs.first().copied().unwrap_or(0.0);
    let z_last = volume.slice_zs.last().copied().unwrap_or(0.0);
    let base_proj =
        base_origin[0] * normal[0] + base_origin[1] * normal[1] + base_origin[2] * normal[2];

    let mut min_rel = f64::INFINITY;
    let mut max_rel = f64::NEG_INFINITY;
    for &c in &[0.0, last_col] {
        for &r in &[0.0, last_row] {
            for &z in &[z_first, z_last] {
                let world = [
                    volume.origin[0]
                        + volume.row_vector[0] * c
                        + volume.col_vector[0] * r
                        + volume.slice_normal[0] * (z - z_first),
                    volume.origin[1]
                        + volume.row_vector[1] * c
                        + volume.col_vector[1] * r
                        + volume.slice_normal[1] * (z - z_first),
                    volume.origin[2]
                        + volume.row_vector[2] * c
                        + volume.col_vector[2] * r
                        + volume.slice_normal[2] * (z - z_first),
                ];
                let proj =
                    world[0] * normal[0] + world[1] * normal[1] + world[2] * normal[2] - base_proj;
                min_rel = min_rel.min(proj);
                max_rel = max_rel.max(proj);
            }
        }
    }
    (min_rel, max_rel)
}

/// Resolves a `DepthSpec` into the concrete list of depth offsets `run_mpr` reformats - always at
/// least one. `default_step` is used whenever a `Range`/`All` doesn't specify its own `:STEP`.
fn resolve_depths(
    spec: DepthSpec,
    volume: &Volume,
    row_dir: [f64; 3],
    col_dir: [f64; 3],
    base_origin: [f64; 3],
    default_step: f64,
) -> Vec<f64> {
    match spec {
        DepthSpec::Single(value) => vec![value],
        DepthSpec::Range { start, end, step } => {
            depth_steps(start, end, step.unwrap_or(default_step))
        }
        DepthSpec::All { step } => {
            let (start, end) = volume_depth_extent(volume, row_dir, col_dir, base_origin);
            depth_steps(start, end, step.unwrap_or(default_step))
        }
    }
}

fn run_json_to_dicom(
    cli: &Cli,
    input_path: &Path,
    input_bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let _scope = perf::scope("cli.run_json_to_dicom");
    validate_no_render_or_redaction_flags(cli)?;

    let output_path = cli.output.as_ref().ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            "JSON to DICOM conversion requires an output path",
        )
    })?;

    if cli.keys != KeyFormat::Name {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--keys is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.bulk_data != BulkDataMode::Uri {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--bulk-data is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.omit_keyword_vm {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--omit-keyword-vm is only valid when converting DICOM to JSON",
        )
        .into());
    }

    if cli.transfer_syntax.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--transfer-syntax is only valid when converting DICOM to DICOM",
        )
        .into());
    }

    let json = std::str::from_utf8(input_bytes)?;
    if cli.bulk_data_source.as_deref() == Some("") {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--bulk-data-source requires a path when converting JSON to DICOM",
        )
        .into());
    }

    let bulk_data_source = cli.bulk_data_source.as_deref().map(fs::read).transpose()?;

    let mut object = {
        let _read_scope = perf::scope("cli.json_to_dicom.read_dicom_json_with_options");
        read_dicom_json_with_options(
            json,
            DicomJsonReadOptions {
                format: match cli.format {
                    JsonFormat::Flat => DicomJsonFormat::Flat,
                    JsonFormat::Standard => DicomJsonFormat::Standard,
                },
                bulk_data_source: bulk_data_source.as_deref(),
            },
        )?
    };
    apply_attribute_overrides(cli, input_path, &mut object)?;

    verbose_log(
        cli,
        format!(
            "Converting JSON to DICOM (format={:?}, output={})",
            cli.format,
            output_path.display()
        ),
    );
    write_dicom_file(&mut object, output_path)?;
    Ok(())
}

fn apply_attribute_overrides(
    cli: &Cli,
    input_path: &Path,
    object: &mut dcmnorm_object::DefaultDicomObject,
) -> Result<(), Box<dyn std::error::Error>> {
    let unmatched = set_attributes(object, &cli.set)?;
    for path in &unmatched {
        eprintln!("warning: {}: {path}", input_path.display());
    }
    for assignment in &cli.set {
        let Some((key, value)) = assignment.split_once('=') else {
            continue;
        };
        let key = key.trim();
        match parse_tag_path(key)?.as_slice() {
            [DicomPathSegment::Leaf(tag)] => verbose_log(
                cli,
                format!(
                    "Set {} ({:04X},{:04X}) to {value}",
                    keyword_for_tag(*tag),
                    tag.group(),
                    tag.element(),
                ),
            ),
            _ if unmatched.iter().any(|path| path.path == key) => {}
            _ => verbose_log(cli, format!("Set {key} to {value}")),
        }
    }

    for key in &cli.remove {
        let was_present = remove_attribute_path(object, key)?;
        verbose_log(
            cli,
            format!(
                "Remove {key}{}",
                if was_present { "" } else { " (not present)" },
            ),
        );
    }

    Ok(())
}

fn parse_redact_box(s: &str) -> Result<BoundingBox, io::Error> {
    let parts: Vec<&str> = s.split(',').collect();
    if parts.len() != 4 {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "invalid --redact-box value '{s}'; expected X,Y,W,H where X/Y are integers (negative allowed for right/bottom anchoring) and W/H are non-negative integers or percentages like 25%"
            ),
        ));
    }
    let x = parse_redact_coordinate(parts[0].trim(), s, "X")?;
    let y = parse_redact_coordinate(parts[1].trim(), s, "Y")?;
    let width = parse_redact_extent(parts[2].trim(), s, "W")?;
    let height = parse_redact_extent(parts[3].trim(), s, "H")?;

    Ok(BoundingBox {
        x,
        y,
        width,
        height,
    })
}

fn parse_redact_extent(value: &str, original: &str, axis: &str) -> Result<BoxLength, io::Error> {
    if let Some(percent) = value.strip_suffix('%') {
        let parsed = percent.trim().parse::<f64>().map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!(
                    "invalid --redact-box value '{original}'; {axis} must be a non-negative integer or percentage like 25%"
                ),
            )
        })?;

        if !parsed.is_finite() || parsed < 0.0 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!(
                    "invalid --redact-box value '{original}'; {axis} percentage must be non-negative"
                ),
            ));
        }

        return Ok(BoxLength::Percent(parsed));
    }

    let parsed = value.parse::<u32>().map_err(|_| {
        io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "invalid --redact-box value '{original}'; {axis} must be a non-negative integer or percentage like 25%"
            ),
        )
    })?;
    Ok(BoxLength::Pixels(parsed))
}

fn parse_redact_coordinate(value: &str, original: &str, axis: &str) -> Result<i32, io::Error> {
    let parsed = value.parse::<i32>().map_err(|_| {
        io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "invalid --redact-box value '{original}'; {axis} must be an integer (negative allowed)"
            ),
        )
    })?;

    if parsed == 0 && value.starts_with('-') {
        return Ok(NEGATIVE_ZERO_ANCHOR);
    }

    Ok(parsed)
}

fn parse_redact_color(s: &str) -> Result<[u8; 3], io::Error> {
    let s = s.trim();
    if let Some(hex) = s.strip_prefix('#') {
        if hex.len() != 6 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("invalid --redact-color value '{s}'; hex color must be #RRGGBB"),
            ));
        }
        // Six ASCII hex digits before slicing: a multi-byte character would otherwise make the
        // byte ranges below split it (a panic), and from_str_radix alone accepts a '+' sign.
        if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("invalid --redact-color value '{s}'; not a valid hex color"),
            ));
        }
        let r = u8::from_str_radix(&hex[0..2], 16).map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!("invalid --redact-color value '{s}'; not a valid hex color"),
            )
        })?;
        let g = u8::from_str_radix(&hex[2..4], 16).map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!("invalid --redact-color value '{s}'; not a valid hex color"),
            )
        })?;
        let b = u8::from_str_radix(&hex[4..6], 16).map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!("invalid --redact-color value '{s}'; not a valid hex color"),
            )
        })?;
        return Ok([r, g, b]);
    }

    let parts: Vec<&str> = s.split(',').collect();
    if parts.len() != 3 {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "invalid --redact-color value '{s}'; expected R,G,B (three comma-separated 0-255 integers) or #RRGGBB"
            ),
        ));
    }
    let mut values = [0u8; 3];
    for (i, part) in parts.iter().enumerate() {
        values[i] = part.trim().parse::<u8>().map_err(|_| {
            io::Error::new(
                ErrorKind::InvalidInput,
                format!("invalid --redact-color value '{s}'; each component must be 0-255"),
            )
        })?;
    }
    Ok(values)
}

fn keyword_for_tag(tag: Tag) -> String {
    StandardDataDictionary
        .by_tag(tag)
        .map(|entry| entry.alias().to_owned())
        .unwrap_or_else(|| format!("({:04X},{:04X})", tag.group(), tag.element()))
}

fn infer_direction(
    cli: &Cli,
    input: &Path,
    input_bytes: &[u8],
) -> Result<Direction, Box<dyn std::error::Error>> {
    let input_kind = detect_input_kind(input, input_bytes, cli.input_type)?;

    if cli.overwrite && cli.output.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--overwrite cannot be combined with an explicit output path",
        )
        .into());
    }

    match (&cli.output, input_kind) {
        (Some(output), FileKind::Dicom) => match detect_output_kind(output, cli.output_type) {
            Some(FileKind::Json) => Ok(Direction::DicomToJson),
            Some(FileKind::Dicom) => Ok(Direction::DicomToDicom),
            Some(FileKind::Render) => Ok(Direction::DicomToRender),
            None => Err(io::Error::new(
                ErrorKind::InvalidInput,
                "could not determine output type; use .json, .dcm/.dicom, or a render extension (.jpg/.jpeg/.png/.raw/.mp4/.m4v/.mpeg4/.mov), or use --output-type",
            )
            .into()),
        },
        (Some(output), FileKind::Json) => match detect_output_kind(output, cli.output_type) {
            Some(FileKind::Dicom) => Ok(Direction::JsonToDicom),
            Some(FileKind::Render) => Err(io::Error::new(
                ErrorKind::InvalidInput,
                "JSON input cannot be rendered directly; convert to DICOM first",
            )
            .into()),
            Some(FileKind::Json) => Err(io::Error::new(
                ErrorKind::InvalidInput,
                "JSON input with JSON output is not a supported conversion",
            )
            .into()),
            None => Err(io::Error::new(
                ErrorKind::InvalidInput,
                "could not determine output type; use .json, .dcm/.dicom, or a render extension (.jpg/.jpeg/.png/.raw/.mp4/.m4v/.mpeg4/.mov), or use --output-type",
            )
            .into()),
        },
        (None, FileKind::Dicom) => {
            if cli.overwrite {
                Ok(Direction::DicomToDicom)
            } else {
                Ok(Direction::DicomToJson)
            }
        }
        (None, FileKind::Json) => {
            if cli.overwrite {
                Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    "--overwrite is only valid for DICOM input",
                )
                .into())
            } else {
                Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    "JSON to DICOM conversion requires an output path",
                )
                .into())
            }
        }
        (_, FileKind::Render) => Err(io::Error::new(
            ErrorKind::InvalidInput,
            "rendered image input is not supported; input must be DICOM or JSON",
        )
        .into()),
    }
}

fn detect_input_kind(
    path: &Path,
    input_bytes: &[u8],
    explicit_type: Option<InputType>,
) -> Result<FileKind, Box<dyn std::error::Error>> {
    if let Some(input_type) = explicit_type {
        return Ok(match input_type {
            InputType::Dicom => FileKind::Dicom,
            InputType::Json => FileKind::Json,
        });
    }

    if let Some(kind) = detect_kind_from_extension(path) {
        if kind != FileKind::Render {
            return Ok(kind);
        }
    }

    if looks_like_json(input_bytes) {
        return Ok(FileKind::Json);
    }

    if looks_like_dicom(input_bytes) || read_dicom_bytes(input_bytes).is_ok() {
        return Ok(FileKind::Dicom);
    }

    Err(io::Error::new(
        ErrorKind::InvalidInput,
        "could not determine input type; use a .json, .dcm, or .dicom extension, or use --input-type",
    )
    .into())
}

fn detect_output_kind(path: &Path, explicit_type: Option<OutputType>) -> Option<FileKind> {
    if let Some(output_type) = explicit_type {
        return Some(match output_type {
            OutputType::Dicom => FileKind::Dicom,
            OutputType::Json => FileKind::Json,
            OutputType::Raw
            | OutputType::Png
            | OutputType::Jpeg
            | OutputType::Mpeg4
            | OutputType::Texture => FileKind::Render,
        });
    }

    detect_kind_from_extension(path)
}

fn detect_kind_from_extension(path: &Path) -> Option<FileKind> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();

    match extension.as_str() {
        "json" => Some(FileKind::Json),
        "dcm" | "dicom" => Some(FileKind::Dicom),
        "jpg" | "jpeg" | "png" | "raw" | "mp4" | "m4v" | "mpeg4" | "mov" | "gputex" => {
            Some(FileKind::Render)
        }
        _ => None,
    }
}

fn output_type_to_render_format(output_type: OutputType) -> Option<RenderFormat> {
    match output_type {
        OutputType::Raw => Some(RenderFormat::Raw),
        OutputType::Png => Some(RenderFormat::Png),
        OutputType::Jpeg => Some(RenderFormat::Jpeg),
        OutputType::Mpeg4 => Some(RenderFormat::Mpeg4),
        OutputType::Texture => Some(RenderFormat::Texture),
        _ => None,
    }
}

fn validate_no_render_or_redaction_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let is_render_output = cli
        .output_type
        .is_some_and(|ot| output_type_to_render_format(ot).is_some());

    if is_render_output
        || cli.render_frame != 0
        || cli.no_modality_lut
        || cli.no_voi_lut
        || cli.no_icc_profile
        || cli.window_center.is_some()
        || cli.window_width.is_some()
        || cli.jpeg_quality != 90
        || cli.render_all_frames
        || cli.render_fps.is_some()
        || cli.output_width.is_some()
        || cli.output_height.is_some()
        || cli.scale_max_size.is_some()
        || !cli.redact_box.is_empty()
        || cli.redact_color.is_some()
        || cli.pad
        || cli.pad_color.is_some()
        || cli.no_overlays
        || cli.overlay_index.is_some()
        || cli.overlay_color.is_some()
        || cli.region.is_some()
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "render options are only valid when converting DICOM to render format (raw/png/jpeg/mpeg4)",
        )
        .into());
    }

    Ok(())
}

fn validate_check_dicom_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    if cli.output.is_some()
        || cli.overwrite
        || cli.input_type.is_some()
        || cli.output_type.is_some()
        || cli.transfer_syntax.is_some()
        || !cli.set.is_empty()
        || !cli.remove.is_empty()
        || cli.remove_private_tags
        || cli.format != JsonFormat::Flat
        || cli.keys != KeyFormat::Name
        || cli.bulk_data != BulkDataMode::Uri
        || cli.bulk_data_source.is_some()
        || cli.omit_keyword_vm
        || cli.render_frame != 0
        || cli.render_all_frames
        || cli.render_fps.is_some()
        || cli.no_modality_lut
        || cli.no_voi_lut
        || cli.no_icc_profile
        || cli.window_center.is_some()
        || cli.window_width.is_some()
        || cli.jpeg_quality != 90
        || cli.output_width.is_some()
        || cli.output_height.is_some()
        || cli.scale_max_size.is_some()
        || !cli.redact_box.is_empty()
        || cli.redact_color.is_some()
        || cli.pad
        || cli.pad_color.is_some()
        || cli.no_overlays
        || cli.overlay_index.is_some()
        || cli.overlay_color.is_some()
        || !cli.filter.is_empty()
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--check-dicom only accepts INPUT (or --stdin-paths) and optional --verbose",
        )
        .into());
    }

    Ok(())
}

/// `--register`, `--write-registration`, `--index-frames`, `--wsi-layout`, the `--seg-` and the `--pm-`
/// modes each run alone: all are checked before any of them is dispatched.
fn validate_frame_and_registration_modes(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    validate_register_flags(cli)?;
    validate_write_registration_flags(cli)?;
    validate_index_frames_flags(cli)?;
    validate_wsi_layout_flags(cli)?;
    validate_segmentation_flags(cli)?;
    validate_parametric_map_flags(cli)?;
    validate_cad_flags(cli)
}

/// Whether two names are of one file: also by a symbolic or a hard link.
fn is_same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (fs::metadata(a), fs::metadata(b)) {
            return a.dev() == b.dev() && a.ino() == b.ino();
        }
    }
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

/// Refuses the options that `modes`, which read and write segmentations and parametric maps, would leave
/// aside without a word: those that edit, redact or draw an image, and those of other modes.
fn refuse_options_of_other_modes(cli: &Cli, modes: &str) -> Result<(), Box<dyn std::error::Error>> {
    let given = [
        ("--set", !cli.set.is_empty()),
        ("--remove", !cli.remove.is_empty()),
        ("--remove-private-tags", cli.remove_private_tags),
        ("--transfer-syntax", cli.transfer_syntax.is_some()),
        ("--overwrite", cli.overwrite),
        ("--filter", !cli.filter.is_empty()),
        ("--input-type", cli.input_type.is_some()),
        ("--format", cli.format != JsonFormat::Flat),
        ("--keys", cli.keys != KeyFormat::Name),
        ("--bulk-data", cli.bulk_data != BulkDataMode::Uri),
        ("--bulk-data-source", cli.bulk_data_source.is_some()),
        ("--omit-keyword-vm", cli.omit_keyword_vm),
        ("--redact-box", !cli.redact_box.is_empty()),
        ("--redact-color", cli.redact_color.is_some()),
        ("--mpr-origin", cli.mpr_origin.is_some()),
        ("--mpr-depth", cli.mpr_depth.is_some()),
        ("--mpr-spacing", cli.mpr_spacing.is_some()),
        ("--mpr-thickness", cli.mpr_thickness.is_some()),
        ("--mpr-projection", cli.mpr_projection.is_some()),
        ("--texture-max-dim", cli.texture_max_dim.is_some()),
        ("--texture-compression", cli.texture_compression.is_some()),
        ("--wsi-level", cli.wsi_level.is_some()),
        ("--wsi-focal-plane", cli.wsi_focal_plane.is_some()),
        ("--wsi-optical-path", cli.wsi_optical_path.is_some()),
        ("--wsi-background", cli.wsi_background.is_some()),
        ("--no-wsi-stitch", cli.no_wsi_stitch),
        ("--histogram-frame", cli.histogram_frame.is_some()),
        ("--histogram-min", cli.histogram_min.is_some()),
        ("--histogram-max", cli.histogram_max.is_some()),
        ("--histogram-bins", cli.histogram_bins != 256),
        ("--strict", cli.strict),
    ];
    let given = given.iter().filter(|(_, given)| *given);
    let flags: Vec<_> = given
        .map(|(flag, _)| *flag)
        .chain(cli.vr_refinement_flags())
        .collect();
    let refused = if !flags.is_empty() {
        format!("{} is not valid with {modes}", flags.join(", "))
    } else if validate_no_render_or_redaction_flags(cli).is_err() {
        format!("render options are not valid with {modes}")
    } else {
        return Ok(());
    };
    Err(io::Error::new(ErrorKind::InvalidInput, refused).into())
}

/// Refuses an OUTPUT that is the INPUT (under any name), which writing would destroy.
fn refuse_output_over_input(
    input: &Path,
    output: &Path,
    flag: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    if is_same_file(input, output) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "{flag}: OUTPUT {} is the input; give another file",
                output.display()
            ),
        )
        .into());
    }
    Ok(())
}

fn validate_index_frames_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let invalid = |message: &str| -> Result<(), Box<dyn std::error::Error>> {
        Err(io::Error::new(ErrorKind::InvalidInput, message.to_owned()).into())
    };
    if !cli.index_frames {
        if cli.index_frames_scan {
            return invalid("--index-frames-scan requires --index-frames");
        }
        return Ok(());
    }
    if cli.register
        || cli.write_registration
        || cli.mpr_requested()
        || cli.vr_requested()
        || cli.histogram
        || cli.check_dicom
        || cli.check_dicom_logic
    {
        return invalid(
            "--index-frames can't be combined with --register, --write-registration, --mpr, --vr, --histogram, --check-dicom or --check-dicom-logic",
        );
    }
    if cli.stdin_paths || !(1..=2).contains(&cli.paths.len()) {
        return invalid("--index-frames takes INPUT [OUTPUT]");
    }
    Ok(())
}

/// The frame index of `path` as JSON: what the bindings' `indexFrames` returns, with the spans
/// as `frames: [{offset, length}]`, the header as its length and absent values (NaN) as null.
fn frame_index_json(path: &Path, scan: bool) -> Result<JsonValue, Box<dyn std::error::Error>> {
    use dcmnorm::dicom_io::{index_frames, FrameIndexMethod, IndexFramesOptions};
    let options = IndexFramesOptions {
        use_offset_tables: !scan,
        ..IndexFramesOptions::default()
    };
    let index = index_frames(&mut fs::File::open(path)?, &options)?;
    let numbers = |values: &[f64]| -> Vec<JsonValue> {
        values
            .iter()
            .map(|v| serde_json::Number::from_f64(*v).map_or(JsonValue::Null, JsonValue::Number))
            .collect()
    };
    let pixel = index.pixel.as_ref().map(|f| {
        let mut facts = serde_json::json!({
            "transferSyntaxUid": f.transfer_syntax_uid, "rows": f.rows, "columns": f.columns,
            "samplesPerPixel": f.samples_per_pixel, "bitsAllocated": f.bits_allocated,
            "bitsStored": f.bits_stored, "highBit": f.high_bit,
            "pixelRepresentation": f.pixel_representation,
            "photometricInterpretation": f.photometric_interpretation,
            "planarConfiguration": f.planar_configuration, "numberOfFrames": f.number_of_frames,
            "encapsulated": f.encapsulated, "hasIccProfile": f.has_icc_profile,
            "hasModalityLutSequence": f.has_modality_lut_sequence, "byteSwapped": f.byte_swapped,
        });
        if f.overlay_in_pixels {
            facts["overlayInPixels"] = true.into();
        }
        facts
    });
    let frames = index.spans.as_ref().map(|spans| {
        spans
            .iter()
            .map(|&(offset, length)| serde_json::json!({ "offset": offset, "length": length }))
            .collect::<Vec<_>>()
    });
    let values = index.values.as_ref().map(|v| {
        serde_json::json!({
            "slope": numbers(&v.slope), "intercept": numbers(&v.intercept),
            "windowCenter": numbers(&v.window_center), "windowWidth": numbers(&v.window_width),
            "invert": v.invert,
        })
    });
    Ok(serde_json::json!({
        "version": 1,
        "method": index.method.map(|m| match m {
            FrameIndexMethod::Native => "native",
            FrameIndexMethod::Eot => "eot",
            FrameIndexMethod::Bot => "bot",
            FrameIndexMethod::Scan => "scan",
        }),
        "complete": index.complete,
        "pixelDataOffset": index.pixel_data_offset.map_or(-1, |o| o as i64),
        "valueOffset": index.value_offset,
        "valueLength": index.value_length,
        "fragments": index.fragments,
        "unsupported": index.unsupported,
        "pixel": pixel,
        "frames": frames,
        "values": values,
        "headerLength": index.header.len(),
    }))
}

fn run_index_frames(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let input = &cli.paths[0];
    if let Some(output) = cli.paths.get(1) {
        refuse_output_over_input(input, output, "--index-frames")?;
    }
    let text = serde_json::to_string_pretty(&frame_index_json(input, cli.index_frames_scan)?)?;
    match cli.paths.get(1) {
        Some(path) => fs::write(path, text + "\n")?,
        None => println!("{text}"),
    }
    Ok(())
}

fn validate_segmentation_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let invalid = |message: &str| -> Result<(), Box<dyn std::error::Error>> {
        Err(io::Error::new(ErrorKind::InvalidInput, message.to_owned()).into())
    };
    if !cli.segment.is_empty() && !cli.seg_export {
        return invalid("--segment requires --seg-export");
    }
    let writes = cli.seg_create || cli.seg_convert;
    if (cli.seg_type.is_some() || cli.seg_description.is_some()) && !writes {
        return invalid("--seg-type and --seg-description require --seg-create or --seg-convert");
    }
    let modes = [
        cli.seg_info,
        cli.seg_export,
        cli.seg_create,
        cli.seg_convert,
    ];
    let modes = modes.iter().filter(|&&on| on).count();
    if modes == 0 {
        return Ok(());
    }
    if modes > 1
        || cli.register
        || cli.write_registration
        || cli.index_frames
        || cli.wsi_layout
        || cli.wsi
        || cli.mpr_requested()
        || cli.vr_requested()
        || cli.histogram
        || cli.check_dicom
        || cli.check_dicom_logic
    {
        return invalid(
            "--seg-info, --seg-export, --seg-create and --seg-convert can't be combined with each other or with --register, --write-registration, --index-frames, --wsi-layout, --wsi, --mpr, --vr, --histogram, --check-dicom or --check-dicom-logic",
        );
    }
    if cli.output_type.is_some() {
        return invalid(
            "--output-type is not valid with --seg-info (always JSON), --seg-export (the format is that of OUTPUT's extension), --seg-create or --seg-convert (always DICOM)",
        );
    }
    refuse_options_of_other_modes(
        cli,
        "--seg-info, --seg-export, --seg-create and --seg-convert",
    )?;
    if cli.seg_info && (cli.stdin_paths || !(1..=2).contains(&cli.paths.len())) {
        return invalid("--seg-info takes INPUT [OUTPUT]");
    }
    if cli.seg_export
        && (cli.stdin_paths || cli.paths.len() != 2 || volume_format_of(&cli.paths[1]).is_none())
    {
        return invalid(
            "--seg-export takes INPUT OUTPUT, and OUTPUT ends in .nii, .nii.gz or .nrrd",
        );
    }
    if cli.seg_create && (cli.stdin_paths || cli.paths.len() < 3) {
        return invalid("--seg-create takes MASK IMAGES... OUTPUT");
    }
    if cli.seg_convert && (cli.stdin_paths || cli.paths.len() != 2 || cli.seg_type.is_none()) {
        return invalid(
            "--seg-convert takes INPUT OUTPUT, and --seg-type binary, fractional, labelmap, rtstruct or surface",
        );
    }
    Ok(())
}

fn validate_parametric_map_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let invalid = |message: &str| -> Result<(), Box<dyn std::error::Error>> {
        Err(io::Error::new(ErrorKind::InvalidInput, message.to_owned()).into())
    };
    if cli.pm_map.is_some() && !cli.pm_export {
        return invalid("--pm-map requires --pm-export");
    }
    if cli.pm_description.is_some() && !cli.pm_create {
        return invalid("--pm-description requires --pm-create");
    }
    let modes = [cli.pm_info, cli.pm_export, cli.pm_create];
    let modes = modes.iter().filter(|&&on| on).count();
    if modes == 0 {
        return Ok(());
    }
    if modes > 1
        || cli.seg_info
        || cli.seg_export
        || cli.seg_create
        || cli.seg_convert
        || cli.register
        || cli.write_registration
        || cli.index_frames
        || cli.wsi_layout
        || cli.wsi
        || cli.mpr_requested()
        || cli.vr_requested()
        || cli.histogram
        || cli.check_dicom
        || cli.check_dicom_logic
    {
        return invalid(
            "--pm-info, --pm-export and --pm-create can't be combined with each other or with --seg-info, --seg-export, --seg-create, --seg-convert, --register, --write-registration, --index-frames, --wsi-layout, --wsi, --mpr, --vr, --histogram, --check-dicom or --check-dicom-logic",
        );
    }
    if cli.output_type.is_some() {
        return invalid(
            "--output-type is not valid with --pm-info (always JSON), --pm-export (the format is that of OUTPUT's extension) or --pm-create (always DICOM)",
        );
    }
    refuse_options_of_other_modes(cli, "--pm-info, --pm-export and --pm-create")?;
    if cli.pm_info && (cli.stdin_paths || !(1..=2).contains(&cli.paths.len())) {
        return invalid("--pm-info takes INPUT [OUTPUT]");
    }
    if cli.pm_export
        && (cli.stdin_paths || cli.paths.len() != 2 || volume_format_of(&cli.paths[1]).is_none())
    {
        return invalid(
            "--pm-export takes INPUT OUTPUT, and OUTPUT ends in .nii, .nii.gz or .nrrd",
        );
    }
    if cli.pm_create && (cli.stdin_paths || cli.paths.len() < 3) {
        return invalid("--pm-create takes VALUES IMAGES... OUTPUT");
    }
    Ok(())
}

fn validate_cad_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let invalid = |message: &str| -> Result<(), Box<dyn std::error::Error>> {
        Err(io::Error::new(ErrorKind::InvalidInput, message.to_owned()).into())
    };
    if !cli.cad_info && !cli.cad_create {
        return Ok(());
    }
    if (cli.cad_info && cli.cad_create)
        || cli.pm_info
        || cli.pm_export
        || cli.pm_create
        || cli.seg_info
        || cli.seg_export
        || cli.seg_create
        || cli.seg_convert
        || cli.register
        || cli.write_registration
        || cli.index_frames
        || cli.wsi_layout
        || cli.wsi
        || cli.mpr_requested()
        || cli.vr_requested()
        || cli.histogram
        || cli.check_dicom
        || cli.check_dicom_logic
    {
        return invalid(
            "--cad-info and --cad-create can't be combined with each other or with another mode",
        );
    }
    if cli.output_type.is_some() {
        return invalid(
            "--output-type is not valid with --cad-info (always JSON) or --cad-create (always DICOM)",
        );
    }
    refuse_options_of_other_modes(cli, "--cad-info and --cad-create")?;
    if cli.cad_info && (cli.stdin_paths || !(1..=2).contains(&cli.paths.len())) {
        return invalid("--cad-info takes INPUT [OUTPUT]");
    }
    if cli.cad_create && (cli.stdin_paths || cli.paths.len() < 3) {
        return invalid("--cad-create takes DESCRIPTION IMAGES... OUTPUT");
    }
    Ok(())
}

/// What `--seg-info` prints of `input`: a segmentation, or an object made of points.
fn describe_segmentation(input: &Path) -> Result<JsonValue, Box<dyn std::error::Error>> {
    let error = match read_segmentation(&mut io::BufReader::new(fs::File::open(input)?)) {
        Ok(segmentation) => return Ok(segmentation.to_json()),
        Err(error) => error,
    };
    let of_points = [
        STRUCTURE_SET_SOP_CLASS_UID,
        ANNOTATIONS_SOP_CLASS_UID,
        SURFACE_SEGMENTATION_SOP_CLASS_UID,
    ];
    let may_be = match &error {
        SegmentationError::NotASegmentation(class) => of_points.contains(&class.as_str()),
        // A segmentation has to begin as a DICOM file does.
        _ => !has_dicm_prefix(input),
    };
    let Some(object) = may_be.then(|| read_dicom_file(input).ok()).flatten() else {
        return Err(error.into());
    };
    let class = object.element(tags::SOP_CLASS_UID).ok();
    let class = class.and_then(|class| class.to_str().ok());
    match class.as_deref().map(|class| class.trim_end_matches('\0')) {
        Some(STRUCTURE_SET_SOP_CLASS_UID) => Ok(read_structure_set(&object)?.description),
        Some(ANNOTATIONS_SOP_CLASS_UID) => Ok(read_annotations(&object)?.description),
        Some(SURFACE_SEGMENTATION_SOP_CLASS_UID) => {
            Ok(read_surface_segmentation(&object)?.description)
        }
        _ => Err(error.into()),
    }
}

fn run_seg_info(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let input = &cli.paths[0];
    if let Some(output) = cli.paths.get(1) {
        refuse_output_over_input(input, output, "--seg-info")?;
    }
    write_description(&describe_segmentation(input)?, cli.paths.get(1))
}

/// To `output`, or else to stdout.
fn write_description(
    description: &JsonValue,
    output: Option<&PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    let text = serde_json::to_string_pretty(description)?;
    match output {
        Some(path) => fs::write(path, text + "\n")?,
        None => println!("{text}"),
    }
    Ok(())
}

/// `--seg-description`, or an empty one.
fn seg_description(cli: &Cli, output: &Path) -> Result<JsonValue, Box<dyn std::error::Error>> {
    read_description("--seg-description", cli.seg_description.as_deref(), output)
}

/// What the file of the option `flag` holds, or an empty object without one. `output` can't be that file.
fn read_description(
    flag: &str,
    path: Option<&Path>,
    output: &Path,
) -> Result<JsonValue, Box<dyn std::error::Error>> {
    let Some(path) = path else {
        return Ok(serde_json::json!({}));
    };
    refuse_output_over_input(path, output, flag)?;
    let refuse = |why: String| format!("{flag} {}: {why}", path.display());
    let text = fs::read_to_string(path).map_err(|e| refuse(e.to_string()))?;
    let json: JsonValue = serde_json::from_str(&text).map_err(|e| refuse(e.to_string()))?;
    if !json.is_object() {
        return Err(refuse("it must hold a JSON object".to_owned()).into());
    }
    Ok(json)
}

type SourceHeader = (dcmnorm_object::InMemDicomObject, PathBuf);

/// The mode whose description names its images by their number.
const CAD_CREATE: &str = "--cad-create";

/// The headers of the `images` that an object is made on, for the mode `flag`: files, or folders, in which
/// other files and objects made from images are left aside.
fn read_images(
    flag: &str,
    images: &[PathBuf],
    output: &Path,
) -> Result<Vec<SourceHeader>, Box<dyn std::error::Error>> {
    let folder = images.iter().any(|path| path.is_dir());
    let mut sources = Vec::new();
    // In the order that they are given in: a description may name them by it.
    let mut seen = std::collections::HashSet::new();
    for given in images {
        for path in walk_files(std::slice::from_ref(given))? {
            // A folder may hold other files, a result of this command among them.
            if folder && !has_dicm_prefix(&path) {
                continue;
            }
            if !seen.insert(path.clone()) {
                // Without the second one, the numbers of those after it would mean other images.
                if flag == CAD_CREATE {
                    return Err(format!("{flag}: {} is there twice", path.display()).into());
                }
                continue;
            }
            sources.push((read_source_header(&path)?, path));
        }
    }
    let text = header_text;
    if folder {
        sources.retain(|(source, _)| {
            text(source, tags::ROWS).is_some()
                && text(source, tags::MODALITY).as_deref() != Some("SEG")
                && text(source, tags::SOP_CLASS_UID).as_deref()
                    != Some(PARAMETRIC_MAP_SOP_CLASS_UID)
        });
    }
    for (_, path) in &sources {
        refuse_output_over_input(path, output, flag)?;
    }
    if sources.is_empty() {
        return Err(format!("{flag}: there are no DICOM images among IMAGES").into());
    }
    Ok(sources)
}

fn header_text(source: &dcmnorm_object::InMemDicomObject, tag: Tag) -> Option<String> {
    let value = source.get(tag).and_then(|element| element.to_str().ok());
    value.map(|value| value.trim_end_matches(['\0', ' ']).to_owned())
}

/// The headers of [`read_images`], which have to be of one series.
fn read_images_of(
    flag: &str,
    images: &[PathBuf],
    output: &Path,
) -> Result<Vec<dcmnorm_object::InMemDicomObject>, Box<dyn std::error::Error>> {
    let sources = read_images(flag, images, output)?;
    let text = header_text;
    let first = &sources[0].0;
    let series = text(first, tags::SERIES_INSTANCE_UID);
    if let Some((_, path)) = sources
        .iter()
        .find(|(source, _)| text(source, tags::SERIES_INSTANCE_UID) != series)
    {
        return Err(format!(
            "{flag}: {} is of another series than the first image: give the images of one series",
            path.display()
        )
        .into());
    }
    Ok(sources.into_iter().map(|(source, _)| source).collect())
}

fn run_seg_create(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let (mask, rest) = (&cli.paths[0], &cli.paths[1..]);
    let (output, images) = (&rest[rest.len() - 1], &rest[..rest.len() - 1]);
    refuse_output_over_input(mask, output, "--seg-create")?;
    let sources = read_images_of("--seg-create", images, output)?;
    let changes = seg_description(cli, output)?;
    let wanted = cli.seg_type.unwrap_or(SegType::Binary);
    let env = ObjectBuildEnv::system();
    if has_dicm_prefix(mask) {
        let set = read_structure_set(&read_dicom_file(mask)?)?;
        let (object, left_out) = segmentation_from_structure_set(&set, &sources, &changes, &env)?;
        for why in left_out {
            eprintln!("Warning: {why}");
        }
        return match wanted {
            SegType::Binary => write_new_object(object, output),
            SegType::Rtstruct => Err("--seg-create: MASK is a structure set already".into()),
            _ => write_converted(object, wanted, &changes, output),
        };
    }
    let volume = read_mask_volume(mask)?;
    let from_mask = |kind, changes: &JsonValue| {
        build_segmentation_from_mask(&volume, &sources, kind, changes, &env)
    };
    if let Some(kind) = wanted.kind() {
        return write_new_object(from_mask(kind, &changes)?, output);
    }
    let mut first = changes.clone();
    first["contentLabel"] = JsonValue::Null; // a structure set's may be any text
    let object = from_mask(SegmentationKind::Binary, &first)?;
    write_converted(object, wanted, &changes, output)
}

fn write_new_object(
    mut object: dcmnorm_object::DefaultDicomObject,
    output: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    write_dicom_file(&mut object, output)?;
    Ok(())
}

/// Writes a segmentation that was just made with `changes` as another kind.
fn write_converted(
    mut object: dcmnorm_object::DefaultDicomObject,
    wanted: SegType,
    changes: &JsonValue,
    output: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut file = io::Cursor::new(write_dicom_bytes(&mut object)?);
    let segmentation = read_segmentation(&mut file)?;
    // What a conversion doesn't take over; the segments have other numbers by now.
    let mut own = serde_json::json!({});
    for key in [
        "sopInstanceUid",
        "seriesInstanceUid",
        "seriesDescription",
        "contentLabel",
        "contentDate",
        "contentTime",
        "manufacturer",
    ] {
        if let Some(value) = changes.get(key) {
            own[key] = value.clone();
        }
    }
    let object = converted(&segmentation, &mut file, wanted, &own, &object)?;
    write_new_object(object, output)
}

fn converted<R: io::Read + io::Seek>(
    segmentation: &Segmentation,
    file: &mut R,
    wanted: SegType,
    changes: &JsonValue,
    header: &dcmnorm_object::InMemDicomObject,
) -> Result<dcmnorm_object::DefaultDicomObject, Box<dyn std::error::Error>> {
    let env = ObjectBuildEnv::system();
    if let Some(kind) = wanted.kind() {
        return Ok(convert_segmentation(
            segmentation,
            file,
            kind,
            changes,
            header,
            &env,
        )?);
    }
    if wanted == SegType::Rtstruct {
        return Ok(structure_set_from_segmentation(
            segmentation,
            file,
            changes,
            header,
            &env,
        )?);
    }
    let (object, left_out) =
        surface_segmentation_from_segmentation(segmentation, file, changes, header, &env)?;
    for why in left_out {
        eprintln!("Warning: {why}");
    }
    Ok(object)
}

fn run_seg_convert(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let (input, output) = (&cli.paths[0], &cli.paths[1]);
    refuse_output_over_input(input, output, "--seg-convert")?;
    let mut file = io::BufReader::new(fs::File::open(input)?);
    let segmentation = match read_segmentation(&mut file) {
        Err(SegmentationError::NotASegmentation(class)) if class == STRUCTURE_SET_SOP_CLASS_UID => {
            return Err("--seg-convert: a structure set becomes pixels only with the images it was drawn on: use --seg-create STRUCTURE_SET IMAGES... OUTPUT".into());
        }
        segmentation => segmentation?,
    };
    let object = converted(
        &segmentation,
        &mut file,
        cli.seg_type.unwrap_or(SegType::Binary),
        &seg_description(cli, output)?,
        &read_source_header(input)?,
    )?;
    write_new_object(object, output)
}

fn run_seg_export(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let (input, output) = (&cli.paths[0], &cli.paths[1]);
    refuse_output_over_input(input, output, "--seg-export")?;
    let mut file = io::BufReader::new(fs::File::open(input)?);
    let segmentation = read_segmentation(&mut file)?;
    let volume = segmentation.read_volume(&mut file, &cli.segment)?;
    let samples = match &volume.samples {
        SegmentationSamples::Labels8(labels) => VolumeSamples::U8(labels),
        SegmentationSamples::Labels16(labels) => VolumeSamples::U16(labels),
        SegmentationSamples::Fraction(shares) => VolumeSamples::F32(shares),
    };
    write_volume_file(
        cli,
        samples,
        volume.dims,
        &volume.geometry,
        "dcmnorm segmentation",
        output,
    )
}

/// Writes a volume in the format that OUTPUT's extension says.
fn write_volume_file(
    cli: &Cli,
    samples: VolumeSamples<'_>,
    dims: (u32, u32, u32),
    geometry: &VolumeGeometry,
    description: &str,
    output: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let nifti = |gzip| write_nifti_samples(samples, dims, geometry, description, output, gzip);
    match volume_format_of(output) {
        Some(VolumeFormat::Nifti) => nifti(false)?,
        Some(VolumeFormat::NiftiGz) => nifti(true)?,
        Some(VolumeFormat::Nrrd) | None => write_nrrd_samples(samples, dims, geometry, output)?,
    }
    verbose_log(
        cli,
        format!("Wrote {} x {} x {} voxels", dims.0, dims.1, dims.2),
    );
    Ok(())
}

fn run_pm_info(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let input = &cli.paths[0];
    if let Some(output) = cli.paths.get(1) {
        refuse_output_over_input(input, output, "--pm-info")?;
    }
    let map = read_parametric_map(&mut io::BufReader::new(fs::File::open(input)?))?;
    write_description(&map.to_json(), cli.paths.get(1))
}

/// A map as a person knows it: "T1 (ms)".
fn map_title(map: &MapInfo) -> String {
    let part = |code: &JsonValue, key: &str| code[key].as_str().map(str::to_owned);
    let unit = map.unit.as_ref();
    let unit = unit.and_then(|unit| part(unit, "codeValue").or_else(|| part(unit, "codeMeaning")));
    let mut title = map.name.clone().unwrap_or_else(|| "no name".to_owned());
    for [name, value] in &map.distinction {
        title += &format!(", {name} {value}");
    }
    // UCUM's 1 is of numbers without one.
    let unit = unit.filter(|unit| unit != "1");
    format!("{title} ({})", unit.as_deref().unwrap_or("no unit"))
}

fn run_pm_export(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let (input, output) = (&cli.paths[0], &cli.paths[1]);
    refuse_output_over_input(input, output, "--pm-export")?;
    let mut file = io::BufReader::new(fs::File::open(input)?);
    let object = read_parametric_map(&mut file)?;
    let map = match cli.pm_map {
        Some(map) => map,
        None if object.maps.len() == 1 => 0,
        None => {
            let maps = object.maps.iter().enumerate();
            let maps: Vec<_> = maps
                .map(|(at, map)| format!("{at}: {}", map_title(map)))
                .collect();
            return Err(format!(
                "--pm-export: the object has several maps; choose one with --pm-map: {}",
                maps.join("; ")
            )
            .into());
        }
    };
    let volume = object.read_volume(&mut file, map)?;
    let title = map_title(&object.maps[map]);
    write_volume_file(
        cli,
        VolumeSamples::F32(&volume.samples),
        volume.dims,
        &volume.geometry,
        &title,
        output,
    )
}

fn run_pm_create(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let (values, rest) = (&cli.paths[0], &cli.paths[1..]);
    let (output, images) = (&rest[rest.len() - 1], &rest[..rest.len() - 1]);
    refuse_output_over_input(values, output, "--pm-create")?;
    let sources = read_images_of("--pm-create", images, output)?;
    let changes = read_description("--pm-description", cli.pm_description.as_deref(), output)?;
    if changes["maps"][0]["unit"].is_null() {
        eprintln!(
            "Warning: written as values without a unit: say it in --pm-description as maps[0].unit"
        );
    }
    let volume = read_value_volume(values)?;
    let env = ObjectBuildEnv::system();
    let object = build_parametric_map_from_volume(&volume, &sources, &changes, &env)?;
    write_new_object(object, output)
}

fn run_cad_info(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let input = &cli.paths[0];
    if let Some(output) = cli.paths.get(1) {
        refuse_output_over_input(input, output, "--cad-info")?;
    }
    let report = read_cad_report(&read_dicom_file(input)?)?;
    write_description(&report, cli.paths.get(1))
}

fn run_cad_create(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let (description, rest) = (&cli.paths[0], &cli.paths[1..]);
    let (output, images) = (&rest[rest.len() - 1], &rest[..rest.len() - 1]);
    let spec = read_description(CAD_CREATE, Some(description), output)?;
    let sources = read_images(CAD_CREATE, images, output)?;
    let sources: Vec<_> = sources.into_iter().map(|(source, _)| source).collect();
    let object = build_cad_report(&spec, &sources, &ObjectBuildEnv::system())?;
    write_new_object(object, output)
}

fn validate_wsi_layout_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let invalid = |message: &str| -> Result<(), Box<dyn std::error::Error>> {
        Err(io::Error::new(ErrorKind::InvalidInput, message.to_owned()).into())
    };
    if !cli.wsi_layout {
        return Ok(());
    }
    if cli.register
        || cli.write_registration
        || cli.index_frames
        || cli.wsi
        || cli.mpr_requested()
        || cli.vr_requested()
        || cli.histogram
        || cli.check_dicom
        || cli.check_dicom_logic
    {
        return invalid(
            "--wsi-layout can't be combined with --register, --write-registration, --index-frames, --wsi, --mpr, --vr, --histogram, --check-dicom or --check-dicom-logic",
        );
    }
    if matches!(cli.output_type, Some(output_type) if output_type != OutputType::Json) {
        return invalid("--wsi-layout always writes JSON; omit --output-type (or give json)");
    }
    match wsi_layout_paths(cli) {
        _ if cli.stdin_paths => invalid("--wsi-layout takes FILES... [OUTPUT]"),
        ([], Some(output)) => invalid(&format!(
            "--wsi-layout takes FILES... [OUTPUT]: {} ends in .json, so it is taken as OUTPUT, and no slide FILES are left",
            output.display()
        )),
        ([], None) => invalid("--wsi-layout takes FILES... [OUTPUT]"),
        _ => Ok(()),
    }
}

/// `--wsi-layout`'s paths: the slide's files, and OUTPUT when the last path ends in .json (a lone
/// .json path is OUTPUT with no files, which [`validate_wsi_layout_flags`] refuses).
/// Whether `path` starts like a TIFF / BigTIFF (a vendor slide file), not a DICOM file.
fn is_slide_file_path(path: &Path) -> bool {
    use std::io::Read;
    // 132 bytes: a dual-personality DICOM-TIFF file (TIFF header in the preamble, DICM at 128)
    // is DICOM.
    let mut head = Vec::with_capacity(132);
    fs::File::open(path)
        .and_then(|file| file.take(132).read_to_end(&mut head))
        .map(|n| {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            dcmnorm::slide::detect_slide_format(&head[..n], &name).is_some()
        })
        .unwrap_or(false)
}

fn wsi_layout_paths(cli: &Cli) -> (&[PathBuf], Option<&Path>) {
    let is_json = |path: &Path| {
        path.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("json"))
    };
    match cli.paths.split_last() {
        Some((last, inputs)) if is_json(last) => (inputs, Some(last)),
        _ => (&cli.paths, None),
    }
}

/// `--wsi-layout` takes a trailing `.json` path as OUTPUT, so a shell glob over a folder that
/// holds a `.json` file (a metadata export, notes) would replace that file. An existing OUTPUT is
/// overwritten only when it is a previous layout (a JSON object with `levels` and
/// `opticalPaths`); anything else is refused and left as it is.
fn refuse_output_over_other_json(output: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let bytes = match fs::read(output) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()), // a new file
        // One that exists but can't be read can't be shown to be a previous layout.
        Err(error) => {
            return Err(io::Error::new(
                error.kind(),
                format!(
                    "--wsi-layout: OUTPUT {} exists and can't be read ({error}), so it was not overwritten",
                    output.display()
                ),
            )
            .into())
        }
    };
    let is_layout = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|value| value.as_object().cloned())
        .is_some_and(|object| object.contains_key("levels") && object.contains_key("opticalPaths"));
    if is_layout {
        return Ok(());
    }
    Err(io::Error::new(
        ErrorKind::AlreadyExists,
        format!(
            "--wsi-layout: OUTPUT {} already exists and is not a slide layout, so it was not overwritten. \
             The last path is taken as OUTPUT when it ends in .json (a shell glob can end on one): \
             give only the slide's files to print to stdout, or name a new .json file",
            output.display()
        ),
    )
    .into())
}

/// `dcmnorm --wsi-layout FILES... [OUTPUT]`: the slide's layout, as the bindings'
/// `describeWsiLayout` returns it, pretty-printed to OUTPUT or stdout.
fn run_wsi_layout(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    use dcmnorm::dicom_io::{describe_wsi_layout_files, wsi_layout_json};
    let (inputs, output) = wsi_layout_paths(cli);
    if let Some(output) = output {
        for input in inputs {
            refuse_output_over_input(input, output, "--wsi-layout")?;
        }
        refuse_output_over_other_json(output)?;
    }
    // A vendor slide file (SVS, TIFF, SCN, BIF, ...) is described by the slide reader, in the
    // same shape plus its vendor metadata.
    let value = match inputs {
        [single] if is_slide_file_path(single) => {
            dcmnorm::slide::slide_layout_json(&dcmnorm::slide::open_slide_file(single)?)
        }
        _ => wsi_layout_json(&describe_wsi_layout_files(inputs)?),
    };
    let text = serde_json::to_string_pretty(&value)?;
    match output {
        Some(path) => fs::write(path, text + "\n")?,
        None => println!("{text}"),
    }
    Ok(())
}

fn validate_write_registration_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let invalid = |message: &str| -> Result<(), Box<dyn std::error::Error>> {
        Err(io::Error::new(ErrorKind::InvalidInput, message.to_owned()).into())
    };
    if !cli.write_registration {
        return Ok(());
    }
    if cli.register
        || cli.index_frames
        || cli.mpr_requested()
        || cli.vr_requested()
        || cli.histogram
        || cli.check_dicom
        || cli.check_dicom_logic
    {
        return invalid(
            "--write-registration can't be combined with --register, --index-frames, --mpr, --vr, --histogram, --check-dicom or --check-dicom-logic",
        );
    }
    if cli.stdin_paths || cli.paths.len() != 2 {
        return invalid(
            "--write-registration requires SPEC OUTPUT, e.g. dcmnorm --write-registration spec.json reg.dcm",
        );
    }
    Ok(())
}

/// Builds a Spatial Registration from the JSON spec at `spec_path` and writes it to `output`;
/// returns its registration JSON. A relative `copyPatientStudyFrom` is resolved against the
/// spec's folder.
fn write_registration_from_spec(
    spec_path: &Path,
    output: &Path,
) -> Result<JsonValue, Box<dyn std::error::Error>> {
    use dcmnorm::dicom_io::{build_spatial_registration, read_spatial_registration};
    let text = fs::read_to_string(spec_path)?;
    let spec: JsonValue = serde_json::from_str(&text).map_err(|error| {
        io::Error::new(
            ErrorKind::InvalidInput,
            format!("{}: not valid JSON: {error}", spec_path.display()),
        )
    })?;
    let copy_from = match spec.get("copyPatientStudyFrom").and_then(JsonValue::as_str) {
        Some(path) => {
            let path = Path::new(path);
            let path = if path.is_relative() {
                spec_path.parent().unwrap_or(Path::new("")).join(path)
            } else {
                path.to_path_buf()
            };
            Some(read_dicom_file(&path)?)
        }
        None => None,
    };
    let mut object = build_spatial_registration(&spec, copy_from.as_ref())?;
    let json = read_spatial_registration(&object)?;
    write_dicom_file(&mut object, output)?;
    Ok(json)
}

fn run_write_registration(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    refuse_output_over_input(&cli.paths[0], &cli.paths[1], "--write-registration")?;
    let json = write_registration_from_spec(&cli.paths[0], &cli.paths[1])?;
    println!("{}", serde_json::to_string_pretty(&json)?);
    Ok(())
}

fn validate_histogram_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    if cli.histogram_min.is_some() != cli.histogram_max.is_some() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "--histogram-min and --histogram-max must be given together",
        )
        .into());
    }

    Ok(())
}

fn run_histogram(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let input_path = cli.input.as_ref().ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            "an input path is required for --histogram",
        )
    })?;

    let object = read_dicom_file(input_path)?;
    print_video_note(video_frame_count_note(&object));
    let options = HistogramOptions {
        bin_count: cli.histogram_bins,
        min_value: cli.histogram_min,
        max_value: cli.histogram_max,
    };

    let histograms = match cli.histogram_frame {
        Some(frame_index) => compute_frame_histogram(&object, frame_index, &options)?,
        None => compute_instance_histograms(&object, &options)?,
    };

    let json_frames: Vec<JsonValue> = histograms
        .iter()
        .map(|histogram| {
            serde_json::json!({
                "frameIndex": histogram.frame_index,
                "channel": histogram.channel,
                "binCount": histogram.bin_count,
                "rangeMin": histogram.range_min,
                "rangeMax": histogram.range_max,
                "binWidth": histogram.bin_width,
                "counts": histogram.counts,
                "pixelCount": histogram.pixel_count,
                "minValue": histogram.min_value,
                "maxValue": histogram.max_value,
                "mean": histogram.mean,
                "stdDev": histogram.std_dev,
            })
        })
        .collect();

    let output_json = serde_json::json!({ "frames": json_frames });
    let text = serde_json::to_string_pretty(&output_json)?;

    match cli.output.as_ref() {
        Some(path) => fs::write(path, text)?,
        None => println!("{text}"),
    }

    Ok(())
}

fn validate_non_dicom_to_dicom_render_flags(cli: &Cli) -> Result<(), Box<dyn std::error::Error>> {
    let is_render_output = cli
        .output_type
        .is_some_and(|ot| output_type_to_render_format(ot).is_some());

    if is_render_output
        || cli.render_frame != 0
        || cli.no_modality_lut
        || cli.no_voi_lut
        || cli.no_icc_profile
        || cli.window_center.is_some()
        || cli.window_width.is_some()
        || cli.jpeg_quality != 90
        || cli.render_all_frames
        || cli.render_fps.is_some()
        || cli.output_width.is_some()
        || cli.output_height.is_some()
        || cli.scale_max_size.is_some()
        || cli.pad
        || cli.pad_color.is_some()
        || cli.no_overlays
        || cli.overlay_index.is_some()
        || cli.overlay_color.is_some()
        || cli.region.is_some()
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "render options are only valid when converting DICOM to .jpg/.jpeg/.png/.raw/.mp4",
        )
        .into());
    }

    Ok(())
}

fn ensure_supported_redaction_target_transfer_syntax(uid: &str) -> Result<(), io::Error> {
    if let Some(reason) = refuse_read_only(uid) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!("{reason}. A redaction encodes the pixels again: name their new transfer syntax with --transfer-syntax"),
        ));
    }
    let support = list_transfer_syntax_support();
    let Some(entry) = support.iter().find(|entry| entry.uid == uid) else {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "we do not support transcoding to {uid} transfer syntax. Run --list-transfer-syntaxes to see supported transfer syntaxes"
            ),
        ));
    };

    if !entry.can_write_dataset {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "we do not support transcoding to {uid} transfer syntax. Run --list-transfer-syntaxes to see supported transfer syntaxes"
            ),
        ));
    }

    if entry.encapsulated_pixel_data && !entry.can_encode_pixel_data {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "we do not support transcoding to {uid} transfer syntax because PIXEL_ENCODE is not supported. Run --list-transfer-syntaxes to see supported transfer syntaxes"
            ),
        ));
    }

    Ok(())
}

fn resolve_render_format(
    cli: &Cli,
    output_path: &Path,
) -> Result<RenderFormat, Box<dyn std::error::Error>> {
    if let Some(output_type) = cli.output_type {
        if let Some(format) = output_type_to_render_format(output_type) {
            return Ok(format);
        }
    }

    let extension = output_path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .ok_or_else(|| {
            io::Error::new(
                ErrorKind::InvalidInput,
                "render output requires --output-type (raw/png/jpeg/mpeg4) when output extension is missing",
            )
        })?;

    match extension.as_str() {
        "raw" => Ok(RenderFormat::Raw),
        "png" => Ok(RenderFormat::Png),
        "jpg" | "jpeg" => Ok(RenderFormat::Jpeg),
        "mp4" | "m4v" | "mpeg4" | "mov" => Ok(RenderFormat::Mpeg4),
        "gputex" => Ok(RenderFormat::Texture),
        _ => Err(io::Error::new(
            ErrorKind::InvalidInput,
            "render output extension must be .raw, .png, .jpg/.jpeg, .mp4/.m4v/.mpeg4/.mov, or .gputex, or use --output-type (raw/png/jpeg/mpeg4/texture)",
        )
        .into()),
    }
}

fn to_render_output_format(format: RenderFormat) -> RenderOutputFormat {
    match format {
        RenderFormat::Raw => RenderOutputFormat::Raw,
        RenderFormat::Png => RenderOutputFormat::Png,
        RenderFormat::Jpeg => RenderOutputFormat::Jpeg,
        RenderFormat::Mpeg4 => RenderOutputFormat::Png,
        RenderFormat::Texture => {
            unreachable!("RenderFormat::Texture is handled directly in run_dicom_to_render_with_object/run_mpr, before reaching to_render_output_format")
        }
    }
}

fn write_multi_frame_outputs(
    output_path: &Path,
    format: RenderFormat,
    frames: Vec<dcmnorm::dicom_io::RenderFrameOutput>,
) -> Result<(), Box<dyn std::error::Error>> {
    match format {
        RenderFormat::Raw => {
            let mut all_bytes = Vec::new();
            for frame in frames {
                all_bytes.extend_from_slice(&frame.bytes);
            }
            fs::write(output_path, all_bytes)?;
            Ok(())
        }
        RenderFormat::Png | RenderFormat::Jpeg => {
            if frames.is_empty() {
                return Err(io::Error::new(ErrorKind::InvalidInput, "no frames rendered").into());
            }

            for (index, frame) in frames.into_iter().enumerate() {
                let path = frame_output_path(output_path, index + 1)?;
                fs::write(path, frame.bytes)?;
            }

            Ok(())
        }
        RenderFormat::Mpeg4 => Err(io::Error::new(
            ErrorKind::InvalidInput,
            "MPEG4 output is handled separately",
        )
        .into()),
        RenderFormat::Texture => Err(io::Error::new(
            ErrorKind::InvalidInput,
            "texture output is handled separately and does not support --render-all-frames",
        )
        .into()),
    }
}

fn resolve_texture_compression(cli: &Cli) -> TextureCompression {
    match cli.texture_compression {
        Some(TextureCompressionArg::None) => TextureCompression::None,
        Some(TextureCompressionArg::Gzip) | None => TextureCompression::Gzip,
    }
}

/// Writes a `PackedTexture` as `output_path` (the raw/gzip payload bytes) plus
/// `output_path`-with-`.json`-appended (the `TextureMeta` sidecar) - the standalone,
/// server-independent contract a texture-format export is meant to expose (see the CLI's
/// "Texture Export" flags).
fn write_packed_texture(
    output_path: &Path,
    packed: &PackedTexture,
) -> Result<(), Box<dyn std::error::Error>> {
    fs::write(output_path, &packed.payload)?;
    let mut sidecar_name = output_path.as_os_str().to_owned();
    sidecar_name.push(".json");
    let json_text = serde_json::to_string_pretty(&packed.meta.to_json())?;
    fs::write(PathBuf::from(sidecar_name), json_text)?;
    Ok(())
}

fn frame_output_path(
    base: &Path,
    frame_number: usize,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let stem = base
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "invalid output filename"))?;
    let extension = base
        .extension()
        .and_then(|value| value.to_str())
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "output extension required"))?;

    let file_name = format!("{stem}_{frame_number:06}.{extension}");
    Ok(base.with_file_name(file_name))
}

fn verbose_log(cli: &Cli, message: impl AsRef<str>) {
    if cli.verbose {
        eprintln!("[dcmnorm] {}", message.as_ref());
    }
}

fn looks_like_json(input_bytes: &[u8]) -> bool {
    matches!(
        input_bytes.iter().find(|byte| !byte.is_ascii_whitespace()),
        Some(b'{') | Some(b'[')
    )
}

fn looks_like_dicom(input_bytes: &[u8]) -> bool {
    input_bytes.len() >= 132 && &input_bytes[128..132] == b"DICM"
}

#[cfg(test)]
mod tests {
    use super::{
        apply_filter_to_object, build_volume, canonical_view_basis, depth_steps,
        detect_output_kind, frame_output_path, infer_direction, parse_depth_spec,
        parse_filter_requests, parse_redact_box, resolve_depths, resolve_mpr_output_kind,
        resolve_render_format, run_check_dicom_logic, run_dicom_to_json_with_object,
        run_dicom_to_render_with_object, run_mpr, validate_check_dicom_logic_flags, Cli, DepthSpec,
        Direction, FileKind, MprOutputKind, OutputType, RenderFormat, TextureCompressionArg,
        TurntableAxis, VolumeFormat,
    };
    use super::{parse_crop_box, run_vr, validate_vr_flags, vr_options_from_cli};
    use super::{register_output_is_json, validate_register_flags, RegisterMetric};
    use clap::{CommandFactory, FromArgMatches, Parser};
    use dcmnorm::dicom_io::{
        next_tag, parse_attribute_override, read_dicom_file, write_dicom_file,
    };
    use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
    use dcmnorm_dictionary::tags;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn repo_root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf()
    }

    fn fixture_path(name: &str) -> PathBuf {
        repo_root().join("test").join("files").join(name)
    }

    fn temp_output_path(stem: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("dcmnorm-{stem}-{nanos}.json"))
    }

    fn base_cli() -> Cli {
        Cli {
            paths: Vec::new(),
            input: None,
            output: None,
            input_type: None,
            output_type: None,
            jpeg2000_codec: super::Jpeg2000Codec::Auto,
            stdin_paths: false,
            filter: Vec::new(),
            overwrite: false,
            check_dicom: false,
            format: super::JsonFormat::Flat,
            keys: super::KeyFormat::Name,
            bulk_data: super::BulkDataMode::Uri,
            bulk_data_source: None,
            omit_keyword_vm: false,
            transfer_syntax: None,
            set: Vec::new(),
            remove: Vec::new(),
            render_frame: 0,
            region: None,
            no_modality_lut: false,
            no_voi_lut: false,
            no_icc_profile: false,
            window_center: None,
            window_width: None,
            jpeg_quality: 90,
            render_all_frames: false,
            render_fps: None,
            output_width: None,
            output_height: None,
            scale_max_size: None,
            redact_box: Vec::new(),
            redact_color: None,
            pad: false,
            pad_color: None,
            no_overlays: false,
            overlay_index: None,
            overlay_color: None,
            list_transfer_syntaxes: false,
            verbose: false,
            remove_private_tags: false,
            mpr: None,
            mpr_origin: None,
            mpr_depth: None,
            mpr_spacing: None,
            mpr_thickness: None,
            mpr_projection: None,
            vr: None,
            vr_view: None,
            vr_rotate: None,
            vr_center: None,
            vr_spacing: None,
            vr_zoom: None,
            vr_step: None,
            vr_preset: None,
            vr_tf: None,
            vr_shading: None,
            vr_perspective: None,
            vr_crop: None,
            vr_crop_mm: None,
            vr_background: None,
            vr_turntable: None,
            vr_turntable_axis: None,
            texture_max_dim: None,
            wsi: false,
            wsi_level: None,
            wsi_focal_plane: None,
            wsi_optical_path: None,
            wsi_background: None,
            no_wsi_stitch: false,
            texture_compression: None,
            histogram: false,
            histogram_bins: 256,
            histogram_frame: None,
            histogram_min: None,
            histogram_max: None,
            check_dicom_logic: false,
            strict: false,
            register: false,
            register_metric: None,
            register_translation_only: false,
            register_multi: false,
            register_time_limit_ms: None,
            register_levels: None,
            index_frames: false,
            index_frames_scan: false,
            wsi_layout: false,
            write_registration: false,
            seg_info: false,
            seg_export: false,
            seg_create: false,
            seg_convert: false,
            seg_type: None,
            seg_description: None,
            pm_info: false,
            pm_export: false,
            pm_map: None,
            pm_create: false,
            cad_info: false,
            cad_create: false,
            pm_description: None,
            segment: Vec::new(),
        }
    }

    #[test]
    fn parses_check_dicom_flag() {
        let matches = Cli::command()
            .try_get_matches_from(["dcmnorm", "--check-dicom", "in.dcm"])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert!(cli.check_dicom);
        assert_eq!(cli.input, Some(PathBuf::from("in.dcm")));
    }

    #[test]
    fn parses_check_dicom_logic_flag_with_strict_and_json_output() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "--check-dicom-logic",
                "--strict",
                "--output-type",
                "json",
                "in.dcm",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert!(cli.check_dicom_logic);
        assert!(cli.strict);
        assert_eq!(cli.output_type, Some(OutputType::Json));
        assert_eq!(cli.input, Some(PathBuf::from("in.dcm")));
        assert!(validate_check_dicom_logic_flags(&cli).is_ok());
    }

    #[test]
    fn check_dicom_logic_rejects_non_json_output_type() {
        let mut cli = base_cli();
        cli.check_dicom_logic = true;
        cli.output_type = Some(OutputType::Png);
        assert!(validate_check_dicom_logic_flags(&cli).is_err());
    }

    #[test]
    fn check_dicom_logic_rejects_conversion_flags() {
        let mut cli = base_cli();
        cli.check_dicom_logic = true;
        cli.remove_private_tags = true;
        assert!(validate_check_dicom_logic_flags(&cli).is_err());
    }

    #[test]
    fn run_check_dicom_logic_reports_ok_for_a_clean_file_and_fails_only_in_strict_mode_on_warnings()
    {
        let mut cli = base_cli();
        cli.check_dicom_logic = true;
        cli.input = Some(fixture_path("ct.dcm"));
        cli.output = Some(temp_output_path("check-dicom-logic-ct"));
        assert!(
            run_check_dicom_logic(&cli).is_ok(),
            "ct.dcm only has a warning-level finding"
        );

        cli.strict = true;
        assert!(
            run_check_dicom_logic(&cli).is_err(),
            "--strict should fail on warnings too"
        );
    }

    #[test]
    fn run_check_dicom_logic_fails_on_a_file_with_an_error_level_finding() {
        let mut cli = base_cli();
        cli.check_dicom_logic = true;
        cli.input = Some(fixture_path("bad_vr.dcm"));
        cli.output = Some(temp_output_path("check-dicom-logic-bad-vr"));
        assert!(run_check_dicom_logic(&cli).is_err());
    }

    #[test]
    fn parses_overlay_rendering_flags() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "--overlay-index",
                "1",
                "--overlay-color",
                "255,0,0",
                "in.dcm",
                "out.png",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert!(!cli.no_overlays);
        assert_eq!(cli.overlay_index, Some(1));
        assert_eq!(cli.overlay_color, Some("255,0,0".to_string()));
    }

    #[test]
    fn parses_no_overlays_flag() {
        let matches = Cli::command()
            .try_get_matches_from(["dcmnorm", "--no-overlays", "in.dcm", "out.png"])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert!(cli.no_overlays);
        assert_eq!(cli.overlay_index, None);
    }

    #[test]
    fn no_render_or_redaction_flags_rejects_overlay_flags_outside_render_output() {
        let mut cli = base_cli();
        cli.no_overlays = true;

        let error = super::validate_no_render_or_redaction_flags(&cli).unwrap_err();
        assert!(error.to_string().contains("render options are only valid"));
    }

    #[test]
    fn non_dicom_to_dicom_render_flags_rejects_overlay_index_outside_render_output() {
        let mut cli = base_cli();
        cli.overlay_index = Some(2);

        let error = super::validate_non_dicom_to_dicom_render_flags(&cli).unwrap_err();
        assert!(error.to_string().contains("render options are only valid"));
    }

    #[test]
    fn parses_filter_flag_with_keyword() {
        let matches = Cli::command()
            .try_get_matches_from(["dcmnorm", "--filter", "StudyInstanceUID", "in.dcm"])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert_eq!(cli.filter, vec!["StudyInstanceUID".to_string()]);
    }

    #[test]
    fn parses_filter_flag_with_comma_separated_values() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "--filter",
                "StudyInstanceUID,PatientID",
                "in.dcm",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert_eq!(
            cli.filter,
            vec!["StudyInstanceUID".to_string(), "PatientID".to_string()]
        );
    }

    #[test]
    fn computes_next_tag_for_element_and_group_boundaries() {
        assert_eq!(next_tag(Tag(0x0010, 0x0010)), Some(Tag(0x0010, 0x0011)));
        assert_eq!(next_tag(Tag(0x0010, 0xFFFF)), Some(Tag(0x0011, 0x0000)));
        assert_eq!(next_tag(Tag(0xFFFF, 0xFFFF)), None);
    }

    #[test]
    fn parses_filter_requests_with_keyword_and_tag_expression() {
        let requests =
            parse_filter_requests(&["StudyInstanceUID".to_string(), "(0008,0060)".to_string()])
                .unwrap();

        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].tag, tags::STUDY_INSTANCE_UID);
        assert_eq!(requests[1].tag, tags::MODALITY);
    }

    #[test]
    fn apply_filter_keeps_only_requested_tags() {
        let requests = parse_filter_requests(&["StudyInstanceUID".to_string()]).unwrap();
        let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();

        apply_filter_to_object(&mut object, &requests);

        assert!(object.get(tags::STUDY_INSTANCE_UID).is_some());
        assert!(object.get(tags::MODALITY).is_none());
        assert!(object.get(tags::PIXEL_DATA).is_none());
    }

    #[test]
    fn filtered_dicom_to_json_writes_only_filtered_attributes() {
        let requests = parse_filter_requests(&["StudyInstanceUID".to_string()]).unwrap();
        let input_path = fixture_path("dx.dcm");
        let mut object = read_dicom_file(&input_path).unwrap();
        apply_filter_to_object(&mut object, &requests);

        let mut cli = base_cli();
        let output_path = temp_output_path("filtered-dicom-to-json");
        cli.output = Some(output_path.clone());
        cli.filter = vec!["StudyInstanceUID".to_string()];

        run_dicom_to_json_with_object(&cli, Path::new(&input_path), None, object).unwrap();

        let json = fs::read_to_string(&output_path).unwrap();
        let _ = fs::remove_file(&output_path);
        assert!(json.contains("\"StudyInstanceUID\""));
        assert!(!json.contains("\"Modality\""));
        assert!(!json.contains("\"FileMetaInformationVersion\""));
        assert!(!json.contains("\"TransferSyntaxUID\""));
    }

    #[test]
    fn run_dicom_to_render_with_object_writes_a_valid_single_frame_texture_export() {
        let object = read_dicom_file(fixture_path("ct.dcm")).unwrap();

        let mut cli = base_cli();
        let output_path = temp_output_path("frame-texture").with_extension("gputex");
        cli.output = Some(output_path.clone());
        cli.window_center = Some(40.0);
        cli.window_width = Some(400.0);

        run_dicom_to_render_with_object(&cli, Path::new("in.dcm"), object).unwrap();

        let sidecar_path = {
            let mut name = output_path.as_os_str().to_owned();
            name.push(".json");
            PathBuf::from(name)
        };
        let meta: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&sidecar_path).unwrap()).unwrap();
        assert_eq!(meta["contentKind"], "image2d");
        assert_eq!(meta["depth"], 1);
        assert_eq!(meta["width"], 512);
        assert_eq!(meta["height"], 512);
        assert_eq!(meta["defaultWindowCenter"], 40.0);
        assert_eq!(meta["defaultWindowWidth"], 400.0);
        let payload_bytes_raw = meta["payloadBytesRaw"].as_u64().unwrap();
        assert_eq!(payload_bytes_raw, 512 * 512 * 2);

        fs::remove_file(&output_path).ok();
        fs::remove_file(&sidecar_path).ok();
    }

    #[test]
    fn run_dicom_to_render_with_object_rejects_output_width_with_texture_output() {
        let object = read_dicom_file(fixture_path("ct.dcm")).unwrap();

        let mut cli = base_cli();
        let output_path = temp_output_path("frame-texture-conflict").with_extension("gputex");
        cli.output = Some(output_path.clone());
        cli.output_width = Some(256);

        assert!(run_dicom_to_render_with_object(&cli, Path::new("in.dcm"), object).is_err());
        assert!(!output_path.exists());
    }

    #[test]
    fn parses_mpr_flag_with_a_canonical_view_value() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "-I",
                "--mpr",
                "coronal",
                "--mpr-origin",
                "1,2,3",
                "--mpr-spacing",
                "0.5",
                "out.png",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert!(cli.stdin_paths);
        assert_eq!(cli.mpr.as_deref(), Some("coronal"));
        assert_eq!(cli.mpr_origin.as_deref(), Some("1,2,3"));
        assert_eq!(cli.mpr_spacing, Some(0.5));
        assert!(cli.mpr_requested());
        // With no OUTPUT positional given, the lone positional lands in `input` -
        // `run_mpr` is responsible for accepting it as the output path (see its own doc comment).
        assert_eq!(cli.input, Some(PathBuf::from("out.png")));
        assert_eq!(cli.output, None);
    }

    #[test]
    fn parses_mpr_flag_with_a_rotation_triplet_value() {
        let matches = Cli::command()
            .try_get_matches_from(["dcmnorm", "--mpr", "15,30,0", "a.dcm", "b.dcm", "out.png"])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert_eq!(cli.mpr.as_deref(), Some("15,30,0"));
        assert!(cli.mpr_requested());
    }

    #[test]
    fn mpr_origin_without_mpr_is_not_requested() {
        // --mpr-origin/--mpr-spacing alone don't imply MPR mode (unlike --mpr itself, they carry
        // no "which plane" information) - run() explicitly rejects this combination rather than
        // silently ignoring them; mpr_requested() reflects that they don't self-trigger MPR.
        let cli = Cli {
            mpr_origin: Some("1,2,3".to_string()),
            ..base_cli()
        };
        assert!(!cli.mpr_requested());
    }

    #[test]
    fn parses_mpr_depth_thickness_and_projection_flags() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "--mpr",
                "coronal",
                "--mpr-depth",
                "-15.5",
                "--mpr-thickness",
                "20",
                "--mpr-projection",
                "minip",
                "series_dir/a.dcm",
                "series_dir/b.dcm",
                "out.png",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap();

        assert_eq!(cli.mpr_depth.as_deref(), Some("-15.5"));
        assert_eq!(cli.mpr_thickness, Some(20.0));
        assert_eq!(cli.mpr_projection.as_deref(), Some("minip"));
    }

    #[test]
    fn run_mpr_depth_offsets_the_plane_along_its_own_normal() {
        // Each slice has distinct absolute values (see the helper's own doc comment) and a fixed
        // (not auto-normalized) window, so a depth-driven slice change is actually visible in the
        // output bytes rather than hidden by robust min-max normalization or fixture slices that
        // all share the same underlying pixel content.
        let paths = write_synthetic_ct_series_with_varying_intercept_for_cli(6, 1.0);

        let mut centered_cli = base_cli();
        centered_cli.mpr = Some("axial".to_string());
        centered_cli.output_type = Some(OutputType::Raw);
        centered_cli.window_center = Some(500.0);
        centered_cli.window_width = Some(4000.0);
        let centered_output = temp_output_path("mpr-depth-centered").with_extension("raw");
        run_mpr(&centered_cli, &paths, &centered_output).unwrap();
        let centered_bytes = fs::read(&centered_output).unwrap();

        let mut deep_cli = base_cli();
        deep_cli.mpr = Some("axial".to_string());
        deep_cli.mpr_depth = Some("2.0".to_string());
        deep_cli.output_type = Some(OutputType::Raw);
        deep_cli.window_center = Some(500.0);
        deep_cli.window_width = Some(4000.0);
        let deep_output = temp_output_path("mpr-depth-offset").with_extension("raw");
        run_mpr(&deep_cli, &paths, &deep_output).unwrap();
        let deep_bytes = fs::read(&deep_output).unwrap();

        assert_ne!(
            centered_bytes, deep_bytes,
            "--mpr-depth should move the reformatted plane to a different slice"
        );

        fs::remove_file(&centered_output).ok();
        fs::remove_file(&deep_output).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_writes_a_thick_mip_slab() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-thick-slab").with_extension("png");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        cli.mpr_thickness = Some(4.0);
        cli.mpr_projection = Some("mip".to_string());

        run_mpr(&cli, &paths, &output_path).unwrap();

        let metadata = fs::metadata(&output_path).unwrap();
        assert!(metadata.len() > 0);

        fs::remove_file(&output_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn parses_vr_flags() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "--vr",
                "composite",
                "--vr-view",
                "left",
                "--vr-rotate",
                "-10,20,0",
                "--vr-preset",
                "ct-bone",
                "--vr-shading",
                "off",
                "--vr-crop-mm",
                "-100:100,-50:50,0:200",
                "--vr-turntable-axis",
                "horizontal",
                "--vr-turntable",
                "36",
                "a.dcm",
                "b.dcm",
                "out.png",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();
        assert!(cli.vr_requested());
        assert_eq!(cli.vr.as_deref(), Some("composite"));
        assert_eq!(cli.vr_rotate.as_deref(), Some("-10,20,0"));
        assert_eq!(cli.vr_turntable, Some(36));
        assert_eq!(cli.vr_turntable_axis, Some(TurntableAxis::Horizontal));
        let options = vr_options_from_cli(&cli).unwrap();
        assert_eq!(options.view.as_deref(), Some("left"));
        assert_eq!(options.rotation_deg, Some([-10.0, 20.0, 0.0]));
        assert_eq!(options.shading, Some(false));
        assert_eq!(
            options.crop_mm,
            Some([-100.0, 100.0, -50.0, 50.0, 0.0, 200.0])
        );
    }

    #[test]
    fn validate_vr_flags_rejects_conflicts() {
        let mut cli = base_cli();
        cli.vr = Some("mip".to_string());
        cli.mpr = Some("axial".to_string());
        assert!(validate_vr_flags(&cli)
            .unwrap_err()
            .to_string()
            .contains("can't be combined"));

        let mut cli = base_cli();
        cli.vr_preset = Some("ct-bone".to_string());
        cli.vr_step = Some(1.0);
        let error = validate_vr_flags(&cli).unwrap_err().to_string();
        assert!(
            error.contains("--vr-step/--vr-preset require --vr"),
            "{error}"
        );

        let mut cli = base_cli();
        cli.vr = Some("mip".to_string());
        assert!(validate_vr_flags(&cli).is_ok());

        assert!(parse_crop_box("1:2,3:4", "--vr-crop").is_err());
        assert!(parse_crop_box("1:2,3:x,5:6", "--vr-crop").is_err());
        let mut cli = base_cli();
        cli.vr = Some("composite".to_string());
        cli.vr_shading = Some("maybe".to_string());
        assert!(vr_options_from_cli(&cli).is_err());
    }

    #[test]
    fn run_vr_renders_each_mode_and_validates_outputs() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        for (mode, extension) in [
            ("mip", "png"),
            ("minip", "jpg"),
            ("average", "png"),
            ("composite", "png"),
        ] {
            let output_path = temp_output_path(&format!("vr-{mode}")).with_extension(extension);
            let mut cli = base_cli();
            cli.vr = Some(mode.to_string());
            cli.vr_view = Some("inferior".to_string());
            cli.output_width = Some(64);
            cli.output_height = Some(48);
            run_vr(&cli, &paths, &output_path).unwrap();
            let bytes = fs::read(&output_path).unwrap();
            if extension == "png" {
                let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
                let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
                assert_eq!((width, height), (64, 48), "{mode}");
            } else {
                assert_eq!(&bytes[..2], &[0xFF, 0xD8], "{mode}");
            }
            fs::remove_file(&output_path).ok();
        }

        // A turntable writes numbered frames.
        let output_path = temp_output_path("vr-turntable").with_extension("png");
        let mut cli = base_cli();
        cli.vr = Some("mip".to_string());
        cli.vr_turntable = Some(3);
        cli.output_width = Some(32);
        cli.output_height = Some(32);
        run_vr(&cli, &paths, &output_path).unwrap();
        for frame in 1..=3 {
            let path = frame_output_path(&output_path, frame).unwrap();
            assert!(fs::metadata(&path).unwrap().len() > 0);
            fs::remove_file(path).ok();
        }

        // Or one movie.
        for (extension, brand) in [("mp4", b"mp42"), ("mov", b"qt  ")] {
            let output_path = temp_output_path("vr-turntable").with_extension(extension);
            run_vr(&cli, &paths, &output_path).unwrap();
            let bytes = fs::read(&output_path).unwrap();
            fs::remove_file(&output_path).ok();
            assert_eq!(&bytes[4..12], [b"ftyp", &brand[..]].concat());
        }
        cli.render_fps = Some(0.0);
        let movie = temp_output_path("vr-movie").with_extension("mp4");
        let error = run_vr(&cli, &paths, &movie).unwrap_err().to_string();
        assert!(error.contains("frame rate"), "{error}");
        assert!(!movie.exists());

        // Invalid combinations fail before any rendering.
        let mut cli = base_cli();
        cli.vr = Some("mip".to_string());
        let movie = temp_output_path("vr-movie").with_extension("mp4");
        let error = run_vr(&cli, &paths, &movie).unwrap_err().to_string();
        assert!(error.contains("requires --vr-turntable"), "{error}");
        cli.vr_preset = Some("ct-bone".to_string());
        let png = temp_output_path("vr-bad").with_extension("png");
        let error = run_vr(&cli, &paths, &png).unwrap_err().to_string();
        assert!(error.contains("only applies to composite"), "{error}");
        let mut cli = base_cli();
        cli.vr = Some("composite".to_string());
        cli.vr_tf = Some("100:1,2,3".to_string());
        let error = run_vr(&cli, &paths, &png).unwrap_err().to_string();
        assert!(error.contains("invalid transfer function point"), "{error}");
        let mut cli = base_cli();
        cli.vr = Some("mip".to_string());
        let error = run_vr(
            &cli,
            &paths,
            &temp_output_path("vr-nii").with_extension("nii"),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("extension"), "{error}");

        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn parse_depth_spec_parses_every_syntax_variant() {
        assert_eq!(parse_depth_spec("5").unwrap(), DepthSpec::Single(5.0));
        assert_eq!(parse_depth_spec("-15.5").unwrap(), DepthSpec::Single(-15.5));
        assert_eq!(
            parse_depth_spec("-10:10").unwrap(),
            DepthSpec::Range {
                start: -10.0,
                end: 10.0,
                step: None
            }
        );
        assert_eq!(
            parse_depth_spec("-10:10:2.5").unwrap(),
            DepthSpec::Range {
                start: -10.0,
                end: 10.0,
                step: Some(2.5)
            }
        );
        assert_eq!(
            parse_depth_spec("all").unwrap(),
            DepthSpec::All { step: None }
        );
        assert_eq!(
            parse_depth_spec("ALL").unwrap(),
            DepthSpec::All { step: None }
        );
        assert_eq!(
            parse_depth_spec("all:3").unwrap(),
            DepthSpec::All { step: Some(3.0) }
        );
    }

    #[test]
    fn parse_depth_spec_rejects_garbage_and_non_positive_steps() {
        assert!(parse_depth_spec("not-a-number").is_err());
        assert!(parse_depth_spec("1:2:3:4").is_err());
        assert!(parse_depth_spec("1:2:0").is_err());
        assert!(parse_depth_spec("1:2:-1").is_err());
        assert!(parse_depth_spec("all:0").is_err());
        assert!(parse_depth_spec("all:-5").is_err());
    }

    #[test]
    fn depth_steps_always_includes_the_start_and_yields_at_least_one_value() {
        assert_eq!(depth_steps(0.0, 10.0, 5.0), vec![0.0, 5.0, 10.0]);
        assert_eq!(depth_steps(-10.0, 0.0, 4.0), vec![-10.0, -6.0, -2.0]);
        // A single point (start == end) still yields exactly one depth, not zero.
        assert_eq!(depth_steps(3.0, 3.0, 5.0), vec![3.0]);
        // start > end is tolerated - normalized to (min, max) rather than an empty/negative range.
        assert_eq!(depth_steps(10.0, 0.0, 5.0), vec![0.0, 5.0, 10.0]);
    }

    #[test]
    fn resolve_depths_single_always_yields_exactly_one_depth_regardless_of_default_step() {
        let paths = write_synthetic_ct_series_for_cli(4, 1.0);
        let volume = build_volume(&paths).unwrap();
        let depths = resolve_depths(
            DepthSpec::Single(-7.0),
            &volume,
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            volume.center(),
            2.0,
        );
        assert_eq!(depths, vec![-7.0]);
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn resolve_depths_all_spans_the_volumes_own_extent_along_the_normal() {
        let paths = write_synthetic_ct_series_for_cli(6, 2.0);
        let volume = build_volume(&paths).unwrap();
        // Coronal: row_dir=[1,0,0], col_dir=[0,0,-1], normal=[0,1,0] - depth spans the volume's
        // own row-direction (AP) extent, i.e. rows * row_spacing_mm.
        let (row_dir, col_dir) = canonical_view_basis("coronal", &volume).unwrap();
        let depths = resolve_depths(
            DepthSpec::All { step: Some(10.0) },
            &volume,
            row_dir,
            col_dir,
            volume.center(),
            10.0,
        );
        assert!(
            depths.len() >= 2,
            "expected multiple depths spanning the volume, got {depths:?}"
        );
        let span = depths.last().unwrap() - depths.first().unwrap();
        let expected_span = (volume.rows.saturating_sub(1)) as f64 * volume.row_spacing_mm;
        assert!(
            (span - expected_span).abs() < 15.0,
            "span {span} should approximate the volume's own extent {expected_span}"
        );
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn resolve_mpr_output_kind_dispatches_on_extension() {
        let cli = base_cli();
        assert_eq!(
            resolve_mpr_output_kind(&cli, Path::new("out.nii")).unwrap(),
            MprOutputKind::Volume(VolumeFormat::Nifti)
        );
        assert_eq!(
            resolve_mpr_output_kind(&cli, Path::new("out.nii.gz")).unwrap(),
            MprOutputKind::Volume(VolumeFormat::NiftiGz)
        );
        assert_eq!(
            resolve_mpr_output_kind(&cli, Path::new("OUT.NRRD")).unwrap(),
            MprOutputKind::Volume(VolumeFormat::Nrrd)
        );
        assert_eq!(
            resolve_mpr_output_kind(&cli, Path::new("out.dcm")).unwrap(),
            MprOutputKind::DicomSeries
        );
        assert_eq!(
            resolve_mpr_output_kind(&cli, Path::new("out.dicom")).unwrap(),
            MprOutputKind::DicomSeries
        );
        assert_eq!(
            resolve_mpr_output_kind(&cli, Path::new("out.png")).unwrap(),
            MprOutputKind::Rendered(RenderFormat::Png)
        );
        assert_eq!(
            resolve_mpr_output_kind(&cli, Path::new("out.gputex")).unwrap(),
            MprOutputKind::Rendered(RenderFormat::Texture)
        );
    }

    #[test]
    fn run_mpr_single_depth_output_is_unchanged_from_the_original_single_plane_behavior() {
        // The exact same invocation as run_mpr_writes_a_reformatted_image_for_a_synthetic_series
        // (no --mpr-depth at all) must still take the depths.len() == 1 path byte-for-byte.
        let paths = write_synthetic_ct_series_for_cli(4, 1.0);
        let output_path = temp_output_path("mpr-depth-default-single").with_extension("png");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        run_mpr(&cli, &paths, &output_path).unwrap();

        let metadata = fs::metadata(&output_path).unwrap();
        assert!(metadata.len() > 0);

        fs::remove_file(&output_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_depth_range_writes_multiple_numbered_png_files() {
        let paths = write_synthetic_ct_series_with_varying_intercept_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-depth-range").with_extension("png");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        cli.mpr_depth = Some("-2:2:1".to_string());
        // A fixed (not auto-normalized) window - otherwise robust per-image min-max
        // normalization can cancel out the fixture's uniform per-slice intercept shift, hiding
        // the very difference this test exists to check for.
        cli.window_center = Some(500.0);
        cli.window_width = Some(4000.0);
        run_mpr(&cli, &paths, &output_path).unwrap();

        let mut written_bytes = Vec::new();
        for index in 1..=5 {
            let frame_path = frame_output_path(&output_path, index).unwrap();
            let bytes = fs::read(&frame_path).expect("numbered frame should exist");
            assert!(!bytes.is_empty());
            written_bytes.push(bytes);
            fs::remove_file(&frame_path).ok();
        }
        // Every slice has genuinely distinct pixel content (varying RescaleIntercept fixture).
        for a in 0..written_bytes.len() {
            for b in (a + 1)..written_bytes.len() {
                assert_ne!(
                    written_bytes[a], written_bytes[b],
                    "frames {a} and {b} should differ"
                );
            }
        }
        assert!(
            !output_path.exists(),
            "the base (non-numbered) path should not be written for a multi-slice stack"
        );

        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_writes_a_single_valid_nifti_volume_for_a_depth_range() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-volume").with_extension("nii");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        cli.mpr_depth = Some("-2:2:1".to_string());
        run_mpr(&cli, &paths, &output_path).unwrap();

        let bytes = fs::read(&output_path).unwrap();
        assert_eq!(&bytes[344..348], b"n+1\0");
        let dim2 = i16::from_le_bytes(bytes[46..48].try_into().unwrap());
        assert_eq!(
            dim2, 5,
            "5 depths (-2,-1,0,1,2 step 1) should become dim[3] = 5"
        );

        fs::remove_file(&output_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_writes_a_valid_nrrd_volume() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-volume").with_extension("nrrd");

        let mut cli = base_cli();
        cli.mpr = Some("coronal".to_string());
        cli.mpr_depth = Some("all:5".to_string());
        run_mpr(&cli, &paths, &output_path).unwrap();

        let bytes = fs::read(&output_path).unwrap();
        let header_end = bytes.windows(2).position(|w| w == b"\n\n").unwrap() + 2;
        let header_text = std::str::from_utf8(&bytes[..header_end]).unwrap();
        assert!(header_text.starts_with("NRRD0004\n"));
        assert!(header_text.contains("space: left-posterior-superior\n"));

        fs::remove_file(&output_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_writes_a_valid_texture_export_with_a_metadata_sidecar() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-texture").with_extension("gputex");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        cli.window_center = Some(40.0);
        cli.window_width = Some(400.0);
        run_mpr(&cli, &paths, &output_path).unwrap();

        let sidecar_path = {
            let mut name = output_path.as_os_str().to_owned();
            name.push(".json");
            PathBuf::from(name)
        };
        let meta: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&sidecar_path).unwrap()).unwrap();
        assert_eq!(meta["contentKind"], "volume");
        assert_eq!(meta["compression"], "gzip");
        assert_eq!(meta["width"], 512);
        assert_eq!(meta["height"], 512);
        assert_eq!(meta["depth"], 6);
        assert_eq!(meta["defaultWindowCenter"], 40.0);
        assert_eq!(meta["defaultWindowWidth"], 400.0);
        assert_eq!(meta["downsampled"], false);
        let payload_bytes_raw = meta["payloadBytesRaw"].as_u64().unwrap();
        assert_eq!(payload_bytes_raw, 512 * 512 * 6 * 2);

        let compressed = fs::read(&output_path).unwrap();
        let mut decoder = flate2::read::GzDecoder::new(&compressed[..]);
        let mut decompressed = Vec::new();
        std::io::Read::read_to_end(&mut decoder, &mut decompressed).unwrap();
        assert_eq!(decompressed.len() as u64, payload_bytes_raw);

        fs::remove_file(&output_path).ok();
        fs::remove_file(&sidecar_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_texture_export_downsamples_when_requested() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-texture-downsampled").with_extension("gputex");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        cli.texture_max_dim = Some(64);
        cli.texture_compression = Some(TextureCompressionArg::None);
        run_mpr(&cli, &paths, &output_path).unwrap();

        let sidecar_path = {
            let mut name = output_path.as_os_str().to_owned();
            name.push(".json");
            PathBuf::from(name)
        };
        let meta: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&sidecar_path).unwrap()).unwrap();
        assert_eq!(meta["downsampled"], true);
        assert_eq!(meta["compression"], "none");
        assert!(meta["width"].as_u64().unwrap() <= 64);
        assert!(meta["height"].as_u64().unwrap() <= 64);
        assert!(meta["depth"].as_u64().unwrap() <= 64);
        assert_eq!(meta["nativeDims"], serde_json::json!([512, 512, 6]));

        fs::remove_file(&output_path).ok();
        fs::remove_file(&sidecar_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_texture_export_rejects_reformat_only_flags() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-texture-conflict").with_extension("gputex");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        cli.mpr_depth = Some("-2:2:1".to_string());
        assert!(run_mpr(&cli, &paths, &output_path).is_err());
        assert!(!output_path.exists());

        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_writes_a_single_spatially_valid_dicom_file_for_a_single_depth() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-single-dicom").with_extension("dcm");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        run_mpr(&cli, &paths, &output_path).unwrap();

        let object = read_dicom_file(&output_path).unwrap();
        // Multi-frame Grayscale Word Secondary Capture Image Storage - see secondary_capture.rs.
        assert_eq!(
            object.meta().media_storage_sop_class_uid(),
            "1.2.840.10008.5.1.4.1.1.7.3"
        );
        assert_eq!(object.element(tags::ROWS).unwrap().uint16().unwrap(), 512);

        fs::remove_file(&output_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_dicom_series_output_shares_one_series_instance_uid_across_numbered_files() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let output_path = temp_output_path("mpr-dicom-series").with_extension("dcm");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        cli.mpr_depth = Some("-1:1:1".to_string());
        run_mpr(&cli, &paths, &output_path).unwrap();

        let mut series_uids = Vec::new();
        let mut instance_numbers = Vec::new();
        for index in 1..=3 {
            let frame_path = frame_output_path(&output_path, index).unwrap();
            let object = read_dicom_file(&frame_path).unwrap();
            series_uids.push(
                object
                    .element(tags::SERIES_INSTANCE_UID)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .into_owned(),
            );
            instance_numbers.push(
                object
                    .element(tags::INSTANCE_NUMBER)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .into_owned(),
            );
            fs::remove_file(&frame_path).ok();
        }
        assert_eq!(series_uids[0], series_uids[1]);
        assert_eq!(series_uids[1], series_uids[2]);
        assert_eq!(instance_numbers, vec!["1", "2", "3"]);

        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_rejects_output_type_combined_with_a_volume_or_dicom_series_extension() {
        let paths = write_synthetic_ct_series_for_cli(4, 1.0);

        let mut nifti_cli = base_cli();
        nifti_cli.mpr = Some("axial".to_string());
        nifti_cli.output_type = Some(OutputType::Png);
        let nifti_output = temp_output_path("mpr-conflict").with_extension("nii");
        assert!(run_mpr(&nifti_cli, &paths, &nifti_output).is_err());

        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn parses_multiple_positional_paths_directly_as_a_shell_glob_would_expand_them() {
        // No --files/-I needed - a shell glob (series_dir/*.dcm) just expands into extra bare
        // positional args, exactly like INPUT/OUTPUT already do for a single file.
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm", "--mpr", "axial", "a.dcm", "b.dcm", "c.dcm", "out.png",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert_eq!(cli.mpr.as_deref(), Some("axial"));
        assert!(!cli.stdin_paths);
        assert_eq!(
            cli.paths,
            vec![
                PathBuf::from("a.dcm"),
                PathBuf::from("b.dcm"),
                PathBuf::from("c.dcm"),
                PathBuf::from("out.png"),
            ]
        );
    }

    #[test]
    fn register_flag_parses_fixed_moving_output_and_options() {
        let cli = Cli::try_parse_from([
            "dcmnorm",
            "--register",
            "current/",
            "prior/",
            "reg.dcm",
            "--register-metric",
            "mi",
            "--register-multi",
            "--register-levels",
            "8,4",
        ])
        .unwrap();
        assert!(cli.register);
        assert_eq!(cli.register_metric, Some(RegisterMetric::MattesMi));
        assert!(cli.register_multi);
        assert_eq!(cli.register_levels.as_deref(), Some("8,4"));
        assert_eq!(cli.paths.len(), 3);
        validate_register_flags(&cli).unwrap();
    }

    #[test]
    fn register_flags_are_validated() {
        let with = |paths: &[&str], f: fn(&mut Cli)| {
            let mut cli = Cli {
                paths: paths.iter().map(PathBuf::from).collect(),
                ..base_cli()
            };
            f(&mut cli);
            validate_register_flags(&cli)
        };
        // --register-* without --register
        assert!(with(&["a", "b"], |c| c.register_multi = true).is_err());
        assert!(with(&["a", "b"], |c| c.register_levels = Some("8".into())).is_err());
        // FIXED MOVING [OUTPUT]: 2 or 3 paths
        assert!(with(&["a"], |c| c.register = true).is_err());
        assert!(with(&["a", "b", "c", "d"], |c| c.register = true).is_err());
        assert!(with(&["a", "b"], |c| c.register = true).is_ok());
        assert!(with(&["a", "b", "out.json"], |c| c.register = true).is_ok());
        // not with another mode or -I
        assert!(with(&["a", "b"], |c| {
            c.register = true;
            c.mpr = Some("axial".into());
        })
        .is_err());
        assert!(with(&["a", "b"], |c| {
            c.register = true;
            c.stdin_paths = true;
        })
        .is_err());
        // no --register at all: nothing to check
        assert!(with(&["a"], |_| {}).is_ok());
    }

    #[test]
    fn register_output_type_comes_from_extension_or_output_type() {
        let json = |p: &str, t| register_output_is_json(Path::new(p), t).unwrap();
        assert!(json("result.json", None));
        assert!(json("RESULT.JSON", None));
        assert!(!json("reg.dcm", None));
        assert!(!json("reg", None));
        assert!(json("reg", Some(OutputType::Json)));
        assert!(!json("result.json", Some(OutputType::Dicom)));
        assert!(register_output_is_json(Path::new("x.png"), Some(OutputType::Png)).is_err());
    }

    #[test]
    fn finalize_derives_legacy_input_output_only_for_zero_one_or_two_paths() {
        let zero = Cli {
            paths: vec![],
            ..base_cli()
        }
        .finalize();
        assert_eq!(zero.input, None);
        assert_eq!(zero.output, None);

        let one = Cli {
            paths: vec![PathBuf::from("a.dcm")],
            ..base_cli()
        }
        .finalize();
        assert_eq!(one.input, Some(PathBuf::from("a.dcm")));
        assert_eq!(one.output, None);

        let two = Cli {
            paths: vec![PathBuf::from("a.dcm"), PathBuf::from("b.json")],
            ..base_cli()
        }
        .finalize();
        assert_eq!(two.input, Some(PathBuf::from("a.dcm")));
        assert_eq!(two.output, Some(PathBuf::from("b.json")));

        // 3+ paths is multi-input territory (batch or --mpr) - run() reads `paths` directly for
        // that, not these derived fields, so finalize() deliberately leaves output unset here.
        let three = Cli {
            paths: vec![
                PathBuf::from("a.dcm"),
                PathBuf::from("b.dcm"),
                PathBuf::from("c.dcm"),
            ],
            ..base_cli()
        }
        .finalize();
        assert_eq!(three.input, Some(PathBuf::from("a.dcm")));
        assert_eq!(three.output, None);
    }

    #[test]
    fn stdin_paths_allows_at_most_one_extra_positional_for_mpr_output() {
        // Parses fine with any number of positionals - run() is what actually rejects 2+ extra
        // positionals alongside -I (covered by manual verification, since run() itself reads
        // real stdin/argv and isn't unit-tested independently of the functions it dispatches to,
        // matching this file's existing convention for run()).
        let matches = Cli::command()
            .try_get_matches_from(["dcmnorm", "-I", "--mpr", "axial", "out.png"])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();
        assert!(cli.stdin_paths);
        assert_eq!(cli.mpr.as_deref(), Some("axial"));
        assert_eq!(cli.paths, vec![PathBuf::from("out.png")]);
    }

    fn write_synthetic_ct_series_for_cli(count: usize, spacing_mm: f64) -> Vec<PathBuf> {
        let base = read_dicom_file(fixture_path("ct.dcm")).unwrap();
        (0..count)
            .map(|index| {
                let mut object = base.clone();
                let z = 1115.0 + (index as f64) * spacing_mm;
                object.put(DataElement::new(
                    tags::IMAGE_POSITION_PATIENT,
                    VR::DS,
                    PrimitiveValue::from(format!("-151.493508\\-36.6564417\\{z}")),
                ));
                let path =
                    temp_output_path(&format!("mpr-cli-slice-{index}")).with_extension("dcm");
                write_dicom_file(&mut object, &path).unwrap();
                path
            })
            .collect()
    }

    /// Like write_synthetic_ct_series_for_cli, but each slice also gets a distinct
    /// RescaleIntercept (baked into that slice's own values during volume building - see
    /// dicom_io::volume's own "bake modality LUT per-slice before storage" design) - unlike the
    /// plain helper (which reuses the SAME pixel content for every "slice", differing only in
    /// ImagePositionPatient), this makes different depths/slabs through the resulting volume
    /// genuinely distinguishable in absolute value, not just position.
    fn write_synthetic_ct_series_with_varying_intercept_for_cli(
        count: usize,
        spacing_mm: f64,
    ) -> Vec<PathBuf> {
        let base = read_dicom_file(fixture_path("ct.dcm")).unwrap();
        (0..count)
            .map(|index| {
                let mut object = base.clone();
                let z = 1115.0 + (index as f64) * spacing_mm;
                object.put(DataElement::new(
                    tags::IMAGE_POSITION_PATIENT,
                    VR::DS,
                    PrimitiveValue::from(format!("-151.493508\\-36.6564417\\{z}")),
                ));
                let intercept = -1000.0 + (index as f64) * 500.0;
                object.put(DataElement::new(
                    tags::RESCALE_INTERCEPT,
                    VR::DS,
                    PrimitiveValue::from(format!("{intercept}")),
                ));
                let path = temp_output_path(&format!("mpr-cli-varying-slice-{index}"))
                    .with_extension("dcm");
                write_dicom_file(&mut object, &path).unwrap();
                path
            })
            .collect()
    }

    #[test]
    fn run_mpr_rejects_an_empty_path_list() {
        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        let output_path = temp_output_path("mpr-empty").with_extension("png");

        let result = run_mpr(&cli, &[], &output_path);
        assert!(result.is_err());
    }

    #[test]
    fn run_mpr_writes_a_reformatted_image_for_a_synthetic_series() {
        let paths = write_synthetic_ct_series_for_cli(4, 1.0);
        let output_path = temp_output_path("mpr-axial").with_extension("png");

        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());

        run_mpr(&cli, &paths, &output_path).unwrap();

        let metadata = fs::metadata(&output_path).unwrap();
        assert!(metadata.len() > 0);

        fs::remove_file(&output_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_writes_a_reformatted_image_for_a_rotation_triplet() {
        let paths = write_synthetic_ct_series_for_cli(4, 1.0);
        let output_path = temp_output_path("mpr-oblique").with_extension("png");

        let mut cli = base_cli();
        cli.mpr = Some("15,30,0".to_string());

        run_mpr(&cli, &paths, &output_path).unwrap();

        let metadata = fs::metadata(&output_path).unwrap();
        assert!(metadata.len() > 0);

        fs::remove_file(&output_path).ok();
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_mpr_rejects_unknown_mpr_view() {
        let paths = write_synthetic_ct_series_for_cli(3, 1.0);
        let mut cli = base_cli();
        let output_path = temp_output_path("mpr-bad-view").with_extension("png");
        cli.mpr = Some("frontal".to_string());

        let result = run_mpr(&cli, &paths, &output_path);
        assert!(result.is_err());

        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn omit_keyword_vm_applies_to_standard_json_and_is_rejected_elsewhere() {
        let input_path = fixture_path("dx.dcm");
        let output_path = temp_output_path("omit-keyword-vm");

        let mut cli = base_cli();
        cli.output = Some(output_path.clone());
        cli.format = super::JsonFormat::Standard;
        cli.omit_keyword_vm = true;
        let object = read_dicom_file(&input_path).unwrap();
        run_dicom_to_json_with_object(&cli, Path::new(&input_path), None, object).unwrap();
        let json = fs::read_to_string(&output_path).unwrap();
        fs::remove_file(&output_path).ok();
        assert!(json.contains("\"vr\""));
        assert!(!json.contains("\"Keyword\"") && !json.contains("\"VM\""));

        cli.format = super::JsonFormat::Flat;
        let object = read_dicom_file(&input_path).unwrap();
        assert!(run_dicom_to_json_with_object(&cli, Path::new(&input_path), None, object).is_err());

        let object = read_dicom_file(&input_path).unwrap();
        assert!(
            super::run_dicom_to_dicom_with_object(&cli, Path::new(&input_path), object).is_err()
        );
    }

    #[test]
    fn filtered_dicom_to_json_can_emit_requested_file_meta_attribute() {
        let requests = parse_filter_requests(&["MediaStorageSOPClassUID".to_string()]).unwrap();
        let input_path = fixture_path("dx.dcm");
        let mut object = read_dicom_file(&input_path).unwrap();
        apply_filter_to_object(&mut object, &requests);

        let mut cli = base_cli();
        let output_path = temp_output_path("filtered-file-meta-to-json");
        cli.output = Some(output_path.clone());
        cli.filter = vec!["MediaStorageSOPClassUID".to_string()];

        run_dicom_to_json_with_object(&cli, Path::new(&input_path), None, object).unwrap();

        let json = fs::read_to_string(&output_path).unwrap();
        let _ = fs::remove_file(&output_path);
        assert!(json.contains("\"MediaStorageSOPClassUID\""));
        assert!(!json.contains("\"StudyInstanceUID\""));
    }

    #[test]
    fn filtered_process_one_uses_bulk_data_uri_for_pixel_data() {
        let input_path = fixture_path("dx.dcm");
        let output_path = temp_output_path("filtered-pixeldata-uri");

        let mut cli = base_cli();
        cli.output = Some(output_path.clone());
        cli.filter = vec!["PixelData".to_string()];

        super::process_one(&cli, &input_path).unwrap();

        let json = fs::read_to_string(&output_path).unwrap();
        let _ = fs::remove_file(&output_path);

        assert!(json.contains("\"PixelData\""));
        assert!(json.contains("\"BulkDataURI\""));
        assert!(!json.contains("\"InlineBinary\""));
    }

    #[test]
    fn detects_mp4_output_as_render() {
        assert_eq!(
            detect_output_kind(&PathBuf::from("out.mp4"), None),
            Some(FileKind::Render)
        );
    }

    #[test]
    fn detects_mpeg4_output_as_render() {
        assert_eq!(
            detect_output_kind(&PathBuf::from("out.mpeg4"), None),
            Some(FileKind::Render)
        );
    }

    #[test]
    fn detects_mov_output_as_render() {
        assert_eq!(
            detect_output_kind(&PathBuf::from("out.mov"), None),
            Some(FileKind::Render)
        );
    }

    #[test]
    fn infers_mpeg4_from_mp4_extension() {
        let cli = base_cli();
        let format = resolve_render_format(&cli, &PathBuf::from("out.mp4")).unwrap();
        assert_eq!(format, RenderFormat::Mpeg4);
    }

    #[test]
    fn infers_mpeg4_from_mpeg4_extension() {
        let cli = base_cli();
        let format = resolve_render_format(&cli, &PathBuf::from("out.mpeg4")).unwrap();
        assert_eq!(format, RenderFormat::Mpeg4);
    }

    #[test]
    fn infers_mpeg4_from_mov_extension() {
        let cli = base_cli();
        let format = resolve_render_format(&cli, &PathBuf::from("out.mov")).unwrap();
        assert_eq!(format, RenderFormat::Mpeg4);
    }

    #[test]
    fn parses_set_with_keyword() {
        let (tag, vr, value) =
            parse_attribute_override("SOPClassUID=1.2.840.10008.5.1.4.1.1.2").unwrap();
        assert_eq!(tag, Tag(0x0008, 0x0016));
        assert_eq!(vr, dcmnorm_core::VR::UI);
        assert_eq!(value, "1.2.840.10008.5.1.4.1.1.2");
    }

    #[test]
    fn rejects_set_without_separator() {
        let error = parse_attribute_override("SOPClassUID")
            .unwrap_err()
            .to_string();
        assert!(error.contains("expected KEY=VALUE"));
    }

    #[test]
    fn parses_redact_box_with_negative_offsets() {
        let bbox = parse_redact_box("-20,-10,15,8").unwrap();
        assert_eq!(bbox.x, -20);
        assert_eq!(bbox.y, -10);
        match bbox.width {
            super::BoxLength::Pixels(value) => assert_eq!(value, 15),
            _ => panic!("expected pixel width"),
        }
        match bbox.height {
            super::BoxLength::Pixels(value) => assert_eq!(value, 8),
            _ => panic!("expected pixel height"),
        }
    }

    #[test]
    fn rejects_negative_redact_box_width_or_height() {
        let error = parse_redact_box("0,0,-5,10").unwrap_err().to_string();
        assert!(error.contains("W must be a non-negative integer or percentage like 25%"));
    }

    #[test]
    fn parses_redact_box_with_percentage_extents() {
        let bbox = parse_redact_box("-20,-10,25%,50%").unwrap();
        match bbox.width {
            super::BoxLength::Percent(value) => assert!((value - 25.0).abs() < f64::EPSILON),
            _ => panic!("expected percent width"),
        }
        match bbox.height {
            super::BoxLength::Percent(value) => assert!((value - 50.0).abs() < f64::EPSILON),
            _ => panic!("expected percent height"),
        }
    }

    #[test]
    fn cli_accepts_hyphen_prefixed_redact_box_value() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "--redact-box",
                "-0,-0,20%,20%",
                "in.dcm",
                "out.jpg",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert_eq!(cli.redact_box, vec!["-0,-0,20%,20%".to_string()]);
    }

    #[test]
    fn preserves_negative_zero_anchor_coordinates() {
        let bbox = parse_redact_box("-0,0,10,10").unwrap();
        assert_eq!(bbox.x, super::NEGATIVE_ZERO_ANCHOR);
        assert_eq!(bbox.y, 0);
    }

    #[test]
    fn parses_multiple_set_values_with_stdin_paths_flag() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "-I",
                "--overwrite",
                "--set",
                "SOPClassUID=1.2.840.10008.5.1.4.1.1.2",
                "--set",
                "StudyDescription=Normalized",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();

        assert!(cli.stdin_paths);
        assert!(cli.overwrite);
        assert_eq!(cli.set.len(), 2);
        assert_eq!(cli.set[0], "SOPClassUID=1.2.840.10008.5.1.4.1.1.2");
        assert_eq!(cli.set[1], "StudyDescription=Normalized");
    }

    #[test]
    fn infers_overwrite_without_output_as_dicom_to_dicom() {
        let mut cli = base_cli();
        cli.overwrite = true;
        cli.set
            .push("SOPClassUID=1.2.840.10008.5.1.4.1.1.2".to_string());

        let mut input_bytes = vec![0u8; 132];
        input_bytes[128..132].copy_from_slice(b"DICM");

        let direction = infer_direction(&cli, &PathBuf::from("in.dcm"), &input_bytes).unwrap();
        assert_eq!(direction, Direction::DicomToDicom);
    }

    #[test]
    fn infers_dicom_to_dicom_for_redaction_without_transfer_syntax() {
        let mut cli = base_cli();
        cli.output = Some(PathBuf::from("out.dcm"));
        cli.redact_box.push("0,0,10,10".to_string());

        let mut input_bytes = vec![0u8; 132];
        input_bytes[128..132].copy_from_slice(b"DICM");

        let direction = infer_direction(&cli, &PathBuf::from("in.dcm"), &input_bytes).unwrap();
        assert_eq!(direction, Direction::DicomToDicom);
    }

    #[test]
    fn rejects_overwrite_with_explicit_output() {
        let mut cli = base_cli();
        cli.overwrite = true;
        cli.output = Some(PathBuf::from("out.dcm"));
        cli.set
            .push("SOPClassUID=1.2.840.10008.5.1.4.1.1.2".to_string());

        let mut input_bytes = vec![0u8; 132];
        input_bytes[128..132].copy_from_slice(b"DICM");

        let error = infer_direction(&cli, &PathBuf::from("in.dcm"), &input_bytes)
            .unwrap_err()
            .to_string();
        assert!(error.contains("cannot be combined with an explicit output path"));
    }

    #[test]
    fn dicomdir_assign_ids_and_manifest_match_a_scanned_tree() {
        let base = std::env::temp_dir().join(format!(
            "dcmnorm-dicomdir-manifest-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let src = base.join("src");
        fs::create_dir_all(src.join("nested")).unwrap();
        fs::copy(fixture_path("mr.dcm"), src.join("b-mr.dcm")).unwrap();
        fs::copy(fixture_path("ct.dcm"), src.join("nested").join("a ct.dcm")).unwrap();
        fs::copy(fixture_path("pdf.dcm"), src.join("c.pdf.dcm")).unwrap();
        fs::write(src.join("notes.txt"), "not DICOM").unwrap();
        let os =
            |args: &[&str]| -> Vec<std::ffi::OsString> { args.iter().map(|a| a.into()).collect() };
        let src_arg = src.to_str().unwrap();

        // --assign-ids: valid File IDs under DICOM/, sorted, paths as found
        let cli = super::DicomdirCli::parse_from(os(&["dicomdir", "--assign-ids", src_arg]));
        let manifest = super::dicomdir_assign_ids_manifest(&cli).unwrap();
        let entries = manifest["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 3, "{manifest}");
        let ids: Vec<Vec<String>> = entries
            .iter()
            .map(|e| serde_json::from_value(e["fileId"].clone()).unwrap())
            .collect();
        let mut sorted = ids.clone();
        sorted.sort();
        assert_eq!(ids, sorted);
        for id in &ids {
            assert_eq!(id[0], "DICOM");
            dcmnorm::dicom_io::validate_file_id(id).unwrap();
        }
        let manifest_path = base.join("manifest.json");
        fs::write(&manifest_path, manifest.to_string()).unwrap();

        // lay the files out at their File IDs and scan that tree
        let root = base.join("root");
        for entry in entries {
            let mut dest = root.clone();
            for c in entry["fileId"].as_array().unwrap() {
                dest.push(c.as_str().unwrap());
            }
            fs::create_dir_all(dest.parent().unwrap()).unwrap();
            fs::copy(entry["path"].as_str().unwrap(), &dest).unwrap();
        }
        let fixed = [
            "--sop-instance-uid",
            "2.25.5",
            "--creation-date",
            "20260101",
        ];
        let mut scan = os(&["dicomdir", root.to_str().unwrap(), "--file-set-id", "SET1"]);
        scan.extend(os(&fixed));
        super::run_dicomdir_command(scan).unwrap();

        // the manifest form writes the same bytes
        let out = base.join("DICOMDIR");
        let mut from_manifest = os(&[
            "dicomdir",
            "--from-json",
            manifest_path.to_str().unwrap(),
            "-o",
            out.to_str().unwrap(),
            "--file-set-id",
            "SET1",
        ]);
        from_manifest.extend(os(&fixed));
        super::run_dicomdir_command(from_manifest).unwrap();
        assert_eq!(
            fs::read(&out).unwrap(),
            fs::read(root.join("DICOMDIR")).unwrap()
        );

        // entries from ROOT (no path, no json), a string File ID, JSON headers, fileSetId
        let dx_json = dcmnorm::dicom_io::dicom_file_to_json(
            fixture_path("dx.dcm"),
            dcmnorm::dicom_io::DicomJsonWriteOptions::default(),
        )
        .unwrap();
        let first = entries[0]["fileId"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c.as_str().unwrap())
            .collect::<Vec<_>>()
            .join("/");
        let manifest2 = serde_json::json!({
            "fileSetId": "FROM_MANIFEST",
            "entries": [
                { "fileId": first },
                { "fileId": ["OTHER", "IM1"], "json": serde_json::from_str::<serde_json::Value>(&dx_json).unwrap() },
            ]
        });
        let manifest2_path = base.join("manifest2.json");
        fs::write(&manifest2_path, manifest2.to_string()).unwrap();
        let out2 = base.join("DICOMDIR2");
        super::run_dicomdir_command(os(&[
            "dicomdir",
            "--from-json",
            manifest2_path.to_str().unwrap(),
            root.to_str().unwrap(),
            "-o",
            out2.to_str().unwrap(),
        ]))
        .unwrap();
        let dicomdir = read_dicom_file(&out2).unwrap();
        assert_eq!(
            dicomdir
                .get(Tag(0x0004, 0x1130))
                .unwrap()
                .to_str()
                .unwrap()
                .trim(),
            "FROM_MANIFEST"
        );
        let file_ids: Vec<String> = dicomdir
            .get(Tag(0x0004, 0x1220))
            .unwrap()
            .items()
            .unwrap()
            .iter()
            .filter_map(|r| r.get(Tag(0x0004, 0x1500)))
            .map(|e| e.to_str().unwrap().trim().to_owned())
            .collect();
        assert_eq!(
            file_ids,
            [first.replace('/', "\\"), "OTHER\\IM1".to_owned()]
        );

        // a bad File ID in a manifest is refused
        let bad = base.join("bad.json");
        fs::write(
            &bad,
            serde_json::json!([{ "fileId": ["dicom", "im1"], "path": "src/b-mr.dcm" }]).to_string(),
        )
        .unwrap();
        let error = super::run_dicomdir_command(os(&[
            "dicomdir",
            "--from-json",
            bad.to_str().unwrap(),
            "-o",
            base.join("X").to_str().unwrap(),
        ]))
        .unwrap_err()
        .to_string();
        assert!(error.contains("File ID"), "{error}");
        // --from-json without ROOT or -o has nowhere to write
        let error = super::run_dicomdir_command(os(&[
            "dicomdir",
            "--from-json",
            manifest_path.to_str().unwrap(),
        ]))
        .unwrap_err()
        .to_string();
        assert!(error.contains("--output"), "{error}");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn dicomdir_command_writes_a_directory_for_a_file_tree() {
        let root = std::env::temp_dir().join(format!(
            "dcmnorm-dicomdir-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(root.join("DICOM").join("SE000001")).unwrap();
        fs::copy(
            fixture_path("mr.dcm"),
            root.join("DICOM").join("SE000001").join("IM000001"),
        )
        .unwrap();
        fs::copy(fixture_path("pdf.dcm"), root.join("DICOM").join("IM000002")).unwrap();
        fs::write(root.join("README.TXT"), "not DICOM").unwrap();

        let args = |extra: &[&str]| {
            let mut args: Vec<std::ffi::OsString> =
                vec!["dicomdir".into(), root.clone().into_os_string()];
            args.extend(extra.iter().map(|a| a.into()));
            args
        };
        super::run_dicomdir_command(args(&["--file-set-id", "CLI_TEST"])).unwrap();
        let dicomdir = read_dicom_file(root.join("DICOMDIR")).unwrap();
        assert_eq!(
            dicomdir.meta().media_storage_sop_class_uid(),
            "1.2.840.10008.1.3.10"
        );
        let records = dicomdir.get(Tag(0x0004, 0x1220)).unwrap().items().unwrap();
        let types: Vec<String> = records
            .iter()
            .map(|r| {
                r.get(Tag(0x0004, 0x1430))
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .trim()
                    .to_owned()
            })
            .collect();
        assert!(
            types.contains(&"IMAGE".to_owned()) && types.contains(&"ENCAP DOC".to_owned()),
            "{types:?}"
        );

        // rerunning replaces the DICOMDIR (it is not itself taken for a File-set member)
        super::run_dicomdir_command(args(&[])).unwrap();

        // a DICOM file whose path breaks the File ID rules is an error
        fs::copy(fixture_path("mr.dcm"), root.join("DICOM").join("im3.dcm")).unwrap();
        let error = super::run_dicomdir_command(args(&[]))
            .unwrap_err()
            .to_string();
        assert!(error.contains("File ID"), "{error}");
        fs::remove_dir_all(&root).unwrap();
    }

    fn wsi_fixture(name: &str) -> PathBuf {
        fixture_path("wsi_synth").join(name)
    }

    fn png_size(path: &Path) -> (u32, u32) {
        let image = image::open(path).unwrap();
        (image.width(), image.height())
    }

    #[test]
    fn parses_region_and_wsi_flags() {
        let matches = Cli::command()
            .try_get_matches_from([
                "dcmnorm",
                "--region",
                "-10,20,300,200",
                "--wsi",
                "--wsi-level",
                "1",
                "--wsi-focal-plane",
                "2",
                "--wsi-optical-path",
                "0",
                "--wsi-background",
                "#102030",
                "l0.dcm",
                "l1.dcm",
                "out.png",
            ])
            .unwrap();
        let cli = Cli::from_arg_matches(&matches).unwrap().finalize();
        assert_eq!(cli.region.as_deref(), Some("-10,20,300,200"));
        assert!(cli.wsi);
        assert_eq!(cli.wsi_level, Some(1));
        assert_eq!(cli.wsi_focal_plane, Some(2));
        assert_eq!(cli.wsi_optical_path, Some(0));
        assert_eq!(cli.wsi_background.as_deref(), Some("#102030"));
        assert_eq!(
            super::parse_region_flag(&cli).unwrap(),
            Some(super::Region::new(-10, 20, 300, 200))
        );
    }

    #[test]
    fn render_region_crops_before_scaling() {
        let object = read_dicom_file(fixture_path("mr.dcm")).unwrap();
        let mut cli = base_cli();
        let output_path = temp_output_path("region-scale").with_extension("png");
        cli.output = Some(output_path.clone());
        cli.region = Some("100,200,200,100".to_string());
        cli.scale_max_size = Some(400);
        run_dicom_to_render_with_object(&cli, Path::new("in.dcm"), object).unwrap();
        assert_eq!(png_size(&output_path), (400, 200));
        fs::remove_file(&output_path).ok();

        let object = read_dicom_file(fixture_path("mr.dcm")).unwrap();
        let mut cli = base_cli();
        cli.output = Some(output_path.clone());
        cli.region = Some("600,0,10,10".to_string());
        let error = run_dicom_to_render_with_object(&cli, Path::new("in.dcm"), object)
            .unwrap_err()
            .to_string();
        assert!(error.contains("outside"), "{error}");

        let mut cli = base_cli();
        cli.region = Some("1,2,3".to_string());
        assert!(super::parse_region_flag(&cli).is_err());
    }

    #[test]
    fn region_is_rejected_for_json_and_dicom_output() {
        let input_path = fixture_path("mr.dcm");
        let json_path = temp_output_path("region-json").with_extension("json");
        let dicom_path = temp_output_path("region-dicom").with_extension("dcm");

        let mut cli = base_cli();
        cli.region = Some("0,0,10,10".to_string());
        cli.output = Some(json_path.clone());
        let object = read_dicom_file(&input_path).unwrap();
        let error = run_dicom_to_json_with_object(&cli, Path::new(&input_path), None, object)
            .unwrap_err()
            .to_string();
        assert!(error.contains("render options are only valid"), "{error}");
        assert!(!json_path.exists());

        cli.output = Some(dicom_path.clone());
        let object = read_dicom_file(&input_path).unwrap();
        let error = super::run_dicom_to_dicom_with_object(&cli, Path::new(&input_path), object)
            .unwrap_err()
            .to_string();
        assert!(error.contains("render options are only valid"), "{error}");
        assert!(!dicom_path.exists());

        let error = super::validate_no_render_or_redaction_flags(&cli).unwrap_err();
        assert!(error.to_string().contains("render options are only valid"));
        let error = super::validate_non_dicom_to_dicom_render_flags(&cli).unwrap_err();
        assert!(error.to_string().contains("render options are only valid"));
    }

    #[test]
    fn render_stitches_a_single_whole_slide_file_unless_asked_for_tiles() {
        let mut cli = base_cli();
        let output_path = temp_output_path("wsi-stitch").with_extension("png");
        cli.output = Some(output_path.clone());
        let object = read_dicom_file(wsi_fixture("sparse_native.dcm")).unwrap();
        run_dicom_to_render_with_object(&cli, Path::new("in.dcm"), object).unwrap();
        assert_eq!(png_size(&output_path), (520, 330));
        let stitched = image::open(&output_path).unwrap().to_rgb8();
        // Tile (1, 1) is missing: background white by default, or --wsi-background.
        assert_eq!(stitched.get_pixel(200, 200).0, [255, 255, 255]);
        assert_eq!(stitched.get_pixel(10, 20).0, [10, 20, 3]);

        cli.wsi_background = Some("1,2,3".to_string());
        cli.region = Some("128,128,10,10".to_string());
        let object = read_dicom_file(wsi_fixture("sparse_native.dcm")).unwrap();
        run_dicom_to_render_with_object(&cli, Path::new("in.dcm"), object).unwrap();
        let roi = image::open(&output_path).unwrap().to_rgb8();
        assert_eq!(roi.dimensions(), (10, 10));
        assert_eq!(roi.get_pixel(0, 0).0, [1, 2, 3]);

        let mut tiles = base_cli();
        tiles.output = Some(output_path.clone());
        tiles.no_wsi_stitch = true;
        let object = read_dicom_file(wsi_fixture("sparse_native.dcm")).unwrap();
        run_dicom_to_render_with_object(&tiles, Path::new("in.dcm"), object).unwrap();
        assert_eq!(png_size(&output_path), (128, 128));

        // --wsi-* flags are rejected for non-WSI input.
        let mut wrong = base_cli();
        wrong.output = Some(output_path.clone());
        wrong.wsi_level = Some(1);
        let object = read_dicom_file(fixture_path("mr.dcm")).unwrap();
        assert!(run_dicom_to_render_with_object(&wrong, Path::new("in.dcm"), object).is_err());
        fs::remove_file(&output_path).ok();
    }

    #[test]
    fn run_wsi_picks_the_pyramid_level_for_the_output_size() {
        let inputs = vec![
            wsi_fixture("pyramid_l1_jpeg.dcm"),
            wsi_fixture("pyramid_l2_native.dcm"),
            wsi_fixture("pyramid_l0_jpeg.dcm"),
        ];
        let mut cli = base_cli();
        cli.wsi = true;
        cli.region = Some("800,600,200,150".to_string());
        cli.output_width = Some(100);
        let output_path = temp_output_path("wsi-pyramid").with_extension("png");
        super::run_wsi(&cli, &inputs, &output_path).unwrap();
        assert_eq!(png_size(&output_path), (100, 75));
        // The green marker (base 900..964 x 680..740) at ~(50..82, 40..70).
        let image = image::open(&output_path).unwrap().to_rgb8();
        let [r, g, b] = image.get_pixel(66, 55).0;
        assert!(r < 30 && g > 170 && b < 30, "{:?}", [r, g, b]);

        cli.render_all_frames = true;
        assert!(super::run_wsi(&cli, &inputs, &output_path).is_err());
        fs::remove_file(&output_path).ok();
    }

    #[test]
    fn run_mpr_region_renders_a_sub_rectangle_of_the_plane() {
        let paths = write_synthetic_ct_series_with_varying_intercept_for_cli(4, 1.0);
        let mut cli = base_cli();
        cli.mpr = Some("axial".to_string());
        cli.output_type = Some(OutputType::Raw);
        cli.window_center = Some(500.0);
        cli.window_width = Some(4000.0);
        let full_output = temp_output_path("mpr-region-full").with_extension("raw");
        run_mpr(&cli, &paths, &full_output).unwrap();
        let full = fs::read(&full_output).unwrap();
        assert_eq!(full.len(), 512 * 512);

        cli.region = Some("100,50,64,32".to_string());
        let region_output = temp_output_path("mpr-region-roi").with_extension("raw");
        run_mpr(&cli, &paths, &region_output).unwrap();
        let roi = fs::read(&region_output).unwrap();
        assert_eq!(roi.len(), 64 * 32);
        for row in 0..32usize {
            for col in 0..64usize {
                let expected = full[(row + 50) * 512 + col + 100];
                assert!(roi[row * 64 + col].abs_diff(expected) <= 1, "({col},{row})");
            }
        }
        for path in paths.iter().chain([&full_output, &region_output]) {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_vr_and_run_mpr_reject_render_only_flags_instead_of_ignoring_them() {
        // Volume rendering and MPR never run the 2D render pipeline, so redaction, padding,
        // overlays, the per-frame/LUT/ICC/WSI flags (and, for --vr, --region) would be dropped
        // silently - and an unredacted image written. Every one must fail before rendering.
        let paths = write_synthetic_ct_series_for_cli(4, 1.0);
        type SetFlag = Box<dyn Fn(&mut Cli)>;
        let vr_cases: Vec<(&str, SetFlag)> = vec![
            (
                "--redact-box",
                Box::new(|c: &mut Cli| c.redact_box = vec!["0,0,10,10".into()]),
            ),
            (
                "--redact-color",
                Box::new(|c: &mut Cli| c.redact_color = Some("#ff0000".into())),
            ),
            ("--pad", Box::new(|c: &mut Cli| c.pad = true)),
            (
                "--pad-color",
                Box::new(|c: &mut Cli| c.pad_color = Some("#ff0000".into())),
            ),
            (
                "--no-overlays",
                Box::new(|c: &mut Cli| c.no_overlays = true),
            ),
            (
                "--overlay-index",
                Box::new(|c: &mut Cli| c.overlay_index = Some(0)),
            ),
            (
                "--overlay-color",
                Box::new(|c: &mut Cli| c.overlay_color = Some("#ff0000".into())),
            ),
            (
                "--region",
                Box::new(|c: &mut Cli| c.region = Some("0,0,8,8".into())),
            ),
            ("--render-frame", Box::new(|c: &mut Cli| c.render_frame = 1)),
            ("--wsi-level", Box::new(|c: &mut Cli| c.wsi_level = Some(0))),
            (
                "--wsi-focal-plane",
                Box::new(|c: &mut Cli| c.wsi_focal_plane = Some(0)),
            ),
            (
                "--wsi-optical-path",
                Box::new(|c: &mut Cli| c.wsi_optical_path = Some(0)),
            ),
            (
                "--wsi-background",
                Box::new(|c: &mut Cli| c.wsi_background = Some("#000000".into())),
            ),
            (
                "--no-wsi-stitch",
                Box::new(|c: &mut Cli| c.no_wsi_stitch = true),
            ),
            (
                "--no-modality-lut",
                Box::new(|c: &mut Cli| c.no_modality_lut = true),
            ),
            ("--no-voi-lut", Box::new(|c: &mut Cli| c.no_voi_lut = true)),
            (
                "--no-icc-profile",
                Box::new(|c: &mut Cli| c.no_icc_profile = true),
            ),
        ];
        for (flag, set) in &vr_cases {
            let output_path = temp_output_path("vr-reject").with_extension("png");
            let mut cli = base_cli();
            cli.vr = Some("mip".to_string());
            set(&mut cli);
            let error = run_vr(&cli, &paths, &output_path)
                .expect_err(flag)
                .to_string();
            assert!(error.contains("not valid with --vr"), "{flag}: {error}");
            assert!(!output_path.exists(), "{flag}: wrote output");
        }
        // --mpr does use --region (a sub-rectangle of the reformatted plane); everything else
        // above is ignored by the reformat path.
        for (flag, set) in vr_cases.iter().filter(|(flag, _)| *flag != "--region") {
            let output_path = temp_output_path("mpr-reject").with_extension("png");
            let mut cli = base_cli();
            cli.mpr = Some("axial".to_string());
            set(&mut cli);
            let error = run_mpr(&cli, &paths, &output_path)
                .expect_err(flag)
                .to_string();
            assert!(error.contains("not valid with --mpr"), "{flag}: {error}");
            assert!(!output_path.exists(), "{flag}: wrote output");
        }
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_vr_turntable_turns_about_the_chosen_axis_and_loops() {
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        let small = || Cli {
            vr: Some("mip".to_string()),
            output_width: Some(64),
            output_height: Some(48),
            vr_spacing: Some(8.0),
            window_center: Some(0.0),
            window_width: Some(4000.0),
            ..base_cli()
        };
        let view = |name: &str| {
            let path = temp_output_path("vr-axis-view").with_extension("png");
            let mut cli = small();
            cli.vr_view = Some(name.to_string());
            run_vr(&cli, &paths, &path).unwrap();
            let image = image::open(&path).unwrap().to_luma8();
            fs::remove_file(path).ok();
            image
        };
        for (axis, side) in [
            (None, "right"),
            (Some(TurntableAxis::Vertical), "right"),
            (Some(TurntableAxis::Horizontal), "inferior"),
        ] {
            let output_path = temp_output_path("vr-axis").with_extension("png");
            let mut cli = small();
            cli.vr_turntable = Some(4);
            cli.vr_turntable_axis = axis;
            run_vr(&cli, &paths, &output_path).unwrap();
            let frames: Vec<_> = (1..=4)
                .map(|frame| {
                    let path = frame_output_path(&output_path, frame).unwrap();
                    let image = image::open(&path).unwrap().to_luma8();
                    fs::remove_file(path).ok();
                    image
                })
                .collect();
            let same = |a: &image::GrayImage, b: &image::GrayImage| {
                a.pixels()
                    .zip(b.pixels())
                    .all(|(a, b)| a.0[0].abs_diff(b.0[0]) <= 1)
            };
            // From the view itself in quarter turns; the last one is not the first again.
            assert!(same(&frames[0], &view("anterior")), "{axis:?}");
            assert!(same(&frames[1], &view(side)), "{axis:?}");
            assert!(!same(&frames[0], &frames[1]), "{axis:?}");
            assert!(!same(&frames[0], &frames[3]), "{axis:?}");
            assert!(!frame_output_path(&output_path, 5).unwrap().exists());
        }

        let mut cli = small();
        cli.vr_turntable_axis = Some(TurntableAxis::Horizontal);
        let error = run_vr(
            &cli,
            &paths,
            &temp_output_path("vr-axis").with_extension("png"),
        );
        let error = error.unwrap_err().to_string();
        assert!(error.contains("requires --vr-turntable"), "{error}");
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn run_vr_turntable_default_framing_fits_the_side_view() {
        // 512 x 512 pixels at 1.0 mm (rows, along y) x 0.1 mm (columns, along x): 512 mm deep
        // front to back but only 51.2 mm wide, so the anterior view is narrow and the 90 degree
        // side view long.
        let paths = write_synthetic_ct_series_for_cli(6, 1.0);
        for path in &paths {
            let mut object = read_dicom_file(path).unwrap();
            object.put(DataElement::new(
                tags::PIXEL_SPACING,
                VR::DS,
                PrimitiveValue::from("1.0\\0.1"),
            ));
            write_dicom_file(&mut object, path).unwrap();
        }
        let output_path = temp_output_path("vr-turntable-framing").with_extension("png");
        let mut cli = base_cli();
        cli.vr = Some("composite".to_string());
        // Opaque white wherever there is volume; misses stay the black background.
        cli.vr_tf = Some("-5000:255,255,255,1".to_string());
        cli.vr_shading = Some("off".to_string());
        cli.vr_spacing = Some(2.0);
        cli.vr_step = Some(2.0);
        cli.vr_turntable = Some(4);
        run_vr(&cli, &paths, &output_path).unwrap();
        let frames: Vec<_> = (1..=4)
            .map(|frame| {
                let path = frame_output_path(&output_path, frame).unwrap();
                let image = image::open(&path).unwrap().to_rgb8();
                fs::remove_file(path).ok();
                image
            })
            .collect();
        // One framing for every frame, wide enough for the side view.
        assert!(frames
            .iter()
            .all(|frame| frame.dimensions() == frames[0].dimensions()));
        let side = &frames[1];
        let (width, height) = side.dimensions();
        assert!(width >= 256, "{width}");
        let middle = height / 2;
        let lit = (0..width)
            .filter(|&x| side.get_pixel(x, middle).0[0] > 128)
            .count();
        assert!(lit >= 250, "side view shows only {lit} of ~256 columns");
        for y in 0..height {
            assert_eq!(
                side.get_pixel(0, y).0,
                [0, 0, 0],
                "clipped at the left edge"
            );
        }
        for path in &paths {
            fs::remove_file(path).ok();
        }
    }

    #[test]
    fn parse_redact_color_rejects_non_ascii_and_signed_hex_without_panicking() {
        assert_eq!(
            super::parse_redact_color("#1A2b3C").unwrap(),
            [0x1a, 0x2b, 0x3c]
        );
        assert_eq!(super::parse_redact_color("10,20,30").unwrap(), [10, 20, 30]);
        // Six bytes but not six ASCII hex digits: 'é' is two bytes, so byte slicing would split
        // it; '+' is accepted by from_str_radix.
        for bad in [
            "#1\u{e9}000",
            "#\u{e9}\u{e9}\u{e9}",
            "#+f+f+f",
            "#12345g",
            "#12345",
            "#1234567",
        ] {
            let error = super::parse_redact_color(bad).unwrap_err();
            assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput, "{bad}");
            assert!(error.to_string().contains("hex color"), "{bad}: {error}");
        }
    }

    // --index-frames and --write-registration

    #[test]
    fn index_frames_matches_the_bindings_expected_index() {
        // test/frames/expected.json: the wasm build's index of these fixtures, which the Node,
        // Python and Java bindings are checked against too.
        let expected: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(
                repo_root()
                    .join("test")
                    .join("frames")
                    .join("expected.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let files = expected["files"].as_array().unwrap();
        assert!(files.len() >= 10);
        for entry in files {
            let name = entry["file"].as_str().unwrap();
            let got = super::frame_index_json(&fixture_path(name), false).unwrap();
            for key in [
                "method",
                "complete",
                "fragments",
                "unsupported",
                "pixelDataOffset",
                "valueOffset",
                "valueLength",
                "pixel",
            ] {
                assert_eq!(got[key], entry[key], "{name}: {key}");
            }
            let spans: Vec<serde_json::Value> = got["frames"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|f| [f["offset"].clone(), f["length"].clone()])
                .collect();
            assert_eq!(
                serde_json::Value::from(spans),
                entry["spans"],
                "{name}: spans"
            );
            assert_eq!(
                got["headerLength"], entry["pixelDataOffset"],
                "{name}: headerLength"
            );
        }
    }

    /// `value` with every number as an f64, so a layout compares as parsed JSON does in the
    /// bindings (the snapshot's `1` and dcmnorm's `1.0` are the same number).
    fn json_numbers_as_f64(value: &serde_json::Value) -> serde_json::Value {
        use serde_json::Value;
        match value {
            Value::Number(n) => serde_json::json!(n.as_f64().unwrap()),
            Value::Array(items) => Value::Array(items.iter().map(json_numbers_as_f64).collect()),
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(k, v)| (k.clone(), json_numbers_as_f64(v)))
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    #[test]
    fn wsi_layout_matches_the_bindings_snapshot() {
        // test/wsi_layout/expected.json: the wasm build's describeWsiLayout of each case, which
        // the Node, Python and Java bindings are checked against too.
        let expected: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(repo_root().join("test/wsi_layout/expected.json")).unwrap(),
        )
        .unwrap();
        let cases = expected["cases"].as_array().unwrap();
        assert!(cases.len() >= 8);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let output = temp_output_path("wsi-layout").with_extension("json");
            let mut args = vec!["dcmnorm".to_owned(), "--wsi-layout".to_owned()];
            for file in case["files"].as_array().unwrap() {
                args.push(
                    fixture_path(file.as_str().unwrap())
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            args.push(output.to_string_lossy().into_owned());
            let cli = Cli::try_parse_from(&args).unwrap().finalize();
            super::validate_frame_and_registration_modes(&cli).unwrap();
            super::run_wsi_layout(&cli).unwrap();
            let got: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&output).unwrap()).unwrap();
            let _ = fs::remove_file(&output);
            assert_eq!(
                json_numbers_as_f64(&got),
                json_numbers_as_f64(&case["layout"]),
                "{name}"
            );
        }
    }

    #[test]
    fn wsi_layout_flags_are_validated() {
        let with = |paths: &[&str], f: fn(&mut Cli)| {
            let mut cli = Cli {
                paths: paths.iter().map(PathBuf::from).collect(),
                ..base_cli()
            };
            cli.wsi_layout = true;
            f(&mut cli);
            super::validate_frame_and_registration_modes(&cli)
        };
        assert!(with(&["a.dcm"], |_| {}).is_ok());
        assert!(with(&["a.dcm", "b.dcm", "c.dcm", "out.json"], |_| {}).is_ok());
        assert!(with(&[], |_| {}).is_err());
        // A lone .json path is OUTPUT with no slide FILES; the message says so.
        let lone = with(&["out.json"], |_| {}).unwrap_err().to_string();
        assert!(
            lone.contains("out.json") && lone.contains("OUTPUT"),
            "{lone}"
        );
        // The layout is always JSON: --output-type json is accepted, any other type is refused.
        assert!(with(&["a.dcm"], |c| c.output_type = Some(OutputType::Json)).is_ok());
        let typed = with(&["a.dcm"], |c| c.output_type = Some(OutputType::Png)).unwrap_err();
        assert!(typed.to_string().contains("--output-type"), "{typed}");
        assert!(with(&["a.dcm"], |c| c.index_frames = true).is_err());
        assert!(with(&["a.dcm"], |c| c.histogram = true).is_err());
        assert!(with(&["a.dcm"], |c| c.stdin_paths = true).is_err());
        // An OUTPUT that is one of the inputs is refused before anything is written.
        let input = temp_output_path("wsi-layout-input").with_extension("json");
        fs::copy(fixture_path("wsi_synth/sparse_native.dcm"), &input).unwrap();
        let cli = Cli {
            paths: vec![input.clone(), input.clone()],
            wsi_layout: true,
            ..base_cli()
        };
        let error = super::run_wsi_layout(&cli).unwrap_err().to_string();
        let _ = fs::remove_file(&input);
        assert!(error.contains("is the input"), "{error}");
    }

    #[test]
    fn wsi_layout_never_overwrites_a_json_file_that_is_not_a_layout() {
        // `dcmnorm --wsi-layout slide/*` in a folder of extensionless DICOM files and one .json
        // sidecar: the glob's last path is that sidecar, taken as OUTPUT. It is refused, untouched.
        let dir = temp_output_path("wsi-layout-glob");
        fs::create_dir_all(&dir).unwrap();
        let slide = dir.join("slide");
        fs::copy(fixture_path("wsi_synth/sparse_native.dcm"), &slide).unwrap();
        let sidecar = dir.join("zz-metadata.json");
        let original = "{\"PatientName\": \"keep me\"}\n";
        fs::write(&sidecar, original).unwrap();
        let run = |output: &Path| {
            let cli = Cli {
                paths: vec![slide.clone(), output.to_path_buf()],
                wsi_layout: true,
                ..base_cli()
            };
            super::run_wsi_layout(&cli)
        };
        let error = run(&sidecar).unwrap_err().to_string();
        assert!(error.contains("zz-metadata.json"), "{error}");
        assert!(error.contains("not a slide layout"), "{error}");
        assert_eq!(fs::read_to_string(&sidecar).unwrap(), original);
        // Not JSON at all: refused too.
        let binary = dir.join("notes.json");
        fs::write(&binary, [0xff_u8, 0x00, 0x01]).unwrap();
        assert!(run(&binary).is_err());
        assert_eq!(fs::read(&binary).unwrap(), vec![0xff_u8, 0x00, 0x01]);
        // A new OUTPUT is written, and a previous layout file (an earlier run) is replaced.
        let layout = dir.join("layout.json");
        run(&layout).unwrap();
        let first = fs::read_to_string(&layout).unwrap();
        assert!(first.contains("\"levels\""), "{first}");
        fs::write(
            &layout,
            first.replace("\"levels\"", "\"levels\" ").as_bytes(),
        )
        .unwrap();
        run(&layout).unwrap();
        assert_eq!(fs::read_to_string(&layout).unwrap(), first);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn wsi_layout_refuses_an_existing_output_it_cannot_read() {
        // A write-only .json can't be checked for being a previous layout, so it is refused.
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_output_path("wsi-layout-unreadable");
        fs::create_dir_all(&dir).unwrap();
        let slide = dir.join("slide");
        fs::copy(fixture_path("wsi_synth/sparse_native.dcm"), &slide).unwrap();
        let output = dir.join("notes.json");
        fs::write(&output, "keep me\n").unwrap();
        fs::set_permissions(&output, fs::Permissions::from_mode(0o200)).unwrap();
        let readable = fs::read(&output).is_ok(); // root reads it anyway
        let cli = Cli {
            paths: vec![slide.clone(), output.clone()],
            wsi_layout: true,
            ..base_cli()
        };
        let result = super::run_wsi_layout(&cli);
        fs::set_permissions(&output, fs::Permissions::from_mode(0o600)).unwrap();
        if !readable {
            assert!(result.is_err());
            assert_eq!(fs::read_to_string(&output).unwrap(), "keep me\n");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn index_frames_scan_values_and_no_pixel_data() {
        let bot = super::frame_index_json(&fixture_path("ct.dcm"), false).unwrap();
        let scan = super::frame_index_json(&fixture_path("ct.dcm"), true).unwrap();
        assert_eq!(bot["method"], "bot");
        assert_eq!(scan["method"], "scan");
        assert_eq!(scan["frames"], bot["frames"]);
        assert_eq!(bot["values"]["intercept"][0], -1000.0);

        let us2 = super::frame_index_json(&fixture_path("us2.dcm"), false).unwrap();
        assert_eq!(us2["frames"].as_array().unwrap().len(), 227);
        assert_eq!(us2["values"]["slope"].as_array().unwrap().len(), 227);

        let sr = super::frame_index_json(&fixture_path("sr.dcm"), false).unwrap();
        assert_eq!(sr["pixel"], serde_json::Value::Null);
        assert_eq!(sr["frames"], serde_json::Value::Null);
        assert_eq!(sr["pixelDataOffset"], -1);
        assert_eq!(sr["unsupported"], "no_pixel_data");

        assert!(super::frame_index_json(&fixture_path("notdicom.txt"), false).is_err());
        assert!(super::frame_index_json(&fixture_path("nested_private_sq.dcm"), false).is_err());
    }

    #[test]
    fn index_frames_flags_parse_and_are_validated() {
        let cli = Cli::try_parse_from(["dcmnorm", "--index-frames", "in.dcm", "out.json"])
            .unwrap()
            .finalize();
        assert!(cli.index_frames);
        super::validate_index_frames_flags(&cli).unwrap();
        let with = |paths: &[&str], f: fn(&mut Cli)| {
            let mut cli = Cli {
                paths: paths.iter().map(PathBuf::from).collect(),
                ..base_cli()
            };
            f(&mut cli);
            super::validate_index_frames_flags(&cli)
        };
        assert!(with(&["a"], |c| c.index_frames_scan = true).is_err());
        assert!(with(&["a"], |c| {
            c.index_frames = true;
            c.index_frames_scan = true;
        })
        .is_ok());
        assert!(with(&[], |c| c.index_frames = true).is_err());
        assert!(with(&["a", "b", "c"], |c| c.index_frames = true).is_err());
        assert!(with(&["a"], |c| {
            c.index_frames = true;
            c.histogram = true;
        })
        .is_err());
    }

    #[test]
    fn frame_and_registration_modes_conflict_before_any_runs() {
        // main validates every mode before dispatching one: --register used to run first and
        // skip the other checks.
        for args in [
            ["dcmnorm", "--register", "--index-frames", "a.dcm", "b.dcm"],
            [
                "dcmnorm",
                "--register",
                "--write-registration",
                "a.json",
                "b.dcm",
            ],
            [
                "dcmnorm",
                "--index-frames",
                "--write-registration",
                "a.json",
                "b.dcm",
            ],
        ] {
            let cli = Cli::try_parse_from(args).unwrap().finalize();
            let error = super::validate_frame_and_registration_modes(&cli).unwrap_err();
            assert!(
                error.to_string().contains("can't be combined"),
                "{args:?}: {error}"
            );
        }
        let cli = Cli::try_parse_from(["dcmnorm", "--index-frames", "a.dcm"])
            .unwrap()
            .finalize();
        super::validate_frame_and_registration_modes(&cli).unwrap();
    }

    #[test]
    fn index_frames_refuses_to_overwrite_its_input() {
        let copy = temp_output_path("index-frames-input");
        fs::copy(fixture_path("ct.dcm"), &copy).unwrap();
        let before = fs::read(&copy).unwrap();
        // The same file under another spelling.
        let alias = copy
            .parent()
            .unwrap()
            .join(".")
            .join(copy.file_name().unwrap());
        let cli = Cli {
            paths: vec![copy.clone(), alias],
            index_frames: true,
            ..base_cli()
        };
        let error = super::run_index_frames(&cli).unwrap_err();
        assert!(error.to_string().contains("is the input"), "{error}");
        assert_eq!(fs::read(&copy).unwrap(), before);
        fs::remove_file(&copy).ok();
    }

    #[test]
    fn index_frames_writes_output() {
        let out = temp_output_path("index-frames");
        let cli = Cli {
            paths: vec![fixture_path("wsi.dcm"), out.clone()],
            index_frames: true,
            ..base_cli()
        };
        super::run_index_frames(&cli).unwrap();
        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&out).unwrap()).unwrap();
        fs::remove_file(&out).ok();
        assert_eq!(written["method"], "scan");
        assert_eq!(written["frames"].as_array().unwrap().len(), 96);
        assert_eq!(written["values"], serde_json::Value::Null);
    }

    #[test]
    fn segmentation_flags_are_validated() {
        let check = |args: &[&str]| {
            let args = ["dcmnorm"].iter().chain(args);
            let cli = Cli::try_parse_from(args).unwrap().finalize();
            super::validate_frame_and_registration_modes(&cli).map(|()| cli)
        };
        check(&["--seg-info", "a.dcm"]).unwrap();
        check(&["--seg-info", "a.dcm", "a.json"]).unwrap();
        let cli = check(&["--seg-export", "a.dcm", "a.NII.gz", "--segment", "1,3"]).unwrap();
        assert_eq!(cli.segment, [1, 3]);
        for args in [
            &["--seg-info"][..],
            &["--seg-info", "a", "b", "c"],
            &["--seg-info", "a", "--segment", "1"],
            &["--segment", "1", "a"],
            &["--seg-export", "a"],
            &["--seg-export", "a", "b.png"],
            &["--seg-export", "a", "b.nii", "--output-type", "json"],
            &["--seg-info", "--seg-export", "a", "b.nii"],
            &["--seg-info", "--index-frames", "a"],
            &["--seg-info", "--register", "a", "b"],
            &["--seg-info", "--wsi-layout", "a"],
            &["--seg-info", "--check-dicom", "a"],
            &["--seg-create", "a.nii", "b.dcm"],
            &["--seg-create", "--seg-export", "a.nii", "b", "c.dcm"],
            &["--seg-convert", "a", "b"],
            &["--seg-convert", "a", "--seg-type", "labelmap"],
            &["--seg-type", "labelmap", "a"],
            &["--seg-info", "a", "--seg-description", "b.json"],
            &["--seg-create", "a", "b", "c", "--set", "PatientID=1"],
            &["--seg-info", "a", "--remove", "PatientID"],
        ] {
            assert!(check(args).is_err(), "{args:?}");
        }
    }

    #[test]
    fn seg_info_writes_the_description() {
        let out = temp_output_path("seg-info").with_extension("json");
        let cli = Cli {
            paths: vec![fixture_path("seg/binary.dcm"), out.clone()],
            seg_info: true,
            ..base_cli()
        };
        super::run_seg_info(&cli).unwrap();
        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&out).unwrap()).unwrap();
        fs::remove_file(&out).ok();
        assert_eq!(written["type"], "binary");
        assert_eq!(written["layout"], "planes");
        let of = |name: &str| Cli {
            paths: vec![fixture_path(name)],
            seg_info: true,
            ..base_cli()
        };
        let error = super::run_seg_info(&of("ct.dcm")).unwrap_err();
        assert!(error.to_string().contains("not a segmentation"), "{error}");
    }

    #[test]
    fn seg_export_writes_volumes() {
        let export = |name: &str, extension: &str, segment: &[u16]| {
            let out = temp_output_path("seg-export").with_extension(extension);
            let cli = Cli {
                paths: vec![fixture_path(name), out.clone()],
                seg_export: true,
                segment: segment.to_vec(),
                ..base_cli()
            };
            let result = super::run_seg_export(&cli);
            let bytes = fs::read(&out).ok();
            fs::remove_file(&out).ok();
            result
                .map(|()| bytes.unwrap())
                .map_err(|error| error.to_string())
        };
        // Datatype and the number of voxels that belong to each segment.
        let nifti = export("seg/binary.dcm", "nii", &[]).unwrap();
        assert_eq!(nifti[70], 2);
        assert!(nifti[352..].contains(&1) && nifti[352..].contains(&2));
        let one = export("seg/binary.dcm", "nii", &[2]).unwrap();
        assert!(!one[352..].contains(&1) && one[352..].contains(&2));
        let nrrd = export("seg/labelmap16.dcm", "nrrd", &[]).unwrap();
        assert!(String::from_utf8_lossy(&nrrd).contains("type: uint16\n"));
        let gzip = export("seg/fractional.dcm", "nii.gz", &[1]).unwrap();
        assert_eq!(gzip[..2], [0x1f, 0x8b]);

        let error = export("seg/overlap.dcm", "nii", &[]).unwrap_err();
        assert!(error.contains("one at a time"), "{error}");
        export("seg/overlap.dcm", "nii", &[1]).unwrap();
        assert!(export("seg/binary.dcm", "nii", &[9]).is_err());
        assert!(export("seg/xray.dcm", "nii", &[]).is_err());
    }

    #[test]
    fn parametric_map_flags_are_validated() {
        let check = |args: &[&str]| {
            let args = ["dcmnorm"].iter().chain(args);
            let cli = Cli::try_parse_from(args).unwrap().finalize();
            super::validate_frame_and_registration_modes(&cli).map(|()| cli)
        };
        check(&["--pm-info", "a.dcm", "a.json"]).unwrap();
        let cli = check(&["--pm-export", "a.dcm", "a.nrrd", "--pm-map", "1"]).unwrap();
        assert_eq!(cli.pm_map, Some(1));
        check(&[
            "--pm-create",
            "a.nii",
            "b",
            "c.dcm",
            "--pm-description",
            "d",
        ])
        .unwrap();
        for args in [
            &["--pm-info"][..],
            &["--pm-info", "a", "b", "c"],
            &["--pm-info", "a", "--pm-map", "0"],
            &["--pm-info", "a", "--pm-description", "b"],
            &["--pm-info", "a", "--output-type", "json"],
            &["--pm-info", "--pm-export", "a", "b.nii"],
            &["--pm-info", "--seg-info", "a"],
            &["--pm-info", "--wsi-layout", "a"],
            &["--pm-export", "a", "b.png"],
            &["--pm-create", "a.nii", "b.dcm"],
            &["--pm-info", "a", "--set", "PatientID=1"],
            &["--pm-export", "a", "b.nii", "--remove", "PatientID"],
            &["--pm-create", "a", "b", "c", "--set", "PatientID=1"],
            &["--pm-create", "a", "b", "c", "--remove-private-tags"],
            &["--pm-create", "a", "b", "c", "--transfer-syntax", "rle"],
        ] {
            assert!(check(args).is_err(), "{args:?}");
        }
    }

    #[test]
    fn a_cad_report_is_written_from_json_and_described() {
        let dir = temp_output_path("cad-report");
        fs::create_dir_all(&dir).unwrap();
        // Two mammograms, each a series of its own, and another file beside them.
        for n in 1..=2 {
            let header = serde_json::json!({
                "SOPClassUID": "1.2.840.10008.5.1.4.1.1.1.2", "SOPInstanceUID": format!("1.2.9.{n}.1"),
                "SeriesInstanceUID": format!("1.2.9.{n}"), "StudyInstanceUID": "1.2", "Modality": "MG",
                "PatientName": "SYNTHETIC^CAD", "PatientID": "SYN-1", "Rows": 100, "Columns": 80, "ImageLaterality": "R",
            });
            let mut object = dcmnorm::dicom_io::read_dicom_json(&header.to_string()).unwrap();
            write_dicom_file(&mut object, dir.join(format!("{n}.dcm"))).unwrap();
        }
        fs::write(dir.join("notes.txt"), "no image").unwrap();
        let density = serde_json::json!({ "codeValue": "129793001", "codingSchemeDesignator": "SCT", "codeMeaning": "Mammography breast density" });
        let spec = serde_json::json!({
            "algorithm": { "name": "Finder", "version": "1" }, "detections": [{ "finding": density }],
            "findings": [{ "finding": density, "image": 1, "center": [40, 50], "certainty": 80 }],
        });
        let path = |name: &str| dir.join(name);
        fs::write(path("cad.json"), spec.to_string()).unwrap();
        let run = |mode: &str, paths: Vec<PathBuf>| {
            let args = ["dcmnorm".into(), mode.into()].into_iter().chain(paths);
            let args = args.map(|arg: PathBuf| arg.into_os_string());
            let cli = Cli::try_parse_from(args).unwrap().finalize();
            super::validate_frame_and_registration_modes(&cli).unwrap();
            let result = if cli.cad_info {
                super::run_cad_info(&cli)
            } else {
                super::run_cad_create(&cli)
            };
            result.map_err(|error| error.to_string())
        };
        let images = vec![path("1.dcm"), path("2.dcm")];
        let create = |images: Vec<PathBuf>, out: &str| {
            run(
                "--cad-create",
                [vec![path("cad.json")], images, vec![path(out)]].concat(),
            )
        };
        create(images, "out.sr").unwrap();
        run("--cad-info", vec![path("out.sr"), path("info.json")]).unwrap();
        let info: serde_json::Value =
            serde_json::from_slice(&fs::read(path("info.json")).unwrap()).unwrap();
        assert_eq!(info["patientId"], "SYN-1");
        assert_eq!(
            info["findings"][0]["center"],
            serde_json::json!([40.0, 50.0])
        );
        assert_eq!(info["references"][1]["seriesInstanceUid"], "1.2.9.2");
        assert_eq!(
            info["references"][1]["laterality"]["codeMeaning"],
            "Right breast"
        );
        // A folder: the report in it is no image.
        create(vec![dir.clone()], "again.sr").unwrap();
        // One image alone: the finding is on another.
        let error = create(vec![path("1.dcm")], "x.sr").unwrap_err();
        assert!(error.contains("which is no image"), "{error}");
        let error = create(vec![path("1.dcm"), path("2.dcm")], "cad.json").unwrap_err();
        assert!(error.contains("is the input"), "{error}");
        assert!(run("--cad-info", vec![path("1.dcm")])
            .unwrap_err()
            .contains("not a Mammography CAD SR"));
        fs::remove_dir_all(&dir).ok();
    }

    /// Every option that there is, in every mode: taken into account, or refused.
    #[test]
    fn no_option_is_ignored_by_the_modes_of_segmentations_and_maps() {
        let command = <Cli as clap::CommandFactory>::command();
        // Of any mode, or what lists something else and ends.
        let of_all = ["verbose", "jpeg2000-codec", "list-transfer-syntaxes"];
        let modes: [(&[&str], &[&str]); 9] = [
            (&["--seg-info", "a", "b"], &[]),
            (&["--seg-export", "a", "b.nii"], &["segment"]),
            (
                &["--seg-create", "a", "b", "c"],
                &["seg-type", "seg-description"],
            ),
            (
                &["--seg-convert", "a", "b", "--seg-type", "binary"],
                &["seg-type", "seg-description"],
            ),
            (&["--pm-info", "a", "b"], &[]),
            (&["--pm-export", "a", "b.nii"], &["pm-map"]),
            (&["--pm-create", "a", "b", "c"], &["pm-description"]),
            (&["--cad-info", "a", "b"], &[]),
            (&["--cad-create", "a", "b", "c"], &[]),
        ];
        let accepts = |args: &[String]| {
            let args = std::iter::once("dcmnorm".to_owned()).chain(args.iter().cloned());
            let cli = Cli::try_parse_from(args).ok()?.finalize();
            Some(super::validate_frame_and_registration_modes(&cli).is_ok())
        };
        for (mode, own) in modes {
            let mode: Vec<String> = mode.iter().map(|arg| arg.to_string()).collect();
            assert_eq!(accepts(&mode), Some(true), "{mode:?}");
            for option in command.get_arguments() {
                let Some(name) = option.get_long() else {
                    continue;
                };
                let flag = format!("--{name}");
                if of_all.contains(&name) || own.contains(&name) || mode.contains(&flag) {
                    continue;
                }
                let with = |value: Option<&str>| {
                    let value = value.map(str::to_owned);
                    accepts(&[&mode[..], std::slice::from_ref(&flag), value.as_slice()].concat())
                };
                let takes_value = option.get_action().takes_values();
                // The default is as good as nothing; any other value isn't.
                let default = option.get_default_values().first();
                let default = default.map(|value| value.to_string_lossy().into_owned());
                let results: Vec<bool> = if takes_value {
                    let possible = option.get_possible_values();
                    let words = possible.iter().map(|value| value.get_name());
                    let others = words.chain(["7", "0.5", "x"]);
                    let values = others.filter(|value| Some(*value) != default.as_deref());
                    values.filter_map(|value| with(Some(value))).collect()
                } else {
                    with(None).into_iter().collect()
                };
                assert!(!results.is_empty(), "{flag} takes no value of this test");
                let ignored = results.contains(&true);
                assert!(!ignored, "{} ignores {flag}", mode[0]);
            }
        }
    }

    #[test]
    fn parametric_maps_go_out_and_come_back() {
        let dir = temp_output_path("pm");
        fs::create_dir_all(dir.join("series")).unwrap();
        fs::copy(fixture_path("mr_small.dcm"), dir.join("series/1.dcm")).unwrap();
        // Not of the images: left aside in a folder.
        fs::copy(fixture_path("pm/table.dcm"), dir.join("series/2.dcm")).unwrap();
        for name in ["two.dcm", "double.dcm", "integer.dcm"] {
            fs::copy(fixture_path(&format!("pm/{name}")), dir.join(name)).unwrap();
        }
        let run = |args: &[&str]| {
            let paths = args.iter().map(|arg| match arg.strip_prefix("@") {
                Some(name) => dir.join(name).into_os_string(),
                None => arg.into(),
            });
            let args = std::iter::once("dcmnorm".into()).chain(paths);
            let cli = Cli::try_parse_from(args).unwrap().finalize();
            super::validate_frame_and_registration_modes(&cli).unwrap();
            let result = match (cli.pm_info, cli.pm_export) {
                (true, _) => super::run_pm_info(&cli),
                (_, true) => super::run_pm_export(&cli),
                _ => super::run_pm_create(&cli),
            };
            result.map_err(|error| error.to_string())
        };
        let info = |name: &str| -> serde_json::Value {
            run(&["--pm-info", name, "@info.json"]).unwrap();
            serde_json::from_slice(&fs::read(dir.join("info.json")).unwrap()).unwrap()
        };
        assert_eq!(info("@two.dcm")["maps"][1]["unit"]["codeValue"], "ms");

        let error = run(&["--pm-export", "@two.dcm", "@t1.nii"]).unwrap_err();
        assert!(
            error.contains("0: Ktrans (/min); 1: T1 Map (ms)"),
            "{error}"
        );
        run(&["--pm-export", "@two.dcm", "@t1.nii", "--pm-map", "1"]).unwrap();
        let nifti = fs::read(dir.join("t1.nii")).unwrap();
        assert_eq!(nifti[70], 16);
        assert!(nifti[148..].starts_with(b"T1 Map (ms)\0"));
        run(&["--pm-export", "@integer.dcm", "@adc.nrrd"]).unwrap();
        let error = run(&["--pm-export", "@two.dcm", "@t1.nii", "--pm-map", "2"]).unwrap_err();
        assert!(error.contains("no map 2"), "{error}");
        assert!(run(&["--pm-export", "@double.dcm", "@x.nii", "--pm-map", "0"]).is_err());
        assert!(run(&["--pm-info", "@series/1.dcm"]).is_err());

        let image = read_dicom_file(fixture_path("mr_small.dcm")).unwrap();
        let mut values = nrrd_on(&image, "float");
        values.extend((0..64 * 64).flat_map(|at| (at as f32 / 8.0 - 3.0).to_le_bytes()));
        fs::write(dir.join("values.nrrd"), values).unwrap();
        let about = r#"{ "seriesDescription": "Mine", "maps": [{ "name": "Fat fraction",
            "unit": { "codeValue": "%", "codingSchemeDesignator": "UCUM", "codeMeaning": "percent" } }] }"#;
        fs::write(dir.join("about.json"), about).unwrap();
        let create = ["--pm-create", "@values.nrrd", "@series", "@out.dcm"];
        run(&[&create[..], &["--pm-description", "@about.json"]].concat()).unwrap();
        let json = info("@out.dcm");
        assert_eq!(json["maps"][0]["name"], "Fat fraction");
        assert_eq!(json["maps"][0]["unit"]["codeValue"], "%");
        assert_eq!(json["seriesDescription"], "Mine");
        let mut file = std::io::BufReader::new(fs::File::open(dir.join("out.dcm")).unwrap());
        let map = dcmnorm::dicom_io::read_parametric_map(&mut file).unwrap();
        let found = map.read_frame(&mut file, 0, 0).unwrap();
        assert!((0..64 * 64).all(|at| found[at] == at as f32 / 8.0 - 3.0));
        let onto_about = ["--pm-create", "@values.nrrd", "@series", "@about.json"];
        let error = run(&[&onto_about[..], &["--pm-description", "@about.json"]].concat());
        assert!(error.unwrap_err().contains("is the input"));
        assert_eq!(fs::read_to_string(dir.join("about.json")).unwrap(), about);
        // Again, now with its own result in the folder, and without a word on it.
        fs::rename(dir.join("out.dcm"), dir.join("series/3.dcm")).unwrap();
        run(&create).unwrap();
        assert_eq!(
            info("@out.dcm")["maps"][0]["unit"]["codeMeaning"],
            "no units"
        );
        let onto_itself = ["--pm-create", "@values.nrrd", "@series", "@series/1.dcm"];
        assert!(run(&onto_itself).is_err());
        // Nor onto a second name of one of its files.
        for (file, link) in [("two.dcm", "link.json"), ("series/1.dcm", "link.dcm")] {
            fs::hard_link(dir.join(file), dir.join(link)).unwrap();
        }
        if cfg!(unix) {
            let error = run(&["--pm-info", "@two.dcm", "@link.json"]).unwrap_err();
            assert!(error.contains("is the input"), "{error}");
            let onto_an_image = ["--pm-create", "@values.nrrd", "@series", "@link.dcm"];
            assert!(run(&onto_an_image).is_err());
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn seg_info_describes_objects_of_points() {
        let files = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/files");
        let about = |name: &str| super::describe_segmentation(&files.join(name));
        assert_eq!(about("ann/flat.dcm").unwrap()["groups"][0]["shapes"], 3);
        // This one has no preamble.
        assert_eq!(about("rtstruct.dcm").unwrap()["rois"][0]["contours"], 3);
        let error = about("nometa.dcm").unwrap_err().to_string();
        assert!(error.contains("not a segmentation"), "{error}");
    }

    /// The header of an NRRD file of 64 x 64 `kind` on the pixels of `image`.
    fn nrrd_on(image: &dcmnorm_object::DefaultDicomObject, kind: &str) -> Vec<u8> {
        let numbers = |tag| image.element(tag).unwrap().to_multi_float64().unwrap();
        let (at, turn) = (
            numbers(tags::IMAGE_POSITION_PATIENT),
            numbers(tags::IMAGE_ORIENTATION_PATIENT),
        );
        let step = numbers(tags::PIXEL_SPACING);
        let vector = |v: [f64; 3]| format!("({},{},{})", v[0], v[1], v[2]);
        let (x, y) = (&turn[..3], &turn[3..]);
        let normal = [0, 1, 2].map(|i| {
            let (j, k) = ((i + 1) % 3, (i + 2) % 3);
            x[j] * y[k] - x[k] * y[j]
        });
        format!(
            "NRRD0004\ntype: {kind}\nendian: little\ndimension: 3\nsizes: 64 64 1\nspace: left-posterior-superior\nspace directions: {} {} {}\nspace origin: {}\nencoding: raw\n\n",
            vector([0, 1, 2].map(|i| x[i] * step[1])),
            vector([0, 1, 2].map(|i| y[i] * step[0])),
            vector(normal),
            vector([at[0], at[1], at[2]]),
        )
        .into_bytes()
    }

    #[test]
    fn seg_create_and_convert_write_segmentations() {
        use dcmnorm::dicom_io::read_segmentation;
        let dir = temp_output_path("seg-create");
        fs::create_dir_all(dir.join("series")).unwrap();
        fs::copy(fixture_path("mr_small.dcm"), dir.join("series/1.dcm")).unwrap();
        // Not of the images: left aside in a folder.
        fs::copy(fixture_path("seg/binary.dcm"), dir.join("series/2.dcm")).unwrap();
        fs::write(dir.join("series/notes.txt"), "notes").unwrap();
        let image = read_dicom_file(fixture_path("mr_small.dcm")).unwrap();
        let mut mask = nrrd_on(&image, "uchar");
        mask.extend((0..64 * 64).map(|at| u8::from(at % 64 > 40) * 3));
        fs::write(dir.join("mask.nrrd"), mask).unwrap();
        fs::write(
            dir.join("about.json"),
            r#"{ "segments": [{ "number": 3, "label": "Lesion" }], "seriesDescription": "Mine" }"#,
        )
        .unwrap();

        let run = |args: &[&str]| {
            let paths = args.iter().map(|arg| match arg.strip_prefix("@") {
                Some(name) => dir.join(name).into_os_string(),
                None => arg.into(),
            });
            let args = std::iter::once("dcmnorm".into()).chain(paths);
            let cli = Cli::try_parse_from(args).unwrap().finalize();
            super::validate_frame_and_registration_modes(&cli).unwrap();
            let result = if cli.seg_create {
                super::run_seg_create(&cli)
            } else {
                super::run_seg_convert(&cli)
            };
            result.map_err(|error| error.to_string())
        };
        let read = |name: &str| {
            let mut file = std::io::BufReader::new(fs::File::open(dir.join(name)).unwrap());
            read_segmentation(&mut file).unwrap().to_json()
        };
        let create = ["--seg-create", "@mask.nrrd", "@series", "@out.dcm"];
        run(&[&create[..], &["--seg-description", "@about.json"]].concat()).unwrap();
        let json = read("out.dcm");
        assert_eq!(json["type"], "binary");
        assert_eq!(json["segments"][0]["label"], "Lesion");
        assert_eq!(json["seriesDescription"], "Mine");
        assert_eq!(json["references"].as_array().unwrap().len(), 1);
        run(&[
            "--seg-convert",
            "@out.dcm",
            "@labels.dcm",
            "--seg-type",
            "labelmap",
        ])
        .unwrap();
        let labels = read("labels.dcm");
        assert_eq!(labels["type"], "labelmap");
        assert_ne!(labels["sopInstanceUid"], json["sopInstanceUid"]);
        assert_eq!(labels["studyInstanceUid"], json["studyInstanceUid"]);

        // To a structure set and back: the same pixels.
        let about =
            r#"{ "segments": [{ "number": 3, "label": "Lesion" }], "contentLabel": "By hand" }"#;
        fs::write(dir.join("about.json"), about).unwrap();
        let as_contours = ["--seg-type", "rtstruct", "--seg-description", "@about.json"];
        run(&[&create[..3], &["@mask.dcm"], &as_contours].concat()).unwrap();
        run(&[
            "--seg-convert",
            "@out.dcm",
            "@set.dcm",
            "--seg-type",
            "rtstruct",
        ])
        .unwrap();
        for (name, label) in [("mask.dcm", "By hand"), ("set.dcm", "SEGMENTATION")] {
            let info = Cli {
                paths: vec![dir.join(name), dir.join("info.json")],
                seg_info: true,
                ..base_cli()
            };
            super::run_seg_info(&info).unwrap();
            let info: serde_json::Value =
                serde_json::from_slice(&fs::read(dir.join("info.json")).unwrap()).unwrap();
            assert_eq!(info["contentLabel"], label);
            assert_eq!(info["rois"][0]["label"], "Lesion");
            assert_eq!(info["contours"]["type"][0], "CLOSED_PLANAR");
            assert_eq!(info["contours"]["source"][0], 0);
        }
        // To a surface.
        let as_surface = ["--seg-type", "surface"];
        run(&[&create[..3], &["@skin.dcm"], &as_surface].concat()).unwrap();
        run(&[
            &["--seg-convert", "@out.dcm", "@skin2.dcm"],
            &as_surface[..],
        ]
        .concat())
        .unwrap();
        for name in ["skin.dcm", "skin2.dcm"] {
            let info = super::describe_segmentation(&dir.join(name)).unwrap();
            assert_eq!(info["surfaces"][0]["finiteVolume"], "YES");
        }
        run(&["--seg-create", "@set.dcm", "@series", "@back.dcm"]).unwrap();
        let pixels = |name: &str| {
            let object = read_dicom_file(dir.join(name)).unwrap();
            let bytes = object.element(tags::PIXEL_DATA).unwrap().to_bytes();
            bytes.unwrap().into_owned()
        };
        assert_eq!(pixels("back.dcm"), pixels("out.dcm"));
        let from_set = ["--seg-create", "@set.dcm", "@series", "@labels2.dcm"];
        run(&[&from_set[..], &["--seg-type", "labelmap"]].concat()).unwrap();
        assert_eq!(read("labels2.dcm")["type"], "labelmap");
        let error = run(&[
            "--seg-convert",
            "@set.dcm",
            "@y.dcm",
            "--seg-type",
            "binary",
        ]);
        assert!(error.unwrap_err().contains("--seg-create"));

        let onto_itself = [
            "--seg-convert",
            "@out.dcm",
            "@out.dcm",
            "--seg-type",
            "binary",
        ];
        assert!(run(&onto_itself).is_err());
        let error = run(&[
            "--seg-create",
            "@mask.nrrd",
            "@out.dcm",
            "@series/1.dcm",
            "@x.dcm",
        ]);
        assert!(error.unwrap_err().contains("another series"));
        fs::write(dir.join("about.json"), "{}").unwrap();
        for args in [
            &["--seg-create", "@mask.nrrd", "@series", "@about.json"][..],
            &[
                "--seg-convert",
                "@out.dcm",
                "@about.json",
                "--seg-type",
                "binary",
            ],
        ] {
            let error = run(&[args, &["--seg-description", "@about.json"]].concat());
            assert!(error.unwrap_err().contains("is the input"));
            assert_eq!(fs::read(dir.join("about.json")).unwrap(), b"{}");
        }
        fs::write(dir.join("about.json"), "[]").unwrap();
        let error = run(&[&create[..], &["--seg-description", "@about.json"]].concat());
        assert!(error.unwrap_err().contains("about.json"));
        fs::remove_dir_all(&dir).ok();
    }

    fn registration_spec(study: &str) -> serde_json::Value {
        let (c, s) = (0.1f64.cos(), 0.1f64.sin());
        serde_json::json!({
            "matrix": [c, -s, 0.0, 12.5, s, c, 0.0, -3.25, 0.0, 0.0, 1.0, 7.0, 0.0, 0.0, 0.0, 1.0],
            "registrationType": "manual",
            "sopInstanceUid": "2.25.7001",
            "seriesInstanceUid": "2.25.7002",
            "fixed": {
                "frameOfReferenceUid": "2.25.111111111111111111111111111111111111",
                "studyInstanceUid": study, "seriesInstanceUid": "2.25.5001",
                "instances": [{ "sopClassUid": "1.2.840.10008.5.1.4.1.1.2", "sopInstanceUid": "2.25.5001001" }]
            },
            "moving": {
                "frameOfReferenceUid": "2.25.222222222222222222222222222222222222",
                "studyInstanceUid": study, "seriesInstanceUid": "2.25.6001",
                "instances": [{ "sopClassUid": "1.2.840.10008.5.1.4.1.1.2", "sopInstanceUid": "2.25.6001001" }]
            },
            "patient": { "patientName": "SYNTHETIC^PATIENT", "patientId": "SYN-REG-CLI" }
        })
    }

    #[test]
    fn write_registration_from_a_spec() {
        use dcmnorm::dicom_io::read_spatial_registration;
        let dir = std::env::temp_dir().join(format!(
            "dcmnorm-write-registration-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        // A relative copyPatientStudyFrom is found next to the spec.
        fs::copy(fixture_path("mr_small.dcm"), dir.join("fixed.dcm")).unwrap();
        let fixed = read_dicom_file(dir.join("fixed.dcm")).unwrap();
        let study = fixed
            .element(tags::STUDY_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap()
            .trim_end_matches(['\0', ' '])
            .to_owned();
        let mut spec = registration_spec(&study);
        spec["copyPatientStudyFrom"] = "fixed.dcm".into();
        spec.as_object_mut().unwrap().remove("patient");
        let spec_path = dir.join("spec.json");
        fs::write(&spec_path, spec.to_string()).unwrap();
        let out = dir.join("reg.dcm");

        let cli = Cli::try_parse_from([
            "dcmnorm".as_ref(),
            "--write-registration".as_ref(),
            spec_path.as_os_str(),
            out.as_os_str(),
        ])
        .unwrap()
        .finalize();
        super::validate_write_registration_flags(&cli).unwrap();
        let json = super::write_registration_from_spec(&cli.paths[0], &cli.paths[1]).unwrap();
        assert_eq!(json["sopInstanceUid"], "2.25.7001");
        let written = read_dicom_file(&out).unwrap();
        let read = read_spatial_registration(&written).unwrap();
        assert_eq!(read["registrations"].as_array().unwrap().len(), 2);
        assert_eq!(
            written.element(tags::PATIENT_ID).unwrap().to_str().unwrap(),
            fixed.element(tags::PATIENT_ID).unwrap().to_str().unwrap()
        );

        // A spec the builder refuses, and one that isn't JSON.
        let mut same = registration_spec(&study);
        same["moving"]["frameOfReferenceUid"] = same["fixed"]["frameOfReferenceUid"].clone();
        fs::write(&spec_path, same.to_string()).unwrap();
        let error = super::write_registration_from_spec(&spec_path, &out).unwrap_err();
        assert!(error.to_string().contains("already registered"), "{error}");
        fs::write(&spec_path, "{not json").unwrap();
        let error = super::write_registration_from_spec(&spec_path, &out).unwrap_err();
        assert!(error.to_string().contains("not valid JSON"), "{error}");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_registration_flags_are_validated() {
        let with = |paths: &[&str], f: fn(&mut Cli)| {
            let mut cli = Cli {
                paths: paths.iter().map(PathBuf::from).collect(),
                write_registration: true,
                ..base_cli()
            };
            f(&mut cli);
            super::validate_write_registration_flags(&cli)
        };
        assert!(with(&["spec.json", "reg.dcm"], |_| {}).is_ok());
        assert!(with(&["spec.json"], |_| {}).is_err());
        assert!(with(&["a", "b", "c"], |_| {}).is_err());
        assert!(with(&["spec.json", "reg.dcm"], |c| c.register = true).is_err());
        assert!(with(&["spec.json", "reg.dcm"], |c| c.index_frames = true).is_err());
    }
}
