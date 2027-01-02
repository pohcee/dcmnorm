use std::borrow::Cow;
use std::sync::OnceLock;

use crate::perf;
use dcmnorm_core::value::{PixelFragmentSequence, Value};
use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_encoding::transfer_syntax::{Codec, TransferSyntaxIndex};
use dcmnorm_object::DefaultDicomObject;
use dcmnorm_transcode::{one_bit, TransferSyntaxRegistry};
#[cfg(feature = "render")]
use image::codecs::jpeg::JpegEncoder;
#[cfg(feature = "render")]
use image::codecs::png::PngEncoder;
#[cfg(feature = "render")]
use image::{ColorType, GrayImage, ImageEncoder, RgbImage};
#[cfg(feature = "render")]
use moxcms::{ColorProfile, Layout, ParsingOptions, RenderingIntent, TransformOptions};
#[cfg(not(target_arch = "wasm32"))]
use rayon::prelude::*;

use super::deep_samples::{
    frame_depth, frame_precision, is_jpeg_or_jpegls_transfer_syntax, Declared,
};
use super::frame_decoder::FrameDecoder;
use super::frame_index::pixel_facts;
use super::grey_look::forget_stored_values;
use super::io::{
    apply_jpeg2000_component_correction, apply_jpeg2000_precision_correction, check_fits_native,
    encapsulated_frame_fragment_range, holds_native_frames, is_htj2k_transfer_syntax,
    is_jpeg2000_transfer_syntax, is_jpeg_ls_transfer_syntax, is_mpeg_transfer_syntax,
    jpeg2000_component_mismatch, jpeg2000_frame_packs_rgb, jpeg2000_frame_uses_mct,
    jpeg2000_precision_mismatch, kakadu_ffi_enabled, native_pixel_value_from_little_endian_bytes,
    normalize_transfer_syntax_uid, set_bits_stored, transcode_dcmnorm_object, transcode_in_memory,
    JPEG2000_DEBUG_ENV_FLAG,
};
use super::redact::{self, FrameBoxes};
use super::region::{crop_raw_output, crop_rendered_frame};
use super::types::RenderError;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RenderOutputFormat {
    Raw,
    Png,
    Jpeg,
}

#[derive(Clone, Debug, PartialEq)]
pub enum BoxLength {
    Pixels(u32),
    Percent(f64),
}

impl Default for BoxLength {
    fn default() -> Self {
        Self::Pixels(0)
    }
}

/// A filled rectangle drawn on a rendered image for redaction purposes.
///
/// Coordinates are in output-image pixels (after any resizing).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BoundingBox {
    /// X offset for the left edge. Negative values are measured from the right edge.
    pub x: i32,
    /// Y offset for the top edge. Negative values are measured from the bottom edge.
    pub y: i32,
    /// Width of the box in pixels or as a percentage of image width.
    pub width: BoxLength,
    /// Height of the box in pixels or as a percentage of image height.
    pub height: BoxLength,
}

/// Summary of a DICOM overlay plane (group `60xx`) discovered on an instance, independent of
/// whether it was actually rendered - see `RenderPipelineOptions::show_overlays`/`overlay_index`.
#[derive(Clone, Debug, PartialEq)]
pub struct OverlaySummary {
    /// 0-based ordinal among the overlay groups present on this instance, ascending by group.
    /// This is the value `RenderPipelineOptions::overlay_index` selects by.
    pub index: usize,
    /// The raw DICOM overlay group, e.g. `0x6000`, `0x6002`, ... `0x601E`.
    pub group: u16,
    pub rows: u16,
    pub columns: u16,
    /// `OverlayType` (60xx,0040): `"G"` (graphics) or `"R"` (ROI), when present.
    pub overlay_type: Option<String>,
    /// `OverlayLabel` (60xx,1500), falling back to `OverlayDescription` (60xx,0022).
    pub label: Option<String>,
}

#[derive(Clone, Debug)]
pub struct RenderPipelineOptions {
    pub frame_index: usize,
    pub apply_modality_lut: bool,
    pub apply_voi_lut: bool,
    pub apply_icc_profile: bool,
    pub window_center: Option<f64>,
    pub window_width: Option<f64>,
    pub jpeg_quality: u8,
    /// Explicit output width in pixels. When combined with `output_height`, the image is scaled
    /// to the exact dimensions. When used alone, the height is computed from the aspect ratio
    /// of `region` (after clamping to the frame) when one is set, else of the frame.
    pub output_width: Option<u32>,
    /// Explicit output height in pixels. When combined with `output_width`, the image is scaled
    /// to the exact dimensions. When used alone, the width is computed from the aspect ratio of
    /// `region` (after clamping to the frame) when one is set, else of the frame.
    pub output_height: Option<u32>,
    /// Scale output while preserving aspect ratio so the longer side equals this value.
    pub scale_max_size: Option<u32>,
    /// Filled rectangles to draw over the output image for redaction.
    ///
    /// Coordinates are applied after any resizing, but before padding, referencing source image pixels.
    /// On a tile of a whole slide image, or of another image with a total pixel matrix, they are in
    /// pixels of that matrix instead, before any region or resizing; if the place of the tile is not
    /// known, rendering fails.
    /// Raw output, which is never resized, refuses them together with an output size.
    pub bounding_boxes: Vec<BoundingBox>,
    /// Fill color for bounding boxes as `[R, G, B]`, values 0-255. Defaults to `[0, 0, 0]` (black).
    pub bounding_box_color: [u8; 3],
    /// Pad the image to a square canvas when `scale_max_size` is set.
    pub pad: bool,
    /// Pad color for the square canvas as `[R, G, B]`. Defaults to `[0, 0, 0]` (black).
    pub pad_color: [u8; 3],
    /// Whether to composite an overlay plane onto the rendered image, when the instance has one.
    /// Defaults to `true` - the first available overlay renders by default.
    pub show_overlays: bool,
    /// Which overlay to render, by its `OverlaySummary::index` (0-based, ascending by DICOM
    /// group). `None` selects the first available overlay (index 0). Ignored when
    /// `show_overlays` is `false`.
    pub overlay_index: Option<usize>,
    /// Fill color for composited overlay pixels as `[R, G, B]`. Defaults to `[0, 255, 0]` (green).
    pub overlay_color: [u8; 3],
    /// Render only this rectangle of the frame (source pixel coordinates). Applied after the
    /// frame is rendered (and any overlay composited) and BEFORE output scaling, redaction boxes
    /// and padding. A region partly outside the frame is clamped to it; an empty or fully
    /// outside region is an error. See [`super::region`] for the full semantics.
    pub region: Option<super::region::Region>,
}

impl Default for RenderPipelineOptions {
    fn default() -> Self {
        Self {
            frame_index: 0,
            apply_modality_lut: true,
            apply_voi_lut: true,
            apply_icc_profile: true,
            window_center: None,
            window_width: None,
            jpeg_quality: 90,
            output_width: None,
            output_height: None,
            scale_max_size: None,
            bounding_boxes: Vec::new(),
            bounding_box_color: [0, 0, 0],
            pad: false,
            pad_color: [0, 0, 0],
            show_overlays: true,
            overlay_index: None,
            overlay_color: [0, 255, 0],
            region: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct RenderFrameOutput {
    pub width: u16,
    pub height: u16,
    pub samples_per_pixel: u16,
    pub bits_allocated: u16,
    pub format: RenderOutputFormat,
    pub bytes: Vec<u8>,
    /// All overlay planes present on the source instance, regardless of whether one was rendered.
    pub overlays: Vec<OverlaySummary>,
    /// Which overlay (by `OverlaySummary::index`) was actually composited into `bytes`, if any.
    pub selected_overlay_index: Option<usize>,
    /// What was wrong with the source frame that `bytes` show, which was decoded nevertheless, as
    /// [`FrameDecoder::warning`](crate::dicom_io::FrameDecoder::warning) says it: `"image_data_missing"`,
    /// `"completeness_unknown"`, `"color_order_uncertain"`, `"bit_depth_uncertain"` or `"end_marker_missing"`. Of a plane or a view of a volume, that of the volume.
    pub warning: Option<&'static str>,
}

// pub(crate): shared with dicom_io::volume, which decodes/reformats a series' frames into a 3D
// volume via the same per-file metadata/pixel-decode primitives this module already uses for 2D
// rendering (see `decode_frame_grayscale_values` below), rather than duplicating them.
#[derive(Clone, Debug)]
pub(crate) struct RenderMetadata {
    pub(crate) rows: u16,
    pub(crate) cols: u16,
    pub(crate) samples_per_pixel: u16,
    pub(crate) bits_allocated: u16,
    pub(crate) bits_stored: u16,
    pub(crate) pixel_representation: u16,
    pub(crate) planar_configuration: u16,
    pub(crate) number_of_frames: usize,
    pub(crate) photometric_interpretation: String,
}

#[derive(Clone, Debug)]
pub(crate) struct RenderedFramePixels {
    pub(crate) width: u16,
    pub(crate) height: u16,
    pub(crate) samples_per_pixel: u16,
    pub(crate) bytes: Vec<u8>,
}

pub fn render_dicom_frame(
    object: &DefaultDicomObject,
    output_format: RenderOutputFormat,
    options: &RenderPipelineOptions,
) -> Result<RenderFrameOutput, RenderError> {
    let _scope = perf::scope("render.render_dicom_frame");
    let frames = render_dicom_frames(object, output_format, options)?;
    let frame = frames
        .into_iter()
        .next()
        .ok_or(RenderError::InvalidFrameIndex {
            requested: options.frame_index,
            number_of_frames: 0,
        })?;
    Ok(frame)
}

pub fn render_dicom_frames(
    object: &DefaultDicomObject,
    output_format: RenderOutputFormat,
    options: &RenderPipelineOptions,
) -> Result<Vec<RenderFrameOutput>, RenderError> {
    render_dicom_frames_impl(object, output_format, options, false)
}

/// Render one frame through the whole display pipeline (modality LUT, VOI window/LUT,
/// presentation LUT shape / MONOCHROME1 inversion, palette color and YBR conversion, ICC profile,
/// overlay, resize, bounding boxes, padding) exactly as for PNG/JPEG output, but return the
/// 8-bit pixels themselves instead of an encoded image: `samples_per_pixel` 1 (grayscale) or 3
/// (RGB, interleaved), `width * height * samples_per_pixel` bytes, rows top to bottom.
/// `format` is [`RenderOutputFormat::Raw`] and `bits_allocated` 8. (Plain `Raw` output from
/// [`render_dicom_frame`] is the frame's stored pixel data instead, before any of that.)
pub fn render_dicom_frame_pixels(
    object: &DefaultDicomObject,
    options: &RenderPipelineOptions,
) -> Result<RenderFrameOutput, RenderError> {
    render_dicom_frames_impl(object, RenderOutputFormat::Raw, options, true)?
        .into_iter()
        .next()
        .ok_or(RenderError::InvalidFrameIndex {
            requested: options.frame_index,
            number_of_frames: 0,
        })
}

fn render_dicom_frames_impl(
    object: &DefaultDicomObject,
    output_format: RenderOutputFormat,
    options: &RenderPipelineOptions,
    rendered_pixels: bool,
) -> Result<Vec<RenderFrameOutput>, RenderError> {
    render_requested_frame(object, output_format, options, rendered_pixels)
}

fn render_requested_frame(
    object: &DefaultDicomObject,
    output_format: RenderOutputFormat,
    options: &RenderPipelineOptions,
    rendered_pixels: bool,
) -> Result<Vec<RenderFrameOutput>, RenderError> {
    let _scope = perf::scope("render.render_dicom_frames");
    validate_user_window_overrides(options)?;

    let boxes = FrameBoxes::of(object, &options.bounding_boxes)?;
    if let Some(frame_object) = try_decode_single_frame_object(object, options.frame_index)? {
        let metadata = read_render_metadata(&frame_object)?;
        let overlays = discover_overlays(&frame_object);
        validate_overlay_index(options, &overlays)?;

        if output_format == RenderOutputFormat::Raw && !rendered_pixels {
            let _raw_scope = perf::scope("render.raw_frame_extract");
            let on_frame = (&boxes, options.frame_index, true);
            let mut raw =
                raw_frame_output(&frame_object, &metadata, 0, on_frame, options, overlays)?;
            raw.warning = decoded_frame_warning(object, options.frame_index, &metadata);
            return Ok(vec![raw]);
        }

        let selected_overlay = resolve_selected_overlay(options, &overlays);
        let slide_icc = slide_icc_profile(object, options);
        let mut frame =
            render_single_frame(&frame_object, &metadata, 0, options, slide_icc.as_deref())?;
        if let Some(index) = selected_overlay {
            composite_overlay(
                &mut frame,
                &frame_object,
                &metadata,
                0,
                options.frame_index,
                &overlays[index],
                options.overlay_color,
            )?;
        }
        let frame = finish_frame(frame, options.frame_index, true, &boxes, options)?;
        let mut encoded = encode_rendered_frame(&frame, output_format, options.jpeg_quality)?;
        encoded.overlays = overlays;
        encoded.selected_overlay_index = selected_overlay;
        encoded.warning = decoded_frame_warning(object, options.frame_index, &metadata);
        return Ok(vec![encoded]);
    }

    let working = ensure_native_render_object(object)?;
    let metadata = read_render_metadata(working.as_ref())?;
    let overlays = discover_overlays(working.as_ref());
    validate_overlay_index(options, &overlays)?;

    if output_format == RenderOutputFormat::Raw && !rendered_pixels {
        let _raw_scope = perf::scope("render.raw_frame_extract");
        let index = options.frame_index;
        let on_frame = (&boxes, index, true);
        let mut raw = raw_frame_output(
            working.as_ref(),
            &metadata,
            index,
            on_frame,
            options,
            overlays,
        )?;
        raw.warning = decoded_frame_warning(object, index, &metadata);
        return Ok(vec![raw]);
    }

    let selected_overlay = resolve_selected_overlay(options, &overlays);
    let slide_icc = slide_icc_profile(object, options);
    let mut frame = render_single_frame(
        working.as_ref(),
        &metadata,
        options.frame_index,
        options,
        slide_icc.as_deref(),
    )?;
    if let Some(index) = selected_overlay {
        composite_overlay(
            &mut frame,
            working.as_ref(),
            &metadata,
            options.frame_index,
            options.frame_index,
            &overlays[index],
            options.overlay_color,
        )?;
    }
    let frame = finish_frame(frame, options.frame_index, true, &boxes, options)?;
    let mut encoded = encode_rendered_frame(&frame, output_format, options.jpeg_quality)?;
    encoded.overlays = overlays;
    encoded.selected_overlay_index = selected_overlay;
    encoded.warning = decoded_frame_warning(object, options.frame_index, &metadata);
    Ok(vec![encoded])
}

/// Frame `pixel_frame` of the pixel data of `object` as it is stored, cropped to the region and
/// with the boxes painted over it: those of the frame with this number in the whole image, and
/// whether to warn of boxes beside it.
fn raw_frame_output(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    pixel_frame: usize,
    (frame_boxes, frame_index, warn): (&FrameBoxes, usize, bool),
    options: &RenderPipelineOptions,
    overlays: Vec<OverlaySummary>,
) -> Result<RenderFrameOutput, RenderError> {
    let boxes = frame_boxes.on(frame_index)?;
    if !options.bounding_boxes.is_empty() {
        check_subsampling(object, metadata)?;
        // Raw output is never scaled, so boxes for the scaled image would miss.
        if options.output_width.is_some()
            || options.output_height.is_some()
            || options.scale_max_size.is_some()
        {
            return Err(RenderError::InvalidRegion(
                "redaction boxes can't be placed on a scaled image in raw output, which is not \
                 scaled; leave the output size out"
                    .to_owned(),
            ));
        }
    }
    let color = options.bounding_box_color;
    let mut bytes = get_frame_bytes(object, metadata, pixel_frame)?;
    let on_tile = matches!(frame_boxes, FrameBoxes::Tiles(_));
    if on_tile {
        let size = (metadata.cols, metadata.rows);
        paint_boxes_on_stored_frame(&mut bytes, size, metadata, boxes, color)?;
    }
    let mut output = crop_raw_output(
        RenderFrameOutput {
            width: metadata.cols,
            height: metadata.rows,
            samples_per_pixel: metadata.samples_per_pixel,
            bits_allocated: metadata.bits_allocated,
            format: RenderOutputFormat::Raw,
            bytes,
            overlays,
            selected_overlay_index: None,
            warning: None,
        },
        options.region.as_ref(),
        metadata.planar_configuration == 1,
    )?;
    if !on_tile {
        let size = (output.width, output.height);
        if warn {
            redact::warn_of_boxes_beside(boxes, u32::from(size.0), u32::from(size.1));
        }
        paint_boxes_on_stored_frame(&mut output.bytes, size, metadata, boxes, color)?;
    }
    Ok(output)
}

/// Crops, scales and pads a rendered frame and draws the boxes on it. They are placed on what is
/// shown, but on a tile, which is only a part of an image, on that image.
fn finish_frame(
    mut frame: RenderedFramePixels,
    frame_index: usize,
    warn: bool,
    boxes: &FrameBoxes,
    options: &RenderPipelineOptions,
) -> Result<RenderedFramePixels, RenderError> {
    let color = options.bounding_box_color;
    let on_frame = boxes.on(frame_index)?;
    let on_tile = matches!(boxes, FrameBoxes::Tiles(_));
    if on_tile {
        draw_bounding_boxes(&mut frame, on_frame, color);
    }
    let frame = crop_rendered_frame(frame, options.region.as_ref())?;
    let mut frame = maybe_resize_frame(frame, options)?;
    if !on_tile {
        if warn {
            redact::warn_of_boxes_beside(on_frame, frame.width.into(), frame.height.into());
        }
        draw_bounding_boxes(&mut frame, on_frame, color);
    }
    Ok(maybe_pad_frame(frame, options))
}

pub fn render_all_dicom_frames(
    object: &DefaultDicomObject,
    output_format: RenderOutputFormat,
    options: &RenderPipelineOptions,
) -> Result<Vec<RenderFrameOutput>, RenderError> {
    render_every_frame(object, output_format, options)
}

fn render_every_frame(
    object: &DefaultDicomObject,
    output_format: RenderOutputFormat,
    options: &RenderPipelineOptions,
) -> Result<Vec<RenderFrameOutput>, RenderError> {
    let _scope = perf::scope("render.render_all_dicom_frames");
    validate_user_window_overrides(options)?;
    let boxes = FrameBoxes::of(object, &options.bounding_boxes)?;
    let working = ensure_native_render_object(object)?;
    let metadata = read_render_metadata(working.as_ref())?;
    let overlays = discover_overlays(working.as_ref());
    validate_overlay_index(options, &overlays)?;
    let selected_overlay = resolve_selected_overlay(options, &overlays);

    if output_format == RenderOutputFormat::Raw {
        return (0..metadata.number_of_frames)
            .map(|index| {
                let overlays = overlays.clone();
                let on_frame = (&boxes, index, index == 0);
                let mut raw = raw_frame_output(
                    working.as_ref(),
                    &metadata,
                    index,
                    on_frame,
                    options,
                    overlays,
                )?;
                raw.warning = decoded_frame_warning(object, index, &metadata);
                Ok(raw)
            })
            .collect();
    }

    let rendered = render_all_frames(working.as_ref(), &metadata, options)?;
    let _post_scope = perf::scope("render.render_all_postprocess_parallel");
    let process_frame = |(frame_index, mut frame)| {
        if let Some(index) = selected_overlay {
            composite_overlay(
                &mut frame,
                working.as_ref(),
                &metadata,
                frame_index,
                frame_index,
                &overlays[index],
                options.overlay_color,
            )?;
        }
        let final_frame = finish_frame(frame, frame_index, frame_index == 0, &boxes, options)?;
        let mut encoded = encode_rendered_frame(&final_frame, output_format, options.jpeg_quality)?;
        encoded.overlays = overlays.clone();
        encoded.selected_overlay_index = selected_overlay;
        encoded.warning = decoded_frame_warning(object, frame_index, &metadata);
        Ok(encoded)
    };
    #[cfg(not(target_arch = "wasm32"))]
    let results = rendered
        .into_par_iter()
        .enumerate()
        .map(process_frame)
        .collect::<Vec<_>>();
    #[cfg(target_arch = "wasm32")]
    let results = rendered
        .into_iter()
        .enumerate()
        .map(process_frame)
        .collect::<Vec<_>>();

    results.into_iter().collect()
}

pub fn render_all_dicom_video_frames(
    object: &DefaultDicomObject,
    options: &RenderPipelineOptions,
) -> Result<Vec<RenderFrameOutput>, RenderError> {
    let mut frames = Vec::new();
    for_each_video_frame(object, options, &mut |frame| {
        frames.push(frame);
        Ok(())
    })?;
    Ok(frames)
}

/// Renders every frame for a movie and passes them on in order. Holds as many as there are threads
/// to render them.
pub(super) fn for_each_video_frame(
    object: &DefaultDicomObject,
    options: &RenderPipelineOptions,
    sink: &mut dyn FnMut(RenderFrameOutput) -> Result<(), RenderError>,
) -> Result<(), RenderError> {
    let _scope = perf::scope("render.for_each_video_frame");
    validate_user_window_overrides(options)?;
    let boxes = FrameBoxes::of(object, &options.bounding_boxes)?;
    let working = ensure_native_render_object(object)?;
    let metadata = read_render_metadata(working.as_ref())?;
    let overlays = discover_overlays(working.as_ref());
    validate_overlay_index(options, &overlays)?;
    let selected_overlay = resolve_selected_overlay(options, &overlays);
    let render_one = |frame_index| {
        let mut frame = render_nth_frame(working.as_ref(), &metadata, options, frame_index)?;
        if let Some(index) = selected_overlay {
            composite_overlay(
                &mut frame,
                working.as_ref(),
                &metadata,
                frame_index,
                frame_index,
                &overlays[index],
                options.overlay_color,
            )?;
        }
        let final_frame = finish_frame(frame, frame_index, frame_index == 0, &boxes, options)?;
        // Only the pixels go into a movie, with the overlay drawn, not what describes it.
        Ok(RenderFrameOutput {
            width: final_frame.width,
            height: final_frame.height,
            samples_per_pixel: final_frame.samples_per_pixel,
            bits_allocated: 8,
            format: RenderOutputFormat::Raw,
            bytes: final_frame.bytes,
            overlays: Vec::new(),
            selected_overlay_index: None,
            warning: decoded_frame_warning(object, frame_index, &metadata),
        })
    };
    #[cfg(not(target_arch = "wasm32"))]
    let at_once = rayon::current_num_threads();
    #[cfg(target_arch = "wasm32")]
    let at_once = 1;
    for first in (0..metadata.number_of_frames).step_by(at_once) {
        let batch = first..metadata.number_of_frames.min(first + at_once);
        #[cfg(not(target_arch = "wasm32"))]
        let batch = batch.into_par_iter();
        let rendered: Vec<Result<RenderFrameOutput, RenderError>> = batch.map(render_one).collect();
        for frame in rendered {
            sink(frame?)?;
        }
    }
    Ok(())
}

/// A copy of `object` whose pixel data is every frame as rendered, with `options.bounding_boxes`
/// drawn over it, in the given transfer syntax. With boxes the copies of the pixels are removed as
/// [`redact_dicom_pixels_to_transfer_syntax`] does. The frames keep the size of the image: the
/// options for output size, region and padding do not apply, and the boxes are placed on the image.
pub fn render_dicom_to_recompressed_object(
    object: &DefaultDicomObject,
    target_transfer_syntax_uid: &str,
    options: &RenderPipelineOptions,
) -> Result<DefaultDicomObject, RenderError> {
    let (mut working, boxes) =
        native_copy_to_paint(object, target_transfer_syntax_uid, &options.bounding_boxes)?;
    let metadata = read_render_metadata(&working)?;
    let rendered_frames = render_all_frames(&working, &metadata, options)?;

    // One for grey only: what has a palette is rendered in colour.
    let output_samples_per_pixel = rendered_frames.first().map_or(1, |f| f.samples_per_pixel);
    if metadata.samples_per_pixel == 1 {
        forget_stored_values(&mut working);
    }
    let mut rendered_pixel_data = Vec::new();
    for (index, mut frame) in rendered_frames.into_iter().enumerate() {
        draw_bounding_boxes(&mut frame, boxes.on(index)?, options.bounding_box_color);
        rendered_pixel_data.extend_from_slice(&frame.bytes);
    }

    let output_photometric = if output_samples_per_pixel == 1 {
        "MONOCHROME2"
    } else {
        "RGB"
    };

    working.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::from(rendered_pixel_data),
    ));
    working.put(DataElement::new(
        tags::BITS_ALLOCATED,
        VR::US,
        PrimitiveValue::from(8u16),
    ));
    working.put(DataElement::new(
        tags::BITS_STORED,
        VR::US,
        PrimitiveValue::from(8u16),
    ));
    working.put(DataElement::new(
        tags::HIGH_BIT,
        VR::US,
        PrimitiveValue::from(7u16),
    ));
    working.put(DataElement::new(
        tags::PIXEL_REPRESENTATION,
        VR::US,
        PrimitiveValue::from(0u16),
    ));
    working.put(DataElement::new(
        tags::SAMPLES_PER_PIXEL,
        VR::US,
        PrimitiveValue::from(output_samples_per_pixel),
    ));
    working.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from(output_photometric),
    ));

    if output_samples_per_pixel > 1 {
        working.put(DataElement::new(
            tags::PLANAR_CONFIGURATION,
            VR::US,
            PrimitiveValue::from(0u16),
        ));
    } else {
        working.remove_element(tags::PLANAR_CONFIGURATION);
    }

    let recompressed = transcode_dcmnorm_object(&working, target_transfer_syntax_uid)?;
    Ok(recompressed)
}

/// A copy of `object` in the given transfer syntax, with `boxes` painted over the pixels of every
/// frame.
///
/// The boxes are in pixels of a frame, but for tiles (a whole slide image) in those of the total pixel
/// matrix. If the place of a tile is not known, that is an error.
///
/// What would still show the covered pixels is removed with them: every Icon Image Sequence, at the
/// top level and in the items of sequences, also where these are stored with unknown VR; Float and
/// Double Float Pixel Data next to the Pixel Data; the former pixel data that an Original Attributes
/// Sequence may keep; and the padding after the data set. Overlays are cleared inside the boxes.
/// What can't be read is removed or kept with a warning on stderr. Other images in private elements
/// or in sequences stay: they need not show the same image. With no boxes nothing is removed.
pub fn redact_dicom_pixels_to_transfer_syntax(
    object: &DefaultDicomObject,
    target_transfer_syntax_uid: &str,
    boxes: &[BoundingBox],
    color: [u8; 3],
) -> Result<DefaultDicomObject, RenderError> {
    let has_boxes = !boxes.is_empty();
    let (mut working, boxes) = native_copy_to_paint(object, target_transfer_syntax_uid, boxes)?;
    let metadata = read_render_metadata(&working)?;

    if metadata.bits_allocated != 1 && metadata.bits_allocated != 8 && metadata.bits_allocated != 16
    {
        return Err(RenderError::UnsupportedBitsAllocated(
            metadata.bits_allocated,
        ));
    }

    if metadata.samples_per_pixel != 1 && metadata.samples_per_pixel != 3 {
        return Err(RenderError::UnsupportedSamplesPerPixel(
            metadata.samples_per_pixel,
        ));
    }

    if metadata.samples_per_pixel == 3 && metadata.planar_configuration > 1 {
        return Err(RenderError::UnsupportedPlanarConfiguration(
            metadata.planar_configuration,
        ));
    }

    if has_boxes {
        check_subsampling(&working, &metadata)?;
    }
    let (_, frame_len) = frame_layout(&metadata)?;
    #[cfg(feature = "video-codec")]
    let look = super::video::look_in_h264(&working, target_transfer_syntax_uid);
    let mut redacted_pixel_data = Vec::with_capacity(frame_len * metadata.number_of_frames);
    for frame_index in 0..metadata.number_of_frames {
        let mut frame_bytes = get_frame_bytes(&working, &metadata, frame_index)?;
        let size = (metadata.cols, metadata.rows);
        paint_boxes_on_stored_frame(
            &mut frame_bytes,
            size,
            &metadata,
            boxes.on(frame_index)?,
            color,
        )?;
        redacted_pixel_data.extend_from_slice(&frame_bytes);
    }
    #[cfg(feature = "video-codec")]
    if let Some(look) = look {
        super::video::fix_look(&mut working, &look, &mut redacted_pixel_data, frame_len);
    }

    if metadata.bits_allocated == 1 {
        let pixels = frame_layout(&metadata)?.0;
        redacted_pixel_data = one_bit::join(redacted_pixel_data.chunks(frame_len.max(1)), pixels);
    }

    let pixel_vr = if metadata.bits_allocated > 8 {
        VR::OW
    } else {
        VR::OB
    };
    working.put(DataElement::new(
        tags::PIXEL_DATA,
        pixel_vr,
        native_pixel_value_from_little_endian_bytes(redacted_pixel_data, metadata.bits_allocated)?,
    ));

    let recompressed = transcode_dcmnorm_object(&working, target_transfer_syntax_uid)?;
    Ok(recompressed)
}

/// The native copy of `object` that a function writing DICOM works on. Every such function that
/// paints `boxes` over pixels must start here, so that no other copy of what they cover is written.
fn native_copy_to_paint(
    object: &DefaultDicomObject,
    target_transfer_syntax_uid: &str,
    boxes: &[BoundingBox],
) -> Result<(DefaultDicomObject, FrameBoxes), RenderError> {
    let on_frames = FrameBoxes::of(object, boxes)?;
    check_fits_native(object, target_transfer_syntax_uid)?;
    let mut working = object.clone();
    if !boxes.is_empty() {
        // Before the conversion, which refuses a compressed icon.
        redact::remove_copies_of_the_pixels(&mut working);
    }
    let mut working = transcode_in_memory(working, uids::EXPLICIT_VR_LITTLE_ENDIAN)?;
    check_number_of_frames(&working)?;
    if !boxes.is_empty() {
        let metadata = read_render_metadata(&working)?;
        let size = (metadata.cols, metadata.rows);
        if matches!(on_frames, FrameBoxes::Same(_)) {
            redact::warn_of_boxes_beside(boxes, u32::from(size.0), u32::from(size.1));
        }
        redact::clear_overlays(&mut working, &on_frames, size);
    }
    Ok((working, on_frames))
}

fn render_nth_frame(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    options: &RenderPipelineOptions,
    frame_index: usize,
) -> Result<RenderedFramePixels, RenderError> {
    let mut frame_options = options.clone();
    frame_options.frame_index = frame_index;
    let slide_icc = slide_icc_profile(object, &frame_options);
    render_single_frame(
        object,
        metadata,
        frame_index,
        &frame_options,
        slide_icc.as_deref(),
    )
}

fn render_all_frames(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    options: &RenderPipelineOptions,
) -> Result<Vec<RenderedFramePixels>, RenderError> {
    let _scope = perf::scope("render.render_all_frames");
    let render_one = |frame_index| render_nth_frame(object, metadata, options, frame_index);
    #[cfg(not(target_arch = "wasm32"))]
    let results = (0..metadata.number_of_frames)
        .into_par_iter()
        .map(render_one)
        .collect::<Vec<_>>();
    #[cfg(target_arch = "wasm32")]
    let results = (0..metadata.number_of_frames)
        .map(render_one)
        .collect::<Vec<_>>();

    results.into_iter().collect()
}

/// Paints `boxes` over the stored samples of one native frame of `width` by `height` pixels.
///
/// A layout it does not know is an error, never a frame that only looks redacted.
pub(super) fn paint_boxes_on_stored_frame(
    frame: &mut [u8],
    (width, height): (u16, u16),
    metadata: &RenderMetadata,
    boxes: &[BoundingBox],
    color: [u8; 3],
) -> Result<(), RenderError> {
    if boxes.is_empty() {
        return Ok(());
    }

    let samples = usize::from(metadata.samples_per_pixel);
    let pixels = usize::from(width) * usize::from(height);
    let photometric = metadata.photometric_interpretation.as_str();
    let subsampled = photometric == "YBR_FULL_422";
    if photometric.ends_with("_420")
        || photometric.ends_with("_422")
            && (!subsampled || samples != 3 || metadata.bits_allocated != 8)
    {
        return Err(RenderError::UnsupportedPhotometricInterpretation(
            photometric.to_owned(),
        ));
    }
    if samples > 1 && metadata.planar_configuration > 1 {
        return Err(RenderError::UnsupportedPlanarConfiguration(
            metadata.planar_configuration,
        ));
    }
    if metadata.bits_allocated == 1 && samples != 1 {
        return Err(RenderError::UnsupportedSamplesPerPixel(
            metadata.samples_per_pixel,
        ));
    }
    let expected = match metadata.bits_allocated {
        1 => pixels.div_ceil(8),
        8 if subsampled => pixels * 2,
        8 => pixels * samples,
        16 => pixels * samples * 2,
        other => return Err(RenderError::UnsupportedBitsAllocated(other)),
    };
    if frame.len() < expected {
        return Err(RenderError::InvalidPixelDataLength {
            expected,
            actual: frame.len(),
        });
    }

    let values = stored_box_color(metadata, color);
    let planar = samples > 1 && metadata.planar_configuration == 1;
    for bbox in boxes {
        let (x_start, x_end, y_start, y_end) =
            clamped_box(bbox, u32::from(width), u32::from(height));
        for y in y_start..y_end {
            for x in x_start..x_end {
                let pixel = y as usize * usize::from(width) + x as usize;
                if metadata.bits_allocated == 1 {
                    set_bit_sample(frame, pixel, rgb_to_luma(color) >= 128);
                } else if subsampled {
                    // Two pixels share their Cb and Cr, so both are painted.
                    let pair = pixel / 2;
                    let at = if planar {
                        let (cb, cr) = (pixels + pair, pixels + pixels / 2 + pair);
                        [pair * 2, pair * 2 + 1, cb, cr]
                    } else {
                        [pair * 4, pair * 4 + 1, pair * 4 + 2, pair * 4 + 3]
                    };
                    for (at, value) in at.into_iter().zip([0, 0, 1, 2]) {
                        if let Some(sample) = frame.get_mut(at) {
                            *sample = values[value] as u8;
                        }
                    }
                } else {
                    for (sample, value) in values.iter().enumerate() {
                        let at = if planar {
                            sample * pixels + pixel
                        } else {
                            pixel * samples + sample
                        };
                        if metadata.bits_allocated == 8 {
                            frame[at] = *value as u8;
                        } else {
                            frame[at * 2..at * 2 + 2].copy_from_slice(&value.to_le_bytes());
                        }
                    }
                }
            }
        }
    }

    Ok(())
}

/// The value of each sample of a pixel in the color of a box.
fn stored_box_color(metadata: &RenderMetadata, color: [u8; 3]) -> Vec<u16> {
    let samples = if metadata.samples_per_pixel == 3 {
        match metadata.photometric_interpretation.as_str() {
            "YBR_FULL" | "YBR_FULL_422" | "YBR_ICT" => rgb_to_ybr(color),
            "YBR_RCT" => rgb_to_ybr_rct(color),
            _ => color,
        }
        .to_vec()
    } else {
        vec![rgb_to_luma(color); usize::from(metadata.samples_per_pixel)]
    };
    samples
        .into_iter()
        .map(|value| scale_u8_to_bits_stored(value, metadata.bits_stored))
        .collect()
}

/// The inverse of [`ybr_to_rgb`].
pub(super) fn rgb_to_ybr(color: [u8; 3]) -> [u8; 3] {
    let [r, g, b] = color.map(f64::from);
    [
        0.299 * r + 0.587 * g + 0.114 * b,
        128.0 - 0.1687 * r - 0.3313 * g + 0.5 * b,
        128.0 + 0.5 * r - 0.4187 * g - 0.0813 * b,
    ]
    .map(|value| value.round().clamp(0.0, 255.0) as u8)
}

/// The inverse of [`ybr_rct_to_rgb`], as far as 8 bits hold it.
fn rgb_to_ybr_rct(color: [u8; 3]) -> [u8; 3] {
    let [r, g, b] = color.map(i32::from);
    [(r + 2 * g + b) >> 2, b - g + 128, r - g + 128].map(|value| value.clamp(0, 255) as u8)
}

/// Refuses to paint pixel data that calls itself YBR_FULL_422 but is longer than that: some
/// software leaves the name when it writes every sample, and the box would miss.
fn check_subsampling(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
) -> Result<(), RenderError> {
    if metadata.photometric_interpretation != "YBR_FULL_422" {
        return Ok(());
    }
    let expected = frame_layout(metadata)?
        .1
        .saturating_mul(metadata.number_of_frames);
    let actual = object
        .element(tags::PIXEL_DATA)
        .ok()
        .and_then(|element| element.to_bytes().ok().map(|bytes| bytes.len()))
        .unwrap_or(0);
    if actual > expected.next_multiple_of(2) {
        return Err(RenderError::InvalidPixelDataLength { expected, actual });
    }
    Ok(())
}

pub(super) fn clamped_box(bbox: &BoundingBox, width: u32, height: u32) -> (u32, u32, u32, u32) {
    let x_start = resolve_axis_start(bbox.x, width);
    let box_width = resolve_axis_length(&bbox.width, width);
    let x_end = x_start.saturating_add(box_width).min(width);
    let y_start = resolve_axis_start(bbox.y, height);
    let box_height = resolve_axis_length(&bbox.height, height);
    let y_end = y_start.saturating_add(box_height).min(height);
    (x_start, x_end, y_start, y_end)
}

fn resolve_axis_start(offset: i32, extent: u32) -> u32 {
    if offset == i32::MIN {
        return extent;
    }

    if offset >= 0 {
        (offset as u32).min(extent)
    } else {
        extent.saturating_sub(offset.unsigned_abs().min(extent))
    }
}

fn resolve_axis_length(length: &BoxLength, extent: u32) -> u32 {
    match length {
        BoxLength::Pixels(value) => *value,
        BoxLength::Percent(percent) => {
            let clamped_percent = percent.clamp(0.0, 100.0);
            ((f64::from(extent) * clamped_percent) / 100.0).round() as u32
        }
    }
}

pub(crate) fn rgb_to_luma(color: [u8; 3]) -> u8 {
    (0.2126 * f64::from(color[0]) + 0.7152 * f64::from(color[1]) + 0.0722 * f64::from(color[2]))
        .round()
        .clamp(0.0, 255.0) as u8
}

fn scale_u8_to_bits_stored(value: u8, bits_stored: u16) -> u16 {
    let bits = bits_stored.clamp(1, 16);
    let max_value = (1u32 << u32::from(bits)) - 1;
    ((u32::from(value) * max_value + 127) / 255) as u16
}

fn set_bit_sample(bytes: &mut [u8], pixel_index: usize, value: bool) {
    let byte_index = pixel_index / 8;
    let bit = pixel_index % 8;
    if value {
        bytes[byte_index] |= 1 << bit;
    } else {
        bytes[byte_index] &= !(1 << bit);
    }
}

/// The ICC profile of the optical path a whole slide image frame belongs to, when ICC application is on and
/// the object has no top-level profile of its own (see [`super::wsi::wsi_frame_icc_profile`]). A slide keeps its
/// profile in its optical paths, so it is treated like a top-level one by every frame render.
fn slide_icc_profile(
    object: &DefaultDicomObject,
    options: &RenderPipelineOptions,
) -> Option<Vec<u8>> {
    if !options.apply_icc_profile {
        return None;
    }
    super::wsi::wsi_frame_icc_profile(object, options.frame_index)
}

/// `pixel_frame` is where the frame is in `object`'s pixel data: 0 if that holds nothing else.
/// `options.frame_index` is its number in the file, which the per-frame functional groups go by.
///
/// `slide_icc`: the optical-path profile of a slide frame (the caller reads it from the whole object, since
/// `object` may be a lone frame whose index is 0); used when `object` has no ICC profile of its own.
fn render_single_frame(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    pixel_frame: usize,
    options: &RenderPipelineOptions,
    slide_icc: Option<&[u8]>,
) -> Result<RenderedFramePixels, RenderError> {
    let _scope = perf::scope("render.render_single_frame");
    if pixel_frame >= metadata.number_of_frames {
        return Err(RenderError::InvalidFrameIndex {
            requested: options.frame_index,
            number_of_frames: metadata.number_of_frames,
        });
    }

    let mut rendered = match metadata.samples_per_pixel {
        1 => render_grayscale_frame(object, metadata, pixel_frame, options),
        3 => render_rgb_frame(object, metadata, pixel_frame),
        other => Err(RenderError::UnsupportedSamplesPerPixel(other)),
    }?;

    if options.apply_icc_profile && rendered.samples_per_pixel == 3 {
        if let Some(profile) = read_icc_profile_bytes(object).as_deref().or(slide_icc) {
            apply_icc_profile_bytes(profile, &mut rendered.bytes)?;
        }
    }

    Ok(rendered)
}

#[cfg(all(test, feature = "render"))]
fn apply_embedded_icc_profile(object: &DefaultDicomObject, rgb_bytes: &mut [u8]) {
    if let Some(icc_profile_bytes) = read_icc_profile_bytes(object) {
        let _ = apply_icc_profile_bytes(&icc_profile_bytes, rgb_bytes);
    }
}

/// Converts interleaved 8-bit RGB in place from the profile to sRGB. A buffer that isn't whole pixels, or a
/// profile that can't be parsed or applied, leaves the pixels as they are. Returns
/// `RenderError::FeatureDisabled` when built without the `render` feature.
fn apply_icc_profile_bytes(
    icc_profile_bytes: &[u8],
    rgb_bytes: &mut [u8],
) -> Result<(), RenderError> {
    if rgb_bytes.is_empty() || !rgb_bytes.len().is_multiple_of(3) {
        return Ok(());
    }
    let Some(transform) = icc_profile_to_srgb_transform(icc_profile_bytes)? else {
        return Ok(());
    };
    let _ = transform.transform(rgb_bytes);
    Ok(())
}

#[cfg(feature = "render")]
pub(crate) struct IccTransform(std::sync::Arc<moxcms::Transform8BitExecutor>);

#[cfg(feature = "render")]
impl IccTransform {
    pub(crate) fn transform(&self, rgb_bytes: &mut [u8]) -> Result<(), moxcms::CmsError> {
        // Transform in fixed chunks so LUT and Lab PCS profiles (which moxcms does not
        // support via `create_in_place_transform_8bit`) work without allocating a
        // full-frame copy.
        let mut scratch = [0u8; 4096 * 3];
        for chunk in rgb_bytes.chunks_mut(scratch.len()) {
            let dst = &mut scratch[..chunk.len()];
            self.0.transform(chunk, dst)?;
            chunk.copy_from_slice(dst);
        }
        Ok(())
    }
}

#[cfg(not(feature = "render"))]
pub(crate) struct IccTransform;

#[cfg(not(feature = "render"))]
impl IccTransform {
    pub(crate) fn transform(&self, _rgb_bytes: &mut [u8]) -> Result<(), ()> {
        Ok(())
    }
}

/// An in-place 8-bit RGB transform from an ICC profile to sRGB (perceptual intent), or `Ok(None)`
/// when the profile can't be parsed or transformed - the same rules as the embedded top-level
/// profile. Returns `Err(RenderError::FeatureDisabled)` when built without the `render` feature so
/// callers never silently receive unconverted samples when an embedded profile is present. Shared
/// with `super::wsi`, whose profile lives in the OpticalPathSequence item and is built once per
/// stitched image rather than per tile.
#[cfg(feature = "render")]
pub(crate) fn icc_profile_to_srgb_transform(
    icc_profile_bytes: &[u8],
) -> Result<Option<IccTransform>, RenderError> {
    let Ok(input_profile) = ColorProfile::new_from_slice_with_options(
        icc_profile_bytes,
        ParsingOptions {
            max_profile_size: 32 * 1024 * 1024,
            ..Default::default()
        },
    ) else {
        return Ok(None);
    };

    let output_profile = ColorProfile::new_srgb();

    Ok(input_profile
        .create_transform_8bit(
            Layout::Rgb,
            &output_profile,
            Layout::Rgb,
            TransformOptions {
                rendering_intent: RenderingIntent::Perceptual,
                ..Default::default()
            },
        )
        .ok()
        .map(IccTransform))
}

#[cfg(not(feature = "render"))]
pub(crate) fn icc_profile_to_srgb_transform(
    _icc_profile_bytes: &[u8],
) -> Result<Option<IccTransform>, RenderError> {
    Err(RenderError::FeatureDisabled(
        "ICC color profile conversion requires the `render` feature",
    ))
}

fn read_icc_profile_bytes(object: &DefaultDicomObject) -> Option<Vec<u8>> {
    let element = object.get(tags::ICC_PROFILE)?;
    let bytes = element.to_bytes().ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(bytes.into_owned())
}

fn render_grayscale_frame(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    pixel_frame: usize,
    options: &RenderPipelineOptions,
) -> Result<RenderedFramePixels, RenderError> {
    if metadata.photometric_interpretation == "PALETTE COLOR" {
        return render_palette_color_frame(object, metadata, pixel_frame, options);
    }

    if !matches!(
        metadata.photometric_interpretation.as_str(),
        "MONOCHROME1" | "MONOCHROME2"
    ) {
        return Err(RenderError::UnsupportedPhotometricInterpretation(
            metadata.photometric_interpretation.clone(),
        ));
    }

    let frame_bytes = get_frame_bytes(object, metadata, pixel_frame)?;
    let pixel_count = usize::from(metadata.rows) * usize::from(metadata.cols);

    let mut values = decode_grayscale_values(&frame_bytes, metadata)?;
    if values.len() != pixel_count {
        return Err(RenderError::InvalidPixelDataLength {
            expected: pixel_count,
            actual: values.len(),
        });
    }

    if options.apply_modality_lut {
        apply_modality_lut(object, options.frame_index, &mut values);
    }

    let mut rendered = if options.apply_voi_lut {
        // An explicit user override (--window-center/--window-width) wins over an embedded VOI
        // LUT Sequence, same as it already wins over the object's own WindowCenter/WindowWidth
        // in resolve_window - a caller who deliberately overrides display windowing means it for
        // whichever VOI mechanism the file happens to use.
        match (
            options.window_center,
            read_lut_from_sequence(object, tags::VOILUT_SEQUENCE),
        ) {
            (None, Some(lut)) => apply_voi_lut(&values, &lut),
            _ => {
                let (center, width) = resolve_window(object, options)?;
                apply_voi_window(&values, center, width)
            }
        }
    } else {
        normalize_to_u8(&values)
    };

    if resolve_grayscale_invert(object, &metadata.photometric_interpretation) {
        for value in &mut rendered {
            *value = 255u8.saturating_sub(*value);
        }
    }

    Ok(RenderedFramePixels {
        width: metadata.cols,
        height: metadata.rows,
        samples_per_pixel: 1,
        bytes: rendered,
    })
}

fn render_palette_color_frame(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    pixel_frame: usize,
    options: &RenderPipelineOptions,
) -> Result<RenderedFramePixels, RenderError> {
    let frame_bytes = get_frame_bytes(object, metadata, pixel_frame)?;
    let mut values = decode_grayscale_values(&frame_bytes, metadata)?;

    if options.apply_modality_lut {
        apply_modality_lut(object, options.frame_index, &mut values);
    }

    let red = read_palette_channel(
        object,
        tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
        tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    )?;
    let green = read_palette_channel(
        object,
        tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
        tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    )?;
    let blue = read_palette_channel(
        object,
        tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
        tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    )?;

    let mut rgb = Vec::with_capacity(values.len() * 3);
    for value in values {
        let index = palette_index_for_value(value, red.first_mapped, red.entries);
        rgb.push(red.values[index]);
        rgb.push(green.values[index]);
        rgb.push(blue.values[index]);
    }

    Ok(RenderedFramePixels {
        width: metadata.cols,
        height: metadata.rows,
        samples_per_pixel: 3,
        bytes: rgb,
    })
}

fn render_rgb_frame(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    pixel_frame: usize,
) -> Result<RenderedFramePixels, RenderError> {
    let is_ybr_full = matches!(
        metadata.photometric_interpretation.as_str(),
        "YBR_FULL" | "YBR_ICT"
    );
    let is_ybr_rct = metadata.photometric_interpretation == "YBR_RCT";
    let is_ybr_422 = metadata.photometric_interpretation == "YBR_FULL_422";
    let is_rgb = metadata.photometric_interpretation == "RGB";

    if !is_rgb && !is_ybr_full && !is_ybr_422 && !is_ybr_rct {
        return Err(RenderError::UnsupportedPhotometricInterpretation(
            metadata.photometric_interpretation.clone(),
        ));
    }

    let frame_bytes = get_frame_bytes(object, metadata, pixel_frame)?;
    let pixel_count = usize::from(metadata.rows) * usize::from(metadata.cols);

    let rendered = if metadata.bits_allocated == 8 {
        if metadata.planar_configuration > 1 {
            return Err(RenderError::UnsupportedPlanarConfiguration(
                metadata.planar_configuration,
            ));
        }

        if is_ybr_422 {
            let expected_bytes = pixel_count * 2;
            if frame_bytes.len() < expected_bytes {
                return Err(RenderError::InvalidPixelDataLength {
                    expected: expected_bytes,
                    actual: frame_bytes.len(),
                });
            }

            let mut rgb = Vec::with_capacity(pixel_count * 3);
            if metadata.planar_configuration == 0 {
                // Y0, Y1, Cb0, Cr0, Y2, Y3, Cb2, Cr2, ...
                for chunk in frame_bytes.chunks_exact(4).take(pixel_count / 2) {
                    let y0 = chunk[0];
                    let y1 = chunk[1];
                    let cb = chunk[2];
                    let cr = chunk[3];

                    let (r0, g0, b0) = ybr_to_rgb(y0, cb, cr);
                    let (r1, g1, b1) = ybr_to_rgb(y1, cb, cr);

                    rgb.push(r0);
                    rgb.push(g0);
                    rgb.push(b0);
                    rgb.push(r1);
                    rgb.push(g1);
                    rgb.push(b1);
                }
            } else {
                // Planar: Y plane (pixel_count), Cb plane (pixel_count/2), Cr plane (pixel_count/2)
                let y_plane = &frame_bytes[0..pixel_count];
                let cb_plane = &frame_bytes[pixel_count..pixel_count + pixel_count / 2];
                let cr_plane =
                    &frame_bytes[pixel_count + pixel_count / 2..pixel_count + pixel_count];

                for i in 0..pixel_count / 2 {
                    let y0 = y_plane[i * 2];
                    let y1 = y_plane[i * 2 + 1];
                    let cb = cb_plane[i];
                    let cr = cr_plane[i];

                    let (r0, g0, b0) = ybr_to_rgb(y0, cb, cr);
                    let (r1, g1, b1) = ybr_to_rgb(y1, cb, cr);

                    rgb.push(r0);
                    rgb.push(g0);
                    rgb.push(b0);
                    rgb.push(r1);
                    rgb.push(g1);
                    rgb.push(b1);
                }
            }
            rgb
        } else {
            let expected_components = pixel_count * 3;
            if frame_bytes.len() < expected_components {
                return Err(RenderError::InvalidPixelDataLength {
                    expected: expected_components,
                    actual: frame_bytes.len(),
                });
            }

            if metadata.planar_configuration == 0 {
                let mut bytes = frame_bytes[..expected_components].to_vec();
                maybe_repair_zeroed_lower_half_chroma(
                    &mut bytes,
                    usize::from(metadata.cols),
                    usize::from(metadata.rows),
                    is_ybr_full,
                    is_ybr_rct,
                );
                if is_ybr_full {
                    bytes
                        .chunks_exact(3)
                        .flat_map(|chunk| {
                            let (r, g, b) = ybr_to_rgb(chunk[0], chunk[1], chunk[2]);
                            [r, g, b]
                        })
                        .collect()
                } else if is_ybr_rct {
                    bytes
                        .chunks_exact(3)
                        .flat_map(|chunk| {
                            let (r, g, b) = ybr_rct_to_rgb(chunk[0], chunk[1], chunk[2]);
                            [r, g, b]
                        })
                        .collect()
                } else {
                    bytes
                }
            } else {
                let mut rgb = vec![0u8; expected_components];
                let plane_len = pixel_count;
                if frame_bytes.len() < plane_len * 3 {
                    return Err(RenderError::InvalidPixelDataLength {
                        expected: plane_len * 3,
                        actual: frame_bytes.len(),
                    });
                }
                for index in 0..pixel_count {
                    let c0 = frame_bytes[index];
                    let c1 = frame_bytes[plane_len + index];
                    let c2 = frame_bytes[2 * plane_len + index];

                    let (r, g, b) = if is_ybr_full {
                        ybr_to_rgb(c0, c1, c2)
                    } else if is_ybr_rct {
                        ybr_rct_to_rgb(c0, c1, c2)
                    } else {
                        (c0, c1, c2)
                    };

                    rgb[index * 3] = r;
                    rgb[index * 3 + 1] = g;
                    rgb[index * 3 + 2] = b;
                }
                rgb
            }
        }
    } else if metadata.bits_allocated == 16 {
        if metadata.planar_configuration > 1 {
            return Err(RenderError::UnsupportedPlanarConfiguration(
                metadata.planar_configuration,
            ));
        }

        if is_ybr_422 {
            return Err(RenderError::UnsupportedPhotometricInterpretation(
                metadata.photometric_interpretation.clone(),
            ));
        }

        let expected_components = pixel_count * 3;

        let expected_bytes = expected_components * 2;
        if frame_bytes.len() < expected_bytes {
            return Err(RenderError::InvalidPixelDataLength {
                expected: expected_bytes,
                actual: frame_bytes.len(),
            });
        }

        let max_value = ((1u32 << u32::from(metadata.bits_stored.min(16))) - 1).max(1) as f64;

        if metadata.planar_configuration == 0 {
            frame_bytes
                .chunks_exact(2)
                .take(expected_components)
                .collect::<Vec<_>>()
                .chunks_exact(3)
                .flat_map(|chunk| {
                    let c0 = {
                        let sample = u16::from_le_bytes([chunk[0][0], chunk[0][1]]);
                        ((f64::from(sample) / max_value) * 255.0).clamp(0.0, 255.0) as u8
                    };
                    let c1 = {
                        let sample = u16::from_le_bytes([chunk[1][0], chunk[1][1]]);
                        ((f64::from(sample) / max_value) * 255.0).clamp(0.0, 255.0) as u8
                    };
                    let c2 = {
                        let sample = u16::from_le_bytes([chunk[2][0], chunk[2][1]]);
                        ((f64::from(sample) / max_value) * 255.0).clamp(0.0, 255.0) as u8
                    };

                    let (r, g, b) = if is_ybr_full {
                        ybr_to_rgb(c0, c1, c2)
                    } else if is_ybr_rct {
                        ybr_rct_to_rgb(c0, c1, c2)
                    } else {
                        (c0, c1, c2)
                    };
                    [r, g, b]
                })
                .collect()
        } else {
            let plane_len = pixel_count;
            let mut planes = [
                vec![0u8; plane_len],
                vec![0u8; plane_len],
                vec![0u8; plane_len],
            ];
            for (channel, plane) in planes.iter_mut().enumerate() {
                for index in 0..plane_len {
                    let sample_index = channel * plane_len + index;
                    let byte_index = sample_index * 2;
                    let sample =
                        u16::from_le_bytes([frame_bytes[byte_index], frame_bytes[byte_index + 1]]);
                    plane[index] =
                        ((f64::from(sample) / max_value) * 255.0).clamp(0.0, 255.0) as u8;
                }
            }

            let mut interleaved = vec![0u8; expected_components];
            for index in 0..pixel_count {
                let (r, g, b) = if is_ybr_full {
                    ybr_to_rgb(planes[0][index], planes[1][index], planes[2][index])
                } else if is_ybr_rct {
                    ybr_rct_to_rgb(planes[0][index], planes[1][index], planes[2][index])
                } else {
                    (planes[0][index], planes[1][index], planes[2][index])
                };
                interleaved[index * 3] = r;
                interleaved[index * 3 + 1] = g;
                interleaved[index * 3 + 2] = b;
            }
            interleaved
        }
    } else {
        return Err(RenderError::UnsupportedBitsAllocated(
            metadata.bits_allocated,
        ));
    };

    Ok(RenderedFramePixels {
        width: metadata.cols,
        height: metadata.rows,
        samples_per_pixel: 3,
        bytes: rendered,
    })
}

pub(crate) fn ybr_to_rgb(y: u8, cb: u8, cr: u8) -> (u8, u8, u8) {
    let y = y as f32;
    let cb = cb as f32 - 128.0;
    let cr = cr as f32 - 128.0;

    // PS3.3 C.7.6.3.1.2 (YBR_FULL), rounded to the nearest level: truncation would make every
    // converted pixel about half a level darker than the source
    let r = y + 1.402 * cr;
    let g = y - 0.344_136 * cb - 0.714_136 * cr;
    let b = y + 1.772 * cb;

    (
        r.round().clamp(0.0, 255.0) as u8,
        g.round().clamp(0.0, 255.0) as u8,
        b.round().clamp(0.0, 255.0) as u8,
    )
}

pub(crate) fn maybe_repair_zeroed_lower_half_chroma(
    interleaved: &mut [u8],
    width: usize,
    height: usize,
    is_ybr_full: bool,
    is_ybr_rct: bool,
) {
    if !(is_ybr_full || is_ybr_rct) {
        return;
    }
    if height < 2 || !height.is_multiple_of(2) || interleaved.len() < width * height * 3 {
        return;
    }

    let half = height / 2;
    let top_zero_ratio = zero_chroma_ratio(interleaved, width, 0, half);
    let bottom_zero_ratio = zero_chroma_ratio(interleaved, width, half, height);

    // Repair only when lower-half chroma is almost entirely zero while the top-half is not,
    // which indicates malformed decoder output seen in some JPEG2000 WSI frames.
    if bottom_zero_ratio < 0.98 || top_zero_ratio > 0.50 {
        return;
    }

    for y in half..height {
        let src_y = y - half;
        for x in 0..width {
            let index = (y * width + x) * 3;
            if interleaved[index + 1] == 0 && interleaved[index + 2] == 0 {
                let src_index = (src_y * width + x) * 3;
                interleaved[index + 1] = interleaved[src_index + 1];
                interleaved[index + 2] = interleaved[src_index + 2];
            }
        }
    }
}

fn zero_chroma_ratio(interleaved: &[u8], width: usize, y_start: usize, y_end: usize) -> f64 {
    let mut zero_pairs = 0usize;
    let mut total = 0usize;

    for y in y_start..y_end {
        for x in 0..width {
            let index = (y * width + x) * 3;
            if interleaved[index + 1] == 0 && interleaved[index + 2] == 0 {
                zero_pairs += 1;
            }
            total += 1;
        }
    }

    if total == 0 {
        0.0
    } else {
        zero_pairs as f64 / total as f64
    }
}

pub(crate) fn ybr_rct_to_rgb(y: u8, cb: u8, cr: u8) -> (u8, u8, u8) {
    let y = i32::from(y);
    let cb = i32::from(cb) - 128;
    let cr = i32::from(cr) - 128;

    let g = y - ((cb + cr) >> 2);
    let r = cr + g;
    let b = cb + g;

    (
        r.clamp(0, 255) as u8,
        g.clamp(0, 255) as u8,
        b.clamp(0, 255) as u8,
    )
}

// pub(crate): also used by dicom_io::histogram to cheaply peek SamplesPerPixel (a whole-dataset
// attribute, never per-frame) before deciding whether a frame needs the grayscale or RGB decode
// path - a plain top-level tag read, no pixel data touched, so calling it on the object BEFORE
// narrowing to a single frame/transcoding is always safe and cheap.
fn number_of_frames(object: &DefaultDicomObject) -> usize {
    object
        .get(tags::NUMBER_OF_FRAMES)
        .and_then(|element| element.to_str().ok())
        .and_then(|text| {
            text.split('\\')
                .next()
                .and_then(|value| value.trim().parse::<usize>().ok())
        })
        .unwrap_or(1)
}

pub(crate) fn read_render_metadata(
    object: &DefaultDicomObject,
) -> Result<RenderMetadata, RenderError> {
    let rows = required_u16(object, tags::ROWS, "Rows")?;
    let cols = required_u16(object, tags::COLUMNS, "Columns")?;
    let samples_per_pixel = required_u16(object, tags::SAMPLES_PER_PIXEL, "SamplesPerPixel")?;
    let bits_allocated = required_u16(object, tags::BITS_ALLOCATED, "BitsAllocated")?;
    // BitsStored is Type 1 per PS3.3, but some non-conformant encoders (seen
    // from Hologic Cenova R2 CAD secondary captures) omit it. BitsAllocated
    // is the only sound default: it constrains the actual sample width, so
    // window/level and LUT math stay correct even when it overestimates the
    // stored bit depth. Mirrors the fallback in decode_jpeg2000_with_kakadu.
    let bits_stored = object
        .get(tags::BITS_STORED)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(bits_allocated);
    let pixel_representation = object
        .get(tags::PIXEL_REPRESENTATION)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(0);
    let planar_configuration = object
        .get(tags::PLANAR_CONFIGURATION)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(0);
    let number_of_frames = number_of_frames(object);
    let photometric_interpretation = object
        .get(tags::PHOTOMETRIC_INTERPRETATION)
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim().to_owned())
        .unwrap_or_else(|| {
            if samples_per_pixel == 1 {
                "MONOCHROME2".to_owned()
            } else {
                "RGB".to_owned()
            }
        });

    // 32 bits are those of a dose grid (RT Dose, PS3.3 C.8.8.3): gray values and nothing else.
    let is_grayscale =
        samples_per_pixel == 1 && photometric_interpretation.starts_with("MONOCHROME");
    if !matches!(bits_allocated, 1 | 8 | 16) && !(bits_allocated == 32 && is_grayscale) {
        return Err(RenderError::UnsupportedBitsAllocated(bits_allocated));
    }

    Ok(RenderMetadata {
        rows,
        cols,
        samples_per_pixel,
        bits_allocated,
        bits_stored,
        pixel_representation,
        planar_configuration,
        number_of_frames,
        photometric_interpretation,
    })
}

// pub(crate): shared with dicom_io::texture_export, whose GPU-texture pipeline needs the same
// invert decision as the classic grayscale render path below - see the module-level pipeline
// contract doc (docs/rendering-pipeline-contract.md at the repo root) for why this single
// resolver, not two independent checks, is the point.
//
// Per DICOM PS3.3 C.11.6.1, an explicit Presentation LUT Shape (2050,0020) - INVERSE or IDENTITY
// - REPLACES the Photometric Interpretation-derived default; it is never combined with it. In the
// absence of an explicit Shape, MONOCHROME1 behaves as INVERSE and MONOCHROME2 as IDENTITY.
pub(crate) fn resolve_grayscale_invert(
    object: &DefaultDicomObject,
    photometric_interpretation: &str,
) -> bool {
    let shape = object
        .get(tags::PRESENTATION_LUT_SHAPE)
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim().to_ascii_uppercase());
    match shape.as_deref() {
        Some("INVERSE") => true,
        Some("IDENTITY") => false,
        _ => photometric_interpretation == "MONOCHROME1",
    }
}

fn required_u16(
    object: &DefaultDicomObject,
    tag: dcmnorm_core::Tag,
    name: &'static str,
) -> Result<u16, RenderError> {
    object
        .get(tag)
        .and_then(|element| element.uint16().ok())
        .ok_or(RenderError::MissingImageAttribute(name))
}

/// Samples and bytes per native frame - the one place both `get_frame_bytes` and
/// `read_dicom_file_for_frame` derive frame boundaries from, so the frame the latter loads is
/// exactly the byte range the former slices out.
fn frame_layout(metadata: &RenderMetadata) -> Result<(usize, usize), RenderError> {
    let samples_per_pixel = if metadata.photometric_interpretation == "YBR_FULL_422" {
        2
    } else {
        metadata.samples_per_pixel
    };

    // In u64, then checked into usize: 65535 x 65535 x 3 samples overflow a 32-bit usize (wasm32).
    let samples_per_frame =
        u64::from(metadata.rows) * u64::from(metadata.cols) * u64::from(samples_per_pixel);
    let frame_len = match metadata.bits_allocated {
        1 => samples_per_frame.div_ceil(8),
        8 => samples_per_frame,
        16 => samples_per_frame * 2,
        32 => samples_per_frame * 4,
        other => return Err(RenderError::UnsupportedBitsAllocated(other)),
    };
    let too_large = || RenderError::InvalidPixelDataLength {
        expected: usize::MAX,
        actual: 0,
    };
    Ok((
        usize::try_from(samples_per_frame).map_err(|_| too_large())?,
        usize::try_from(frame_len).map_err(|_| too_large())?,
    ))
}

/// Refuses an object that says it has more frames than its pixel data can hold. The number is only
/// a claim, so this comes before memory is reserved for each of them.
pub(super) fn check_number_of_frames(object: &DefaultDicomObject) -> Result<(), RenderError> {
    let pixel_data = object
        .get(tags::PIXEL_DATA)
        .ok_or(RenderError::MissingImageAttribute("PixelData"))?;
    let Some(fragments) = pixel_data.fragments() else {
        let metadata = read_render_metadata(object)?;
        let (samples, frame_len) = frame_layout(&metadata)?;
        // One-bit frames follow each other without a gap. No frame is empty.
        let expected = match metadata.bits_allocated {
            1 => samples
                .max(1)
                .saturating_mul(metadata.number_of_frames)
                .div_ceil(8),
            _ => frame_len.max(1).saturating_mul(metadata.number_of_frames),
        };
        let actual = match pixel_data.value() {
            Value::Primitive(value) => value.calculate_byte_len(),
            _ => 0,
        };
        return match actual < expected {
            true => Err(RenderError::InvalidPixelDataLength { expected, actual }),
            false => Ok(()),
        };
    };
    // A fragment belongs to one frame (PS3.5 A.4), but a video and a JPEG 2000 Part 2 codestream
    // have many frames in one. Each of those takes some of the bytes.
    let uid = normalize_transfer_syntax_uid(object.meta().transfer_syntax());
    let shares_fragments =
        is_mpeg_transfer_syntax(uid) || uid.ends_with(".4.92") || uid.ends_with(".4.93");
    let most = match shares_fragments {
        true => fragments.iter().map(|fragment| fragment.len()).sum(),
        false => fragments.len(),
    };
    let frames = number_of_frames(object);
    if frames > most {
        let name = TransferSyntaxRegistry.get(uid).map(|ts| ts.name());
        return Err(RenderError::Transcode(
            super::types::TranscodeError::DecodePixelData {
                uid: uid.to_owned(),
                name: name.unwrap_or("unknown").to_owned(),
                message: format!(
                    "NumberOfFrames is {frames}, but the pixel data can't hold more than {most}"
                ),
            },
        ));
    }
    Ok(())
}

/// Read `path` for rendering just frame `frame_index`, without reading any other frame's pixel
/// data - the dcmtk `dcmj2pnm`-style partial read that makes single-frame render cost O(one
/// frame) rather than O(file) on large native multi-frame objects (e.g. a 227-frame, 29MB
/// ultrasound cine reads ~130KB instead of 29MB).
///
/// The returned object is complete except for PixelData's content: PixelData keeps its full
/// declared length - so NumberOfFrames, per-frame functional groups and overlay frame indexing
/// all stay exactly as in a full read - but only `frame_index`'s bytes are real. Every other
/// frame reads as zero, backed by a zeroed allocation that the OS maps lazily, so it costs
/// neither I/O nor memory. It is therefore ONLY valid for rendering that one frame (single-frame
/// `render_dicom_frame` / texture export with the same `frame_index`), and must not be written
/// out, transcoded, or rendered at any other frame.
///
/// Returns `Ok(None)` when the shortcut doesn't apply (encapsulated/deflated transfer syntax,
/// no top-level native PixelData, 1-bit data, out-of-range frame, a file shorter than PixelData's
/// declared length, ...) - callers should then do a normal full read, which also produces the
/// canonical error for anything malformed.
pub fn read_dicom_file_for_frame(
    path: impl AsRef<std::path::Path>,
    frame_index: usize,
) -> Result<Option<DefaultDicomObject>, super::types::ReadError> {
    let _scope = perf::scope("render.read_dicom_file_for_frame");
    let mut file =
        std::fs::File::open(path.as_ref()).map_err(|source| super::types::ReadError::Io {
            source,
            context: "opening file",
        })?;
    read_dicom_reader_for_frame(&mut file, frame_index)
}

/// [`read_dicom_file_for_frame`] over any seekable Part 10 source positioned at its preamble: a
/// `File`, a `Cursor` over bytes, or a random-access source behind a `Read + Seek` adapter (a
/// browser `Blob`). Reads the header up to PixelData, then seeks to and reads only
/// `frame_index`'s bytes - nothing else of the pixel data. Same result, same `Ok(None)` cases.
pub fn read_dicom_reader_for_frame<R: std::io::Read + std::io::Seek + ?Sized>(
    source: &mut R,
    frame_index: usize,
) -> Result<Option<DefaultDicomObject>, super::types::ReadError> {
    use super::types::ReadError;
    use std::io::SeekFrom;

    let io_error = |source, context| ReadError::Io { source, context };
    let base = source
        .stream_position()
        .map_err(|e| io_error(e, "reading source position"))?;
    let source_len = source
        .seek(SeekFrom::End(0))
        .map_err(|e| io_error(e, "reading source length"))?
        .saturating_sub(base);
    source
        .seek(SeekFrom::Start(base))
        .map_err(|e| io_error(e, "seeking to source start"))?;

    let Some((mut object, location)) = dcmnorm_object::OpenFileOptions::new()
        .read_preamble(dcmnorm_object::ReadPreamble::Always)
        .from_reader_until_pixel_data(std::io::BufReader::new(&mut *source))?
    else {
        return Ok(None);
    };

    let Ok(metadata) = read_render_metadata(&object) else {
        return Ok(None);
    };
    if metadata.bits_allocated == 1 || frame_index >= metadata.number_of_frames {
        return Ok(None);
    }
    let Ok((_, frame_len)) = frame_layout(&metadata) else {
        return Ok(None);
    };
    let Some((start, end)) = frame_index
        .checked_mul(frame_len)
        .and_then(|start| Some((start, start.checked_add(frame_len)?)))
    else {
        return Ok(None);
    };
    let length = location.length as usize;
    if end > length {
        return Ok(None);
    }

    if location.offset + u64::from(location.length) > source_len {
        // A full read would fail on the truncated value - let it, so the error is the same.
        return Ok(None);
    }
    source
        .seek(SeekFrom::Start(base + location.offset + start as u64))
        .map_err(|e| io_error(e, "seeking to frame"))?;

    // Same value shapes the parser produces for a full read: OB/UN -> U8 of `length` bytes,
    // OW -> U16 of `length / 2` words decoded with the transfer syntax's byte order.
    let value = match location.vr {
        VR::OB | VR::UN => {
            let Some(mut bytes) = zeroed_vec::<u8>(length) else {
                return Ok(None);
            };
            source
                .read_exact(&mut bytes[start..end])
                .map_err(|e| io_error(e, "reading frame"))?;
            PrimitiveValue::U8(bytes.into())
        }
        VR::OW if start.is_multiple_of(2) && frame_len % 2 == 0 => {
            let big_endian = normalize_transfer_syntax_uid(object.meta().transfer_syntax())
                == "1.2.840.10008.1.2.2";
            let mut frame = vec![0u8; frame_len];
            source
                .read_exact(&mut frame)
                .map_err(|e| io_error(e, "reading frame"))?;
            let Some(mut words) = zeroed_vec::<u16>(length / 2) else {
                return Ok(None);
            };
            for (word, pair) in words[start / 2..end / 2]
                .iter_mut()
                .zip(frame.chunks_exact(2))
            {
                let pair = [pair[0], pair[1]];
                *word = if big_endian {
                    u16::from_be_bytes(pair)
                } else {
                    u16::from_le_bytes(pair)
                };
            }
            PrimitiveValue::U16(words.into())
        }
        _ => return Ok(None),
    };
    object.put(DataElement::new(tags::PIXEL_DATA, location.vr, value));
    Ok(Some(object))
}

/// Integers whose all-zero bit pattern is a valid value (what `zeroed_vec` hands out).
trait ZeroIsValid: Copy {}
impl ZeroIsValid for u8 {}
impl ZeroIsValid for u16 {}

/// `vec![0; len]` - a zeroed allocation the OS maps lazily, so untouched frames cost no memory -
/// or `None` when the allocation fails (a multi-gigabyte PixelData in wasm32's 4 GiB address
/// space) instead of aborting; the caller then falls back to the full read and its error.
fn zeroed_vec<T: ZeroIsValid>(len: usize) -> Option<Vec<T>> {
    let layout = std::alloc::Layout::array::<T>(len).ok()?;
    if layout.size() == 0 {
        return Some(Vec::new());
    }
    // SAFETY: `layout` has a non-zero size; all-zero bytes are a valid `T` (`ZeroIsValid`); the
    // pointer comes from the global allocator with exactly the layout of a `Vec<T>` whose
    // capacity is `len`, and all `len` elements are initialized (zeroed).
    unsafe {
        let ptr = std::alloc::alloc_zeroed(layout).cast::<T>();
        if ptr.is_null() {
            return None;
        }
        Some(Vec::from_raw_parts(ptr, len, len))
    }
}

fn get_frame_bytes(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    frame_index: usize,
) -> Result<Vec<u8>, RenderError> {
    let _scope = perf::scope("render.get_frame_bytes");
    let pixel_data = object
        .element(tags::PIXEL_DATA)
        .map_err(|_| RenderError::MissingImageAttribute("PixelData"))?;

    let (samples_per_frame, frame_len) = frame_layout(metadata)?;
    if metadata.bits_allocated == 1 {
        let data = pixel_data
            .to_bytes()
            .map_err(|_| RenderError::MissingImageAttribute("PixelData"))?;
        return frame_index
            .checked_mul(samples_per_frame)
            .and_then(|start| one_bit::frame(&data, start, samples_per_frame))
            .ok_or_else(|| RenderError::InvalidPixelDataLength {
                expected: samples_per_frame
                    .saturating_mul(frame_index.saturating_add(1))
                    .div_ceil(8),
                actual: data.len(),
            });
    }
    let expected = frame_index
        .checked_add(1)
        .and_then(|frames| frames.checked_mul(frame_len))
        .ok_or(RenderError::InvalidFrameIndex {
            requested: frame_index,
            number_of_frames: metadata.number_of_frames,
        })?;
    let start = expected - frame_len;

    match (metadata.bits_allocated, pixel_data.value()) {
        (8, Value::Primitive(PrimitiveValue::U8(values))) => {
            let bytes = values.as_ref();
            if bytes.len() < expected {
                return Err(RenderError::InvalidPixelDataLength {
                    expected,
                    actual: bytes.len(),
                });
            }
            return Ok(bytes[start..start + frame_len].to_vec());
        }
        (16, Value::Primitive(PrimitiveValue::U16(values))) => {
            let words = values.as_ref();
            let sample_start = frame_index * samples_per_frame;
            let sample_end = sample_start + samples_per_frame;
            let expected_words = (frame_index + 1) * samples_per_frame;

            if words.len() < expected_words {
                return Err(RenderError::InvalidPixelDataLength {
                    expected: expected_words * 2,
                    actual: words.len() * 2,
                });
            }

            let mut frame = Vec::with_capacity(frame_len);
            for sample in &words[sample_start..sample_end] {
                frame.extend_from_slice(&sample.to_le_bytes());
            }
            return Ok(frame);
        }
        _ => {}
    }

    let pixel_data = pixel_data
        .to_bytes()
        .map_err(|_| RenderError::MissingImageAttribute("PixelData"))?;

    if pixel_data.len() < expected {
        return Err(RenderError::InvalidPixelDataLength {
            expected,
            actual: pixel_data.len(),
        });
    }

    Ok(pixel_data[start..start + frame_len].to_vec())
}

fn decode_grayscale_values(
    frame_bytes: &[u8],
    metadata: &RenderMetadata,
) -> Result<Vec<f64>, RenderError> {
    let _scope = perf::scope("render.decode_grayscale_values");
    // render_dicom_frame's own samples_per_pixel dispatch (1 => here, 3 => render_rgb_frame)
    // already guarantees this for its two callers - this is a safety net for
    // decode_frame_grayscale_values (the texture-export path's own entry point below), which has
    // no such dispatch and previously called straight into here regardless of pixel layout. A
    // true multi-channel (RGB/YBR) frame's bytes are 3x this function's expected pixel_count and
    // interleaved besides - reading them as single-channel samples doesn't fail loudly, it just
    // silently produces a badly aliased/banded image, which is worse than an explicit error here.
    if metadata.samples_per_pixel > 1 {
        return Err(RenderError::UnsupportedSamplesPerPixel(
            metadata.samples_per_pixel,
        ));
    }
    let pixel_count = usize::from(metadata.rows) * usize::from(metadata.cols);

    match metadata.bits_allocated {
        1 => {
            let mut values = Vec::with_capacity(pixel_count);
            for pixel_index in 0..pixel_count {
                // The first pixel is in the least significant bit (PS3.5 8.1.1).
                let byte = frame_bytes[pixel_index / 8];
                let bit = pixel_index % 8;
                let value = (byte >> bit) & 1;
                values.push(f64::from(value));
            }
            Ok(values)
        }
        8 => {
            if frame_bytes.len() < pixel_count {
                return Err(RenderError::InvalidPixelDataLength {
                    expected: pixel_count,
                    actual: frame_bytes.len(),
                });
            }

            let mask = if metadata.bits_stored >= 8 {
                0xFFu16
            } else {
                ((1u16 << metadata.bits_stored) - 1).max(1)
            };

            let mut values = Vec::with_capacity(pixel_count);
            for byte in &frame_bytes[..pixel_count] {
                let raw = u16::from(*byte) & mask;
                values.push(sign_or_unsigned(
                    raw,
                    metadata.bits_stored,
                    metadata.pixel_representation,
                ));
            }
            Ok(values)
        }
        16 => {
            let expected = pixel_count * 2;
            if frame_bytes.len() < expected {
                return Err(RenderError::InvalidPixelDataLength {
                    expected,
                    actual: frame_bytes.len(),
                });
            }

            let mask = if metadata.bits_stored >= 16 {
                u16::MAX
            } else {
                ((1u16 << metadata.bits_stored) - 1).max(1)
            };

            let mut values = Vec::with_capacity(pixel_count);
            for chunk in frame_bytes[..expected].chunks_exact(2) {
                let raw = u16::from_le_bytes([chunk[0], chunk[1]]) & mask;
                values.push(sign_or_unsigned(
                    raw,
                    metadata.bits_stored,
                    metadata.pixel_representation,
                ));
            }
            Ok(values)
        }
        32 => {
            let expected = pixel_count * 4;
            if frame_bytes.len() < expected {
                return Err(RenderError::InvalidPixelDataLength {
                    expected,
                    actual: frame_bytes.len(),
                });
            }

            // The stored bits go to the top of the word and back, which also carries the sign.
            let unused = 32 - u32::from(metadata.bits_stored.clamp(1, 32));
            let is_signed = metadata.pixel_representation != 0;
            Ok(frame_bytes[..expected]
                .chunks_exact(4)
                .map(|chunk| {
                    let raw = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                    match is_signed {
                        true => f64::from((raw << unused) as i32 >> unused),
                        false => f64::from(raw << unused >> unused),
                    }
                })
                .collect())
        }
        other => Err(RenderError::UnsupportedBitsAllocated(other)),
    }
}

fn sign_or_unsigned(raw: u16, bits_stored: u16, pixel_representation: u16) -> f64 {
    if pixel_representation == 0 {
        return f64::from(raw);
    }

    if bits_stored == 0 {
        return 0.0;
    }

    if bits_stored >= 16 {
        return f64::from(i16::from_le_bytes(raw.to_le_bytes()));
    }

    let shift = 16u16.saturating_sub(bits_stored);
    let value = ((raw << shift) as i16) >> shift;
    f64::from(value)
}

/// Decodes one frame to modality-LUT-applied grayscale values (e.g. Hounsfield units for CT with
/// a rescale slope/intercept) plus its `RenderMetadata` - the single reusable primitive
/// `dicom_io::volume` needs per source slice. Mirrors exactly what `render_dicom_frames`'s
/// `RenderOutputFormat::Raw` branch already does to reach raw pixel bytes (the single-frame fast
/// path when the transfer syntax allows per-frame codec decode, else a full native-object
/// transcode), plus `render_grayscale_frame`'s `decode_grayscale_values` + `apply_modality_lut`
/// steps - so compressed transfer syntaxes (JPEG/JPEG-LS/JPEG2000/RLE) are handled identically to
/// 2D rendering rather than needing a second decode path.
pub(crate) fn decode_frame_grayscale_values(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Result<(RenderMetadata, Vec<f64>), RenderError> {
    if let Some(frame_object) = try_decode_single_frame_object(object, frame_index)? {
        let metadata = read_render_metadata(&frame_object)?;
        let bytes = get_frame_bytes(&frame_object, &metadata, 0)?;
        let mut values = decode_grayscale_values(&bytes, &metadata)?;
        // frame_object's pixel data was narrowed to this one frame (see
        // try_decode_single_frame_object's own doc), but its functional group sequences are an
        // unmodified clone of `object`'s - still indexed by the ORIGINAL frame_index, not 0.
        apply_modality_lut(&frame_object, frame_index, &mut values);
        return Ok((metadata, values));
    }

    let working = ensure_native_render_object(object)?;
    let metadata = read_render_metadata(working.as_ref())?;
    let bytes = get_frame_bytes(working.as_ref(), &metadata, frame_index)?;
    let mut values = decode_grayscale_values(&bytes, &metadata)?;
    apply_modality_lut(working.as_ref(), frame_index, &mut values);
    Ok((metadata, values))
}

/// Decodes one frame's RGB pixel bytes - row-major, 3 interleaved 8-bit samples per pixel, using
/// the same YBR-to-RGB conversion and planar-configuration handling `render_rgb_frame` already
/// does for 2D rendering (16-bit sources are normalized down to 0-255 there too) - plus its
/// `RenderMetadata`. The RGB counterpart to `decode_frame_grayscale_values` above, for the same
/// reason: `dicom_io::histogram` needs a reusable, correctly-decoded pixel primitive rather than
/// duplicating the YBR/planar-config handling itself. Does NOT apply an embedded ICC profile
/// (unlike `render_single_frame`'s own RGB path) - that's a display color-management step with no
/// bearing on a value-distribution histogram of the decoded samples.
pub(crate) fn decode_frame_rgb_values(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Result<(RenderMetadata, Vec<u8>), RenderError> {
    if let Some(frame_object) = try_decode_single_frame_object(object, frame_index)? {
        let metadata = read_render_metadata(&frame_object)?;
        let rendered = render_rgb_frame(&frame_object, &metadata, 0)?;
        return Ok((metadata, rendered.bytes));
    }

    let working = ensure_native_render_object(object)?;
    let metadata = read_render_metadata(working.as_ref())?;
    let rendered = render_rgb_frame(working.as_ref(), &metadata, frame_index)?;
    Ok((metadata, rendered.bytes))
}

/// Decodes one frame to interleaved RGB8 bytes for texture export (`texture_export::
/// pack_dicom_rgb_frame_texture`), NOT `decode_frame_rgb_values` above - that function is
/// purpose-built for histogram computation (calls `render_rgb_frame` directly, skips ICC
/// correction, and never handles PALETTE COLOR since that photometric interpretation has
/// SamplesPerPixel=1 and `render_rgb_frame` only accepts true RGB/YBR). This one instead calls
/// `render_single_frame` - the SAME dispatch the classic JPEG/PNG render path uses - so a color
/// texture matches the JPEG preview exactly: PALETTE COLOR is transparently handled via
/// `render_single_frame`'s own `render_grayscale_frame` → `render_palette_color_frame` redirect
/// (SamplesPerPixel=1 routes there, not through `render_rgb_frame`), and an embedded ICC profile
/// is applied identically to the JPEG path (`render_single_frame` does this internally whenever
/// `samples_per_pixel == 3`) - without both, "upgrading" a pane from its initial JPEG render to
/// this texture could visibly shift color, defeating the silent-upgrade contract every other GPU
/// tier already honors. No VOI-window stripping needed either way - color has no window/level
/// concept, unlike `decode_frame_grayscale_values`'s modality-LUT step.
pub(crate) fn decode_frame_texture_rgb_values(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Result<(RenderMetadata, Vec<u8>), RenderError> {
    let options = RenderPipelineOptions {
        frame_index,
        ..Default::default()
    };

    if let Some(frame_object) = try_decode_single_frame_object(object, frame_index)? {
        let metadata = read_render_metadata(&frame_object)?;
        assert_is_color(&metadata)?;
        let slide_icc = slide_icc_profile(object, &options);
        let rendered =
            render_single_frame(&frame_object, &metadata, 0, &options, slide_icc.as_deref())?;
        return Ok((metadata, rendered.bytes));
    }

    let working = ensure_native_render_object(object)?;
    let metadata = read_render_metadata(working.as_ref())?;
    assert_is_color(&metadata)?;
    let slide_icc = slide_icc_profile(object, &options);
    let rendered = render_single_frame(
        working.as_ref(),
        &metadata,
        frame_index,
        &options,
        slide_icc.as_deref(),
    )?;
    Ok((metadata, rendered.bytes))
}

fn assert_is_color(metadata: &RenderMetadata) -> Result<(), RenderError> {
    let is_color = metadata.samples_per_pixel > 1
        || metadata
            .photometric_interpretation
            .eq_ignore_ascii_case("PALETTE COLOR");
    if is_color {
        Ok(())
    } else {
        Err(RenderError::UnsupportedSamplesPerPixel(
            metadata.samples_per_pixel,
        ))
    }
}

// Enhanced Multi-frame objects (Enhanced CT/MR/PET, etc.) don't carry RescaleSlope/Intercept or
// WindowCenter/Width at the top level at all - those live inside a functional group item instead:
// PerFrameFunctionalGroupsSequence[frame_index] if the value varies per frame (e.g. multi-energy
// CT), falling back to SharedFunctionalGroupsSequence's one item if it's the same for every frame
// (the common case). Looks up `value_tag` inside `sub_sequence_tag` under either group, per-frame
// first. Returns `None` if the object has no functional groups at all (a classic single-frame or
// legacy multiframe object - callers already check the top-level tag themselves first) or the
// tag genuinely isn't present in whichever functional group item was found.
pub(crate) fn functional_group_numeric_value(
    object: &DefaultDicomObject,
    frame_index: usize,
    sub_sequence_tag: Tag,
    value_tag: Tag,
) -> Option<f64> {
    let lookup = |group_tag: Tag, item_index: usize| -> Option<f64> {
        let group_item = object.get(group_tag)?.value().items()?.get(item_index)?;
        let sub_item = group_item.get(sub_sequence_tag)?.value().items()?.first()?;
        sub_item
            .get(value_tag)
            .and_then(|element| first_numeric_value(element.to_str().ok().as_deref()))
    };
    lookup(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE, frame_index)
        .or_else(|| lookup(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE, 0))
}

/// A parsed Modality/VOI LUT Sequence item's descriptor + data (PS3.3 C.11.1.1.2 / C.11.2.1.2).
/// Only the sequence's first item is used - `dcmnorm` doesn't expose a way to pick among
/// multiple VOI LUT items the way `LUTExplanation`-driven UI pickers do, so the first one (the
/// object's own default) is what renders.
pub(super) struct Lut {
    entries: usize,
    first_input_value: i32,
    bits_per_entry: u16,
    /// One raw output sample per entry. Per PS3.3, LUT Data for Modality/VOI LUT (unlike Palette
    /// Color LUT Data, which has a legacy 8-bit-packed form) is always 16-bit words (US/SS/OW),
    /// regardless of `bits_per_entry`.
    values: Vec<u16>,
}

impl Lut {
    /// Map one input sample through the LUT, per PS3.3 C.11.1.1.2 / C.11.2.1.2: values at or
    /// below the descriptor's first input value clamp to the first entry, values at or above the
    /// range clamp to the last entry.
    fn lookup(&self, input: f64) -> u16 {
        if self.entries == 0 {
            return 0;
        }
        let offset = input.round() as i64 - i64::from(self.first_input_value);
        let index = offset.clamp(0, self.entries as i64 - 1) as usize;
        self.values[index]
    }

    /// The largest value an entry can hold, per `bits_per_entry` - used to scale LUT output down
    /// to the 8-bit range `dcmnorm` renders to.
    fn max_output(&self) -> f64 {
        ((1u32 << u32::from(self.bits_per_entry.clamp(1, 16))) - 1).max(1) as f64
    }
}

/// Read the first item of a Modality/VOI LUT Sequence at `sequence_tag`, if present and
/// well-formed. `None` (not an error) covers every reason it isn't usable - absent, empty,
/// missing descriptor/data, or a malformed descriptor - so callers can fall straight through to
/// their existing Rescale Slope/Intercept or Window Center/Width handling exactly as if the
/// sequence had never been there.
pub(super) fn read_lut_from_sequence(
    object: &DefaultDicomObject,
    sequence_tag: Tag,
) -> Option<Lut> {
    let element = object.get(sequence_tag)?;
    let Value::Sequence(sequence) = element.value() else {
        return None;
    };
    let item = sequence.items().first()?;

    let descriptor = item
        .get(tags::LUT_DESCRIPTOR)?
        .value()
        .to_multi_int::<i32>()
        .ok()?;
    if descriptor.len() < 3 {
        return None;
    }
    let entries = if descriptor[0] == 0 {
        65_536usize
    } else {
        descriptor[0].max(0) as usize
    };
    let first_input_value = descriptor[1];
    let bits_per_entry = descriptor[2].clamp(1, 16) as u16;
    if entries == 0 {
        return None;
    }

    let bytes = item.get(tags::LUT_DATA)?.value().to_bytes().ok()?;
    if bytes.len() < entries * 2 {
        return None;
    }
    let values: Vec<u16> = bytes[..entries * 2]
        .chunks_exact(2)
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();

    Some(Lut {
        entries,
        first_input_value,
        bits_per_entry,
        values,
    })
}

/// The object's Rescale Slope and Intercept for `frame_index`: the top-level attributes first,
/// then the frame's Pixel Value Transformation functional group (see
/// [`functional_group_numeric_value`]); `(1.0, 0.0)` when absent. The slope of an RT Dose, which has
/// no Rescale Slope, is its Dose Grid Scaling: the values are then in its Dose Units. Ignores a Modality LUT
/// Sequence, which [`apply_modality_lut`] prefers when present.
pub(crate) fn resolve_rescale(object: &DefaultDicomObject, frame_index: usize) -> (f64, f64) {
    let slope = object
        .get(tags::RESCALE_SLOPE)
        .and_then(|element| first_numeric_value(element.to_str().ok().as_deref()))
        .or_else(|| {
            functional_group_numeric_value(
                object,
                frame_index,
                tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE,
                tags::RESCALE_SLOPE,
            )
        })
        .or_else(|| {
            object
                .get(tags::DOSE_GRID_SCALING)
                .and_then(|element| first_numeric_value(element.to_str().ok().as_deref()))
                .filter(|scaling| *scaling > 0.0)
        })
        .unwrap_or(1.0);
    let intercept = object
        .get(tags::RESCALE_INTERCEPT)
        .and_then(|element| first_numeric_value(element.to_str().ok().as_deref()))
        .or_else(|| {
            functional_group_numeric_value(
                object,
                frame_index,
                tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE,
                tags::RESCALE_INTERCEPT,
            )
        })
        .unwrap_or(0.0);
    (slope, intercept)
}

pub(super) fn apply_modality_lut(
    object: &DefaultDicomObject,
    frame_index: usize,
    values: &mut [f64],
) {
    // Modality LUT Sequence takes precedence over Rescale Slope/Intercept when present - PS3.3
    // C.11.1 requires a conformant file to carry only one of the two, but a real-world file that
    // (non-conformantly) has both should still prefer the LUT, which is the more specific/
    // authoritative of the two mechanisms.
    if let Some(lut) = read_lut_from_sequence(object, tags::MODALITY_LUT_SEQUENCE) {
        for value in values.iter_mut() {
            *value = f64::from(lut.lookup(*value));
        }
        return;
    }

    let (slope, intercept) = resolve_rescale(object, frame_index);

    if (slope - 1.0).abs() < f64::EPSILON && intercept.abs() < f64::EPSILON {
        return;
    }

    for value in values {
        *value = (*value * slope) + intercept;
    }
}

fn validate_user_window_overrides(options: &RenderPipelineOptions) -> Result<(), RenderError> {
    if let Some(window_width) = options.window_width {
        if options.window_center.is_none() {
            return Err(RenderError::InvalidWindow(
                "window width is set but window center is missing".to_owned(),
            ));
        }

        if window_width <= 0.0 {
            return Err(RenderError::InvalidWindow(
                "window width must be greater than zero".to_owned(),
            ));
        }
    }

    Ok(())
}

fn resolve_window(
    object: &DefaultDicomObject,
    options: &RenderPipelineOptions,
) -> Result<(Option<f64>, Option<f64>), RenderError> {
    if let Some(window_width) = options.window_width {
        if options.window_center.is_none() {
            return Err(RenderError::InvalidWindow(
                "window width is set but window center is missing".to_owned(),
            ));
        }

        if window_width <= 0.0 {
            return Err(RenderError::InvalidWindow(
                "window width must be greater than zero".to_owned(),
            ));
        }

        return Ok((options.window_center, Some(window_width)));
    }

    if options.window_center.is_some() {
        return Ok((options.window_center, None));
    }

    Ok(resolve_default_window(object, options.frame_index))
}

/// The object's OWN default VOI window for `frame_index` - top-level WindowCenter/WindowWidth
/// first, falling back to the per-frame functional group the same way `apply_modality_lut` falls
/// back for RescaleSlope/Intercept (see that function's doc). `None`/`None` means "this object has
/// no usable VOI window anywhere" - callers fall back to their own min/max-derived normalization
/// rather than treating that as an error.
///
/// pub(crate): the one shared place both rendering pipelines resolve a default window from a
/// DICOM object - the classic JPEG/PNG pipeline via `resolve_window` above, and the GPU texture
/// pipeline via `texture_export::pack_dicom_frame_texture`/`pack_dicom_frame_stack_texture` -
/// so a file's own real VOI preset (wherever in the object it lives) applies identically to
/// both, instead of the texture pipeline falling straight through to a naive whole-image min/max
/// span whenever the tag isn't at the top level.
pub(crate) fn resolve_default_window(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> (Option<f64>, Option<f64>) {
    let center = object
        .get(tags::WINDOW_CENTER)
        .and_then(|element| first_numeric_value(element.to_str().ok().as_deref()))
        .or_else(|| {
            functional_group_numeric_value(
                object,
                frame_index,
                tags::FRAME_VOILUT_SEQUENCE,
                tags::WINDOW_CENTER,
            )
        });
    let width = object
        .get(tags::WINDOW_WIDTH)
        .and_then(|element| first_numeric_value(element.to_str().ok().as_deref()))
        .or_else(|| {
            functional_group_numeric_value(
                object,
                frame_index,
                tags::FRAME_VOILUT_SEQUENCE,
                tags::WINDOW_WIDTH,
            )
        });

    // Real-world datasets sometimes carry malformed VOI values (for example,
    // width=0 or width without center). Ignore those tags and fall back to
    // robust min/max normalization instead of failing the whole render.
    if width.is_some() && center.is_none() {
        return (None, None);
    }

    if let Some(window_width) = width {
        if window_width <= 0.0 {
            return (None, None);
        }
    }

    (center, width)
}

/// Map already-modality-transformed values through a VOI LUT Sequence item, scaling its
/// (typically >8-bit) output down to the 8-bit range `dcmnorm` renders to.
pub(super) fn apply_voi_lut(values: &[f64], lut: &Lut) -> Vec<u8> {
    let max_output = lut.max_output();
    values
        .iter()
        .map(|&value| ((f64::from(lut.lookup(value)) / max_output) * 255.0).clamp(0.0, 255.0) as u8)
        .collect()
}

/// Windows a 2D frame's values with a window that may come from the file itself: a window that
/// barely overlaps the data falls back to min/max normalization. MPR and volume rendering, whose
/// windows only ever come from the caller, use [`apply_explicit_window`] instead.
fn apply_voi_window(values: &[f64], center: Option<f64>, width: Option<f64>) -> Vec<u8> {
    let (Some(center), Some(width)) = (center, width) else {
        return normalize_to_u8(values);
    };

    if values.is_empty() {
        return Vec::new();
    }

    let min_value = values.iter().copied().fold(f64::INFINITY, f64::min);
    let max_value = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);

    let lower = center - 0.5 - (width - 1.0) / 2.0;
    let upper = center - 0.5 + (width - 1.0) / 2.0;

    // Some instances carry window settings that barely intersect their pixel domain,
    // which tends to white-out the image. Fall back to robust min/max normalization.
    // "Barely" is counted in pixels, not as a share of the value range: padding far outside
    // the body (a CT's stored 0 at -8192 HU) stretches the range so a proper narrow window,
    // such as a topogram's 50/350, covers only a few percent of it.
    if upper <= min_value || lower >= max_value {
        return normalize_to_u8(values);
    }

    let inside_count = values
        .iter()
        .filter(|value| **value >= lower && **value <= upper)
        .count();
    if inside_count * 100 < values.len() {
        return normalize_to_u8(values);
    }

    map_window_strict(values, center, width)
}

/// Like [`apply_voi_window`], but a window the caller gave explicitly (an MPR reformat's or a
/// volume projection's `window_center`/`window_width`) is applied exactly as given - values below
/// it map to 0 and above it to 255 - with none of the fallbacks `apply_voi_window` uses to rescue
/// a bad window read from a file. Without a window the values span their own min..max range, as
/// before. This keeps a region of a plane identical to the same crop of the full plane, and a
/// window above every projected value black.
pub(crate) fn apply_explicit_window(
    values: &[f64],
    center: Option<f64>,
    width: Option<f64>,
) -> Vec<u8> {
    match (center, width) {
        (Some(center), Some(width)) => map_window_strict(values, center, width),
        _ => normalize_to_u8(values),
    }
}

/// The linear VOI window function (DICOM PS3.3 C.11.2.1.2.1), mapped to 8 bits.
pub(super) fn map_window_strict(values: &[f64], center: f64, width: f64) -> Vec<u8> {
    let mut rendered = Vec::with_capacity(values.len());
    let denominator = (width - 1.0).max(1.0);
    let lower = center - 0.5 - (width - 1.0) / 2.0;
    let upper = center - 0.5 + (width - 1.0) / 2.0;
    for value in values {
        let mapped = if *value <= lower {
            0.0
        } else if *value > upper {
            255.0
        } else {
            ((*value - (center - 0.5)) / denominator + 0.5) * 255.0
        };
        rendered.push(mapped.clamp(0.0, 255.0) as u8);
    }

    rendered
}

pub(super) fn normalize_to_u8(values: &[f64]) -> Vec<u8> {
    if values.is_empty() {
        return Vec::new();
    }

    let min = values.iter().copied().fold(f64::INFINITY, f64::min);
    let max = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);

    if (max - min).abs() < f64::EPSILON {
        return vec![0u8; values.len()];
    }

    values
        .iter()
        .map(|value| (((*value - min) / (max - min)) * 255.0).clamp(0.0, 255.0) as u8)
        .collect()
}

#[cfg(feature = "render")]
fn encode_png(frame: &RenderedFramePixels) -> Result<Vec<u8>, RenderError> {
    let _scope = perf::scope("render.encode_png");
    let mut output = Vec::new();
    let encoder = PngEncoder::new(&mut output);
    encoder.write_image(
        &frame.bytes,
        u32::from(frame.width),
        u32::from(frame.height),
        color_type(frame.samples_per_pixel).into(),
    )?;
    Ok(output)
}

#[cfg(not(feature = "render"))]
fn encode_png(_frame: &RenderedFramePixels) -> Result<Vec<u8>, RenderError> {
    Err(RenderError::FeatureDisabled(
        "PNG encoding requires the `render` feature",
    ))
}

#[cfg(feature = "render")]
fn encode_jpeg(frame: &RenderedFramePixels, quality: u8) -> Result<Vec<u8>, RenderError> {
    let _scope = perf::scope("render.encode_jpeg");
    let mut output = Vec::new();
    let clamped_quality = quality.clamp(1, 100);
    let mut encoder = JpegEncoder::new_with_quality(&mut output, clamped_quality);
    encoder.encode(
        &frame.bytes,
        u32::from(frame.width),
        u32::from(frame.height),
        color_type(frame.samples_per_pixel).into(),
    )?;
    Ok(output)
}

#[cfg(not(feature = "render"))]
fn encode_jpeg(_frame: &RenderedFramePixels, _quality: u8) -> Result<Vec<u8>, RenderError> {
    Err(RenderError::FeatureDisabled(
        "JPEG encoding requires the `render` feature",
    ))
}

#[cfg(feature = "render")]
fn color_type(samples_per_pixel: u16) -> ColorType {
    if samples_per_pixel == 1 {
        ColorType::L8
    } else {
        ColorType::Rgb8
    }
}

pub(crate) fn draw_bounding_boxes(
    frame: &mut RenderedFramePixels,
    boxes: &[BoundingBox],
    [cr, cg, cb]: [u8; 3],
) {
    let width = u32::from(frame.width);
    let height = u32::from(frame.height);

    for bbox in boxes {
        let x_start = resolve_axis_start(bbox.x, width);
        let box_width = resolve_axis_length(&bbox.width, width);
        let x_end = x_start.saturating_add(box_width).min(width);
        let y_start = resolve_axis_start(bbox.y, height);
        let box_height = resolve_axis_length(&bbox.height, height);
        let y_end = y_start.saturating_add(box_height).min(height);

        for y in y_start..y_end {
            for x in x_start..x_end {
                let pixel_index = (y * width + x) as usize;
                match frame.samples_per_pixel {
                    1 => {
                        let gray = rgb_to_luma([cr, cg, cb]);
                        frame.bytes[pixel_index] = gray;
                    }
                    3 => {
                        frame.bytes[pixel_index * 3] = cr;
                        frame.bytes[pixel_index * 3 + 1] = cg;
                        frame.bytes[pixel_index * 3 + 2] = cb;
                    }
                    _ => {}
                }
            }
        }
    }
}

/// Overlay tag offsets within a `60xx` group.
const OVERLAY_ROWS_OFFSET: u16 = 0x0010;
const OVERLAY_COLUMNS_OFFSET: u16 = 0x0011;
const OVERLAY_TYPE_OFFSET: u16 = 0x0040;
const OVERLAY_ORIGIN_OFFSET: u16 = 0x0050;
const IMAGE_FRAME_ORIGIN_OFFSET: u16 = 0x0051;
const OVERLAY_BITS_ALLOCATED_OFFSET: u16 = 0x0100;
const OVERLAY_BIT_POSITION_OFFSET: u16 = 0x0102;
const NUMBER_OF_FRAMES_IN_OVERLAY_OFFSET: u16 = 0x0015;
const OVERLAY_DESCRIPTION_OFFSET: u16 = 0x0022;
const OVERLAY_DATA_OFFSET: u16 = 0x3000;
const OVERLAY_LABEL_OFFSET: u16 = 0x1500;

/// Discovers every overlay plane present on `object`, in ascending group order (`0x6000` ..
/// `0x601E`, even groups only - up to 16 overlays per DICOM PS3.3 C.9.2). Cheap: tag lookups
/// only, no pixel decoding.
fn discover_overlays(object: &DefaultDicomObject) -> Vec<OverlaySummary> {
    let mut overlays = Vec::new();

    for group in (0x6000u16..=0x601Eu16).step_by(2) {
        let Some(rows) = object
            .get(Tag(group, OVERLAY_ROWS_OFFSET))
            .and_then(|element| element.uint16().ok())
        else {
            continue;
        };
        let Some(columns) = object
            .get(Tag(group, OVERLAY_COLUMNS_OFFSET))
            .and_then(|element| element.uint16().ok())
        else {
            continue;
        };

        let overlay_type = trimmed_str(object, Tag(group, OVERLAY_TYPE_OFFSET));
        let label = trimmed_str(object, Tag(group, OVERLAY_LABEL_OFFSET))
            .or_else(|| trimmed_str(object, Tag(group, OVERLAY_DESCRIPTION_OFFSET)));

        overlays.push(OverlaySummary {
            index: overlays.len(),
            group,
            rows,
            columns,
            overlay_type,
            label,
        });
    }

    overlays
}

fn trimmed_str(object: &DefaultDicomObject, tag: Tag) -> Option<String> {
    object
        .get(tag)
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// Errors early (mirrors `validate_user_window_overrides`) if `options.overlay_index` names an
/// overlay that doesn't exist, regardless of whether `show_overlays` would actually use it.
fn validate_overlay_index(
    options: &RenderPipelineOptions,
    overlays: &[OverlaySummary],
) -> Result<(), RenderError> {
    if let Some(index) = options.overlay_index {
        if index >= overlays.len() {
            return Err(RenderError::InvalidOverlayIndex {
                requested: index,
                available: overlays.len(),
            });
        }
    }

    Ok(())
}

/// Resolves which overlay (by `OverlaySummary::index`) should be composited, or `None` if
/// overlays are disabled or absent. `options.overlay_index` must already have been validated via
/// `validate_overlay_index`.
fn resolve_selected_overlay(
    options: &RenderPipelineOptions,
    overlays: &[OverlaySummary],
) -> Option<usize> {
    if !options.show_overlays || overlays.is_empty() {
        return None;
    }

    let index = options.overlay_index.unwrap_or(0);
    (index < overlays.len()).then_some(index)
}

/// Composites `overlay` onto `frame` (still at native/pre-resize resolution) in `color`.
///
/// `local_frame_index` is the frame index within `object`'s own pixel data (used for the
/// embedded-in-pixel-data style, via the same raw-byte extraction `get_frame_bytes` already
/// provides for display rendering). `original_frame_index` is the frame index within the source
/// instance's original frame numbering (used to resolve which sub-frame of a multi-frame
/// `OverlayData` blob applies, per `NumberOfFramesInOverlay`/`ImageFrameOrigin`) - the two differ
/// when `object` is a single already-decoded frame extracted from a larger multi-frame instance.
fn composite_overlay(
    frame: &mut RenderedFramePixels,
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    local_frame_index: usize,
    original_frame_index: usize,
    overlay: &OverlaySummary,
    color: [u8; 3],
) -> Result<(), RenderError> {
    let rows = usize::from(overlay.rows);
    let columns = usize::from(overlay.columns);
    if rows == 0 || columns == 0 {
        return Ok(());
    }

    let Some(bitmap) = overlay_bitmap(
        object,
        metadata,
        local_frame_index,
        original_frame_index,
        overlay,
    )?
    else {
        return Ok(());
    };
    let origin = overlay_origin(object, overlay.group);

    paint_overlay_bitmap(frame, &bitmap, rows, columns, origin, color);
    Ok(())
}

/// Where the overlay's first pixel lies on the image: `(row, column)`, from 1.
fn overlay_origin(object: &DefaultDicomObject, group: u16) -> (i32, i32) {
    object
        .get(Tag(group, OVERLAY_ORIGIN_OFFSET))
        .and_then(|element| element.to_multi_int::<i32>().ok())
        .filter(|values| values.len() == 2)
        .map_or((1, 1), |values| (values[0], values[1]))
}

/// The bit of each raw Pixel Data sample that is the overlay, of one that has no Overlay Data of its own
/// (retired in 2004, still found in older CR and DX files). `None` when it isn't stored that way, or
/// names a bit that belongs to the image.
fn embedded_overlay_bit(object: &DefaultDicomObject, group: u16) -> Option<u16> {
    let number = |tag| object.get(tag).and_then(|element| element.uint16().ok());
    let bits_allocated = number(tags::BITS_ALLOCATED)?;
    if object.get(Tag(group, OVERLAY_DATA_OFFSET)).is_some()
        || !matches!(bits_allocated, 8 | 16)
        || number(Tag(group, OVERLAY_BITS_ALLOCATED_OFFSET))? != bits_allocated
    {
        return None;
    }
    let bit = number(Tag(group, OVERLAY_BIT_POSITION_OFFSET)).unwrap_or(0);
    let stored = number(tags::BITS_STORED).unwrap_or(bits_allocated);
    let high = number(tags::HIGH_BIT).unwrap_or(stored.saturating_sub(1));
    let is_image = bit <= high && bit + stored > high;
    (bit < bits_allocated && !is_image).then_some(bit)
}

/// Whether an overlay lies in bits of the samples that are no part of the image.
pub(super) fn has_embedded_overlay(object: &DefaultDicomObject) -> bool {
    (0x6000u16..=0x601E)
        .step_by(2)
        .any(|group| embedded_overlay_bit(object, group).is_some())
}

/// The overlay's pixels on one frame, row by row; `None` when the file has none for it. The two frame
/// indices are `composite_overlay`'s.
fn overlay_bitmap(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    local_frame_index: usize,
    original_frame_index: usize,
    overlay: &OverlaySummary,
) -> Result<Option<Vec<bool>>, RenderError> {
    let rows = usize::from(overlay.rows);
    let columns = usize::from(overlay.columns);
    let Some(bit) = embedded_overlay_bit(object, overlay.group) else {
        return decode_overlay_data_bits(object, overlay, rows, columns, original_frame_index);
    };
    // One bit of each pixel: it is as large as the image, or it can't be said where it lies.
    if (overlay.rows, overlay.columns, 1)
        != (metadata.rows, metadata.cols, metadata.samples_per_pixel)
        || object.get(tags::PIXEL_DATA).is_none()
    {
        return Ok(None);
    }
    decode_embedded_overlay_bits(object, metadata, local_frame_index, rows, columns, bit).map(Some)
}

/// An overlay plane (PS3.3 C.9.2) with its pixels: see [`overlay_planes`].
#[derive(Clone, Debug, PartialEq)]
pub struct OverlayPlane {
    pub summary: OverlaySummary,
    /// Where its first pixel lies on the image: `(row, column)`, from 1; it can begin outside of it.
    pub origin: (i32, i32),
    /// It is kept in unused bits of Pixel Data, as older files do.
    pub embedded: bool,
    /// For each frame that was asked for: a bit a pixel, row by row without padding, the first in the
    /// lowest bit of the first byte. `None` when the file has nothing for that frame.
    pub frames: Vec<Option<Vec<u8>>>,
}

/// Every overlay plane of `object` with its pixels on `frames` (from 0). An object read without its
/// Pixel Data is enough, except for the planes that are `embedded` in it. One plane that can't be read
/// has no pixels, and doesn't keep the others from being read.
pub fn overlay_planes(object: &DefaultDicomObject, frames: &[usize]) -> Vec<OverlayPlane> {
    let summaries = discover_overlays(object);
    let is_embedded =
        |overlay: &OverlaySummary| embedded_overlay_bit(object, overlay.group).is_some();
    let has_pixels = object.get(tags::PIXEL_DATA).is_some() && summaries.iter().any(is_embedded);
    let mut planes: Vec<OverlayPlane> = summaries
        .iter()
        .map(|overlay| OverlayPlane {
            origin: overlay_origin(object, overlay.group),
            embedded: is_embedded(overlay),
            frames: Vec::with_capacity(frames.len()),
            summary: overlay.clone(),
        })
        .collect();
    for &frame in frames {
        // Compressed pixels are decoded once a frame, for all planes that are in them.
        let decoded = has_pixels
            .then(|| try_decode_single_frame_object(object, frame).ok().flatten())
            .flatten();
        let (of, local) = decoded.as_ref().map_or((object, frame), |one| (one, 0));
        let metadata = has_pixels
            .then(|| read_render_metadata(of).ok())
            .flatten()
            .filter(|_| frame < number_of_frames(object));
        for plane in &mut planes {
            let overlay = &plane.summary;
            let bits = if plane.embedded {
                metadata.as_ref().and_then(|metadata| {
                    overlay_bitmap(of, metadata, local, frame, overlay)
                        .ok()
                        .flatten()
                })
            } else {
                let (rows, columns) = (usize::from(overlay.rows), usize::from(overlay.columns));
                decode_overlay_data_bits(object, overlay, rows, columns, frame)
                    .ok()
                    .flatten()
            };
            plane.frames.push(bits.map(|bits| packed(&bits)));
        }
    }
    planes
}

fn packed(bits: &[bool]) -> Vec<u8> {
    let mut bytes = vec![0u8; bits.len().div_ceil(8)];
    for (i, _) in bits.iter().enumerate().filter(|(_, bit)| **bit) {
        bytes[i / 8] |= 1 << (i % 8);
    }
    bytes
}

fn paint_overlay_bitmap(
    frame: &mut RenderedFramePixels,
    bitmap: &[bool],
    rows: usize,
    columns: usize,
    origin: (i32, i32),
    color: [u8; 3],
) {
    let (origin_row, origin_col) = origin;
    let image_width = i64::from(frame.width);
    let image_height = i64::from(frame.height);
    let luma = rgb_to_luma(color);

    for overlay_row in 0..rows {
        let image_row = i64::from(origin_row) - 1 + overlay_row as i64;
        if image_row < 0 || image_row >= image_height {
            continue;
        }

        for overlay_col in 0..columns {
            let bit_index = overlay_row * columns + overlay_col;
            if !bitmap.get(bit_index).copied().unwrap_or(false) {
                continue;
            }

            let image_col = i64::from(origin_col) - 1 + overlay_col as i64;
            if image_col < 0 || image_col >= image_width {
                continue;
            }

            let pixel_index = image_row as usize * frame.width as usize + image_col as usize;
            match frame.samples_per_pixel {
                1 => frame.bytes[pixel_index] = luma,
                3 => {
                    let base = pixel_index * 3;
                    frame.bytes[base] = color[0];
                    frame.bytes[base + 1] = color[1];
                    frame.bytes[base + 2] = color[2];
                }
                _ => {}
            }
        }
    }
}

/// Legacy overlay encoding: the overlay bit lives at `bit_position` of each raw pixel-data
/// sample. Uses `get_frame_bytes`, which returns raw *unmasked* words - `decode_grayscale_values`
/// masks these same bits away via `bits_stored` before display, so this must read the raw bytes
/// directly rather than reuse the display-decode path.
fn decode_embedded_overlay_bits(
    object: &DefaultDicomObject,
    metadata: &RenderMetadata,
    frame_index: usize,
    rows: usize,
    columns: usize,
    bit_position: u16,
) -> Result<Vec<bool>, RenderError> {
    let frame_bytes = get_frame_bytes(object, metadata, frame_index)?;
    let width = usize::from(metadata.bits_allocated / 8);
    let expected = rows * columns * width;
    if frame_bytes.len() < expected {
        return Err(RenderError::InvalidPixelDataLength {
            expected,
            actual: frame_bytes.len(),
        });
    }

    let (byte, bit) = (usize::from(bit_position / 8), bit_position % 8);
    let bits = frame_bytes[..expected]
        .chunks_exact(width)
        .map(|sample| (sample[byte] >> bit) & 1 != 0)
        .collect();
    Ok(bits)
}

/// Current-standard overlay encoding: a distinct `OverlayData` element, 1 bit per pixel, packed
/// **LSB-first** (pixel `p` is byte `p/8`, bit `p%8`) - confirmed empirically against
/// `overlay.dcm`'s bundled dose-report text overlay. One-bit pixel data has the same order.
///
/// Returns `Ok(None)` when there's no `OverlayData` element, or when a multi-frame overlay
/// (`NumberOfFramesInOverlay` > 1) doesn't cover `original_frame_index`.
fn decode_overlay_data_bits(
    object: &DefaultDicomObject,
    overlay: &OverlaySummary,
    rows: usize,
    columns: usize,
    original_frame_index: usize,
) -> Result<Option<Vec<bool>>, RenderError> {
    let Ok(element) = object.element(Tag(overlay.group, OVERLAY_DATA_OFFSET)) else {
        return Ok(None);
    };
    let Ok(data) = element.to_bytes() else {
        return Ok(None);
    };

    let pixel_count = rows * columns;

    let number_of_frames_in_overlay = object
        .get(Tag(overlay.group, NUMBER_OF_FRAMES_IN_OVERLAY_OFFSET))
        .and_then(|element| element.to_str().ok())
        .and_then(|text| {
            text.split('\\')
                .next()
                .and_then(|value| value.trim().parse::<usize>().ok())
        })
        .unwrap_or(1);

    let sub_frame = if number_of_frames_in_overlay > 1 {
        let image_frame_origin = object
            .get(Tag(overlay.group, IMAGE_FRAME_ORIGIN_OFFSET))
            .and_then(|element| element.uint16().ok())
            .unwrap_or(1);
        let start = usize::from(image_frame_origin).saturating_sub(1);
        if original_frame_index < start
            || original_frame_index >= start + number_of_frames_in_overlay
        {
            return Ok(None);
        }
        original_frame_index - start
    } else {
        0
    };

    let frame_bits =
        redact::overlay_frame_bits(data.len(), pixel_count, number_of_frames_in_overlay);
    let first = sub_frame * frame_bits;
    let expected = (first + pixel_count).div_ceil(8);
    if data.len() < expected {
        return Err(RenderError::InvalidPixelDataLength {
            expected,
            actual: data.len(),
        });
    }

    let bits = (first..first + pixel_count)
        .map(|bit| (data[bit / 8] >> (bit % 8)) & 1 != 0)
        .collect();
    Ok(Some(bits))
}

#[cfg(test)]
mod tests {
    use super::{
        apply_modality_lut, apply_voi_lut, apply_voi_window, clamped_box,
        normalize_decoded_render_attributes, read_lut_from_sequence, render_dicom_frame,
        try_extract_passthrough_jpeg_frame, ybr_rct_to_rgb, ybr_to_rgb, BoundingBox, BoxLength,
        Lut, RenderFrameOutput, RenderOutputFormat, RenderPipelineOptions,
    };
    use crate::dicom_io::read_dicom_file;
    use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
    use dcmnorm_dictionary::tags;
    use std::path::PathBuf;

    #[test]
    fn resolves_negative_offsets_from_right_and_bottom() {
        let bbox = BoundingBox {
            x: -20,
            y: -10,
            width: BoxLength::Pixels(5),
            height: BoxLength::Pixels(4),
        };

        assert_eq!(clamped_box(&bbox, 100, 50), (80, 85, 40, 44));
    }

    #[test]
    fn clamps_negative_offsets_beyond_image_edge() {
        let bbox = BoundingBox {
            x: -500,
            y: -500,
            width: BoxLength::Pixels(10),
            height: BoxLength::Pixels(10),
        };

        assert_eq!(clamped_box(&bbox, 64, 32), (0, 10, 0, 10));
    }

    #[test]
    fn resolves_percentage_width_and_height() {
        let bbox = BoundingBox {
            x: -20,
            y: -10,
            width: BoxLength::Percent(25.0),
            height: BoxLength::Percent(50.0),
        };

        assert_eq!(clamped_box(&bbox, 200, 100), (180, 200, 90, 100));
    }

    #[test]
    fn treats_negative_zero_as_edge_anchor() {
        let bbox = BoundingBox {
            x: i32::MIN,
            y: 0,
            width: BoxLength::Percent(50.0),
            height: BoxLength::Percent(50.0),
        };

        assert_eq!(clamped_box(&bbox, 100, 80), (100, 100, 0, 40));
    }

    #[test]
    fn maybe_pad_frame_pads_to_square() {
        use super::{maybe_pad_frame, RenderPipelineOptions, RenderedFramePixels};

        let input = RenderedFramePixels {
            width: 2,
            height: 1,
            samples_per_pixel: 1,
            bytes: vec![255, 255], // white
        };
        let options = RenderPipelineOptions {
            scale_max_size: Some(4),
            pad: true,
            pad_color: [100, 100, 100],
            ..RenderPipelineOptions::default()
        };

        let result = maybe_pad_frame(input, &options);
        assert_eq!(result.width, 4);
        assert_eq!(result.height, 4);
        assert_eq!(result.samples_per_pixel, 1);

        // Dimensions 4x4=16 bytes.
        assert_eq!(result.bytes.len(), 16);

        // X offset = (4 - 2) / 2 = 1. Y offset = (4 - 1) / 2 = 1.
        // Source image goes into Row 1 (0-indexed), Columns 1 and 2.
        // The rest should be the padding color (gray).
        // Note: Luma math (0.2126*100 + 0.7152*100 + 0.0722*100) = 100.

        // Row 0 (padded)
        assert_eq!(result.bytes[0], 100);
        // Row 1, pixel 0 (padded), pixel 1 & 2 (original data), pixel 3 (padded)
        assert_eq!(result.bytes[4], 100);
        assert_eq!(result.bytes[5], 255);
        assert_eq!(result.bytes[6], 255);
        assert_eq!(result.bytes[7], 100);
    }

    #[test]
    fn ybr_ict_neutral_chroma_maps_to_gray() {
        assert_eq!(ybr_to_rgb(243, 128, 128), (243, 243, 243));
    }

    #[test]
    fn ybr_full_to_rgb_rounds_without_bias() {
        // RGB -> YBR_FULL (PS3.3 C.7.6.3.1.2, rounded) -> RGB: within one level, and no
        // systematic darkening (truncation made the mean error about -0.5)
        let (mut sum, mut count, mut worst) = (0i64, 0i64, 0i32);
        for r in (0..=255).step_by(5) {
            for g in (0..=255).step_by(5) {
                for b in (0..=255).step_by(5) {
                    let (rf, gf, bf) = (r as f64, g as f64, b as f64);
                    let y = 0.299 * rf + 0.587 * gf + 0.114 * bf;
                    let cb = -0.168_736 * rf - 0.331_264 * gf + 0.5 * bf + 128.0;
                    let cr = 0.5 * rf - 0.418_688 * gf - 0.081_312 * bf + 128.0;
                    let q = |v: f64| v.round().clamp(0.0, 255.0) as u8;
                    let (r2, g2, b2) = ybr_to_rgb(q(y), q(cb), q(cr));
                    for (a, z) in [(r, r2), (g, g2), (b, b2)] {
                        let error = i32::from(z) - a;
                        worst = worst.max(error.abs());
                        sum += i64::from(error);
                        count += 1;
                    }
                }
            }
        }
        assert!(worst <= 2, "worst error {worst}");
        let bias = sum as f64 / count as f64;
        assert!(bias.abs() < 0.05, "mean error {bias}");
    }

    #[test]
    fn ybr_rct_round_trip_example() {
        // RGB (200,100,50) -> YBR_RCT (112,78,228) for 8-bit data.
        assert_eq!(ybr_rct_to_rgb(112, 78, 228), (200, 100, 50));
    }

    #[cfg(feature = "render")]
    #[test]
    fn applies_embedded_icc_profile_to_srgb() {
        use super::apply_embedded_icc_profile;
        use moxcms::ColorProfile;

        let p3_bytes = ColorProfile::new_display_p3()
            .encode()
            .expect("Display P3 profile should encode");
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("test")
            .join("files")
            .join("dx.dcm");
        let mut object = read_dicom_file(&fixture).expect("fixture should be readable");
        object.put(DataElement::new(
            tags::ICC_PROFILE,
            VR::OB,
            PrimitiveValue::from(p3_bytes),
        ));

        let mut pixels = vec![0u8, 200, 0, 128, 128, 128];
        let original = pixels.clone();
        apply_embedded_icc_profile(&object, &mut pixels);

        assert_ne!(&pixels[0..3], &original[0..3]);
        assert!((pixels[3] as i16 - 128).abs() <= 2);
        assert!((pixels[4] as i16 - 128).abs() <= 2);
        assert!((pixels[5] as i16 - 128).abs() <= 2);
    }

    #[cfg(feature = "render")]
    #[test]
    fn applies_embedded_v4_mab_lab_icc_profile_with_clamped_pcs() {
        use super::apply_embedded_icc_profile;
        use moxcms::{
            ColorProfile, DataColorSpace, LutMultidimensionalType, LutWarehouse, Matrix3d,
            ProfileClass, ToneReprCurve, Vector3d,
        };

        let identity = || {
            vec![
                ToneReprCurve::Lut(vec![0, 65535]),
                ToneReprCurve::Lut(vec![0, 65535]),
                ToneReprCurve::Lut(vec![0, 65535]),
            ]
        };
        let mab = LutMultidimensionalType {
            num_input_channels: 3,
            num_output_channels: 3,
            grid_points: [0; 16],
            clut: None,
            a_curves: vec![],
            m_curves: identity(),
            b_curves: identity(),
            // Maps (0.542, 0.013, 0.791) -> (0.013, 1.396, -0.024).
            matrix: Matrix3d {
                v: [
                    [0.0, 1.0, 0.0],
                    [1.690308, -1.690308, 0.0],
                    [0.0, 0.676102, -0.676102],
                ],
            },
            bias: Vector3d {
                v: [0.0, 0.501999, 0.501999],
            },
        };

        let mut src = ColorProfile::new_srgb();
        src.profile_class = ProfileClass::InputDevice;
        src.color_space = DataColorSpace::Rgb;
        src.pcs = DataColorSpace::Lab;
        src.lut_a_to_b_perceptual = Some(LutWarehouse::Multidimensional(mab));
        src.red_colorant = Default::default();
        src.green_colorant = Default::default();
        src.blue_colorant = Default::default();
        src.red_trc = None;
        src.green_trc = None;
        src.blue_trc = None;
        src.cicp = None;

        let icc_bytes = src.encode().expect("v4 mAB Lab profile should encode");
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("test")
            .join("files")
            .join("dx.dcm");
        let mut object = read_dicom_file(&fixture).expect("fixture should be readable");
        object.put(DataElement::new(
            tags::ICC_PROFILE,
            VR::OB,
            PrimitiveValue::from(icc_bytes),
        ));

        let mut pixels = vec![138u8, 3, 202];
        apply_embedded_icc_profile(&object, &mut pixels);

        assert!(
            pixels[0] <= 10,
            "expected near-zero red from clamped Lab PCS, got {pixels:?}"
        );
        assert!(
            (185..=215).contains(&pixels[2]),
            "expected blue near 200, got {pixels:?}"
        );
    }

    #[test]
    fn normalize_decoded_attributes_keeps_ybr_ict_without_mct() {
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("test")
            .join("files")
            .join("dx.dcm");
        let mut object = read_dicom_file(&fixture).expect("fixture should be readable");
        object.put(DataElement::new(
            tags::SAMPLES_PER_PIXEL,
            VR::US,
            PrimitiveValue::from(3u16),
        ));
        object.put(DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            PrimitiveValue::from("YBR_ICT"),
        ));

        // A codestream that did not apply MCT still needs the manual
        // YBR_ICT->RGB conversion downstream, so the label must be kept.
        normalize_decoded_render_attributes(&mut object, "1.2.840.10008.1.2.4.91", Some(false));

        let photometric = object
            .get(tags::PHOTOMETRIC_INTERPRETATION)
            .and_then(|element| element.to_str().ok())
            .unwrap_or_default();
        assert_eq!(photometric, "YBR_ICT");

        let planar = object
            .get(tags::PLANAR_CONFIGURATION)
            .and_then(|element| element.uint16().ok())
            .unwrap_or(u16::MAX);
        assert_eq!(planar, 0);
    }

    #[test]
    fn normalize_decoded_attributes_relabels_ybr_rct_to_rgb_when_mct_used() {
        // Regression test: a conformant JPEG 2000 encoder signals MCT in the
        // codestream, and the decoder reverses it internally, so the decoded
        // bytes are already RGB. Keeping the YBR_RCT label in that case made
        // render_rgb_frame apply a second, incorrect color conversion -
        // corrupting colors (e.g. a solid green cast) for ordinary
        // JPEG2000-compressed secondary captures/ultrasound images.
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("test")
            .join("files")
            .join("dx.dcm");
        let mut object = read_dicom_file(&fixture).expect("fixture should be readable");
        object.put(DataElement::new(
            tags::SAMPLES_PER_PIXEL,
            VR::US,
            PrimitiveValue::from(3u16),
        ));
        object.put(DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            PrimitiveValue::from("YBR_RCT"),
        ));

        normalize_decoded_render_attributes(&mut object, "1.2.840.10008.1.2.4.90", Some(true));

        let photometric = object
            .get(tags::PHOTOMETRIC_INTERPRETATION)
            .and_then(|element| element.to_str().ok())
            .unwrap_or_default();
        assert_eq!(photometric, "RGB");
    }

    fn fixture(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("test")
            .join("files")
            .join(name)
    }

    fn render_raw(name: &str) -> RenderFrameOutput {
        let object = read_dicom_file(fixture(name)).expect("fixture should be readable");
        render_dicom_frame(
            &object,
            RenderOutputFormat::Raw,
            &RenderPipelineOptions::default(),
        )
        .expect("fixture should render")
    }

    /// A deliberately non-linear, non-identity LUT (unlike both real fixtures below, whose
    /// embedded LUTs happen to be exact linear identity transforms - see
    /// `voi_lut_sequence_png_output_matches_the_source_bytes_exactly`'s doc comment) so this
    /// test can't coincidentally pass against a broken lookup/scaling implementation.
    fn synthetic_lut() -> Lut {
        Lut {
            entries: 4,
            first_input_value: 10,
            bits_per_entry: 8,
            values: vec![5, 200, 100, 250],
        }
    }

    #[test]
    fn lut_lookup_indexes_by_first_input_value_and_clamps_out_of_range_inputs() {
        let lut = synthetic_lut();
        assert_eq!(lut.lookup(10.0), 5);
        assert_eq!(lut.lookup(11.0), 200);
        assert_eq!(lut.lookup(12.0), 100);
        assert_eq!(lut.lookup(13.0), 250);
        // below the descriptor's range: clamps to the first entry
        assert_eq!(lut.lookup(9.0), 5);
        assert_eq!(lut.lookup(-1000.0), 5);
        // above the descriptor's range: clamps to the last entry
        assert_eq!(lut.lookup(14.0), 250);
        assert_eq!(lut.lookup(1000.0), 250);
    }

    #[test]
    fn apply_voi_window_keeps_a_narrow_window_when_padding_stretches_the_value_range() {
        // A CT topogram: padding rows at -8192 HU (stored 0, intercept -8192) and the body around
        // 0..200 HU. Its own window 50/350 spans under 5% of -8192..736 but holds most pixels, so it
        // must be applied as given - not min/max-normalized, which leaves the body near-white.
        let mut values = vec![-8192.0; 100];
        values.extend((0..900).map(|i| f64::from(i % 200)));
        values.push(736.0);
        let rendered = apply_voi_window(&values, Some(50.0), Some(350.0));
        assert_eq!(rendered[0], 0);
        let body_mean = rendered[100..1000]
            .iter()
            .map(|v| f64::from(*v))
            .sum::<f64>()
            / 900.0;
        assert!((120.0..200.0).contains(&body_mean), "body mean {body_mean}");
    }

    #[test]
    fn apply_voi_window_falls_back_when_almost_no_pixel_is_inside_the_window() {
        let mut values: Vec<f64> = (0..1000).map(f64::from).collect();
        values.push(5000.0);
        // Only 5000.0 lies inside 4000..6000: under 1% of pixels, so min/max normalization.
        let rendered = apply_voi_window(&values, Some(5000.0), Some(2000.0));
        assert_eq!(rendered[0], 0);
        assert_eq!(rendered[1000], 255);
        assert_eq!(rendered[999], 50);
    }

    #[test]
    fn apply_voi_lut_scales_output_by_bits_per_entry() {
        let lut = synthetic_lut(); // bits_per_entry: 8, so max_output is exactly 255 - a no-op scale
        assert_eq!(
            apply_voi_lut(&[10.0, 11.0, 9.0, 14.0], &lut),
            vec![5, 200, 5, 250]
        );
    }

    #[test]
    fn apply_voi_lut_scales_a_wider_output_range_down_to_eight_bits() {
        let lut = Lut {
            entries: 2,
            first_input_value: 0,
            bits_per_entry: 16,
            values: vec![0, 65535],
        };
        // bits_per_entry: 16, so a full-scale 16-bit output must come back scaled to 0/255.
        assert_eq!(apply_voi_lut(&[0.0, 1.0], &lut), vec![0, 255]);
    }

    /// Real end-to-end proof the VOI LUT Sequence path actually runs against a real file (not
    /// just the synthetic `Lut` math above): this fixture's embedded LUT happens to be an exact
    /// linear identity - `LUT[i] = i * 257`, and `257 * 255 == 65535` exactly, so scaling that
    /// back down to 8 bits recovers the original sample unchanged. The source data is already
    /// 8-bit MONOCHROME2, so a correct VOI LUT application reproduces the PNG's decoded pixel
    /// bytes exactly equal to the object's own raw stored bytes.
    #[cfg(feature = "render")]
    #[test]
    fn voi_lut_sequence_png_output_matches_the_source_bytes_exactly() {
        let object =
            read_dicom_file(fixture("voi_lut_sequence.dcm")).expect("fixture should be readable");
        let options = RenderPipelineOptions::default();
        let raw = render_dicom_frame(&object, RenderOutputFormat::Raw, &options)
            .expect("fixture should render raw");
        let png = render_dicom_frame(&object, RenderOutputFormat::Png, &options)
            .expect("fixture should render png");
        let decoded = image::load_from_memory(&png.bytes)
            .expect("valid PNG")
            .to_luma8();
        assert_eq!(decoded.as_raw(), &raw.bytes);
    }

    /// Same idea as the VOI LUT test above, but calls `apply_modality_lut` directly with
    /// synthetic input values against the real embedded LUT, which avoids the ambiguity of going
    /// through PNG rendering's own downstream auto-windowing (a second linear rescale on top of
    /// a near-linear LUT can coincidentally produce the same final bytes regardless of whether
    /// the first one even ran - seen firsthand with this exact fixture during development).
    /// Expected values are this fixture's own real, observed `LUTData` entries (not a formula -
    /// the LUT is close to but not exactly `i * 16`; it clips at the top of the 16-bit range),
    /// read directly from its JSON dump rather than assumed.
    #[test]
    fn modality_lut_sequence_maps_real_embedded_lut_values_precisely() {
        let object = read_dicom_file(fixture("modality_lut_sequence.dcm"))
            .expect("fixture should be readable");
        let lut = read_lut_from_sequence(&object, tags::MODALITY_LUT_SEQUENCE)
            .expect("fixture should have a Modality LUT Sequence");
        assert_eq!(
            (lut.entries, lut.first_input_value, lut.bits_per_entry),
            (4096, -2048, 16)
        );
        assert_eq!(lut.values[0], 0);
        assert_eq!(lut.values[2048], 32776);
        assert_eq!(lut.values[4095], 65535);

        let mut values = vec![-2048.0, 0.0, 2047.0, -3000.0, 3000.0];
        apply_modality_lut(&object, 0, &mut values);
        assert_eq!(values, vec![0.0, 32776.0, 65535.0, 0.0, 65535.0]);
    }

    #[test]
    fn renders_jpeg2000_lossless_frame() {
        let out = render_raw("mr_jpeg2000_lossless.dcm");
        assert_eq!((out.width, out.height, out.samples_per_pixel), (64, 64, 1));
    }

    /// Real 12-bit JPEG Extended (Process 2 & 4) file - `dcmnorm-jpeg`'s fast/SIMD 8-bit IDCT
    /// path (used by JPEG Baseline etc.) can't handle any precision but 8, so this exercises the
    /// dedicated `HighPrecisionWorker` path added for exactly this case. No uncompressed sibling
    /// of this particular file is available to compare byte-for-byte (unlike the JPEG-LS
    /// lossless test above), so this instead pins the decoded value range: real, non-garbage
    /// 12-bit nuclear medicine pixel data (this file's own actual Modality), not saturated at
    /// the clamp boundary and not all-zero - either of those would indicate a level-shift or
    /// clamping bug in the precision generalization instead of a correct decode.
    #[test]
    fn renders_real_12_bit_jpeg_extended_frame_with_plausible_values() {
        let out = render_raw("jpeg_extended_12bit.dcm");
        assert_eq!(
            (out.width, out.height, out.samples_per_pixel),
            (256, 1024, 1)
        );

        let values: Vec<u16> = out
            .bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let max_value = *values.iter().max().unwrap();
        assert!(max_value > 0, "decoded frame should not be all-zero");
        assert!(
            max_value < 4095,
            "decoded max {max_value} is saturated at the 12-bit clamp boundary - suggests a \
             level-shift/clamping bug rather than real image content"
        );
    }

    /// JPEG-LS is lossless here, so a correct decode reproduces the same MR_small reference
    /// image's pixels exactly - compares against `mr_small.dcm` (the uncompressed encoding of
    /// the same underlying image) rather than hardcoded pixel values, which also transitively
    /// exercises `jpeg_ls.rs`'s real `dcmnorm-jpegls` decode path end to end.
    #[test]
    fn renders_jpegls_lossless_frame_byte_identical_to_the_uncompressed_reference() {
        let reference = render_raw("mr_small.dcm");
        let out = render_raw("mr_jpegls_lossless.dcm");
        assert_eq!((out.width, out.height, out.samples_per_pixel), (64, 64, 1));
        assert_eq!(out.bytes, reference.bytes);
    }

    #[test]
    fn renders_rle_lossless_frame() {
        let out = render_raw("mr_rle.dcm");
        assert_eq!((out.width, out.height, out.samples_per_pixel), (64, 64, 1));
    }

    /// Pins dcmnorm's own in-house JPEG decoder against the exact pixel values upstream
    /// `dicom-rs` verified its own JPEG adapter against (see `dicom-transfer-syntax-registry`'s
    /// excluded `tests/jpeg.rs`) - same reference fixture, same four sample coordinates, no
    /// tolerance needed since JPEG Lossless is, as the name says, lossless.
    #[test]
    fn renders_jpeg_lossless_with_known_pixel_values() {
        let out = render_raw("sc_jpeg_lossless.dcm");
        assert_eq!(
            (out.width, out.height, out.samples_per_pixel),
            (100, 100, 3)
        );

        let px = |x: usize, y: usize| {
            let i = (y * out.width as usize + x) * 3;
            (out.bytes[i], out.bytes[i + 1], out.bytes[i + 2])
        };
        assert_eq!(px(0, 0), (255, 0, 0));
        assert_eq!(px(50, 50), (128, 128, 255));
        assert_eq!(px(75, 75), (64, 64, 64));
        assert_eq!(px(16, 49), (0, 0, 255));
    }

    /// Same reference fixture/coordinates as `renders_jpeg_lossless_with_known_pixel_values`,
    /// but JPEG Baseline is lossy - matches upstream's own error margin for this exact case.
    #[test]
    fn renders_jpeg_baseline_with_known_pixel_values() {
        let out = render_raw("sc_jpeg_baseline.dcm");
        assert_eq!(
            (out.width, out.height, out.samples_per_pixel),
            (100, 100, 3)
        );

        let margin = 7u8;
        let px = |x: usize, y: usize| {
            let i = (y * out.width as usize + x) * 3;
            (out.bytes[i], out.bytes[i + 1], out.bytes[i + 2])
        };
        let close = |got: (u8, u8, u8), want: (u8, u8, u8)| {
            got.0.abs_diff(want.0) <= margin
                && got.1.abs_diff(want.1) <= margin
                && got.2.abs_diff(want.2) <= margin
        };
        assert!(close(px(0, 0), (254, 0, 0)));
        assert!(close(px(50, 50), (124, 124, 255)));
        assert!(close(px(75, 75), (64, 64, 64)));
        assert!(close(px(16, 49), (4, 4, 226)));
    }

    /// A truncated/malformed JPEG2000 codestream must fail cleanly, not panic or hang - the same
    /// robustness bar this codebase already holds its in-house JPEG decoder to (see the restart-
    /// marker regression test in dcmnorm-jpeg). The truncation here cuts into the encapsulated
    /// PixelData sequence's own item structure, not just the codestream bytes within an already-
    /// parsed fragment, so the clean error can surface either while reading the data set or
    /// while decoding the frame - either is an acceptable place for it, as long as it's an error
    /// and not a panic.
    #[test]
    fn truncated_jpeg2000_codestream_is_a_clean_error_not_a_panic() {
        let result: Result<(), String> = (|| {
            let object =
                read_dicom_file(fixture("jpeg2000_truncated.dcm")).map_err(|e| e.to_string())?;
            render_dicom_frame(
                &object,
                RenderOutputFormat::Raw,
                &RenderPipelineOptions::default(),
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })();
        assert!(result.is_err(), "expected a clean error, got {result:?}");
    }

    /// Six real files from DCMTK's own JPEG encoder, covering distinct YBR chroma-subsampling
    /// and color-range variants (`+cr`, `+cy+n1/n2/np/s2/s4`) - exactly the kind of "different
    /// real-world encoder wrote a slightly different bitstream" case that catches decoder bugs a
    /// synthetic fixture wouldn't.
    #[test]
    fn renders_dcmtk_jpeg_ybr_chroma_subsampling_variants() {
        for name in [
            "sc_jpeg_dcmtk_cr.dcm",
            "sc_jpeg_dcmtk_ybr_n1.dcm",
            "sc_jpeg_dcmtk_ybr_n2.dcm",
            "sc_jpeg_dcmtk_ybr_np.dcm",
            "sc_jpeg_dcmtk_ybr_s2.dcm",
            "sc_jpeg_dcmtk_ybr_s4.dcm",
        ] {
            let out = render_raw(name);
            assert_eq!(
                (out.width, out.height, out.samples_per_pixel),
                (100, 100, 3),
                "{name} decoded to unexpected dimensions"
            );
        }
    }

    /// `PlanarConfiguration` (0 = interleaved, 1 = planar) must not change the rendered image -
    /// these two fixtures are the same real instance (same SOPInstanceUID/SeriesDescription),
    /// re-encoded with each layout. Note this specifically exercises PNG output: `Raw` output
    /// deliberately preserves the source's native storage layout (see `get_frame_bytes`), so
    /// only the actually-normalizing encode paths (PNG/JPEG) can be expected to agree here.
    #[cfg(feature = "render")]
    #[test]
    fn planar_and_interleaved_rgb_render_to_identical_png_bytes() {
        let planar =
            read_dicom_file(fixture("rgb_planar.dcm")).expect("fixture should be readable");
        let interleaved =
            read_dicom_file(fixture("rgb_interleaved.dcm")).expect("fixture should be readable");
        let options = RenderPipelineOptions::default();
        let out_planar = render_dicom_frame(&planar, RenderOutputFormat::Png, &options)
            .expect("planar fixture should render");
        let out_interleaved = render_dicom_frame(&interleaved, RenderOutputFormat::Png, &options)
            .expect("interleaved fixture should render");
        assert_eq!(out_planar.bytes, out_interleaved.bytes);
    }

    #[test]
    fn passthrough_jpeg_frame_returns_original_bytes_for_color_jpeg_baseline() {
        let object =
            read_dicom_file(fixture("sc_jpeg_baseline.dcm")).expect("fixture should be readable");
        let expected_bytes = object
            .element(tags::PIXEL_DATA)
            .expect("PixelData should be present")
            .fragments()
            .expect("JPEG Baseline PixelData should be encapsulated")
            .first()
            .expect("should have at least one fragment")
            .clone();

        let result = try_extract_passthrough_jpeg_frame(&object, 0)
            .expect("passthrough attempt should not error")
            .expect("color JPEG Baseline source with no overlay should qualify for passthrough");

        assert_eq!(result.format, RenderOutputFormat::Jpeg);
        assert_eq!(result.bytes, expected_bytes);
        assert!(result.overlays.is_empty());
    }

    #[test]
    fn passthrough_jpeg_frame_declines_grayscale_source() {
        // Synthetic minimal grayscale (MONOCHROME2, SamplesPerPixel=1) JPEG Baseline object - no
        // real fixture in test/files is both grayscale AND JPEG Baseline ("sc_jpeg_dcmtk_cr.dcm"
        // is DCMTK's "+cr" color-range flag, not "Computed Radiography" - it's YBR color, like its
        // siblings). Only metadata tags are needed: try_extract_passthrough_jpeg_frame must
        // return Ok(None) for a grayscale source based on SamplesPerPixel alone, before ever
        // touching PixelData - passthrough must never apply to grayscale, since it would make
        // server-side window/level impossible afterward.
        use dcmnorm_object::{FileMetaTableBuilder, InMemDicomObject};

        let elements = vec![
            DataElement::new(
                tags::SOP_CLASS_UID,
                VR::UI,
                PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.7"),
            ),
            DataElement::new(
                tags::SOP_INSTANCE_UID,
                VR::UI,
                PrimitiveValue::from("1.2.3.4.5.6"),
            ),
            DataElement::new(tags::ROWS, VR::US, PrimitiveValue::from(2u16)),
            DataElement::new(tags::COLUMNS, VR::US, PrimitiveValue::from(2u16)),
            DataElement::new(tags::SAMPLES_PER_PIXEL, VR::US, PrimitiveValue::from(1u16)),
            DataElement::new(tags::BITS_ALLOCATED, VR::US, PrimitiveValue::from(8u16)),
            DataElement::new(tags::BITS_STORED, VR::US, PrimitiveValue::from(8u16)),
            DataElement::new(
                tags::PIXEL_REPRESENTATION,
                VR::US,
                PrimitiveValue::from(0u16),
            ),
            DataElement::new(
                tags::PHOTOMETRIC_INTERPRETATION,
                VR::CS,
                PrimitiveValue::from("MONOCHROME2"),
            ),
        ];
        let object = InMemDicomObject::from_element_iter(elements)
            .with_meta(
                FileMetaTableBuilder::new()
                    .media_storage_sop_class_uid("1.2.840.10008.5.1.4.1.1.7")
                    .media_storage_sop_instance_uid("1.2.3.4.5.6")
                    .transfer_syntax(dcmnorm_dictionary::uids::JPEG_BASELINE8_BIT),
            )
            .unwrap();

        let result = try_extract_passthrough_jpeg_frame(&object, 0).expect("should not error");
        assert!(
            result.is_none(),
            "grayscale source must never be passthrough-eligible"
        );
    }

    #[test]
    fn passthrough_jpeg_frame_declines_when_overlay_present() {
        let mut object =
            read_dicom_file(fixture("sc_jpeg_baseline.dcm")).expect("fixture should be readable");
        object.put(DataElement::new(
            Tag(0x6000, 0x0010),
            VR::US,
            PrimitiveValue::from(8u16),
        ));
        object.put(DataElement::new(
            Tag(0x6000, 0x0011),
            VR::US,
            PrimitiveValue::from(8u16),
        ));

        let result = try_extract_passthrough_jpeg_frame(&object, 0).expect("should not error");
        assert!(
            result.is_none(),
            "an overlay-bearing instance must fall through to the decode path"
        );
    }

    #[test]
    fn passthrough_jpeg_frame_declines_non_jpeg_baseline_source() {
        let object =
            read_dicom_file(fixture("rgb_interleaved.dcm")).expect("fixture should be readable");
        let result = try_extract_passthrough_jpeg_frame(&object, 0).expect("should not error");
        assert!(
            result.is_none(),
            "an uncompressed source is never passthrough-eligible"
        );
    }

    #[cfg(not(feature = "render"))]
    #[test]
    fn without_render_feature_raw_works_and_encoded_or_resized_return_feature_disabled() {
        use super::{render_dicom_frame_pixels, RenderError};

        let object = read_dicom_file(fixture("mr_small.dcm")).expect("fixture should be readable");
        let options = RenderPipelineOptions::default();

        let raw = render_dicom_frame(&object, RenderOutputFormat::Raw, &options)
            .expect("raw rendering should work without the `render` feature");
        assert!(!raw.bytes.is_empty());

        let pixels = render_dicom_frame_pixels(&object, &options)
            .expect("unresized rendered pixels should work without the `render` feature");
        assert!(!pixels.bytes.is_empty());

        let png_err = render_dicom_frame(&object, RenderOutputFormat::Png, &options)
            .expect_err("PNG encoding should refuse when `render` is disabled");
        assert!(matches!(png_err, RenderError::FeatureDisabled(_)));

        let jpeg_err = render_dicom_frame(&object, RenderOutputFormat::Jpeg, &options)
            .expect_err("JPEG encoding should refuse when `render` is disabled");
        assert!(matches!(jpeg_err, RenderError::FeatureDisabled(_)));

        let resize_options = RenderPipelineOptions {
            output_width: Some(16),
            output_height: Some(16),
            ..Default::default()
        };
        let resize_err = render_dicom_frame_pixels(&object, &resize_options)
            .expect_err("resizing should refuse when `render` is disabled");
        assert!(matches!(resize_err, RenderError::FeatureDisabled(_)));

        let mut rgb = read_dicom_file(fixture("rgb_interleaved.dcm"))
            .expect("RGB fixture should be readable");
        rgb.put(DataElement::new(
            tags::ICC_PROFILE,
            VR::OB,
            PrimitiveValue::from(vec![0xAAu8; 64]),
        ));
        let icc_err = render_dicom_frame_pixels(&rgb, &options)
            .expect_err("applying an embedded ICC profile should refuse when `render` is disabled");
        assert!(matches!(icc_err, RenderError::FeatureDisabled(_)));

        let no_icc_options = RenderPipelineOptions {
            apply_icc_profile: false,
            ..Default::default()
        };
        let no_icc = render_dicom_frame_pixels(&rgb, &no_icc_options)
            .expect("explicitly disabling apply_icc_profile should succeed without `render`");
        assert!(!no_icc.bytes.is_empty());
    }
}

pub(crate) fn maybe_resize_frame(
    frame: RenderedFramePixels,
    options: &RenderPipelineOptions,
) -> Result<RenderedFramePixels, RenderError> {
    let Some((new_width, new_height)) =
        compute_output_dimensions(frame.width, frame.height, options)
    else {
        return Ok(frame);
    };

    if new_width == u32::from(frame.width) && new_height == u32::from(frame.height) {
        return Ok(frame);
    }

    #[cfg(feature = "render")]
    {
        use image::imageops;
        let _scope = perf::scope("render.resize_frame");
        let filter = resize_filter(
            u32::from(frame.width),
            u32::from(frame.height),
            new_width,
            new_height,
        );
        let resized_bytes = if frame.samples_per_pixel == 1 {
            let img =
                GrayImage::from_raw(u32::from(frame.width), u32::from(frame.height), frame.bytes)
                    .expect("grayscale frame buffer size mismatch");
            imageops::resize(&img, new_width, new_height, filter).into_raw()
        } else {
            let img =
                RgbImage::from_raw(u32::from(frame.width), u32::from(frame.height), frame.bytes)
                    .expect("RGB frame buffer size mismatch");
            imageops::resize(&img, new_width, new_height, filter).into_raw()
        };

        Ok(RenderedFramePixels {
            width: new_width as u16,
            height: new_height as u16,
            samples_per_pixel: frame.samples_per_pixel,
            bytes: resized_bytes,
        })
    }

    #[cfg(not(feature = "render"))]
    {
        let _ = (new_width, new_height);
        Err(RenderError::FeatureDisabled(
            "image resizing requires the `render` feature",
        ))
    }
}

pub(crate) fn maybe_pad_frame(
    frame: RenderedFramePixels,
    options: &RenderPipelineOptions,
) -> RenderedFramePixels {
    let Some(max_dim) = options.scale_max_size else {
        return frame;
    };

    if !options.pad {
        return frame;
    }

    let current_w = u32::from(frame.width);
    let current_h = u32::from(frame.height);

    // If we're somehow larger than the square max_dim target, clamping/skipping logic
    // but normally the max_dim IS current_w.max(current_h).
    let target_size = max_dim.max(current_w).max(current_h);

    if target_size == current_w && target_size == current_h {
        return frame; // already square and correctly sized
    }

    let x_offset = ((target_size - current_w) / 2) as usize;
    let y_offset = ((target_size - current_h) / 2) as usize;
    let cw = current_w as usize;
    let ch = current_h as usize;
    let ts = target_size as usize;

    let padded_bytes = if frame.samples_per_pixel == 1 {
        let luma = rgb_to_luma(options.pad_color);
        let mut out = vec![luma; ts * ts];
        for row in 0..ch {
            let src_start = row * cw;
            let dst_start = (y_offset + row) * ts + x_offset;
            out[dst_start..dst_start + cw].copy_from_slice(&frame.bytes[src_start..src_start + cw]);
        }
        out
    } else if frame.samples_per_pixel == 3 {
        let [r, g, b] = options.pad_color;
        let mut out = Vec::with_capacity(ts * ts * 3);
        for _ in 0..(ts * ts) {
            out.extend_from_slice(&[r, g, b]);
        }
        let row_bytes = cw * 3;
        let dst_stride = ts * 3;
        for row in 0..ch {
            let src_start = row * row_bytes;
            let dst_start = (y_offset + row) * dst_stride + x_offset * 3;
            out[dst_start..dst_start + row_bytes]
                .copy_from_slice(&frame.bytes[src_start..src_start + row_bytes]);
        }
        out
    } else {
        // Handle other formats (e.g. unknown channels) by bypassing padding
        // or panicking explicitly to protect memory consistency.
        return frame;
    };

    RenderedFramePixels {
        width: target_size as u16,
        height: target_size as u16,
        samples_per_pixel: frame.samples_per_pixel,
        bytes: padded_bytes,
    }
}

fn compute_output_dimensions(
    original_width: u16,
    original_height: u16,
    options: &RenderPipelineOptions,
) -> Option<(u32, u32)> {
    let ow = u32::from(original_width);
    let oh = u32::from(original_height);
    match (
        options.output_width,
        options.output_height,
        options.scale_max_size,
    ) {
        (Some(w), Some(h), None) => Some((w, h)),
        (Some(w), None, None) => Some((w, scale_by_ratio(oh, ow, w))),
        (None, Some(h), None) => Some((scale_by_ratio(ow, oh, h), h)),
        (None, None, Some(max_dim)) => Some(scale_to_max_dimension(ow, oh, max_dim)),
        (None, None, None) => None,
        _ => None,
    }
}

pub(crate) fn scale_to_max_dimension(width: u32, height: u32, max_dimension: u32) -> (u32, u32) {
    if width == 0 || height == 0 {
        return (width.max(1), height.max(1));
    }

    let current_max = width.max(height);
    if current_max == 0 {
        return (width, height);
    }

    let scaled_width = scale_by_ratio(width, current_max, max_dimension);
    let scaled_height = scale_by_ratio(height, current_max, max_dimension);
    (scaled_width.max(1), scaled_height.max(1))
}

pub(crate) fn scale_by_ratio(to_scale: u32, reference: u32, new_reference: u32) -> u32 {
    if reference == 0 {
        return to_scale;
    }
    let scaled = f64::from(new_reference) / f64::from(reference) * f64::from(to_scale);
    (scaled.round() as u32).max(1)
}

#[cfg(feature = "render")]
fn resize_filter(
    source_width: u32,
    source_height: u32,
    target_width: u32,
    target_height: u32,
) -> image::imageops::FilterType {
    use image::imageops::FilterType;

    // Large downscales are substantially faster with Triangle and still look good for
    // diagnostic render output. Use CatmullRom elsewhere for balanced quality/speed.
    let downscale_x = target_width.saturating_mul(2) < source_width;
    let downscale_y = target_height.saturating_mul(2) < source_height;
    if downscale_x || downscale_y {
        FilterType::Triangle
    } else {
        FilterType::CatmullRom
    }
}

// pub(crate): also used by dicom_io::volume to encode a reformatted plane's grayscale pixels.
pub(crate) fn encode_rendered_frame(
    frame: &RenderedFramePixels,
    output_format: RenderOutputFormat,
    jpeg_quality: u8,
) -> Result<RenderFrameOutput, RenderError> {
    let _scope = perf::scope("render.encode_rendered_frame");
    let bytes = match output_format {
        RenderOutputFormat::Raw => frame.bytes.clone(),
        RenderOutputFormat::Png => encode_png(frame)?,
        RenderOutputFormat::Jpeg => encode_jpeg(frame, jpeg_quality)?,
    };

    Ok(RenderFrameOutput {
        width: frame.width,
        height: frame.height,
        samples_per_pixel: frame.samples_per_pixel,
        bits_allocated: 8,
        format: output_format,
        bytes,
        // Callers attach the real overlay discovery/selection results and the warning after calling this.
        overlays: Vec::new(),
        selected_overlay_index: None,
        warning: None,
    })
}

#[derive(Clone, Debug)]
pub(super) struct PaletteChannel {
    pub(super) entries: usize,
    pub(super) first_mapped: i32,
    pub(super) values: Vec<u8>,
}

pub(super) fn read_palette_channel(
    object: &DefaultDicomObject,
    descriptor_tag: dcmnorm_core::Tag,
    data_tag: dcmnorm_core::Tag,
) -> Result<PaletteChannel, RenderError> {
    let descriptor_element = object
        .element(descriptor_tag)
        .map_err(|_| RenderError::MissingImageAttribute("Palette LUT descriptor"))?;
    let descriptor_values = descriptor_element
        .value()
        .to_multi_int::<i32>()
        .map_err(|_| RenderError::MissingImageAttribute("Palette LUT descriptor"))?;

    if descriptor_values.len() < 3 {
        return Err(RenderError::MissingImageAttribute("Palette LUT descriptor"));
    }

    let entries = if descriptor_values[0] == 0 {
        65_536usize
    } else {
        descriptor_values[0].max(0) as usize
    };
    let first_mapped = descriptor_values[1];
    let bits_per_entry = descriptor_values[2].max(1) as u16;

    let bytes = object
        .element(data_tag)
        .map_err(|_| RenderError::MissingImageAttribute("Palette LUT data"))?
        .to_bytes()
        .map_err(|_| RenderError::MissingImageAttribute("Palette LUT data"))?;

    let expected = if bits_per_entry <= 8 {
        entries
    } else {
        entries * 2
    };

    if bytes.len() < expected {
        return Err(RenderError::InvalidPixelDataLength {
            expected,
            actual: bytes.len(),
        });
    }

    let values = if bits_per_entry <= 8 {
        bytes[..entries].to_vec()
    } else {
        let max_sample = ((1u32 << u32::from(bits_per_entry.min(16))) - 1).max(1) as f64;
        bytes[..entries * 2]
            .chunks_exact(2)
            .map(|chunk| {
                let sample = u16::from_le_bytes([chunk[0], chunk[1]]);
                ((f64::from(sample) / max_sample) * 255.0).clamp(0.0, 255.0) as u8
            })
            .collect()
    };

    Ok(PaletteChannel {
        entries,
        first_mapped,
        values,
    })
}

fn palette_index_for_value(value: f64, first_mapped: i32, entries: usize) -> usize {
    if entries == 0 {
        return 0;
    }

    let index = value.round() as i32 - first_mapped;
    index.clamp(0, (entries.saturating_sub(1)) as i32) as usize
}

fn first_numeric_value(text: Option<&str>) -> Option<f64> {
    let source = text?;
    source
        .split('\\')
        .next()
        .and_then(|value| value.trim().parse::<f64>().ok())
}

/// Attempts to serve `frame_index` of `object` directly from its own encapsulated JPEG bytes,
/// with NO decode/recompress step - only when ALL of:
///  - transfer syntax is JPEG Baseline (Process 1) (`uids::JPEG_BASELINE8_BIT`)
///  - the frame is COLOR (SamplesPerPixel > 1, or PALETTE COLOR - checked for completeness even
///    though PALETTE COLOR is never JPEG Baseline in practice)
///  - the instance has no DICOM overlay plane (group 60xx) - compositing needs decoded pixels
///  - PixelData has exactly one fragment per frame (the common case; a frame split across
///    multiple fragments falls through rather than guessing how to reassemble it)
///
/// Returns `Ok(None)` (not an error) whenever any of the above doesn't hold - the caller falls
/// through to the ordinary decode+encode path. Grayscale is INTENTIONALLY never eligible here:
/// passthrough ships undecoded bytes, which makes server-side window/level impossible afterward -
/// grayscale must stay on the decode+re-encode path to keep interactive W/L (see the color-image
/// plan's Piece 2 doc for the full reasoning).
pub fn try_extract_passthrough_jpeg_frame(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Result<Option<RenderFrameOutput>, RenderError> {
    let source_uid = normalize_transfer_syntax_uid(object.meta().transfer_syntax());
    if source_uid != uids::JPEG_BASELINE8_BIT {
        return Ok(None);
    }

    let metadata = read_render_metadata(object)?;
    let is_color = metadata.samples_per_pixel > 1
        || metadata
            .photometric_interpretation
            .eq_ignore_ascii_case("PALETTE COLOR");
    if !is_color {
        return Ok(None);
    }

    if !discover_overlays(object).is_empty() {
        return Ok(None);
    }

    let Ok(element) = object.element(tags::PIXEL_DATA) else {
        return Ok(None);
    };
    // `None` here means native (non-encapsulated) PixelData - shouldn't happen for a JPEG
    // Baseline source, but nothing to pass through if it did.
    let Some(fragments) = element.fragments() else {
        return Ok(None);
    };
    if fragments.len() != metadata.number_of_frames {
        // Not exactly one fragment per frame - falls through rather than guessing how to
        // reassemble a frame split across multiple fragments.
        return Ok(None);
    }
    let Some(bytes) = fragments.get(frame_index) else {
        return Ok(None);
    };

    Ok(Some(RenderFrameOutput {
        width: metadata.cols,
        height: metadata.rows,
        samples_per_pixel: metadata.samples_per_pixel,
        bits_allocated: metadata.bits_allocated,
        format: RenderOutputFormat::Jpeg,
        bytes: bytes.clone(),
        overlays: Vec::new(),
        selected_overlay_index: None,
        warning: None,
    }))
}

pub(crate) fn ensure_native_render_object<'a>(
    object: &'a DefaultDicomObject,
) -> Result<Cow<'a, DefaultDicomObject>, RenderError> {
    let has_native_pixel_data = object
        .get(tags::PIXEL_DATA)
        .map(|element| matches!(element.value(), Value::Primitive(_)))
        .unwrap_or(false);

    // Once parsed, native pixel data is already decoded into host-order values whatever the
    // source transfer syntax was (Implicit VR LE, Explicit VR BE, deflated, ...), and
    // `transcode_in_memory` to Explicit VR LE would only deep-clone it and relabel the meta
    // - nothing downstream reads the label. Borrow instead of copying all of PixelData (and, for
    // a `read_dicom_file_for_frame` object, faulting in every lazily-zeroed frame).
    if has_native_pixel_data {
        return Ok(Cow::Borrowed(object));
    }

    let _scope = perf::scope("render.transcode_to_explicit_vr_le");
    let transcoded = transcode_in_memory(object.clone(), uids::EXPLICIT_VR_LITTLE_ENDIAN)?;
    Ok(Cow::Owned(transcoded))
}

/// A copy of a JPEG 2000 object in which only the whole tile-parts are left of the frames that are cut off, so that all
/// frames can be decoded. `None` if no frame is, or the frames' fragments can't be located. What is written from it must
/// say so: see `MissingImageData`.
pub(super) fn without_cut_off_frames(object: &DefaultDicomObject) -> Option<DefaultDicomObject> {
    if !is_jpeg2000_transfer_syntax(object.meta().transfer_syntax()) {
        return None;
    }
    let number_of_frames = read_render_metadata(object).ok()?.number_of_frames;
    // Every frame has a fragment. A file that claims more frames than that is for the transcode to refuse.
    if number_of_frames > object.get(tags::PIXEL_DATA)?.fragments()?.len() {
        return None;
    }
    let left: Vec<Option<Vec<u8>>> = (0..number_of_frames)
        .map(|frame_index| jpeg2000_whole_part_of_cut_off_frame(object, frame_index))
        .collect();
    if left.iter().all(Option::is_none) {
        return None;
    }
    let fragments = left
        .into_iter()
        .enumerate()
        .map(|(frame_index, left)| {
            left.or_else(|| Some(jpeg2000_frame_bytes(object, frame_index)?.into_owned()))
        })
        .collect::<Option<Vec<_>>>()?;
    let mut copy = clone_without_pixel_data(object);
    copy.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(Vec::new(), fragments),
    ));
    Some(copy)
}

/// Decodes just frame `frame_index` of an encapsulated (compressed) object, returning a
/// single-frame Explicit VR Little Endian object holding only that frame's native pixels, or
/// `Ok(None)` when the transfer syntax has no per-frame decoder here (the caller then
/// transcodes the whole object instead).
///
/// The returned object carries every element of `object` except PixelData (and its offset
/// tables), so per-frame functional groups stay indexed by the ORIGINAL `frame_index`. It is
/// built without cloning `object`'s PixelData: on a large compressed multi-frame file (DBT,
/// cine) copying every fragment for each frame requested cost more than decoding the frame.
fn try_decode_single_frame_object(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Result<Option<DefaultDicomObject>, RenderError> {
    let source_uid = normalize_transfer_syntax_uid(object.meta().transfer_syntax());
    if source_uid == uids::EXPLICIT_VR_LITTLE_ENDIAN {
        return Ok(None);
    }

    if is_jpeg_ls_transfer_syntax(source_uid) {
        return try_decode_single_jpeg_ls_frame_object(object, frame_index, source_uid);
    }

    if is_mpeg_transfer_syntax(source_uid) {
        return try_decode_single_video_frame_object(object, frame_index, source_uid);
    }

    let source_ts = TransferSyntaxRegistry.get(source_uid).ok_or_else(|| {
        RenderError::Transcode(super::types::TranscodeError::UnknownTransferSyntax(
            source_uid.to_owned(),
        ))
    })?;

    let cut_off = jpeg2000_whole_part_of_cut_off_frame(object, frame_index);

    if is_jpeg2000_transfer_syntax(source_uid)
        && !is_htj2k_transfer_syntax(source_uid)
        && kakadu_ffi_enabled()
        && cut_off.is_none()
        && !jpeg2000_frame_packs_rgb(object, frame_index)
    {
        // Route classic JPEG2000 through full transcode to leverage the Kakadu decode path
        // (HTJ2K never uses Kakadu - it decodes right here through the registry's OpenHTJ2K adapter).
        jpeg2000_debug_log(
            "render single-frame path defers JPEG2000 to transcode path for Kakadu decode",
        );
        return Ok(None);
    }

    let Codec::EncapsulatedPixelData(Some(reader), _) = source_ts.codec() else {
        return Ok(None);
    };

    // Some non-conformant JPEG 2000 encoders declare a SamplesPerPixel that
    // disagrees with the codestream's real component count (e.g. an
    // ultrasound machine-UI screen capture saved as SamplesPerPixel=3/RGB
    // when the codestream is genuinely single-component grayscale). Decoding
    // against the declared count then leaves unfilled channels zeroed,
    // rendering as solid red - correct the attributes to match the
    // codestream before decoding. The corrected copy carries only this
    // frame's fragments (decoded as its frame 0), not all of PixelData.
    let corrected_object;
    let (decode_object, decode_frame_index): (&DefaultDicomObject, usize) =
        if is_jpeg2000_transfer_syntax(source_uid) {
            let components = jpeg2000_component_mismatch(object, frame_index);
            // and a BitsStored below the codestream precision (pohcee/dcmnorm#29)
            let precision = jpeg2000_precision_mismatch(object, frame_index);
            if components.is_some() || precision.is_some() || cut_off.is_some() {
                let mut corrected = single_frame_encapsulated_object(object, frame_index)
                    .map(|corrected| (corrected, 0))
                    .unwrap_or_else(|| (object.clone(), frame_index));
                if let Some(left) = cut_off {
                    let pixel_data = PixelFragmentSequence::new(Vec::new(), vec![left]);
                    corrected
                        .0
                        .put(DataElement::new(tags::PIXEL_DATA, VR::OB, pixel_data));
                }
                if let Some(actual_components) = components {
                    apply_jpeg2000_component_correction(&mut corrected.0, actual_components);
                }
                if let Some(precision) = precision {
                    apply_jpeg2000_precision_correction(&mut corrected.0, precision).map_err(
                        |message| {
                            RenderError::Transcode(super::types::TranscodeError::DecodePixelData {
                                uid: source_uid.to_owned(),
                                name: "JPEG 2000".to_owned(),
                                message,
                            })
                        },
                    )?;
                }
                corrected_object = corrected.0;
                (&corrected_object, corrected.1)
            } else {
                (object, frame_index)
            }
        } else {
            (object, frame_index)
        };

    let mut decoded = Vec::new();
    let _scope = perf::scope("render.decode_single_frame_only");
    if is_jpeg2000_transfer_syntax(source_uid) {
        jpeg2000_debug_log(format!(
            "render single-frame codec decode start: uid={} frame={}",
            source_ts.uid(),
            frame_index
        ));
    }
    reader
        .decode_frame(decode_object, decode_frame_index as u32, &mut decoded)
        .map_err(|error| {
            if is_jpeg2000_transfer_syntax(source_uid) {
                jpeg2000_debug_log(format!(
                    "render single-frame codec decode failed: {}",
                    error
                ));
            }
            RenderError::Transcode(super::types::TranscodeError::DecodePixelData {
                uid: source_ts.uid().to_owned(),
                name: source_ts.name().to_owned(),
                message: error.to_string(),
            })
        })?;

    if is_jpeg2000_transfer_syntax(source_uid) {
        jpeg2000_debug_log(format!(
            "render single-frame codec decode succeeded ({} decoded bytes)",
            decoded.len()
        ));
    }

    let jpeg2000_uses_mct = is_jpeg2000_transfer_syntax(source_uid)
        .then(|| jpeg2000_frame_uses_mct(object, frame_index))
        .flatten();

    let depth = frame_depth(object, frame_index, &decoded);
    build_decoded_frame_object(decode_object, decoded, source_uid, jpeg2000_uses_mct)
        .map(|frame| Some(with_depth(frame, depth)))
}

/// `try_decode_single_frame_object` for JPEG-LS, which has no registry reader: decodes only
/// frame `frame_index`'s fragment(s) with the same JPEG-LS decoder the full transcode uses, so
/// the frame's bytes are identical to transcoding everything and picking that frame - without
/// decoding every frame for each frame requested.
fn try_decode_single_jpeg_ls_frame_object(
    object: &DefaultDicomObject,
    frame_index: usize,
    source_uid: &str,
) -> Result<Option<DefaultDicomObject>, RenderError> {
    if !cfg!(feature = "jpeg-ls-codec") {
        // The full transcode reports the missing codec.
        return Ok(None);
    }

    let _scope = perf::scope("render.decode_single_frame_only");
    let decoded = super::jpeg_ls::decode_jpeg_ls_frame(object, frame_index).map_err(|message| {
        let source_ts = TransferSyntaxRegistry.get(source_uid);
        RenderError::Transcode(super::types::TranscodeError::DecodePixelData {
            uid: source_ts
                .map(|ts| ts.uid())
                .unwrap_or(source_uid)
                .to_owned(),
            name: source_ts
                .map(|ts| ts.name())
                .unwrap_or("JPEG-LS")
                .to_owned(),
            message,
        })
    })?;
    let Some(decoded) = decoded else {
        return Ok(None);
    };

    let depth = frame_depth(object, frame_index, &decoded);
    build_decoded_frame_object(object, decoded, source_uid, None)
        .map(|frame| Some(with_depth(frame, depth)))
}

/// `frame` with the BitsStored that its samples need, if that isn't the one of its header.
fn with_depth(mut frame: DefaultDicomObject, depth: Option<u16>) -> DefaultDicomObject {
    if let Some(bits) = depth {
        set_bits_stored(&mut frame, bits);
    }
    frame
}

/// `try_decode_single_frame_object` for video. The frame numbers are the stream's, whatever
/// NumberOfFrames says.
fn try_decode_single_video_frame_object(
    object: &DefaultDicomObject,
    frame_index: usize,
    source_uid: &str,
) -> Result<Option<DefaultDicomObject>, RenderError> {
    use super::mpeg;

    let encapsulated = object
        .get(tags::PIXEL_DATA)
        .is_some_and(|element| matches!(element.value(), Value::PixelSequence(_)));
    if !encapsulated {
        return Ok(None);
    }

    let _scope = perf::scope("render.decode_single_frame_only");
    let (frame, number_of_frames) =
        mpeg::decode_video_frame(object, frame_index).map_err(|message| {
            let name = TransferSyntaxRegistry
                .get(source_uid)
                .map_or("video", |ts| ts.name());
            RenderError::Transcode(super::types::TranscodeError::DecodePixelData {
                uid: source_uid.to_owned(),
                name: name.to_owned(),
                message,
            })
        })?;
    let decoded = frame.ok_or(RenderError::InvalidFrameIndex {
        requested: frame_index,
        number_of_frames,
    })?;

    let mut attributes = clone_without_pixel_data(object);
    mpeg::set_eight_bits(&mut attributes);
    build_decoded_frame_object(&attributes, decoded, source_uid, None).map(Some)
}

/// Every element of `object` except PixelData and its offset tables, cloned - the metadata a
/// decoded frame object needs, without copying the (possibly huge) encapsulated pixel data.
fn clone_without_pixel_data(object: &DefaultDicomObject) -> DefaultDicomObject {
    use dcmnorm_core::header::Header as _;
    let mut working = DefaultDicomObject::new_empty_with_meta(object.meta().clone());
    for element in object.iter() {
        if !matches!(
            element.tag(),
            tags::PIXEL_DATA | tags::EXTENDED_OFFSET_TABLE | tags::EXTENDED_OFFSET_TABLE_LENGTHS
        ) {
            working.put(element.clone());
        }
    }
    working
}

/// [`frame_defect`] of a frame that was just decoded, with the metadata of the decoded object, which spares decoding the
/// frame for it once more: nearly all files with a deep codestream have no sample that needs it.
pub(crate) fn decoded_frame_defect(
    object: &DefaultDicomObject,
    frame_index: usize,
    decoded: &RenderMetadata,
) -> Option<dcmnorm_jpeg2000::codestream::Defect> {
    let kept =
        Declared::of(object).is_none_or(|declared| decoded.bits_stored <= declared.bits_stored);
    if kept && is_jpeg_or_jpegls_transfer_syntax(object.meta().transfer_syntax()) {
        return None;
    }
    frame_defect(object, frame_index)
}

fn decoded_frame_warning(
    object: &DefaultDicomObject,
    frame_index: usize,
    decoded: &RenderMetadata,
) -> Option<&'static str> {
    decoded_frame_defect(object, frame_index, decoded)
        .map(dcmnorm_jpeg2000::codestream::Defect::as_str)
}

/// `"bit_depth_uncertain"`, if the samples of a JPEG or JPEG-LS frame are deeper than BitsStored. Decodes the frame, but
/// only if its codestream is deeper.
fn deep_frame_defect(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Option<dcmnorm_jpeg2000::codestream::Defect> {
    let declared = Declared::of(object)?;
    if frame_precision(object, frame_index)? <= declared.bits_stored {
        return None;
    }
    let decoded = try_decode_single_frame_object(object, frame_index).ok()??;
    let bits = decoded.get(tags::BITS_STORED)?.uint16().ok()?;
    (bits > declared.bits_stored).then_some(dcmnorm_jpeg2000::codestream::Defect::BitDepthUncertain)
}

/// What is wrong with frame `frame_index` of a JPEG 2000, JPEG or JPEG-LS object. `None` for any other transfer syntax,
/// and for a frame that the object doesn't have.
pub(crate) fn frame_defect(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Option<dcmnorm_jpeg2000::codestream::Defect> {
    if is_jpeg_or_jpegls_transfer_syntax(object.meta().transfer_syntax()) {
        return deep_frame_defect(object, frame_index);
    }
    if !is_jpeg2000_transfer_syntax(object.meta().transfer_syntax()) {
        return None;
    }
    object.get(tags::PIXEL_DATA)?.fragments()?;
    match jpeg2000_frame_bytes(object, frame_index) {
        Some(bytes) => {
            let defect = dcmnorm_jpeg2000::codestream::defect(&bytes);
            defect.max(uncertain_samples(object, &bytes))
        }
        // Its fragments can't be told from those of the other frames.
        None => (frame_index < super::io::number_of_frames(object))
            .then_some(dcmnorm_jpeg2000::codestream::Defect::CompletenessUnknown),
    }
}

/// `"bit_depth_uncertain"` or `"color_order_uncertain"`, if that is so of the frame with the stored bytes `bytes`. Decodes
/// the frame, but only if its codestream is deeper than BitsStored.
fn uncertain_samples(
    object: &DefaultDicomObject,
    bytes: &[u8],
) -> Option<dcmnorm_jpeg2000::codestream::Defect> {
    let facts = pixel_facts(object, object.meta().transfer_syntax().to_owned(), true);
    let codestream = dcmnorm_jpeg2000::codestream::locate(bytes)?.codestream;
    let siz = dcmnorm_jpeg2000::codestream::read_siz(codestream)?;
    // As the decoder takes it if the header doesn't say.
    let bits_stored = match facts.bits_stored {
        0 => facts.bits_allocated,
        bits => bits,
    };
    if u16::from(siz.max_precision()) <= bits_stored {
        return None;
    }
    // The buffer has the size that the header gives. Nothing that large is made for a small codestream.
    if (siz.width, siz.height) != (u32::from(facts.columns), u32::from(facts.rows)) {
        return None;
    }
    let mut decoder =
        FrameDecoder::with_max_frame_bytes(&facts, FrameDecoder::MAX_NATIVE_FRAME_BYTES).ok()?;
    let length = u32::try_from(bytes.len()).ok()?;
    let item = [&[0xFE, 0xFF, 0x00, 0xE0][..], &length.to_le_bytes(), bytes].concat();
    let mut samples = vec![0; decoder.frame_bytes()];
    decoder.decode_into(&item, &mut samples).ok()?;
    decoder.defect()
}

/// The whole tile-parts of frame `frame_index`, if it is a JPEG 2000 codestream that is cut off.
fn jpeg2000_whole_part_of_cut_off_frame(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Option<Vec<u8>> {
    let bytes = jpeg2000_frame_bytes(object, frame_index)?;
    dcmnorm_jpeg2000::codestream::whole_part_of_cut_off(&bytes)
}

/// The stored bytes of frame `frame_index` of a JPEG 2000 object. `None` for any other transfer syntax, and when the
/// frame's fragments can't be located.
pub(super) fn jpeg2000_frame_bytes(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Option<Cow<'_, [u8]>> {
    if !is_jpeg2000_transfer_syntax(object.meta().transfer_syntax()) {
        return None;
    }
    let range = encapsulated_frame_fragment_range(object, frame_index)?;
    match object.get(tags::PIXEL_DATA)?.fragments()?.get(range)? {
        [one] => Some(Cow::Borrowed(one)),
        many => Some(Cow::Owned(many.concat())),
    }
}

/// What is wrong with the stored bytes of frame `frame_index` (from 0): the same as
/// [`FrameDecoder::warning`](crate::dicom_io::FrameDecoder::warning) after that frame, but also given for a frame that a
/// decoder refuses. `None` for a JPEG 2000 frame means that it was checked and has everything. Of JPEG and JPEG-LS frames
/// only the depth is checked, and those of other transfer syntaxes aren't: always `None`. Reads the frame's marker
/// segments and packet headers, and decodes samples only of a frame whose codestream is deeper than BitsStored.
pub fn frame_warning(object: &DefaultDicomObject, frame_index: usize) -> Option<&'static str> {
    frame_defect(object, frame_index).map(dcmnorm_jpeg2000::codestream::Defect::as_str)
}

/// A frame that is decoded although something is wrong with its stored bytes; see [`frame_warnings`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FrameWarning {
    /// From 0.
    pub frame_index: usize,
    /// `"image_data_missing"` (its samples are not those of the image that was encoded), `"end_marker_missing"` (they
    /// are), `"bit_depth_uncertain"` (they are deeper than BitsStored), `"color_order_uncertain"` (red and blue may be
    /// swapped) or `"completeness_unknown"` (it can't be told; most of these can't be decoded either), as
    /// [`FrameDecoder::warning`](crate::dicom_io::FrameDecoder::warning).
    pub warning: &'static str,
}

/// The [`frame_warning`] of every frame that has one, in the order of the frames. Decodes samples only where that does.
///
/// This tells what a transcode, a redaction or a movie took from `object`: call it on the source. In the new object the
/// frames look whole, so what is wrong with them can't be found there any more. Where image data was missing, a transcode
/// says so in the new object: see [`transcode_dcmnorm_object`](crate::dicom_io::transcode_dcmnorm_object).
///
/// A JPEG 2000 frame that isn't listed was checked and has everything. Of JPEG and JPEG-LS frames only the depth is
/// checked, and those of other transfer syntaxes are not.
/// Nor are frames listed that NumberOfFrames claims beyond the number of fragments: they have no data and can't be decoded.
pub fn frame_warnings(object: &DefaultDicomObject) -> Vec<FrameWarning> {
    // Every frame has a fragment, whatever NumberOfFrames says.
    let fragments = object
        .get(tags::PIXEL_DATA)
        .and_then(|element| element.fragments())
        .map_or(0, |fragments| fragments.len());
    (0..fragments)
        .filter_map(|frame_index| {
            let warning = frame_warning(object, frame_index)?;
            Some(FrameWarning {
                frame_index,
                warning,
            })
        })
        .collect()
}

/// A one-frame encapsulated copy of `object` holding only frame `frame_index`'s fragments (and
/// NumberOfFrames 1), for decoders that need an object to decode from. `None` when the frame's
/// fragments can't be located (`encapsulated_frame_fragment_range`).
fn single_frame_encapsulated_object(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Option<DefaultDicomObject> {
    let range = encapsulated_frame_fragment_range(object, frame_index)?;
    let element = object.get(tags::PIXEL_DATA)?;
    let fragments = element.fragments()?;
    let mut single = clone_without_pixel_data(object);
    single.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from("1"),
    ));
    single.put(DataElement::new(
        tags::PIXEL_DATA,
        element.vr(),
        PixelFragmentSequence::new(Vec::new(), fragments[range].to_vec()),
    ));
    Some(single)
}

/// The single-frame native object for one decoded frame of `source`: `source`'s elements
/// without its encapsulated PixelData, the decoded bytes as native PixelData, the attributes a
/// decode changes (photometric, planar configuration) normalized, NumberOfFrames dropped, and
/// the transfer syntax relabelled Explicit VR Little Endian.
fn build_decoded_frame_object(
    source: &DefaultDicomObject,
    decoded: Vec<u8>,
    source_uid: &str,
    jpeg2000_uses_mct: Option<bool>,
) -> Result<DefaultDicomObject, RenderError> {
    let mut working = clone_without_pixel_data(source);
    replace_with_native_frame_pixel_data(&mut working, decoded)?;
    normalize_decoded_render_attributes(&mut working, source_uid, jpeg2000_uses_mct);
    working.remove_element(tags::NUMBER_OF_FRAMES);
    working.meta_mut().set_transfer_syntax(
        TransferSyntaxRegistry
            .get(uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .expect("explicit VR little endian transfer syntax must exist"),
    );
    Ok(working)
}

fn replace_with_native_frame_pixel_data(
    object: &mut DefaultDicomObject,
    decoded: Vec<u8>,
) -> Result<(), RenderError> {
    let bits_allocated = object
        .get(tags::BITS_ALLOCATED)
        .and_then(|element| element.uint16().ok())
        .ok_or(RenderError::MissingImageAttribute("BitsAllocated"))?;

    let value = match bits_allocated {
        1..=8 => PrimitiveValue::from(decoded),
        9..=16 => {
            if !decoded.len().is_multiple_of(2) {
                return Err(RenderError::InvalidPixelDataLength {
                    expected: decoded.len() + 1,
                    actual: decoded.len(),
                });
            }
            let words: Vec<u16> = decoded
                .chunks_exact(2)
                .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
                .collect();
            PrimitiveValue::U16(words.into())
        }
        other => return Err(RenderError::UnsupportedBitsAllocated(other)),
    };

    let vr = if bits_allocated <= 8 { VR::OB } else { VR::OW };
    object.remove_element(Tag(0x7FE0, 0x0001));
    object.remove_element(Tag(0x7FE0, 0x0002));
    object.remove_element(Tag(0x7FE0, 0x0003));
    object.put(DataElement::new(tags::PIXEL_DATA, vr, value));
    Ok(())
}

fn normalize_decoded_render_attributes(
    object: &mut DefaultDicomObject,
    source_ts_uid: &str,
    jpeg2000_uses_mct: Option<bool>,
) {
    if holds_native_frames(source_ts_uid) {
        return;
    }
    let samples_per_pixel = object
        .get(tags::SAMPLES_PER_PIXEL)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(1);

    if samples_per_pixel > 1 {
        let current_photometric = object
            .get(tags::PHOTOMETRIC_INTERPRETATION)
            .and_then(|element| element.to_str().ok())
            .map(|value| value.trim().to_owned())
            .unwrap_or_default();
        // Only RLE Lossless, and JPEG 2000 codestreams that did not apply the
        // Multiple Component Transformation, hand back raw un-converted YBR
        // component samples. JPEG (baseline/extended) and MCT-using JPEG 2000
        // both perform the YCbCr/RCT/ICT->RGB color transform internally as
        // part of standard decompression, so keeping a YBR_* label after
        // decoding those would cause render_rgb_frame to apply a second,
        // incorrect color conversion on top of already-RGB bytes. See
        // jpeg2000_frame_uses_mct (io.rs) for why JPEG 2000 needs a per-file
        // check rather than a blanket assumption, and mirrors the equivalent
        // check in normalize_decoded_pixel_data_attributes (io.rs).
        let preserves_ybr_on_decode = normalize_transfer_syntax_uid(source_ts_uid)
            == uids::RLE_LOSSLESS
            || (is_jpeg2000_transfer_syntax(source_ts_uid) && jpeg2000_uses_mct == Some(false));
        let is_ybr = current_photometric.starts_with("YBR_");
        let target_photometric = if preserves_ybr_on_decode && is_ybr {
            // The decoder gives every sample of every pixel.
            current_photometric.replace("YBR_FULL_422", "YBR_FULL")
        } else {
            "RGB".to_owned()
        };

        object.put(DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            PrimitiveValue::from(target_photometric),
        ));
        object.put(DataElement::new(
            tags::PLANAR_CONFIGURATION,
            VR::US,
            PrimitiveValue::from(0u16),
        ));
    }
}

fn jpeg2000_debug_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        std::env::var(JPEG2000_DEBUG_ENV_FLAG)
            .map(|value| {
                let normalized = value.trim().to_ascii_lowercase();
                matches!(normalized.as_str(), "1" | "true" | "yes" | "on")
            })
            .unwrap_or(false)
    })
}

fn jpeg2000_debug_log(message: impl AsRef<str>) {
    if jpeg2000_debug_enabled() {
        eprintln!("[dcmnorm:jpeg2000] {}", message.as_ref());
    }
}

/// The per-frame decode of compressed multi-frame objects (`try_decode_single_frame_object`)
/// must give exactly what transcoding the whole object and picking the frame gives.
#[cfg(test)]
mod per_frame_decode_tests {
    use super::{
        build_decoded_frame_object, ensure_native_render_object, get_frame_bytes,
        normalize_decoded_render_attributes, read_render_metadata, render_dicom_frame,
        replace_with_native_frame_pixel_data, try_decode_single_frame_object, RenderOutputFormat,
        RenderPipelineOptions,
    };
    use crate::dicom_io::io::{normalize_transfer_syntax_uid, transcode_dcmnorm_object};
    use dcmnorm_core::value::PixelFragmentSequence;
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::{tags, uids};
    use dcmnorm_encoding::transfer_syntax::TransferSyntaxIndex;
    use dcmnorm_object::{DefaultDicomObject, FileMetaTableBuilder, InMemDicomObject};
    use dcmnorm_transcode::TransferSyntaxRegistry;

    const ROWS: u16 = 48;
    const COLS: u16 = 64;
    const FRAMES: usize = 5;

    #[derive(Clone, Copy, Debug)]
    struct Shape {
        bits_allocated: u16,
        bits_stored: u16,
        signed: bool,
        samples_per_pixel: u16,
    }

    const GRAY8: Shape = Shape {
        bits_allocated: 8,
        bits_stored: 8,
        signed: false,
        samples_per_pixel: 1,
    };
    const GRAY12: Shape = Shape {
        bits_allocated: 16,
        bits_stored: 12,
        signed: false,
        samples_per_pixel: 1,
    };
    const GRAY16_SIGNED: Shape = Shape {
        bits_allocated: 16,
        bits_stored: 16,
        signed: true,
        samples_per_pixel: 1,
    };
    const RGB8: Shape = Shape {
        bits_allocated: 8,
        bits_stored: 8,
        signed: false,
        samples_per_pixel: 3,
    };

    /// A native (Explicit VR LE) multi-frame object with distinct, frame-dependent content.
    fn native_multi_frame(shape: Shape) -> DefaultDicomObject {
        let samples = usize::from(ROWS) * usize::from(COLS) * usize::from(shape.samples_per_pixel);
        let max = (1u32 << shape.bits_stored) - 1;
        let value = |frame: usize, i: usize| -> u32 {
            let (y, x) = (
                (i / usize::from(shape.samples_per_pixel)) / usize::from(COLS),
                (i / usize::from(shape.samples_per_pixel)) % usize::from(COLS),
            );
            let smooth = (x * 37 + y * 11 + frame * 101) as u32;
            let noise = ((i as u32).wrapping_mul(2_654_435_761) >> 7) % 23;
            (smooth * 13 + noise) % (max + 1)
        };
        let pixel_data = if shape.bits_allocated == 8 {
            let bytes: Vec<u8> = (0..FRAMES)
                .flat_map(|f| (0..samples).map(move |i| value(f, i) as u8))
                .collect();
            DataElement::new(tags::PIXEL_DATA, VR::OB, PrimitiveValue::from(bytes))
        } else {
            let words: Vec<u16> = (0..FRAMES)
                .flat_map(|f| (0..samples).map(move |i| value(f, i) as u16))
                .collect();
            DataElement::new(tags::PIXEL_DATA, VR::OW, PrimitiveValue::U16(words.into()))
        };
        let photometric = if shape.samples_per_pixel == 3 {
            "RGB"
        } else {
            "MONOCHROME2"
        };
        let mut elements = vec![
            DataElement::new(
                tags::SOP_CLASS_UID,
                VR::UI,
                PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.7.2"),
            ),
            DataElement::new(
                tags::SOP_INSTANCE_UID,
                VR::UI,
                PrimitiveValue::from("1.2.3.4.5.6.7.8"),
            ),
            DataElement::new(
                tags::SAMPLES_PER_PIXEL,
                VR::US,
                PrimitiveValue::from(shape.samples_per_pixel),
            ),
            DataElement::new(
                tags::PHOTOMETRIC_INTERPRETATION,
                VR::CS,
                PrimitiveValue::from(photometric),
            ),
            DataElement::new(
                tags::NUMBER_OF_FRAMES,
                VR::IS,
                PrimitiveValue::from(FRAMES.to_string()),
            ),
            DataElement::new(tags::ROWS, VR::US, PrimitiveValue::from(ROWS)),
            DataElement::new(tags::COLUMNS, VR::US, PrimitiveValue::from(COLS)),
            DataElement::new(
                tags::BITS_ALLOCATED,
                VR::US,
                PrimitiveValue::from(shape.bits_allocated),
            ),
            DataElement::new(
                tags::BITS_STORED,
                VR::US,
                PrimitiveValue::from(shape.bits_stored),
            ),
            DataElement::new(
                tags::HIGH_BIT,
                VR::US,
                PrimitiveValue::from(shape.bits_stored - 1),
            ),
            DataElement::new(
                tags::PIXEL_REPRESENTATION,
                VR::US,
                PrimitiveValue::from(u16::from(shape.signed)),
            ),
            pixel_data,
        ];
        if shape.samples_per_pixel == 3 {
            elements.push(DataElement::new(
                tags::PLANAR_CONFIGURATION,
                VR::US,
                PrimitiveValue::from(0u16),
            ));
        }
        InMemDicomObject::from_element_iter(elements)
            .with_meta(FileMetaTableBuilder::new().transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN))
            .unwrap()
    }

    fn with_fragments(
        native: &DefaultDicomObject,
        uid: &str,
        offset_table: Vec<u32>,
        fragments: Vec<Vec<u8>>,
    ) -> DefaultDicomObject {
        let mut object = native.clone();
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(offset_table, fragments),
        ));
        object
            .meta_mut()
            .set_transfer_syntax(TransferSyntaxRegistry.get(uid).unwrap());
        object
    }

    fn jpeg_ls(native: &DefaultDicomObject) -> DefaultDicomObject {
        let fragments = super::super::jpeg_ls::encode_jpeg_ls_pixel_data(native, true).unwrap();
        with_fragments(native, "1.2.840.10008.1.2.4.80", Vec::new(), fragments)
    }

    /// PackBits literal runs (header n-1, then n bytes), padded to even length with a no-op.
    fn packbits(bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        for chunk in bytes.chunks(128) {
            out.push((chunk.len() - 1) as u8);
            out.extend_from_slice(chunk);
        }
        if out.len() % 2 == 1 {
            out.push(0x80);
        }
        out
    }

    /// RLE Lossless (PS3.5 Annex G), one fragment per frame, from another encoder than the one in dcmnorm.
    fn rle(native: &DefaultDicomObject, shape: Shape) -> DefaultDicomObject {
        let bytes = native
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .to_vec();
        let bytes_per_sample = usize::from(shape.bits_allocated / 8);
        let spp = usize::from(shape.samples_per_pixel);
        let pixels = usize::from(ROWS) * usize::from(COLS);
        let frame_len = pixels * spp * bytes_per_sample;
        let fragments = bytes
            .chunks_exact(frame_len)
            .map(|frame| {
                // Segments: per sample, most significant byte first.
                let mut segments = Vec::new();
                for sample in 0..spp {
                    for byte in (0..bytes_per_sample).rev() {
                        let plane: Vec<u8> = (0..pixels)
                            .map(|p| frame[(p * spp + sample) * bytes_per_sample + byte])
                            .collect();
                        segments.push(packbits(&plane));
                    }
                }
                let mut header = vec![0u8; 64];
                header[..4].copy_from_slice(&(segments.len() as u32).to_le_bytes());
                let mut offset = 64u32;
                for (i, segment) in segments.iter().enumerate() {
                    header[4 + i * 4..8 + i * 4].copy_from_slice(&offset.to_le_bytes());
                    offset += segment.len() as u32;
                }
                header
                    .into_iter()
                    .chain(segments.into_iter().flatten())
                    .collect()
            })
            .collect();
        with_fragments(native, uids::RLE_LOSSLESS, Vec::new(), fragments)
    }

    /// What `try_decode_single_frame_object` returned before it stopped cloning PixelData: the
    /// whole object cloned, then PixelData replaced by the frame.
    fn frame_object_built_from_a_full_clone(
        object: &DefaultDicomObject,
        decoded: Vec<u8>,
    ) -> DefaultDicomObject {
        let mut working = object.clone();
        replace_with_native_frame_pixel_data(&mut working, decoded).unwrap();
        let uid = normalize_transfer_syntax_uid(object.meta().transfer_syntax()).to_owned();
        normalize_decoded_render_attributes(&mut working, &uid, None);
        working.remove_element(tags::NUMBER_OF_FRAMES);
        working.meta_mut().set_transfer_syntax(
            TransferSyntaxRegistry
                .get(uids::EXPLICIT_VR_LITTLE_ENDIAN)
                .unwrap(),
        );
        working
    }

    /// Every frame of `encoded` through the per-frame path equals the full transcode's frame
    /// (raw bytes and the rendered PNG), and the frame object equals the full-clone one.
    fn assert_per_frame_decode_matches_full_decode(encoded: &DefaultDicomObject, label: &str) {
        let full = transcode_dcmnorm_object(encoded, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
        let full_metadata = read_render_metadata(&full).unwrap();
        for frame_index in 0..FRAMES {
            let frame_object = try_decode_single_frame_object(encoded, frame_index)
                .unwrap()
                .unwrap_or_else(|| panic!("{label}: expected the per-frame decode path"));
            assert!(frame_object.get(tags::NUMBER_OF_FRAMES).is_none());
            let metadata = read_render_metadata(&frame_object).unwrap();
            let actual = get_frame_bytes(&frame_object, &metadata, 0).unwrap();
            let expected = get_frame_bytes(&full, &full_metadata, frame_index).unwrap();
            assert_eq!(
                actual, expected,
                "{label} frame {frame_index}: decoded bytes differ from the full decode"
            );

            assert_eq!(
                frame_object,
                frame_object_built_from_a_full_clone(encoded, actual.clone()),
                "{label} frame {frame_index}: frame object differs from the full-clone one"
            );

            let options = RenderPipelineOptions {
                frame_index,
                ..Default::default()
            };
            for format in [RenderOutputFormat::Raw, RenderOutputFormat::Png] {
                let per_frame = render_dicom_frame(encoded, format, &options).unwrap();
                let native = ensure_native_render_object(&full).unwrap();
                let via_full = render_dicom_frame(native.as_ref(), format, &options).unwrap();
                assert_eq!(
                    per_frame.bytes, via_full.bytes,
                    "{label} frame {frame_index} {format:?}"
                );
            }
        }
    }

    #[cfg(feature = "render")]
    #[test]
    fn jpeg_ls_frames_decode_one_at_a_time_identically_to_the_full_decode() {
        for shape in [GRAY8, GRAY12, GRAY16_SIGNED, RGB8] {
            let native = native_multi_frame(shape);
            let encoded = jpeg_ls(&native);
            assert_per_frame_decode_matches_full_decode(&encoded, &format!("JPEG-LS {shape:?}"));
            // Lossless: also equal to the source frames.
            let full = transcode_dcmnorm_object(&encoded, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
            if shape.samples_per_pixel == 1 {
                assert_eq!(
                    full.element(tags::PIXEL_DATA).unwrap().to_bytes().unwrap(),
                    native
                        .element(tags::PIXEL_DATA)
                        .unwrap()
                        .to_bytes()
                        .unwrap()
                );
            }
        }
    }

    /// Splits every frame's codestream over two fragments, located through either the Basic
    /// Offset Table or the Extended Offset Table.
    fn split_fragments(one_per_frame: &DefaultDicomObject, extended: bool) -> DefaultDicomObject {
        let fragments = one_per_frame
            .element(tags::PIXEL_DATA)
            .unwrap()
            .fragments()
            .unwrap()
            .to_vec();
        let mut split = Vec::new();
        let mut offsets = Vec::new();
        let mut position = 0u64;
        for fragment in fragments {
            offsets.push(position);
            let middle = (fragment.len() / 2) & !1;
            let (first, second) = fragment.split_at(middle);
            for part in [first, second] {
                position += part.len() as u64 + 8;
                split.push(part.to_vec());
            }
        }
        let uid = normalize_transfer_syntax_uid(one_per_frame.meta().transfer_syntax()).to_owned();
        let basic = if extended {
            Vec::new()
        } else {
            offsets.iter().map(|&o| o as u32).collect()
        };
        let mut object = with_fragments(one_per_frame, &uid, basic, split);
        if extended {
            let bytes: Vec<u8> = offsets.iter().flat_map(|o| o.to_le_bytes()).collect();
            object.put(DataElement::new(
                tags::EXTENDED_OFFSET_TABLE,
                VR::OV,
                PrimitiveValue::from(bytes),
            ));
        }
        object
    }

    #[test]
    fn jpeg_ls_frames_split_over_several_fragments_are_found_through_the_offset_tables() {
        let native = native_multi_frame(GRAY12);
        let one_per_frame = jpeg_ls(&native);
        let full =
            transcode_dcmnorm_object(&one_per_frame, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
        let metadata = read_render_metadata(&full).unwrap();
        for extended in [false, true] {
            let split = split_fragments(&one_per_frame, extended);
            assert_eq!(
                split
                    .element(tags::PIXEL_DATA)
                    .unwrap()
                    .fragments()
                    .unwrap()
                    .len(),
                FRAMES * 2
            );
            for frame_index in 0..FRAMES {
                let frame_object = try_decode_single_frame_object(&split, frame_index)
                    .unwrap()
                    .unwrap();
                let frame_metadata = read_render_metadata(&frame_object).unwrap();
                assert_eq!(
                    get_frame_bytes(&frame_object, &frame_metadata, 0).unwrap(),
                    get_frame_bytes(&full, &metadata, frame_index).unwrap(),
                    "extended={extended} frame {frame_index}"
                );
            }
            // The full decode reassembles them the same way.
            assert_eq!(
                super::super::jpeg_ls::decode_jpeg_ls_pixel_data(&split).unwrap(),
                full.element(tags::PIXEL_DATA)
                    .unwrap()
                    .to_bytes()
                    .unwrap()
                    .to_vec(),
                "extended={extended}"
            );
        }
    }

    #[test]
    fn jpeg_ls_frames_that_cannot_be_located_fall_back_to_the_full_decode() {
        let one_per_frame = jpeg_ls(&native_multi_frame(GRAY8));
        // Two fragments per frame and no offset table: no per-frame mapping.
        let mut unmapped = split_fragments(&one_per_frame, false);
        let fragments = unmapped
            .element(tags::PIXEL_DATA)
            .unwrap()
            .fragments()
            .unwrap()
            .to_vec();
        unmapped.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(Vec::new(), fragments),
        ));
        assert!(try_decode_single_frame_object(&unmapped, 0)
            .unwrap()
            .is_none());
        // Out of range: the full path reports it.
        assert!(try_decode_single_frame_object(&one_per_frame, FRAMES)
            .unwrap()
            .is_none());
    }

    #[cfg(feature = "render")]
    #[test]
    fn jpeg2000_htj2k_and_rle_frames_decode_without_cloning_pixel_data_identically() {
        for shape in [GRAY8, GRAY12, GRAY16_SIGNED, RGB8] {
            let native = native_multi_frame(shape);
            for uid in [uids::JPEG2000_LOSSLESS, "1.2.840.10008.1.2.4.201"] {
                let encoded = transcode_dcmnorm_object(&native, uid).unwrap();
                assert_per_frame_decode_matches_full_decode(&encoded, &format!("{uid} {shape:?}"));
            }
            assert_per_frame_decode_matches_full_decode(
                &rle(&native, shape),
                &format!("RLE {shape:?}"),
            );
        }
    }

    #[test]
    fn jpeg2000_component_correction_decodes_only_the_frames_fragments() {
        // Grayscale codestreams labelled RGB (the non-conformant encoder case the correction
        // exists for): every frame still decodes to the grayscale-labelled object's frame.
        let native = native_multi_frame(GRAY8);
        let grayscale = transcode_dcmnorm_object(&native, uids::JPEG2000_LOSSLESS).unwrap();
        let mut mislabelled = grayscale.clone();
        mislabelled.put(DataElement::new(
            tags::SAMPLES_PER_PIXEL,
            VR::US,
            PrimitiveValue::from(3u16),
        ));
        mislabelled.put(DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            PrimitiveValue::from("RGB"),
        ));
        mislabelled.put(DataElement::new(
            tags::PLANAR_CONFIGURATION,
            VR::US,
            PrimitiveValue::from(0u16),
        ));
        for frame_index in 0..FRAMES {
            let corrected = try_decode_single_frame_object(&mislabelled, frame_index)
                .unwrap()
                .unwrap();
            let expected = try_decode_single_frame_object(&grayscale, frame_index)
                .unwrap()
                .unwrap();
            assert_eq!(
                corrected
                    .get(tags::SAMPLES_PER_PIXEL)
                    .unwrap()
                    .uint16()
                    .unwrap(),
                1
            );
            assert_eq!(
                corrected
                    .element(tags::PIXEL_DATA)
                    .unwrap()
                    .to_bytes()
                    .unwrap(),
                expected
                    .element(tags::PIXEL_DATA)
                    .unwrap()
                    .to_bytes()
                    .unwrap(),
                "frame {frame_index}"
            );
        }
    }

    #[test]
    fn decoded_frame_object_keeps_every_non_pixel_element_and_drops_the_offset_tables() {
        let mut encoded = jpeg_ls(&native_multi_frame(GRAY8));
        encoded.put(DataElement::new(
            tags::EXTENDED_OFFSET_TABLE,
            VR::OV,
            PrimitiveValue::from(vec![0u8; FRAMES * 8]),
        ));
        encoded.put(DataElement::new(
            tags::PATIENT_NAME,
            VR::PN,
            PrimitiveValue::from("SYN^MF"),
        ));
        let frame_object = build_decoded_frame_object(
            &encoded,
            vec![0; usize::from(ROWS) * usize::from(COLS)],
            "1.2.840.10008.1.2.4.80",
            None,
        )
        .unwrap();
        assert!(frame_object.get(tags::EXTENDED_OFFSET_TABLE).is_none());
        assert_eq!(
            frame_object.get(tags::PATIENT_NAME),
            encoded.get(tags::PATIENT_NAME)
        );
        assert!(matches!(
            frame_object.get(tags::PIXEL_DATA).unwrap().value(),
            dcmnorm_core::value::Value::Primitive(_)
        ));
    }
}
