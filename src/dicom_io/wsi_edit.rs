//! Changes to the instances of a whole slide image that the caller asks for: regions painted over
//! on every magnification level that shows them, images left out by kind, attributes set, emptied
//! or removed. Nothing here decides what should go.
//!
//! The regions are given once, in pixels of the base level, and [`plan_wsi_edit`] places them on
//! every level from the headers. [`edit_wsi_instance`] then takes one instance from any seekable
//! source to any sink: only the tiles that a region touches are decoded and encoded again, the
//! others are copied byte for byte, and no more than the changed tiles is held in memory. Where a
//! tile can't be written so that it fits the header of the file, the whole instance is encoded again
//! in memory, as [`super::redact_dicom_pixels_to_transfer_syntax`] does, and the report says so.

use std::collections::HashMap;
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
#[cfg(not(target_arch = "wasm32"))]
use std::path::{Path, PathBuf};
use std::sync::Arc;

use dcmnorm_core::header::DataElementHeader;
use dcmnorm_core::value::{PixelFragmentSequence, Value};
use dcmnorm_core::{DataElement, Length, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{
    DataSetWriter, DataToken, DefaultDicomObject, DeferredPixelData, OpenFileOptions, ReadPreamble,
    WriteError,
};
#[cfg(not(target_arch = "wasm32"))]
use rayon::prelude::*;

use super::api_error::{ApiError, ApiErrorKind};
use super::dicom_edit::{
    parse_tag_path, remove_attribute_path, remove_private_tags_inplace, set_attributes,
    DicomPathSegment,
};
use super::frame_decoder::span_items;
use super::frame_index::{
    extended_offset_table, index_frames, FrameIndex, FrameIndexMethod, IndexFramesOptions,
};
use super::io::{
    is_jpeg2000_transfer_syntax, normalize_transfer_syntax_uid, read_dicom_bytes,
    transcode_dcmnorm_object,
};
use super::jpeg_tile::{repaint_jpeg, JpegSpace};
use super::missing_data::{mark_missing_image_data, MissingImageData};
use super::redact::{clear_overlays, remove_copies_of_the_pixels, FrameBoxes};
use super::render::{
    clamped_box, frame_warnings, paint_boxes_on_stored_frame, read_render_metadata,
    redact_dicom_pixels_to_transfer_syntax, rgb_to_luma, rgb_to_ybr, BoundingBox, BoxLength,
    RenderMetadata,
};
use super::types::RenderError;
use super::wsi::{
    check_one_series, extra_kind, first_item, float, is_whole_slide_object, layout_level_info,
    text, WsiExtraKind, WsiLevelInfo,
};

/// Attributes that describe the stored pixels, or where they are. They stay as the file has them.
const DESCRIBE_THE_PIXELS: [Tag; 17] = [
    tags::ROWS,
    tags::COLUMNS,
    tags::SAMPLES_PER_PIXEL,
    tags::PHOTOMETRIC_INTERPRETATION,
    tags::PLANAR_CONFIGURATION,
    tags::BITS_ALLOCATED,
    tags::BITS_STORED,
    tags::HIGH_BIT,
    tags::PIXEL_REPRESENTATION,
    tags::NUMBER_OF_FRAMES,
    tags::TOTAL_PIXEL_MATRIX_COLUMNS,
    tags::TOTAL_PIXEL_MATRIX_ROWS,
    tags::EXTENDED_OFFSET_TABLE,
    tags::EXTENDED_OFFSET_TABLE_LENGTHS,
    tags::PIXEL_DATA,
    tags::FLOAT_PIXEL_DATA,
    tags::DOUBLE_FLOAT_PIXEL_DATA,
];

/// What a tile on its own needs for its codec.
const TILE_HEADER: [Tag; 13] = [
    tags::ROWS,
    tags::COLUMNS,
    tags::SAMPLES_PER_PIXEL,
    tags::PHOTOMETRIC_INTERPRETATION,
    tags::PLANAR_CONFIGURATION,
    tags::BITS_ALLOCATED,
    tags::BITS_STORED,
    tags::HIGH_BIT,
    tags::PIXEL_REPRESENTATION,
    tags::LOSSY_IMAGE_COMPRESSION,
    tags::LOSSY_IMAGE_COMPRESSION_RATIO,
    tags::LOSSY_IMAGE_COMPRESSION_METHOD,
    tags::PIXEL_PADDING_VALUE,
];

/// Tiles read before they are painted, side by side.
const BATCH: usize = 64;

/// More tiles than this in one file is taken for a wrong header, before room is made for them.
const MAX_TILES: usize = 10_000_000;

/// Where the tiles lie on the slide. Readers can't put the image together without these.
const PLACE_THE_TILES: [Tag; 7] = [
    tags::DIMENSION_ORGANIZATION_TYPE,
    tags::CONCATENATION_FRAME_OFFSET_NUMBER,
    tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
    tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
    tags::PLANE_POSITION_SLIDE_SEQUENCE,
    tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
    tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
];

/// What to do to the instances of a slide.
#[derive(Clone, Debug, Default)]
pub struct WsiEditOptions {
    /// Regions to paint over, in pixels of the base level (the largest total pixel matrix of the
    /// inputs), with the anchoring and percentages of [`BoundingBox`].
    pub redact: Vec<BoundingBox>,
    /// The paint, black unless set.
    pub redact_color: [u8; 3],
    /// Images to leave out: no output is written for them.
    pub drop: Vec<WsiExtraKind>,
    /// Attributes to set, as keyword, tag or path into sequences, and value. Empty text empties the
    /// attribute; for a sequence that is the only value.
    pub set: Vec<(String, String)>,
    /// Attributes to remove, as keyword, tag or path. One that isn't there is no error.
    pub remove: Vec<String>,
    /// Remove all private attributes at the top level.
    pub remove_private_tags: bool,
}

/// What an instance shows, by the third value of its Image Type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WsiImageKind {
    /// A magnification level of the slide.
    Level,
    /// A small image of the whole slide area. A level too, as far as regions are concerned.
    Thumbnail,
    Label,
    Overview,
    /// Not a VL Whole Slide Microscopy Image.
    Other,
}

impl WsiImageKind {
    pub fn of(object: &DefaultDicomObject) -> Self {
        if !is_whole_slide_object(object) {
            return Self::Other;
        }
        let image_type = text(object, tags::IMAGE_TYPE).unwrap_or_default();
        let value3 = image_type.split('\\').nth(2);
        match extra_kind(value3) {
            Some(WsiExtraKind::Label) => Self::Label,
            Some(WsiExtraKind::Overview) => Self::Overview,
            _ if value3.is_some_and(|value| value.trim().eq_ignore_ascii_case("THUMBNAIL")) => {
                Self::Thumbnail
            }
            _ => Self::Level,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Level => "LEVEL",
            Self::Thumbnail => "THUMBNAIL",
            Self::Label => "LABEL",
            Self::Overview => "OVERVIEW",
            Self::Other => "OTHER",
        }
    }

    fn is(self, kind: &WsiExtraKind) -> bool {
        self.as_str() == kind.as_str()
    }

    fn has_regions(self) -> bool {
        matches!(self, Self::Level | Self::Thumbnail)
    }
}

/// What happens to one instance.
#[derive(Clone, Debug)]
pub struct WsiEditPlan {
    /// Position in the inputs.
    pub input_index: usize,
    pub kind: WsiImageKind,
    /// Left out: nothing is written.
    pub dropped: bool,
    /// The regions in pixels of this instance's own total pixel matrix. Empty for a label or an
    /// overview: another camera takes those, so a place on the slide says nothing about them.
    pub boxes: Vec<BoundingBox>,
}

/// What was done to one instance.
#[derive(Clone, Debug, PartialEq)]
pub struct WsiEditReport {
    pub input_index: usize,
    /// The file it was read from, and the one it was written to.
    pub input: Option<String>,
    pub output: Option<String>,
    pub kind: WsiImageKind,
    pub dropped: bool,
    pub tiles: usize,
    /// Tiles that a region touches.
    pub tiles_redacted: usize,
    /// All tiles were decoded and encoded again, not only those that a region touches.
    pub all_tiles_encoded: bool,
    /// Specimen Label in Image: whether the image says that it shows the label of the slide.
    pub specimen_label_in_image: Option<String>,
    /// What did not go as asked but is no error, such as a path that no sequence item has.
    pub notes: Vec<String>,
}

fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::invalid_argument(message)
}

impl WsiEditOptions {
    /// The options as JSON, which every binding takes:
    /// `{"redact": [{"x", "y", "width", "height"}], "redactColor": "#000000", "drop": ["LABEL"],
    /// "set": {"PatientName": "X"}, "remove": ["BarcodeValue"], "removePrivateTags": true}`.
    /// Widths and heights are pixels or text like `"25%"`. A name it does not know is an error, so
    /// that a typing mistake never leaves something in.
    pub fn from_json(json: &str) -> Result<Self, ApiError> {
        let value: serde_json::Value = serde_json::from_str(json)
            .map_err(|error| invalid(format!("the slide edit options are not JSON: {error}")))?;
        let object = value
            .as_object()
            .ok_or_else(|| invalid("the slide edit options must be an object"))?;
        let mut options = Self::default();
        for (key, value) in object {
            if value.is_null() {
                continue;
            }
            let list = || {
                value
                    .as_array()
                    .ok_or_else(|| invalid(format!("{key} must be a list")))
            };
            let words = || -> Result<Vec<&str>, ApiError> {
                list()?
                    .iter()
                    .map(|word| word.as_str())
                    .collect::<Option<_>>()
                    .ok_or_else(|| invalid(format!("{key} must be a list of strings")))
            };
            match key.as_str() {
                "redact" => {
                    options.redact = list()?
                        .iter()
                        .map(box_from_json)
                        .collect::<Result<_, _>>()?;
                }
                "redactColor" => options.redact_color = color_from_json(value)?,
                "drop" => {
                    options.drop = words()?
                        .into_iter()
                        .map(Self::kind_to_drop)
                        .collect::<Result<_, _>>()?;
                }
                "set" => {
                    options.set = crate::slide::convert::attributes_from_json(&value.to_string())
                        .map_err(|error| invalid(format!("set: {error}")))?;
                }
                "remove" => options.remove = words()?.into_iter().map(str::to_owned).collect(),
                "removePrivateTags" => {
                    options.remove_private_tags = value
                        .as_bool()
                        .ok_or_else(|| invalid("removePrivateTags must be true or false"))?;
                }
                _ => {
                    return Err(invalid(format!(
                        "unknown slide edit option \"{key}\" (known: redact, redactColor, drop, \
                         set, remove, removePrivateTags)"
                    )))
                }
            }
        }
        Ok(options)
    }

    /// `LABEL`, `OVERVIEW` or `THUMBNAIL`, in any case.
    pub fn kind_to_drop(name: &str) -> Result<WsiExtraKind, ApiError> {
        match name.trim().to_ascii_uppercase().as_str() {
            "LABEL" => Ok(WsiExtraKind::Label),
            "OVERVIEW" => Ok(WsiExtraKind::Overview),
            "THUMBNAIL" => Ok(WsiExtraKind::Thumbnail),
            _ => Err(invalid(format!(
                "can't drop \"{name}\": expected label, overview or thumbnail"
            ))),
        }
    }

    /// Refuses changes that would make the header lie about the pixels. The paths are checked too,
    /// before anything is written.
    fn check(&self) -> Result<(), ApiError> {
        let set = self.set.iter().map(|(key, _)| (key, "set"));
        let removed = self.remove.iter().map(|key| (key, "remove"));
        for (key, what) in set.chain(removed) {
            let path = parse_tag_path(key).map_err(|error| invalid(error.to_string()))?;
            let Some(&DicomPathSegment::Leaf(tag)) = path.last() else {
                continue;
            };
            if PLACE_THE_TILES.contains(&tag) {
                return Err(invalid(format!(
                    "can't {what} {key}: it says where the tiles of the slide are"
                )));
            }
            if path.len() > 1 {
                continue;
            }
            if DESCRIBE_THE_PIXELS.contains(&tag) {
                return Err(invalid(format!(
                    "can't {what} {key}: it describes the stored pixels, which stay in the file"
                )));
            }
            let identity = [tags::SOP_CLASS_UID, tags::SOP_INSTANCE_UID];
            if what == "remove" && identity.contains(&tag) {
                return Err(invalid(format!(
                    "can't remove {key}: a DICOM file needs it; set another value instead"
                )));
            }
        }
        Ok(())
    }

    fn sets(&self, wanted: Tag) -> bool {
        self.set.iter().any(|(key, _)| {
            parse_tag_path(key).is_ok_and(|path| path == [DicomPathSegment::Leaf(wanted)])
        })
    }
}

fn box_from_json(value: &serde_json::Value) -> Result<BoundingBox, ApiError> {
    let wrong = || {
        invalid(format!(
            "a region to redact needs x and y (whole numbers; negative counts from the right or \
             bottom), and width and height (pixels, or text like \"25%\"), and nothing else, not \
             {value}"
        ))
    };
    let object = value.as_object().filter(|object| object.len() == 4);
    let get = |key: &str| object.and_then(|object| object.get(key)).ok_or_else(wrong);
    let whole = |value: &serde_json::Value| {
        // JavaScript and others may write 3 as 3.0.
        let number = value.as_f64()?;
        (number.fract() == 0.0).then_some(number)
    };
    let start = |key| {
        whole(get(key)?)
            .filter(|n| (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(n))
            .map(|n| n as i32)
            .ok_or_else(wrong)
    };
    let length = |key| {
        let value = get(key)?;
        if let Some(percent) = value
            .as_str()
            .and_then(|text| text.trim().strip_suffix('%'))
        {
            return percent
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|percent| percent.is_finite() && *percent >= 0.0)
                .map(BoxLength::Percent)
                .ok_or_else(wrong);
        }
        whole(value)
            .filter(|n| (0.0..=f64::from(u32::MAX)).contains(n))
            .map(|n| BoxLength::Pixels(n as u32))
            .ok_or_else(wrong)
    };
    Ok(BoundingBox {
        x: start("x")?,
        y: start("y")?,
        width: length("width")?,
        height: length("height")?,
    })
}

fn color_from_json(value: &serde_json::Value) -> Result<[u8; 3], ApiError> {
    let parts: Option<Vec<u8>> = match value {
        serde_json::Value::Array(parts) => parts
            .iter()
            .map(|part| part.as_u64().and_then(|part| u8::try_from(part).ok()))
            .collect(),
        serde_json::Value::String(text) => match text.trim().strip_prefix('#') {
            Some(hex) if hex.len() == 6 && hex.is_ascii() => (0..3)
                .map(|at| u8::from_str_radix(&hex[at * 2..at * 2 + 2], 16).ok())
                .collect(),
            Some(_) => None,
            None => text
                .split(',')
                .map(|part| part.trim().parse::<u8>().ok())
                .collect(),
        },
        _ => None,
    };
    parts
        .and_then(|parts| <[u8; 3]>::try_from(parts).ok())
        .ok_or_else(|| {
            invalid(format!(
                "redactColor must be \"#RRGGBB\", \"R,G,B\" or [R, G, B] with values from 0 to \
                 255, not {value}"
            ))
        })
}

/// Decides what happens to each instance of a slide, from the headers alone (pixel data isn't
/// looked at). With regions, all the levels must be given together, and any input that is neither a
/// level on which they can be placed nor a label or overview is an error: nothing is written with a
/// region left uncovered.
pub fn plan_wsi_edit(
    headers: &[&DefaultDicomObject],
    options: &WsiEditOptions,
) -> Result<Vec<WsiEditPlan>, ApiError> {
    options.check()?;
    let mut plans: Vec<WsiEditPlan> = headers
        .iter()
        .enumerate()
        .map(|(input_index, object)| {
            let kind = WsiImageKind::of(object);
            WsiEditPlan {
                input_index,
                kind,
                dropped: options.drop.iter().any(|drop| kind.is(drop)),
                boxes: Vec::new(),
            }
        })
        .collect();
    if options.sets(tags::SOP_INSTANCE_UID) && plans.iter().filter(|plan| !plan.dropped).count() > 1
    {
        return Err(invalid(
            "can't set SOPInstanceUID for several instances at once: each needs its own",
        ));
    }
    if options.redact.is_empty() {
        return Ok(plans);
    }

    // Dropped levels count too: the base level is what the regions are measured on.
    let mut levels: Vec<(usize, WsiLevelInfo)> = Vec::new();
    for plan in &plans {
        let object = headers[plan.input_index];
        if plan.kind.has_regions() {
            let level = layout_level_info(object, plan.input_index)
                .map_err(|reason| invalid(format!("can't place the regions: {reason}")))?;
            let size = level.total_columns.max(level.total_rows);
            if level.number_of_frames > MAX_TILES || i32::try_from(size).is_err() {
                return Err(invalid(format!(
                    "can't place the regions on input {}: {} by {} pixels in {} tiles is more than \
                     a slide has",
                    plan.input_index, level.total_columns, level.total_rows, level.number_of_frames
                )));
            }
            levels.push((plan.input_index, level));
        } else if plan.kind == WsiImageKind::Other && !plan.dropped {
            return Err(invalid(format!(
                "can't place the regions on input {}: it is not a VL Whole Slide Microscopy Image",
                plan.input_index
            )));
        }
    }
    let infos: Vec<WsiLevelInfo> = levels.iter().map(|(_, level)| level.clone()).collect();
    check_one_series(&infos)?;
    let Some((base_index, base)) = levels
        .iter()
        .max_by_key(|(index, level)| {
            let size = (level.total_columns, level.total_rows);
            (size, std::cmp::Reverse(*index))
        })
        .map(|(index, level)| (*index, level.clone()))
    else {
        return Err(invalid(
            "can't place the regions: none of the inputs is a magnification level",
        ));
    };
    let regions = regions_on_base(&options.redact, &base)?;
    for (input_index, level) in &levels {
        let plan = &mut plans[*input_index];
        if plan.dropped {
            continue;
        }
        let scale = level_scale((headers[base_index], &base), (headers[*input_index], level))
            .map_err(|reason| {
                let name = level.sop_instance_uid.as_deref().unwrap_or("without a UID");
                invalid(format!(
                    "can't place the regions on the level of {} by {} pixels ({name}): {reason}",
                    level.total_columns, level.total_rows
                ))
            })?;
        plan.boxes = regions
            .iter()
            .map(|region| region_on_level(region, &base, level, &scale))
            .collect();
        // Fails now, not after other instances are written.
        FrameBoxes::placed(headers[*input_index], &plan.boxes)?;
    }
    Ok(plans)
}

/// Columns and rows from the first to before the last, in pixels of the base level.
struct Region {
    columns: (u32, u32),
    rows: (u32, u32),
}

fn regions_on_base(boxes: &[BoundingBox], base: &WsiLevelInfo) -> Result<Vec<Region>, ApiError> {
    boxes
        .iter()
        .map(|bbox| {
            let (x_start, x_end, y_start, y_end) =
                clamped_box(bbox, base.total_columns, base.total_rows);
            if x_start >= x_end || y_start >= y_end {
                return Err(invalid(format!(
                    "a region to redact at {},{} covers no pixel of the base level, which has {} \
                     by {} pixels",
                    bbox.x, bbox.y, base.total_columns, base.total_rows
                )));
            }
            Ok(Region {
                columns: (x_start, x_end),
                rows: (y_start, y_end),
            })
        })
        .collect()
}

/// Pixels of the level per pixel of the base level, across and down: the least and the most it may
/// be. The two differ where the size of the matrix and the pixel spacing do not agree, as when a
/// level is filled up to whole tiles. A region then covers what it does by either.
struct Scale {
    across: (f64, f64),
    down: (f64, f64),
    /// How far the level may start from where the base level does, in pixels of the level. A region
    /// grows by as much on every side.
    shift: u32,
}

fn level_scale(
    (base_object, base): (&DefaultDicomObject, &WsiLevelInfo),
    (object, level): (&DefaultDicomObject, &WsiLevelInfo),
) -> Result<Scale, String> {
    let size = |level: &WsiLevelInfo| [level.total_columns, level.total_rows].map(f64::from);
    let (base_size, level_size) = (size(base), size(level));
    let tile = [level.tile_columns, level.tile_rows].map(f64::from);
    let by_size = [0, 1].map(|axis| level_size[axis] / base_size[axis]);

    let spacing = |level: &WsiLevelInfo| {
        level
            .pixel_spacing_mm
            .filter(|spacing| spacing.iter().all(|value| *value > 0.0))
            .map(|[down, across]| [across, down])
    };
    let spacings = spacing(base).zip(spacing(level));
    let level_spacing = spacing(level).or_else(|| {
        let base = spacing(base)?;
        Some([0, 1].map(|axis| base[axis] / by_size[axis]))
    });
    let shift = shift_on_slide(base_object, object, level_spacing)?;
    let by_spacing = spacings.map(|(base, level)| [0, 1].map(|axis| base[axis] / level[axis]));

    // How far the size is from what the scale makes of the base level.
    let off = |scale: [f64; 2]| {
        [0, 1].map(|axis| (level_size[axis] - base_size[axis] * scale[axis]).abs())
    };
    // Each side is rounded to a pixel, and the ratio of the other side carries that over.
    let rounding = |axis: usize| 2.0 + 2.0 * base_size[axis] / base_size[1 - axis];
    let proportions = [
        off([by_size[1]; 2])[0] <= rounding(0),
        off([by_size[0]; 2])[1] <= rounding(1),
    ];
    let same_proportions = proportions[0] || proportions[1];

    let range = |axis: usize, other: Option<[f64; 2]>| {
        let other = other.map_or(by_size[axis], |scale| scale[axis]);
        (by_size[axis].min(other), by_size[axis].max(other))
    };
    if let Some(scale) = by_spacing {
        let off = off(scale);
        if off.iter().all(|off| *off <= 2.0) && same_proportions {
            return Ok(Scale {
                across: range(0, None),
                down: range(1, None),
                shift,
            });
        }
        if (0..2).all(|axis| off[axis] <= tile[axis] + 2.0) {
            return Ok(Scale {
                across: range(0, Some(scale)),
                down: range(1, Some(scale)),
                shift,
            });
        }
        return Err(
            "its size and its pixel spacing disagree about its scale, so a region could end up in \
             the wrong place (correct its PixelSpacing first if that is what is wrong)"
                .to_owned(),
        );
    }
    if same_proportions {
        return Ok(Scale {
            across: range(0, None),
            down: range(1, None),
            shift,
        });
    }
    Err(format!(
        "its proportions are not those of the base level ({} by {}), and no pixel spacing explains \
         it",
        base.total_columns, base.total_rows
    ))
}

/// How far apart the matrices of the level and the base level start, in pixels of the level, rounded
/// up. Refuses a level that starts elsewhere on the slide or lies another way, where both say so.
fn shift_on_slide(
    base: &DefaultDicomObject,
    level: &DefaultDicomObject,
    spacing: Option<[f64; 2]>,
) -> Result<u32, String> {
    let numbers = |object: &DefaultDicomObject| {
        let values = text(object, tags::IMAGE_ORIENTATION_SLIDE)?;
        let values = values
            .split('\\')
            .map(|value| value.trim().parse::<f64>().ok());
        values.collect::<Option<Vec<f64>>>()
    };
    if let (Some(base), Some(level)) = (numbers(base), numbers(level)) {
        if base.len() == level.len() && base.iter().zip(&level).any(|(a, b)| (a - b).abs() > 0.01) {
            return Err("it lies another way on the slide than the base level".to_owned());
        }
    }
    let origin = |object: &DefaultDicomObject| {
        let item = first_item(object, tags::TOTAL_PIXEL_MATRIX_ORIGIN_SEQUENCE)?;
        Some([
            float(item, tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM)?,
            float(item, tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM)?,
        ])
    };
    if let (Some(base), Some(level)) = (origin(base), origin(level)) {
        let apart = (base[0] - level[0]).hypot(base[1] - level[1]);
        let pixel = spacing.map_or(0.0, |[across, down]| across.max(down));
        // Offsets are decimal text: a difference below a nanometre is none.
        if apart > (2.0 * pixel).max(1e-6) {
            return Err(format!(
                "it starts {apart:.3} mm from where the base level starts on the slide"
            ));
        }
        if let Some([across, down]) = spacing.filter(|_| apart > 0.0) {
            // At most two of the larger pixels, or a nanometre; a pixel that is very narrow has no bearing on it.
            return Ok((apart / across.min(down)).ceil().min(f64::from(u32::MAX)) as u32);
        }
    }
    Ok(0)
}

/// A pixel of a smaller level mixes those of the base level that it covers, and some around them:
/// the region grows to whole pixels and by one more, and by the shift of the level. At the end of the base level it goes on to the
/// end of the level.
fn region_on_level(
    region: &Region,
    base: &WsiLevelInfo,
    level: &WsiLevelInfo,
    scale: &Scale,
) -> BoundingBox {
    let same = (base.total_columns, base.total_rows) == (level.total_columns, level.total_rows);
    let axis = |(start, end): (u32, u32), (least, most): (f64, f64), base: u32, level: u32| {
        let shift = f64::from(scale.shift);
        if same && scale.shift == 0 {
            return (start as i32, end - start);
        }
        let first = ((f64::from(start) * least).floor() - 1.0 - shift).max(0.0) as u32;
        let last = if end == base {
            level
        } else {
            ((f64::from(end) * most).ceil() + 1.0 + shift).min(f64::from(level)) as u32
        };
        let first = first.min(level.saturating_sub(1));
        (first as i32, last.saturating_sub(first).max(1))
    };
    let (x, width) = axis(
        region.columns,
        scale.across,
        base.total_columns,
        level.total_columns,
    );
    let (y, height) = axis(region.rows, scale.down, base.total_rows, level.total_rows);
    BoundingBox {
        x,
        y,
        width: BoxLength::Pixels(width),
        height: BoxLength::Pixels(height),
    }
}

/// Writes one instance as `plan` and `options` say. `source` holds the whole Part 10 file from its
/// first byte. Refuses a plan that drops the instance.
pub fn edit_wsi_instance<R: Read + Seek, W: Write>(
    source: &mut R,
    out: W,
    plan: &WsiEditPlan,
    options: &WsiEditOptions,
) -> Result<WsiEditReport, ApiError> {
    options.check()?;
    if plan.dropped {
        return Err(invalid("the plan leaves this instance out"));
    }
    source.seek(SeekFrom::Start(0))?;
    let read = OpenFileOptions::new()
        .read_preamble(ReadPreamble::Always)
        .from_reader_deferring_pixel_data(&mut *source);
    // What can't be read piece by piece (deflated, without file meta information, ...) is read whole,
    // which also gives the error if there is one.
    let Ok(Some((mut object, stored))) = read else {
        return edit_in_memory(source, out, plan, options);
    };
    let pixels = if plan.boxes.is_empty() {
        Pixels::Stored(stored)
    } else {
        match repaint(source, &object, &stored, plan, options)? {
            Some(painted) => Pixels::Repainted(painted),
            None => return edit_in_memory(source, out, plan, options),
        }
    };
    let mut report = plan.report(&object, options);
    if let Pixels::Repainted(painted) = &pixels {
        report.tiles_redacted = painted.redacted();
        remove_copies_of_the_pixels(&mut object);
        let size = (painted.metadata.cols, painted.metadata.rows);
        clear_overlays(&mut object, &painted.boxes, size);
        painted.update_header(&mut object);
    }
    report.notes.extend(edit_attributes(&mut object, options)?);
    if let Pixels::Repainted(painted) = &pixels {
        // Again, if an edit replaced it.
        painted.missing.mark(&mut object);
    }
    match pixels {
        Pixels::Stored(stored) => write_stored(source, out, &object, &stored)?,
        Pixels::Repainted(painted) => painted.write(source, out, &object, options)?,
    }
    Ok(report)
}

enum Pixels {
    Stored(DeferredPixelData),
    Repainted(Repainted),
}

impl WsiEditPlan {
    fn report(&self, object: &DefaultDicomObject, options: &WsiEditOptions) -> WsiEditReport {
        let mut notes = Vec::new();
        if !options.redact.is_empty() && !self.dropped && !self.kind.has_regions() {
            notes.push(format!(
                "the regions are not painted on this {} image: it is not a part of the slide's \
                 magnification levels",
                self.kind.as_str()
            ));
        }
        WsiEditReport {
            input_index: self.input_index,
            input: None,
            output: None,
            kind: self.kind,
            dropped: self.dropped,
            tiles: text(object, tags::NUMBER_OF_FRAMES)
                .and_then(|frames| frames.parse().ok())
                .unwrap_or(1),
            tiles_redacted: 0,
            all_tiles_encoded: false,
            specimen_label_in_image: text(object, tags::SPECIMEN_LABEL_IN_IMAGE),
            notes,
        }
    }
}

/// In the order of the command line: set, then remove. Returns what to tell the caller.
fn edit_attributes(
    object: &mut DefaultDicomObject,
    options: &WsiEditOptions,
) -> Result<Vec<String>, ApiError> {
    let assignments: Vec<String> = options
        .set
        .iter()
        .map(|(key, value)| format!("{}={value}", key.trim()))
        .collect();
    let unmatched =
        set_attributes(object, &assignments).map_err(|error| invalid(error.to_string()))?;
    for key in &options.remove {
        remove_attribute_path(object, key).map_err(|error| invalid(error.to_string()))?;
    }
    if options.remove_private_tags {
        remove_private_tags_inplace(object);
    }
    // The file meta information repeats these.
    for tag in [tags::SOP_CLASS_UID, tags::SOP_INSTANCE_UID] {
        if !options.sets(tag) {
            continue;
        }
        if let Some(uid) = text(object, tag) {
            let meta = object.meta_mut();
            if tag == tags::SOP_CLASS_UID {
                meta.media_storage_sop_class_uid = uid;
            } else {
                meta.media_storage_sop_instance_uid = uid;
            }
        }
    }
    Ok(unmatched.iter().map(ToString::to_string).collect())
}

fn edit_in_memory<R: Read + Seek, W: Write>(
    source: &mut R,
    mut out: W,
    plan: &WsiEditPlan,
    options: &WsiEditOptions,
) -> Result<WsiEditReport, ApiError> {
    source.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    source.read_to_end(&mut bytes)?;
    let mut object = read_dicom_bytes(&bytes)?;
    drop(bytes);
    let mut report = plan.report(&object, options);
    let mut warnings = Vec::new();
    if !plan.boxes.is_empty() {
        warnings = frame_warnings(&object);
        let boxes = FrameBoxes::placed(&object, &plan.boxes)?;
        for tile in 0..report.tiles {
            report.tiles_redacted += usize::from(!boxes.on(tile)?.is_empty());
        }
        let uid = normalize_transfer_syntax_uid(object.meta().transfer_syntax()).to_owned();
        object = redact_dicom_pixels_to_transfer_syntax(
            &object,
            &uid,
            &plan.boxes,
            options.redact_color,
        )?;
        report.all_tiles_encoded = true;
    }
    report.notes.extend(edit_attributes(&mut object, options)?);
    // Again, if an edit replaced it.
    mark_missing_image_data(&mut object, &warnings);
    object.write_all(&mut out)?;
    Ok(report)
}

/// The pixel data of an instance whose touched tiles are painted.
struct Repainted {
    index: FrameIndex,
    boxes: FrameBoxes,
    metadata: RenderMetadata,
    pixel_vr: VR,
    /// Compressed only: the new stream of each touched tile. Native tiles are painted on their way
    /// from the source to the file.
    streams: HashMap<usize, Arc<Vec<u8>>>,
    /// The file had a Basic Offset Table with entries.
    has_offsets: bool,
    lossy: bool,
    /// The painted tiles that lacked image data. The others are stored as they were.
    missing: MissingImageData,
}

/// Paints the touched tiles, or returns `None` if the instance has to be encoded as a whole.
fn repaint<R: Read + Seek>(
    source: &mut R,
    object: &DefaultDicomObject,
    stored: &DeferredPixelData,
    plan: &WsiEditPlan,
    options: &WsiEditOptions,
) -> Result<Option<Repainted>, ApiError> {
    let boxes = FrameBoxes::placed(object, &plan.boxes)?;
    let metadata = read_render_metadata(object)?;
    let Ok(index) = index_frames(source, &IndexFramesOptions::default()) else {
        return Ok(None);
    };
    let (Some(facts), Some(spans)) = (&index.pixel, &index.spans) else {
        return Ok(None);
    };
    if !index.complete || spans.len() != metadata.number_of_frames {
        return Ok(None);
    }
    let uid = facts.transfer_syntax_uid.clone();
    let mut repainted = Repainted {
        boxes,
        metadata,
        pixel_vr: VR::OB,
        streams: HashMap::new(),
        has_offsets: false,
        lossy: false,
        missing: MissingImageData::known(&uid, spans.iter().map(|(_, length)| length).sum()),
        index: index.clone(),
    };
    match stored {
        DeferredPixelData::Absent => return Ok(None),
        DeferredPixelData::Native { vr, length, .. } => {
            let used = spans.last().map_or(0, |(at, length)| at + length) - spans[0].0;
            // More data than the header describes: the boxes might miss. The slow way decides.
            if facts.encapsulated
                || !matches!(
                    uid.as_str(),
                    uids::IMPLICIT_VR_LITTLE_ENDIAN | uids::EXPLICIT_VR_LITTLE_ENDIAN
                )
                || u64::from(*length) > used.next_multiple_of(2)
            {
                return Ok(None);
            }
            repainted.pixel_vr = *vr;
            return Ok(Some(repainted));
        }
        DeferredPixelData::Encapsulated { offset_table, .. } => {
            repainted.has_offsets = !offset_table.is_empty();
        }
    }

    let painter = TilePainter {
        object,
        uid: &uid,
        says_rgb: repainted.metadata.photometric_interpretation == "RGB",
        size: (repainted.metadata.cols, repainted.metadata.rows),
        color: options.redact_color,
    };
    let mut touched = Vec::new();
    // All tiles that a region covers whole look the same: one is made and used for each.
    let mut covered = Vec::new();
    for tile in 0..spans.len() {
        let boxes = repainted.boxes.on(tile)?;
        if boxes.iter().any(|bbox| covers(bbox, painter.size)) {
            covered.push(tile);
        } else if !boxes.is_empty() {
            touched.push(tile);
        }
    }
    touched.extend(covered.first());
    for batch in touched.chunks(BATCH) {
        let mut tiles = Vec::with_capacity(batch.len());
        for &tile in batch {
            tiles.push((tile, read_span(source, spans[tile])?));
        }
        let work = |(tile, span): (usize, Vec<u8>)| {
            let painted = painter.paint(&span, repainted.boxes.on(tile)?);
            painted
                .map(|painted| (tile, painted))
                .map_err(|error| error.with_frame_index(tile))
        };
        #[cfg(not(target_arch = "wasm32"))]
        let painted: Vec<_> = tiles.into_par_iter().map(work).collect();
        #[cfg(target_arch = "wasm32")]
        let painted: Vec<_> = tiles.into_iter().map(work).collect();
        for painted in painted {
            let (tile, painted) = painted?;
            let Some(PaintedTile {
                stream,
                lossy,
                missing,
            }) = painted
            else {
                return Ok(None);
            };
            repainted.lossy |= lossy;
            // Nothing of the tile is left where a region covers it whole.
            if missing && covered.first() != Some(&tile) {
                repainted.missing.add(tile);
            }
            repainted.streams.insert(tile, Arc::new(stream));
        }
    }
    if let Some((first, others)) = covered.split_first() {
        let stream = Arc::clone(&repainted.streams[first]);
        for &tile in others {
            repainted.streams.insert(tile, Arc::clone(&stream));
        }
    }
    Ok(Some(repainted))
}

fn covers(bbox: &BoundingBox, (columns, rows): (u16, u16)) -> bool {
    let (columns, rows) = (u32::from(columns), u32::from(rows));
    clamped_box(bbox, columns, rows) == (0, columns, 0, rows)
}

fn read_span<R: Read + Seek>(
    source: &mut R,
    (offset, length): (u64, u64),
) -> Result<Vec<u8>, ApiError> {
    source.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    source.by_ref().take(length).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != length {
        return Err(ApiError::new(
            ApiErrorKind::InvalidDicom,
            "the file ends inside its pixel data",
        ));
    }
    Ok(bytes)
}

struct PaintedTile {
    stream: Vec<u8>,
    /// The codec says that the tile lost something.
    lossy: bool,
    /// Image data was missing in the stored tile.
    missing: bool,
}

struct TilePainter<'a> {
    object: &'a DefaultDicomObject,
    uid: &'a str,
    says_rgb: bool,
    size: (u16, u16),
    color: [u8; 3],
}

impl TilePainter<'_> {
    /// `None` when the painted tile would not be what the header of the file says.
    fn paint(&self, span: &[u8], boxes: &[BoundingBox]) -> Result<Option<PaintedTile>, ApiError> {
        let fragments = span_items(span)
            .map_err(|error| ApiError::new(ApiErrorKind::InvalidDicom, error.to_string()))?;
        if self.uid == uids::JPEG_BASELINE8_BIT {
            let stream = fragments.concat();
            let painted = repaint_jpeg(&stream, self.size, self.says_rgb, |samples, space| {
                self.paint_jpeg(samples, space, boxes)
            })?;
            if let Some(stream) = painted {
                return Ok(Some(PaintedTile {
                    stream,
                    lossy: true,
                    missing: false,
                }));
            }
        }

        let mut tile = DefaultDicomObject::new_empty_with_meta(self.object.meta().clone());
        for tag in TILE_HEADER {
            if let Some(element) = self.object.get(tag) {
                tile.put(element.clone());
            }
        }
        tile.put(DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from(uids::MULTI_FRAME_TRUE_COLOR_SECONDARY_CAPTURE_IMAGE_STORAGE),
        ));
        tile.put(DataElement::new(
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            PrimitiveValue::from("1"),
        ));
        let fragments: Vec<Vec<u8>> = fragments.into_iter().map(<[u8]>::to_vec).collect();
        tile.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            Value::PixelSequence(PixelFragmentSequence::new(Vec::new(), fragments)),
        ));
        let missing = MissingImageData::of(&tile).any();
        let native = uids::EXPLICIT_VR_LITTLE_ENDIAN;
        let painted = redact_dicom_pixels_to_transfer_syntax(&tile, native, boxes, self.color)?;
        let painted = transcode_dcmnorm_object(&painted, self.uid)?;
        if !self.fits_header(&painted) {
            return Ok(None);
        }
        let Some([stream]) = painted
            .get(tags::PIXEL_DATA)
            .and_then(|element| element.fragments())
        else {
            return Ok(None);
        };
        Ok(Some(PaintedTile {
            stream: stream.clone(),
            lossy: text(&painted, tags::LOSSY_IMAGE_COMPRESSION).as_deref() == Some("01"),
            missing,
        }))
    }

    fn paint_jpeg(
        &self,
        samples: &mut [u8],
        space: JpegSpace,
        boxes: &[BoundingBox],
    ) -> Result<(), RenderError> {
        let color = match space {
            JpegSpace::Grey => vec![rgb_to_luma(self.color)],
            JpegSpace::Rgb => self.color.to_vec(),
            JpegSpace::YCbCr => rgb_to_ybr(self.color).to_vec(),
        };
        let (columns, rows) = (u32::from(self.size.0), u32::from(self.size.1));
        let row = columns as usize * color.len();
        for bbox in boxes {
            let (x_start, x_end, y_start, y_end) = clamped_box(bbox, columns, rows);
            for y in y_start as usize..y_end as usize {
                let line = &mut samples[y * row..(y + 1) * row];
                let part = x_start as usize * color.len()..x_end as usize * color.len();
                for pixel in line[part].chunks_exact_mut(color.len()) {
                    pixel.copy_from_slice(&color);
                }
            }
        }
        Ok(())
    }

    fn fits_header(&self, tile: &DefaultDicomObject) -> bool {
        let same = [
            tags::ROWS,
            tags::COLUMNS,
            tags::SAMPLES_PER_PIXEL,
            tags::BITS_ALLOCATED,
            tags::BITS_STORED,
            tags::HIGH_BIT,
            tags::PIXEL_REPRESENTATION,
        ]
        .into_iter()
        .all(|tag| {
            let number = |object: &DefaultDicomObject| object.get(tag)?.to_int::<u32>().ok();
            number(tile) == number(self.object)
        });
        let photometric = |object| text(object, tags::PHOTOMETRIC_INTERPRETATION);
        let (new, old) = (photometric(tile), photometric(self.object));
        // A JPEG 2000 codestream itself says whether and how its colors are transformed, and all of
        // these come out of it as RGB.
        let codestream_says = |name: &Option<String>| {
            is_jpeg2000_transfer_syntax(self.uid)
                && matches!(name.as_deref(), Some("RGB" | "YBR_RCT" | "YBR_ICT"))
        };
        same && (new == old || codestream_says(&new) && codestream_says(&old))
    }
}

type Writer<'w> = DataSetWriter<
    Box<dyn Write + 'w>,
    dcmnorm_encoding::transfer_syntax::DynEncoder<'w, Box<dyn Write + 'w>>,
>;

fn write_token(writer: &mut Writer, token: DataToken) -> Result<(), ApiError> {
    writer
        .write(token)
        .map_err(|source| WriteError::Dataset { source }.into())
}

fn write_raw(writer: &mut Writer, bytes: &[u8]) -> Result<(), ApiError> {
    writer
        .write_raw_bytes(bytes)
        .map_err(|source| WriteError::Dataset { source }.into())
}

fn copy_range<R: Read + Seek>(
    source: &mut R,
    writer: &mut Writer,
    offset: u64,
    length: u64,
) -> Result<(), ApiError> {
    const CHUNK: u64 = 1 << 20;
    let mut done = 0;
    while done < length {
        let part = (length - done).min(CHUNK);
        write_raw(writer, &read_span(source, (offset + done, part))?)?;
        done += part;
    }
    Ok(())
}

fn write_native_header(writer: &mut Writer, vr: VR, length: u64) -> Result<(), ApiError> {
    let length = u32::try_from(length.next_multiple_of(2))
        .map_err(|_| ApiError::new(ApiErrorKind::Encode, "native pixel data of 4 GiB or more"))?;
    let header = DataElementHeader::new(tags::PIXEL_DATA, vr, Length::defined(length));
    writer
        .write_element_header(header)
        .map_err(|source| WriteError::Dataset { source }.into())
}

/// Starts compressed pixel data, with the given offsets of the frames.
fn begin_fragments(writer: &mut Writer, offsets: Vec<u32>) -> Result<(), ApiError> {
    write_token(writer, DataToken::PixelSequenceStart)?;
    let len = Length::defined((offsets.len() * 4) as u32);
    write_token(writer, DataToken::ItemStart { len })?;
    if !offsets.is_empty() {
        write_token(writer, DataToken::OffsetTable(offsets))?;
    }
    write_token(writer, DataToken::ItemEnd)
}

fn fragment_header(length: usize) -> [u8; 8] {
    let mut header = [0xFE, 0xFF, 0x00, 0xE0, 0, 0, 0, 0];
    header[4..].copy_from_slice(&(length as u32).to_le_bytes());
    header
}

/// The object with the pixel data that the source has.
fn write_stored<R: Read + Seek, W: Write>(
    source: &mut R,
    out: W,
    object: &DefaultDicomObject,
    stored: &DeferredPixelData,
) -> Result<(), ApiError> {
    if matches!(stored, DeferredPixelData::Absent) {
        return Ok(object.write_all(out)?);
    }
    object.write_all_with_pixel_data(out, |writer, _| match stored {
        DeferredPixelData::Absent => Ok(()),
        DeferredPixelData::Native { vr, offset, length } => {
            let length = u64::from(*length);
            write_native_header(writer, *vr, length)?;
            copy_range(source, writer, *offset, length)?;
            write_raw(writer, &[0][..(length % 2) as usize])
        }
        DeferredPixelData::Encapsulated {
            offset_table,
            fragments,
            ..
        } => {
            begin_fragments(writer, offset_table.to_vec())?;
            for fragment in fragments {
                write_raw(writer, &fragment_header(fragment.length as usize))?;
                copy_range(source, writer, fragment.offset, u64::from(fragment.length))?;
            }
            write_token(writer, DataToken::SequenceEnd)
        }
    })
}

impl Repainted {
    fn redacted(&self) -> usize {
        let touched = |tile: &usize| self.boxes.on(*tile).is_ok_and(|boxes| !boxes.is_empty());
        (0..self.spans().len()).filter(touched).count()
    }

    fn spans(&self) -> &[(u64, u64)] {
        self.index.spans.as_deref().unwrap_or_default()
    }

    fn paint(&self, tile: &mut [u8], at: usize, color: [u8; 3]) -> Result<(), RenderError> {
        let size = (self.metadata.cols, self.metadata.rows);
        paint_boxes_on_stored_frame(tile, size, &self.metadata, self.boxes.on(at)?, color)
    }

    /// The bytes of each frame in the new file, with the headers of its fragments.
    fn lengths(&self) -> impl Iterator<Item = u64> + '_ {
        self.spans().iter().enumerate().map(|(tile, (_, length))| {
            let painted = self.streams.get(&tile);
            painted.map_or(*length, |stream| {
                8 + stream.len().next_multiple_of(2) as u64
            })
        })
    }

    fn offsets(&self) -> Vec<u64> {
        self.lengths()
            .scan(0, |at, length| {
                let start = *at;
                *at += length;
                Some(start)
            })
            .collect()
    }

    fn update_header(&self, object: &mut DefaultDicomObject) {
        self.missing.mark(object);
        if self.lossy {
            object.put(DataElement::new(
                tags::LOSSY_IMAGE_COMPRESSION,
                VR::CS,
                PrimitiveValue::from("01"),
            ));
        }
        let table = extended_offset_table(object, self.spans().len())
            .filter(|_| self.index.method == Some(FrameIndexMethod::Eot));
        for tag in [
            tags::EXTENDED_OFFSET_TABLE,
            tags::EXTENDED_OFFSET_TABLE_LENGTHS,
        ] {
            object.remove_element(tag);
        }
        let Some((_, mut lengths)) = table else {
            return;
        };
        for (tile, stream) in &self.streams {
            lengths[*tile] = stream.len() as u64;
        }
        for (tag, values) in [
            (tags::EXTENDED_OFFSET_TABLE, self.offsets()),
            (tags::EXTENDED_OFFSET_TABLE_LENGTHS, lengths),
        ] {
            let values = PrimitiveValue::U64(values.into());
            object.put(DataElement::new(tag, VR::OV, values));
        }
    }

    fn write<R: Read + Seek, W: Write>(
        &self,
        source: &mut R,
        out: W,
        object: &DefaultDicomObject,
        options: &WsiEditOptions,
    ) -> Result<(), ApiError> {
        let encapsulated = self.index.method != Some(FrameIndexMethod::Native);
        object.write_all_with_pixel_data(out, |writer, _| {
            if !encapsulated {
                let length: u64 = self.lengths().sum();
                write_native_header(writer, self.pixel_vr, length)?;
                for (tile, span) in self.spans().iter().enumerate() {
                    let mut bytes = read_span(source, *span)?;
                    self.paint(&mut bytes, tile, options.redact_color)?;
                    write_raw(writer, &bytes)?;
                }
                return write_raw(writer, &[0][..(length % 2) as usize]);
            }
            let offsets = if self.has_offsets {
                let offsets = self.offsets().into_iter().map(u32::try_from);
                // No table is as good as one: the offsets of 4 GiB and more don't fit in it.
                offsets.collect::<Result<Vec<u32>, _>>().unwrap_or_default()
            } else {
                Vec::new()
            };
            begin_fragments(writer, offsets)?;
            for (tile, (offset, length)) in self.spans().iter().enumerate() {
                let Some(stream) = self.streams.get(&tile) else {
                    copy_range(source, writer, *offset, *length)?;
                    continue;
                };
                let padded = stream.len().next_multiple_of(2);
                write_raw(writer, &fragment_header(padded))?;
                write_raw(writer, stream)?;
                write_raw(writer, &[0][..padded - stream.len()])?;
            }
            write_token(writer, DataToken::SequenceEnd)
        })
    }
}

/// What was done to an instance, and the new file, or `None` where it is dropped.
pub type EditedWsiBytes = (WsiEditReport, Option<Vec<u8>>);

/// [`plan_wsi_edit`] and [`edit_wsi_instance`] for files in memory. The result has one entry per
/// input.
pub fn edit_wsi_bytes<B: AsRef<[u8]>>(
    inputs: &[B],
    options: &WsiEditOptions,
) -> Result<Vec<EditedWsiBytes>, ApiError> {
    let headers = inputs
        .iter()
        .map(|bytes| {
            OpenFileOptions::new()
                .read_preamble(ReadPreamble::Always)
                .read_until(Tag(0x7FDF, 0xFFFF))
                .from_reader(Cursor::new(bytes.as_ref()))
                .or_else(|_| read_dicom_bytes(bytes.as_ref()))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let headers: Vec<&DefaultDicomObject> = headers.iter().collect();
    plan_wsi_edit(&headers, options)?
        .iter()
        .map(|plan| {
            let at = plan.input_index;
            if plan.dropped {
                return Ok((plan.report(headers[at], options), None));
            }
            let mut out = Vec::new();
            let mut source = Cursor::new(inputs[at].as_ref());
            let report = edit_wsi_instance(&mut source, &mut out, plan, options)?;
            Ok((report, Some(out)))
        })
        .collect()
}

/// [`plan_wsi_edit`] and [`edit_wsi_instance`] for the files of a slide. The outputs go to
/// `output_dir`, which is made if it isn't there, under the names of the inputs. They all appear
/// at the end, or on an error none does. An input is never changed or deleted; the folder of an
/// input is refused as the output, as is a name that two inputs share. Nothing is replaced: a file
/// that is there already is an error, for a dropped image too, whose earlier copy would stay.
#[cfg(not(target_arch = "wasm32"))]
pub fn edit_wsi_files<P: AsRef<Path>>(
    inputs: &[P],
    output_dir: impl AsRef<Path>,
    options: &WsiEditOptions,
) -> Result<Vec<WsiEditReport>, ApiError> {
    use super::streaming_transcode::TempOutputFile;

    let output_dir = output_dir.as_ref();
    if inputs.is_empty() {
        return Err(invalid("no input files"));
    }
    let headers = super::wsi::read_headers(inputs)?;
    let headers: Vec<&DefaultDicomObject> = headers.iter().collect();
    let plans = plan_wsi_edit(&headers, options)?;

    let mut targets: Vec<PathBuf> = Vec::with_capacity(inputs.len());
    for input in inputs {
        let input = input.as_ref();
        let name = input
            .file_name()
            .ok_or_else(|| invalid(format!("{} has no file name", input.display())))?;
        let target = output_dir.join(name);
        if targets.contains(&target) {
            return Err(invalid(format!(
                "two input files have the name {}: their outputs would be the same file",
                Path::new(name).display()
            )));
        }
        targets.push(target);
    }
    std::fs::create_dir_all(output_dir)
        .map_err(|error| ApiError::io(format!("creating {}: {error}", output_dir.display())))?;
    let output_folder = output_dir.canonicalize()?;
    for input in inputs {
        let input_path = input.as_ref();
        let parent = input_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        // Both where the name is and where the file is that a link of this name leads to.
        if parent.canonicalize()? == output_folder
            || input_path.canonicalize()?.parent() == Some(output_folder.as_path())
        {
            return Err(invalid(format!(
                "the output folder is the one of the input {}: give another",
                input.as_ref().display()
            )));
        }
    }
    for target in &targets {
        if target.symlink_metadata().is_ok() {
            return Err(invalid(format!(
                "{} exists already: give an output folder without it",
                target.display()
            )));
        }
    }

    let mut done = Vec::new();
    for (plan, target) in plans.iter().zip(&targets) {
        let input = inputs[plan.input_index].as_ref();
        let named = |error: ApiError| ApiError {
            message: format!("{}: {}", input.display(), error.message),
            ..error
        };
        let mut report = plan.report(headers[plan.input_index], options);
        let mut written = None;
        if !plan.dropped {
            let mut source = std::fs::File::open(input).map_err(|error| named(error.into()))?;
            let mut temp = TempOutputFile::create_next_to(target)?;
            let mut out = std::io::BufWriter::with_capacity(1 << 18, temp.file_mut());
            report = edit_wsi_instance(&mut source, &mut out, plan, options).map_err(named)?;
            out.flush().map_err(|error| named(error.into()))?;
            drop(out);
            report.output = Some(target.display().to_string());
            written = Some((temp, target));
        }
        report.input = Some(input.display().to_string());
        done.push((report, written));
    }
    let mut reports = Vec::with_capacity(done.len());
    let mut files = Vec::new();
    for (report, written) in done {
        files.extend(written);
        reports.push(report);
    }
    // An empty file takes each name just before, so that none which appeared meanwhile is replaced.
    let mut ours: Vec<&PathBuf> = Vec::new();
    let put_in_place = || -> Result<(), ApiError> {
        for (temp, target) in files {
            std::fs::File::create_new(target)
                .map_err(|error| ApiError::io(format!("creating {}: {error}", target.display())))?;
            ours.push(target);
            temp.persist(target)?;
        }
        Ok(())
    };
    if let Err(mut error) = put_in_place() {
        for target in ours {
            if let Err(left) = std::fs::remove_file(target) {
                let note = format!("; {} could not be removed: {left}", target.display());
                error.message.push_str(&note);
            }
        }
        return Err(error);
    }
    Ok(reports)
}

/// The reports as JSON, the same from the command line and every binding: `{"files": [...]}`, in
/// the order of the inputs.
pub fn wsi_edit_report_json(reports: &[WsiEditReport]) -> serde_json::Value {
    let files: Vec<serde_json::Value> = reports
        .iter()
        .map(|report| {
            serde_json::json!({
                "input": report.input,
                "output": report.output,
                "inputIndex": report.input_index,
                "kind": report.kind.as_str(),
                "dropped": report.dropped,
                "tiles": report.tiles,
                "tilesRedacted": report.tiles_redacted,
                "allTilesEncoded": report.all_tiles_encoded,
                "specimenLabelInImage": report.specimen_label_in_image,
                "notes": report.notes,
            })
        })
        .collect();
    serde_json::json!({ "files": files })
}
