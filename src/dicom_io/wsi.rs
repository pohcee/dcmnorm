//! VL Whole Slide Microscopy Image rendering (SOP class 1.2.840.10008.5.1.4.1.1.77.1.6):
//! stitch the tiles (frames) of one pyramid level into the requested region of the total pixel
//! matrix (`TotalPixelMatrixColumns` x `TotalPixelMatrixRows`), optionally downsampled, picking
//! the pyramid level that best matches the requested output size when several are given.
//!
//! Tile placement (PS3.3 C.8.12.4.1.5 / C.7.6.17.3):
//! - `TILED_FULL`: positions are implied by frame order - column position increases fastest,
//!   then row, then focal plane (`TotalPixelMatrixFocalPlanes`), then optical path.
//! - `TILED_SPARSE`: each frame's position is its per-frame `PlanePositionSlideSequence`
//!   `ColumnPositionInTotalImagePixelMatrix`/`RowPositionInTotalImagePixelMatrix` (1-based).
//!   Focal planes are the distinct `ZOffsetInSlideCoordinateSystem` values (ascending); optical
//!   paths are matched through `OpticalPathIdentificationSequence`: with one optical path every
//!   frame belongs to it, with more a frame is used only when its identifier (per-frame, else
//!   shared) exactly matches the selected path's, and a frame with no identifier is an error
//!   (it can't be assigned to a path). Positions with no tile are
//!   filled with `background_color`; overlapping tiles are allowed (with no downsampling the
//!   later frame wins, when downsampling their samples are averaged).
//!
//! Edge tiles that extend past the matrix are clipped. Only the tiles that intersect the region
//! are decoded (each through the ordinary single-frame decode path, so every transfer syntax and
//! photometric interpretation 2D rendering supports works here too).
//!
//! Coordinates: `RenderPipelineOptions::region` is in BASE level (largest `TotalPixelMatrix
//! Columns`) pixels whichever level renders it; it is mapped to a coarser level by the ratio of
//! the levels' `TotalPixelMatrixColumns`/`Rows`. A region partly outside the matrix is clamped
//! to it; one entirely outside is an error.
//!
//! Layout ([`describe_wsi_layout`]): what a viewer needs to place tiles, from headers alone.
//! Every input is classified by ImageType value 3: LABEL and OVERVIEW images are extras, never
//! levels, whatever the input count; VOLUME, THUMBNAIL (or no value 3) instances are levels,
//! ordered as for [`describe_wsi`]. A TILED_FULL level is described compactly by its tile grid
//! (the frame of any tile follows from the ordering rule above, see [`WsiTileLayout::Full`]),
//! so a 100k x 100k level costs two numbers, not one entry per frame. A TILED_SPARSE level
//! lists every frame with its own pixel position, focal plane and optical path index: an
//! off-grid tile keeps its position and is drawn there, exactly as [`render_wsi`] places it
//! (both go through the same helpers). A level candidate that can't be described - a header
//! that isn't a tiled whole slide level, or a TILED_SPARSE level whose frames can't be placed
//! (too few PerFrameFunctionalGroupsSequence items, a frame with no position or one before the
//! origin, a frame with no path identifier on a slide with several paths, or several paths none
//! of which has an identifier) - is reported in
//! `skipped` with the reason, instead of failing the call; this happens before same-size
//! duplicates are dropped, so a broken instance never displaces a good one. Instances of other
//! optical paths than the base's, over a matrix of the same size (a slide with a file per
//! channel), are `channels`, each a pyramid of its own; [`render_wsi`] doesn't draw them beside
//! the base's: give it the instances of one channel. Only a
//! SeriesInstanceUID mismatch among the level candidates fails the whole call.

use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::{DefaultDicomObject, InMemDicomObject};
#[cfg(not(target_arch = "wasm32"))]
use rayon::prelude::*;

use super::redact::warn_of_boxes_beside;
use super::region::Region;
use super::render::{
    draw_bounding_boxes, encode_rendered_frame, icc_profile_to_srgb_transform, maybe_pad_frame,
    maybe_resize_frame, render_dicom_frame, render_dicom_frame_pixels, resolve_grayscale_invert,
    rgb_to_luma, scale_by_ratio, scale_to_max_dimension, IccTransform, RenderFrameOutput,
    RenderOutputFormat, RenderPipelineOptions, RenderedFramePixels,
};
use super::types::RenderError;

/// Default cap on a stitched output's pixel count (width x height): 100 megapixels.
pub const DEFAULT_WSI_MAX_OUTPUT_PIXELS: u64 = 100_000_000;

/// How a level's frames map onto its total pixel matrix (`DimensionOrganizationType`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WsiDimensionOrganization {
    TiledFull,
    TiledSparse,
}

impl WsiDimensionOrganization {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::TiledFull => "TILED_FULL",
            Self::TiledSparse => "TILED_SPARSE",
        }
    }
}

/// One pyramid level (one WSI instance), described from its header alone.
#[derive(Clone, Debug, PartialEq)]
pub struct WsiLevelInfo {
    /// Position in the pyramid: 0 is the base (largest `TotalPixelMatrixColumns`) level.
    pub index: usize,
    /// Position of this instance in the caller's input list.
    pub input_index: usize,
    pub total_columns: u32,
    pub total_rows: u32,
    /// Tile size: the instance's `Columns` x `Rows`.
    pub tile_columns: u32,
    pub tile_rows: u32,
    pub number_of_frames: usize,
    pub dimension_organization: WsiDimensionOrganization,
    /// `TotalPixelMatrixFocalPlanes` for TILED_FULL; distinct per-frame Z offsets for
    /// TILED_SPARSE.
    pub focal_planes: usize,
    pub optical_paths: usize,
    pub samples_per_pixel: u16,
    pub photometric_interpretation: String,
    pub transfer_syntax_uid: String,
    pub image_type: Vec<String>,
    pub sop_instance_uid: Option<String>,
    pub series_instance_uid: Option<String>,
    /// `PixelSpacing` (row spacing, column spacing) in mm from the shared functional groups.
    pub pixel_spacing_mm: Option<[f64; 2]>,
    /// Base level columns / this level's columns (1.0 for the base level).
    pub downsample: f64,
}

/// Options for [`render_wsi`]. `render` carries the ordinary 2D options that apply to the
/// stitched image: `region` (base level pixels), `output_width`/`output_height`/
/// `scale_max_size`, `pad`/`pad_color`, `bounding_boxes`, `jpeg_quality`, `apply_icc_profile`
/// and, for monochrome slides, `window_center`/`window_width`. `frame_index` and the overlay
/// options are ignored.
#[derive(Clone, Debug)]
pub struct WsiRenderOptions {
    pub render: RenderPipelineOptions,
    /// Fill for positions no tile covers (TILED_SPARSE). Defaults to white.
    pub background_color: [u8; 3],
    /// Force a pyramid level (by [`WsiLevelInfo::index`]) instead of choosing one from the
    /// requested output size.
    pub level: Option<usize>,
    /// 0-based focal plane to render (see [`WsiLevelInfo::focal_planes`]).
    pub focal_plane_index: usize,
    /// 0-based optical path to render, in `OpticalPathSequence` order.
    pub optical_path_index: usize,
    /// Refuse outputs larger than this many pixels (width x height, after `pad`'s square
    /// padding). Defaults to [`DEFAULT_WSI_MAX_OUTPUT_PIXELS`].
    pub max_output_pixels: u64,
}

impl Default for WsiRenderOptions {
    fn default() -> Self {
        Self {
            render: RenderPipelineOptions::default(),
            background_color: [255, 255, 255],
            level: None,
            focal_plane_index: 0,
            optical_path_index: 0,
            max_output_pixels: DEFAULT_WSI_MAX_OUTPUT_PIXELS,
        }
    }
}

/// The stitched image plus what was rendered.
#[derive(Clone, Debug)]
pub struct WsiRenderOutput {
    pub frame: RenderFrameOutput,
    /// The level the stitched pixels came from.
    pub level: WsiLevelInfo,
    /// The rendered region in base level pixels, after clamping to the matrix.
    pub region: Region,
    /// The same region in the chosen level's pixels.
    pub level_region: Region,
    /// How many tiles (frames) were decoded.
    pub tiles_decoded: usize,
}

/// A slide image that isn't a pyramid level (ImageType value 3).
#[derive(Clone, Debug, PartialEq)]
pub enum WsiExtraKind {
    Label,
    Overview,
    /// A small whole-slide image a vendor file keeps beside its pyramid. Only slide files
    /// ([`crate::slide`]) report it as an extra: a DICOM THUMBNAIL instance is a level.
    Thumbnail,
}

impl WsiExtraKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Label => "LABEL",
            Self::Overview => "OVERVIEW",
            Self::Thumbnail => "THUMBNAIL",
        }
    }
}

/// A LABEL or OVERVIEW image of the slide (or, for a slide file, its THUMBNAIL).
#[derive(Clone, Debug, PartialEq)]
pub struct WsiExtraImage {
    pub kind: WsiExtraKind,
    /// Position of this instance in the caller's input list.
    pub input_index: usize,
    /// Empty when the instance has none.
    pub sop_instance_uid: String,
    /// The image's `Columns` x `Rows` (0 when absent).
    pub columns: u32,
    pub rows: u32,
}

/// A level candidate that couldn't be described (it is left out of the layout).
#[derive(Clone, Debug, PartialEq)]
pub struct WsiSkippedInstance {
    pub input_index: usize,
    /// Empty when the instance has none.
    pub sop_instance_uid: String,
    pub reason: String,
}

/// One item of the base level's `OpticalPathSequence`.
#[derive(Clone, Debug, PartialEq)]
pub struct WsiOpticalPathInfo {
    /// `OpticalPathIdentifier`, else the item's 1-based position.
    pub identifier: String,
    pub description: Option<String>,
    pub objective_lens_power: Option<f64>,
    /// Whether the item (or, with no `OpticalPathSequence`, the top level) has an ICC profile.
    pub has_icc_profile: bool,
}

/// One TILED_SPARSE frame: its 0-based position in the level's total pixel matrix and its
/// focal plane / optical path indexes.
#[derive(Clone, Debug, PartialEq)]
pub struct WsiSparseTile {
    /// 0-based frame index.
    pub frame: u32,
    pub column_px: u32,
    pub row_px: u32,
    /// Index into the level's focal planes (ascending Z offset).
    pub focal_plane: u32,
    /// Index into the `OpticalPathSequence`.
    pub optical_path: u32,
}

/// Where a level's tiles are.
#[derive(Clone, Debug, PartialEq)]
pub enum WsiTileLayout {
    /// Every tile of the grid is present; tile (column, row) is at (column x tile_columns,
    /// row x tile_rows) and its frame is
    /// frame = ((optical_path * focal_planes + focal_plane) * tiles_down + row) * tiles_across + column
    Full { tiles_across: u32, tiles_down: u32 },
    /// Every frame with its own position, in frame order. Positions need not be on the grid.
    Sparse { frames: Vec<WsiSparseTile> },
}

/// One pyramid level and its tile layout.
#[derive(Clone, Debug, PartialEq)]
pub struct WsiLevelLayout {
    pub level: WsiLevelInfo,
    pub tiles: WsiTileLayout,
}

impl WsiLevelLayout {
    /// The frame holding grid cell (`column`, `row`) of the given focal plane and optical path,
    /// or `None` when the level has no such tile. For a sparse level this is the last frame
    /// (in frame order) placed exactly at the cell's top-left corner, the one `render_wsi` draws
    /// on top (and the viewer shows): an off-grid frame is never returned (it is listed in
    /// [`WsiTileLayout::Sparse`] at its own position). A sparse lookup scans the level's frames.
    pub fn frame_at(
        &self,
        column: u32,
        row: u32,
        focal_plane: u32,
        optical_path: u32,
    ) -> Option<u32> {
        let level = &self.level;
        match &self.tiles {
            WsiTileLayout::Full {
                tiles_across,
                tiles_down,
            } => {
                if column >= *tiles_across
                    || row >= *tiles_down
                    || focal_plane as usize >= level.focal_planes
                    || optical_path as usize >= level.optical_paths
                {
                    return None;
                }
                let frame = full_frame(
                    u64::from(*tiles_across),
                    u64::from(*tiles_down),
                    level.focal_planes as u64,
                    u64::from(optical_path),
                    u64::from(focal_plane),
                    u64::from(column),
                    u64::from(row),
                )?;
                // A frame past NumberOfFrames doesn't exist, whatever the grid implies.
                if frame >= level.number_of_frames as u64 {
                    return None;
                }
                u32::try_from(frame).ok()
            }
            WsiTileLayout::Sparse { frames } => {
                let column_px = u64::from(column) * u64::from(level.tile_columns);
                let row_px = u64::from(row) * u64::from(level.tile_rows);
                frames
                    .iter()
                    .rev()
                    .find(|tile| {
                        u64::from(tile.column_px) == column_px
                            && u64::from(tile.row_px) == row_px
                            && tile.focal_plane == focal_plane
                            && tile.optical_path == optical_path
                    })
                    .map(|tile| tile.frame)
            }
        }
    }
}

/// Optical paths that a slide keeps in instances of their own (one file per fluorescence
/// channel, for example): their own pyramid, over the same total pixel matrix as the slide's.
#[derive(Clone, Debug, PartialEq)]
pub struct WsiChannelLayout {
    /// Base first. The base is as large as the slide's; a level the slide has can be missing.
    pub levels: Vec<WsiLevelLayout>,
    /// The paths of these levels, which the levels' optical path indexes count from 0.
    pub optical_paths: Vec<WsiOpticalPathInfo>,
}

/// A slide's levels (base first) with their tile layouts, its LABEL/OVERVIEW images, the level
/// candidates that were left out, the base level's optical paths and the pyramids of the optical
/// paths that are in other instances.
#[derive(Clone, Debug, PartialEq)]
pub struct WsiSlideLayout {
    pub levels: Vec<WsiLevelLayout>,
    /// In input order.
    pub extras: Vec<WsiExtraImage>,
    /// In input order.
    pub skipped: Vec<WsiSkippedInstance>,
    /// Empty when there is no level.
    pub optical_paths: Vec<WsiOpticalPathInfo>,
    /// The optical paths that `levels` don't have, in the order of their InstanceNumber. Empty for
    /// most slides.
    pub channels: Vec<WsiChannelLayout>,
}

/// Describes the slide formed by `objects` (any of its instances; headers are enough - pixel
/// data isn't read): see the module docs' "Layout". Unlike [`describe_wsi`], LABEL/OVERVIEW
/// images are always extras (even alone, giving a layout with no levels), and a level candidate
/// that can't be described (its header, or for TILED_SPARSE its frames' placement) is listed
/// in `skipped` instead of failing the call. Level candidates must share one
/// SeriesInstanceUID.
pub fn describe_wsi_layout(objects: &[&DefaultDicomObject]) -> Result<WsiSlideLayout, RenderError> {
    if objects.is_empty() {
        return Err(wsi_error("no input instances"));
    }
    let mut candidates = Vec::new();
    let mut extras = Vec::new();
    let mut skipped = Vec::new();
    for (input_index, object) in objects.iter().enumerate() {
        let image_type = text(object, tags::IMAGE_TYPE);
        let kind = extra_kind(
            image_type
                .as_deref()
                .and_then(|value| value.split('\\').nth(2)),
        );
        if let Some(kind) = kind {
            // A size that doesn't fit 32 bits is unknown (0), never wrapped.
            let size = |tag| {
                uint(object, tag)
                    .and_then(|value| u32::try_from(value).ok())
                    .unwrap_or(0)
            };
            extras.push(WsiExtraImage {
                kind,
                input_index,
                sop_instance_uid: text(object, tags::SOP_INSTANCE_UID).unwrap_or_default(),
                columns: size(tags::COLUMNS),
                rows: size(tags::ROWS),
            });
            continue;
        }
        let described = layout_level_info(object, input_index).and_then(|level| {
            // The tile layout is built per candidate, before the same-size dedup, so a level
            // whose frames can't be placed is skipped and can't displace a good one.
            let tiles = level_tiles(object, &level).map_err(skip_reason)?;
            Ok((level, tiles))
        });
        match described {
            Ok(candidate) => candidates.push(candidate),
            Err(reason) => skipped.push(WsiSkippedInstance {
                input_index,
                sop_instance_uid: text(object, tags::SOP_INSTANCE_UID).unwrap_or_default(),
                reason,
            }),
        }
    }
    check_one_series(candidates.iter().map(|(level, _)| level))?;
    // The base level's optical paths first. A slide can keep each channel in files of its own: the
    // candidates of other paths then make pyramids of their own (`channels`), if they are of the
    // base's size and none of their identifiers is an earlier one's. Such files come in any order
    // (often by UID), so the channels are in that of their InstanceNumber (0 without
    // one, as a viewer sorts a series' instances).
    let first_path = |(level, _): &LevelCandidate| {
        optical_path_infos(objects[level.input_index])
            .into_iter()
            .next()
            .map(|path| path.identifier)
    };
    if candidates
        .windows(2)
        .any(|pair| first_path(&pair[0]) != first_path(&pair[1]))
    {
        candidates.sort_by_cached_key(|(level, _)| {
            text(objects[level.input_index], tags::INSTANCE_NUMBER)
                .and_then(|value| value.trim().parse::<i64>().ok())
                .unwrap_or(0)
        });
    }
    let group = path_group(objects, candidates);
    skipped.extend(group.skipped);
    let (levels, optical_paths) = (group.levels, group.optical_paths);
    let mut channels = Vec::new();
    let mut seen: Vec<String> = optical_paths.iter().map(|p| p.identifier.clone()).collect();
    // Why each is not a level of the base's pyramid, for one that isn't in a channel either.
    let mut left = group.other_paths;
    while !left.is_empty() {
        let reasons: std::collections::HashMap<usize, String> = left
            .iter()
            .map(|((level, _), reason)| (level.input_index, reason.clone()))
            .collect();
        let skip = |level: &WsiLevelInfo| {
            skipped_level(
                level,
                reasons.get(&level.input_index).cloned().unwrap_or_default(),
            )
        };
        let (others, repeats): (Vec<_>, Vec<_>) = left
            .into_iter()
            .map(|(candidate, _)| candidate)
            .partition(|(level, _)| {
                optical_path_infos(objects[level.input_index])
                    .iter()
                    .all(|path| !seen.contains(&path.identifier))
            });
        skipped.extend(repeats.iter().map(|(level, _)| skip(level)));
        if others.is_empty() {
            break;
        }
        let group = path_group(objects, others);
        skipped.extend(group.skipped);
        let is_whole = levels
            .first()
            .zip(group.levels.first())
            .is_some_and(|(base, own)| {
                (base.level.total_columns, base.level.total_rows)
                    == (own.level.total_columns, own.level.total_rows)
            });
        if is_whole {
            seen.extend(group.optical_paths.iter().map(|p| p.identifier.clone()));
            channels.push(WsiChannelLayout {
                levels: group.levels,
                optical_paths: group.optical_paths,
            });
        } else {
            skipped.extend(group.levels.iter().map(|entry| skip(&entry.level)));
        }
        left = group
            .other_paths
            .into_iter()
            .map(|(candidate, reason)| {
                let first = reasons.get(&candidate.0.input_index).cloned();
                (candidate, first.unwrap_or(reason))
            })
            .collect();
    }
    skipped.sort_by_key(|skip| skip.input_index);
    Ok(WsiSlideLayout {
        levels,
        extras,
        skipped,
        optical_paths,
        channels,
    })
}

type LevelCandidate = (WsiLevelInfo, WsiTileLayout);

/// The pyramid of the largest of some level candidates, and those that are not of it.
struct PathGroup {
    levels: Vec<WsiLevelLayout>,
    optical_paths: Vec<WsiOpticalPathInfo>,
    /// Of other optical paths, with the reason they aren't levels of this pyramid.
    other_paths: Vec<(LevelCandidate, String)>,
    skipped: Vec<WsiSkippedInstance>,
}

fn skipped_level(level: &WsiLevelInfo, reason: String) -> WsiSkippedInstance {
    WsiSkippedInstance {
        input_index: level.input_index,
        sop_instance_uid: level.sop_instance_uid.clone().unwrap_or_default(),
        reason,
    }
}

/// A viewer keeps one optical path index and one focal plane index for every level, and a
/// level's index is its position in its own OpticalPathSequence / its own sorted Z offsets: a
/// level whose paths aren't the base's in the base's order, or (both sparse) whose planes aren't
/// the base's first planes, would show another path or plane at its zoom, so it is not of the
/// base's pyramid. Checked before the same-size dedup, so an incompatible candidate never hides a
/// compatible one of its size. The base is the largest candidate (the first given of equal size).
fn path_group(objects: &[&DefaultDicomObject], candidates: Vec<LevelCandidate>) -> PathGroup {
    let mut group = PathGroup {
        levels: Vec::new(),
        optical_paths: Vec::new(),
        other_paths: Vec::new(),
        skipped: Vec::new(),
    };
    let path_ids = |input_index: usize| -> Vec<String> {
        optical_path_infos(objects[input_index])
            .into_iter()
            .map(|path| path.identifier)
            .collect()
    };
    let plane_keys = |level: &WsiLevelInfo| -> Option<Vec<i64>> {
        (level.dimension_organization == WsiDimensionOrganization::TiledSparse)
            .then(|| sorted_focal_planes(objects[level.input_index]))
    };
    let base = candidates
        .iter()
        .map(|(level, _)| level)
        .fold(None::<&WsiLevelInfo>, |best, level| match best {
            Some(b)
                if (b.total_columns, b.total_rows) >= (level.total_columns, level.total_rows) =>
            {
                Some(b)
            }
            _ => Some(level),
        })
        .cloned();
    let Some(base) = base else {
        return group;
    };
    let base_ids = path_ids(base.input_index);
    let base_planes = plane_keys(&base);
    let mut infos = Vec::with_capacity(candidates.len());
    let mut tiles = std::collections::HashMap::with_capacity(candidates.len());
    for (level, level_tiles) in candidates {
        if level.input_index != base.input_index {
            let ids = path_ids(level.input_index);
            if !(ids.len() <= base_ids.len() && ids.iter().zip(&base_ids).all(|(a, b)| a == b)) {
                let reason = format!(
                    "its optical paths ({}) are not the base level's ({}) in the same order",
                    ids.join(", "),
                    base_ids.join(", ")
                );
                group.other_paths.push(((level, level_tiles), reason));
                continue;
            }
            if let (Some(planes), Some(base_planes)) = (&plane_keys(&level), &base_planes) {
                if !(planes.len() <= base_planes.len() && planes[..] == base_planes[..planes.len()])
                {
                    group.skipped.push(skipped_level(
                        &level,
                        "its focal planes (Z offsets) are not the base level's first focal planes"
                            .to_owned(),
                    ));
                    continue;
                }
            }
        }
        tiles.insert(level.input_index, level_tiles);
        infos.push(level);
    }
    group.levels = pyramid_from(infos)
        .into_iter()
        .map(|level| WsiLevelLayout {
            tiles: tiles
                .remove(&level.input_index)
                .expect("every pyramid level comes from a candidate, once"),
            level,
        })
        .collect();
    group.optical_paths = optical_path_infos(objects[base.input_index]);
    group
}

/// The layout as JSON (camelCase), the one shape every binding and the CLI return:
/// `{ levels: [{ level, tiles }], extras, skipped, opticalPaths }`. A level's `tiles` is
/// `{ kind: "full", tilesAcross, tilesDown, frameOrder }` or `{ kind: "sparse", frames }`.
/// Optional values (`description`, `objectiveLensPower`, a level's UIDs and pixel spacing)
/// are left out when absent, and so is `channels: [{ levels, opticalPaths }]` when there are none.
pub fn wsi_layout_json(layout: &WsiSlideLayout) -> serde_json::Value {
    use serde_json::{json, Map, Value};
    fn level_json(level: &WsiLevelInfo) -> Value {
        let mut map = Map::new();
        map.insert("index".into(), json!(level.index));
        map.insert("inputIndex".into(), json!(level.input_index));
        map.insert("totalColumns".into(), json!(level.total_columns));
        map.insert("totalRows".into(), json!(level.total_rows));
        map.insert("tileColumns".into(), json!(level.tile_columns));
        map.insert("tileRows".into(), json!(level.tile_rows));
        map.insert("numberOfFrames".into(), json!(level.number_of_frames));
        map.insert(
            "dimensionOrganization".into(),
            json!(level.dimension_organization.as_str()),
        );
        map.insert("focalPlanes".into(), json!(level.focal_planes));
        map.insert("opticalPaths".into(), json!(level.optical_paths));
        map.insert("samplesPerPixel".into(), json!(level.samples_per_pixel));
        map.insert(
            "photometricInterpretation".into(),
            json!(level.photometric_interpretation),
        );
        map.insert("transferSyntaxUid".into(), json!(level.transfer_syntax_uid));
        map.insert("imageType".into(), json!(level.image_type));
        if let Some(uid) = &level.sop_instance_uid {
            map.insert("sopInstanceUid".into(), json!(uid));
        }
        if let Some(uid) = &level.series_instance_uid {
            map.insert("seriesInstanceUid".into(), json!(uid));
        }
        if let Some(spacing) = level.pixel_spacing_mm {
            map.insert("pixelSpacingMm".into(), json!(spacing));
        }
        map.insert("downsample".into(), json!(level.downsample));
        Value::Object(map)
    }
    let levels_json = |levels: &[WsiLevelLayout]| -> Vec<Value> {
        levels.iter()
        .map(|entry| {
            let tiles = match &entry.tiles {
                WsiTileLayout::Full {
                    tiles_across,
                    tiles_down,
                } => json!({
                    "kind": "full",
                    "tilesAcross": tiles_across,
                    "tilesDown": tiles_down,
                    "frameOrder": "((opticalPath*focalPlanes+focalPlane)*tilesDown+row)*tilesAcross+column",
                }),
                WsiTileLayout::Sparse { frames } => json!({
                    "kind": "sparse",
                    "frames": frames
                        .iter()
                        .map(|tile| json!({
                            "frame": tile.frame,
                            "columnPx": tile.column_px,
                            "rowPx": tile.row_px,
                            "focalPlane": tile.focal_plane,
                            "opticalPath": tile.optical_path,
                        }))
                        .collect::<Vec<_>>(),
                }),
            };
            json!({ "level": level_json(&entry.level), "tiles": tiles })
        })
        .collect()
    };
    let extras: Vec<Value> = layout
        .extras
        .iter()
        .map(|extra| {
            json!({
                "kind": extra.kind.as_str(),
                "inputIndex": extra.input_index,
                "sopInstanceUid": extra.sop_instance_uid,
                "columns": extra.columns,
                "rows": extra.rows,
            })
        })
        .collect();
    let skipped: Vec<Value> = layout
        .skipped
        .iter()
        .map(|item| {
            json!({
                "inputIndex": item.input_index,
                "sopInstanceUid": item.sop_instance_uid,
                "reason": item.reason,
            })
        })
        .collect();
    let paths_json = |paths: &[WsiOpticalPathInfo]| -> Vec<Value> {
        paths
            .iter()
            .map(|path| {
                let mut map = Map::new();
                map.insert("identifier".into(), json!(path.identifier));
                if let Some(description) = &path.description {
                    map.insert("description".into(), json!(description));
                }
                if let Some(power) = path.objective_lens_power {
                    map.insert("objectiveLensPower".into(), json!(power));
                }
                map.insert("hasIccProfile".into(), json!(path.has_icc_profile));
                Value::Object(map)
            })
            .collect()
    };
    let mut slide = json!({
        "levels": levels_json(&layout.levels),
        "extras": extras,
        "skipped": skipped,
        "opticalPaths": paths_json(&layout.optical_paths),
    });
    if !layout.channels.is_empty() {
        slide["channels"] = layout
            .channels
            .iter()
            .map(|channel| {
                json!({
                    "levels": levels_json(&channel.levels),
                    "opticalPaths": paths_json(&channel.optical_paths),
                })
            })
            .collect();
    }
    slide
}

/// [`describe_wsi_layout`] for files, reading only each file's header (up to PixelData).
#[cfg(not(target_arch = "wasm32"))]
pub fn describe_wsi_layout_files<P: AsRef<std::path::Path>>(
    paths: &[P],
) -> Result<WsiSlideLayout, RenderError> {
    let headers = read_headers(paths)?;
    let refs: Vec<&DefaultDicomObject> = headers.iter().collect();
    describe_wsi_layout(&refs)
}

/// Whether `object` is a VL Whole Slide Microscopy Image.
pub fn is_whole_slide_object(object: &DefaultDicomObject) -> bool {
    let sop_class = object
        .get(tags::SOP_CLASS_UID)
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim_end_matches(['\0', ' ']).to_owned())
        .unwrap_or_else(|| {
            object
                .meta()
                .media_storage_sop_class_uid()
                .trim_end_matches(['\0', ' '])
                .to_owned()
        });
    sop_class == uids::VL_WHOLE_SLIDE_MICROSCOPY_IMAGE_STORAGE
}

/// Describes the pyramid formed by `objects` (one per level; headers are enough - pixel data
/// isn't read): the levels sorted base first. Non-pyramid instances (ImageType value 3 LABEL or
/// OVERVIEW) are skipped when there is more than one input; same-size duplicates keep the
/// first. All inputs must share one SeriesInstanceUID.
pub fn describe_wsi(objects: &[&DefaultDicomObject]) -> Result<Vec<WsiLevelInfo>, RenderError> {
    build_pyramid(objects)
}

/// Stitches the requested region (default: the whole slide) of the pyramid `objects` into one
/// image. See the module docs and [`WsiRenderOptions`].
pub fn render_wsi(
    objects: &[&DefaultDicomObject],
    output_format: RenderOutputFormat,
    options: &WsiRenderOptions,
) -> Result<WsiRenderOutput, RenderError> {
    let levels = build_pyramid(objects)?;
    let plan = plan_render(&levels, options)?;
    let object = objects[plan.level.input_index];
    render_planned(object, plan, output_format, options)
}

/// [`describe_wsi`] for files, reading only each file's header (up to PixelData).
#[cfg(not(target_arch = "wasm32"))]
pub fn describe_wsi_files<P: AsRef<std::path::Path>>(
    paths: &[P],
) -> Result<Vec<WsiLevelInfo>, RenderError> {
    let headers = read_headers(paths)?;
    let refs: Vec<&DefaultDicomObject> = headers.iter().collect();
    build_pyramid(&refs)
}

/// [`render_wsi`] for files: reads every file's header to choose the level, then reads only the
/// chosen level's file in full.
#[cfg(not(target_arch = "wasm32"))]
pub fn render_wsi_files<P: AsRef<std::path::Path>>(
    paths: &[P],
    output_format: RenderOutputFormat,
    options: &WsiRenderOptions,
) -> Result<WsiRenderOutput, RenderError> {
    let headers = read_headers(paths)?;
    let refs: Vec<&DefaultDicomObject> = headers.iter().collect();
    let levels = build_pyramid(&refs)?;
    let plan = plan_render(&levels, options)?;
    let path = paths[plan.level.input_index].as_ref();
    let object = super::io::read_dicom_file(path)
        .map_err(|error| RenderError::WholeSlide(format!("reading {}: {error}", path.display())))?;
    render_planned(&object, plan, output_format, options)
}

/// Whether the file at `path` is a VL Whole Slide Microscopy Image, from its header alone.
#[cfg(not(target_arch = "wasm32"))]
pub fn is_whole_slide_file(path: impl AsRef<std::path::Path>) -> bool {
    read_header(path.as_ref())
        .map(|object| is_whole_slide_object(&object))
        .unwrap_or(false)
}

#[cfg(not(target_arch = "wasm32"))]
fn read_header(path: &std::path::Path) -> Result<DefaultDicomObject, RenderError> {
    // Everything before PixelData: (7FDF,FFFF) is the last tag read, so the read stops at the
    // PixelData element header instead of loading tiles.
    dcmnorm_object::OpenFileOptions::new()
        .read_preamble(dcmnorm_object::ReadPreamble::Always)
        .read_until(dcmnorm_core::Tag(0x7FDF, 0xFFFF))
        .open_file(path)
        .map_err(|error| RenderError::WholeSlide(format!("reading {}: {error}", path.display())))
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn read_headers<P: AsRef<std::path::Path>>(
    paths: &[P],
) -> Result<Vec<DefaultDicomObject>, RenderError> {
    paths
        .iter()
        .map(|path| read_header(path.as_ref()))
        .collect()
}

fn wsi_error(message: impl Into<String>) -> RenderError {
    RenderError::WholeSlide(message.into())
}

pub(super) fn text(object: &InMemDicomObject, tag: dcmnorm_core::Tag) -> Option<String> {
    object
        .get(tag)
        .and_then(|element| element.to_str().ok())
        .map(|value| value.trim_end_matches(['\0', ' ']).trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn uint(object: &InMemDicomObject, tag: dcmnorm_core::Tag) -> Option<u64> {
    object.get(tag).and_then(|element| {
        element.to_int::<u64>().ok().or_else(|| {
            element
                .to_str()
                .ok()
                .and_then(|value| value.split('\\').next()?.trim().parse::<u64>().ok())
        })
    })
}

pub(super) fn float(object: &InMemDicomObject, tag: dcmnorm_core::Tag) -> Option<f64> {
    object.get(tag).and_then(|element| {
        element.to_float64().ok().or_else(|| {
            element
                .to_str()
                .ok()
                .and_then(|value| value.split('\\').next()?.trim().parse::<f64>().ok())
        })
    })
}

pub(super) fn first_item(
    object: &InMemDicomObject,
    tag: dcmnorm_core::Tag,
) -> Option<&InMemDicomObject> {
    object.get(tag)?.value().items()?.first()
}

fn items(object: &InMemDicomObject, tag: dcmnorm_core::Tag) -> &[InMemDicomObject] {
    object
        .get(tag)
        .and_then(|element| element.value().items())
        .unwrap_or(&[])
}

fn optical_path_identifiers(object: &InMemDicomObject) -> Vec<String> {
    items(object, tags::OPTICAL_PATH_SEQUENCE)
        .iter()
        .map(|item| text(item, tags::OPTICAL_PATH_IDENTIFIER).unwrap_or_default())
        .collect()
}

/// A frame's optical path identifier: per-frame first, then shared.
fn frame_optical_path(object: &InMemDicomObject, frame_index: usize) -> Option<String> {
    let lookup = |group: &InMemDicomObject| {
        first_item(group, tags::OPTICAL_PATH_IDENTIFICATION_SEQUENCE)
            .and_then(|item| text(item, tags::OPTICAL_PATH_IDENTIFIER))
    };
    items(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
        .get(frame_index)
        .and_then(lookup)
        .or_else(|| first_item(object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE).and_then(lookup))
}

/// The ICC profile of the optical path that frame `frame_index` of a whole slide image belongs
/// to: TILED_FULL frames are ordered path, focal plane, row, column, so the path is
/// `frame / (focal planes * tiles across * tiles down)`; a TILED_SPARSE frame names its path by
/// identifier. `None` when the object is not a whole slide image, has a top-level profile of its
/// own, or the path has none.
pub(crate) fn wsi_frame_icc_profile(
    object: &InMemDicomObject,
    frame_index: usize,
) -> Option<Vec<u8>> {
    let sop_class = text(object, tags::SOP_CLASS_UID)?;
    if sop_class.trim_end_matches(['\0', ' ']) != uids::VL_WHOLE_SLIDE_MICROSCOPY_IMAGE_STORAGE
        || object.get(tags::ICC_PROFILE).is_some()
    {
        return None;
    }
    let paths = items(object, tags::OPTICAL_PATH_SEQUENCE);
    let path = match dimension_organization(object) {
        WsiDimensionOrganization::TiledFull => {
            let tile_columns = uint(object, tags::COLUMNS)?.max(1);
            let tile_rows = uint(object, tags::ROWS)?.max(1);
            let across = uint(object, tags::TOTAL_PIXEL_MATRIX_COLUMNS)
                .unwrap_or(tile_columns)
                .div_ceil(tile_columns);
            let down = uint(object, tags::TOTAL_PIXEL_MATRIX_ROWS)
                .unwrap_or(tile_rows)
                .div_ceil(tile_rows);
            let planes = uint(object, tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES)
                .unwrap_or(1)
                .max(1);
            let frame = u64::try_from(frame_index).ok()?;
            usize::try_from(full_frame_path(across, down, planes, frame)?).ok()?
        }
        WsiDimensionOrganization::TiledSparse => {
            if paths.len() < 2 {
                0
            } else {
                let actual = frame_optical_path(object, frame_index)?;
                optical_path_identifiers(object)
                    .iter()
                    .position(|id| !id.is_empty() && *id == actual)?
            }
        }
    };
    let profile = paths.get(path)?.get(tags::ICC_PROFILE)?;
    profile.to_bytes().ok().map(|bytes| bytes.to_vec())
}

/// One frame's 0-based (column, row) position and Z offset from its per-frame
/// PlanePositionSlideSequence.
fn sparse_position(item: &InMemDicomObject) -> Option<(i64, i64, Option<f64>)> {
    let position = first_item(item, tags::PLANE_POSITION_SLIDE_SEQUENCE)?;
    let column = position
        .get(tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX)?
        .to_int::<i64>()
        .ok()?;
    let row = position
        .get(tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX)?
        .to_int::<i64>()
        .ok()?;
    let z = float(position, tags::Z_OFFSET_IN_SLIDE_COORDINATE_SYSTEM);
    Some((column - 1, row - 1, z))
}

fn z_key(z: Option<f64>) -> i64 {
    // Group Z offsets (mm) at nanometer resolution so float noise doesn't split a focal plane.
    z.map(|value| (value * 1e6).round() as i64).unwrap_or(0)
}

fn sorted_focal_planes(object: &InMemDicomObject) -> Vec<i64> {
    let mut keys: Vec<i64> = items(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
        .iter()
        .filter_map(sparse_position)
        .map(|(_, _, z)| z_key(z))
        .collect();
    keys.sort_unstable();
    keys.dedup();
    if keys.is_empty() {
        keys.push(0);
    }
    keys
}

fn dimension_organization(object: &InMemDicomObject) -> WsiDimensionOrganization {
    match text(object, tags::DIMENSION_ORGANIZATION_TYPE).as_deref() {
        Some("TILED_SPARSE") => WsiDimensionOrganization::TiledSparse,
        Some("TILED_FULL") => WsiDimensionOrganization::TiledFull,
        // Not declared: per-frame positions mean sparse, otherwise assume the implied layout.
        _ => {
            let has_positions = items(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
                .first()
                .and_then(sparse_position)
                .is_some();
            if has_positions {
                WsiDimensionOrganization::TiledSparse
            } else {
                WsiDimensionOrganization::TiledFull
            }
        }
    }
}

fn level_info(
    object: &DefaultDicomObject,
    input_index: usize,
) -> Result<WsiLevelInfo, RenderError> {
    let sop_instance_uid = text(object, tags::SOP_INSTANCE_UID);
    let name = sop_instance_uid
        .clone()
        .unwrap_or_else(|| format!("input {input_index}"));
    // Every size is 16 or 32 bits in the standard: a wider value is refused, never wrapped to a
    // smaller one (which would put the level at the wrong scale).
    let size = |tag, keyword: &str| -> Result<Option<u32>, RenderError> {
        uint(object, tag)
            .map(|value| {
                u32::try_from(value)
                    .map_err(|_| wsi_error(format!("{name} has {keyword} {value}, past 32 bits")))
            })
            .transpose()
    };
    let tile_columns = size(tags::COLUMNS, "Columns")?
        .ok_or_else(|| wsi_error(format!("{name} has no Columns")))?;
    let tile_rows =
        size(tags::ROWS, "Rows")?.ok_or_else(|| wsi_error(format!("{name} has no Rows")))?;
    let number_of_frames = usize::try_from(uint(object, tags::NUMBER_OF_FRAMES).unwrap_or(1))
        .map_err(|_| {
            wsi_error(format!(
                "{name} has more frames than this platform can index"
            ))
        })?;
    // A single-frame image without the tiled attributes is its own (one tile) total matrix.
    let total_columns =
        size(tags::TOTAL_PIXEL_MATRIX_COLUMNS, "TotalPixelMatrixColumns")?.unwrap_or(tile_columns);
    let total_rows =
        size(tags::TOTAL_PIXEL_MATRIX_ROWS, "TotalPixelMatrixRows")?.unwrap_or(tile_rows);
    if tile_columns == 0 || tile_rows == 0 || total_columns == 0 || total_rows == 0 {
        return Err(wsi_error(format!(
            "{name} has an empty tile or total pixel matrix"
        )));
    }
    let organization = dimension_organization(object);
    let focal_planes = match organization {
        WsiDimensionOrganization::TiledFull => uint(object, tags::TOTAL_PIXEL_MATRIX_FOCAL_PLANES)
            .unwrap_or(1)
            .max(1) as usize,
        WsiDimensionOrganization::TiledSparse => sorted_focal_planes(object).len(),
    };
    let optical_paths = uint(object, tags::NUMBER_OF_OPTICAL_PATHS)
        .map(|value| value as usize)
        .unwrap_or_else(|| optical_path_identifiers(object).len())
        .max(1);
    let pixel_spacing_mm = first_item(object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE)
        .and_then(|group| first_item(group, tags::PIXEL_MEASURES_SEQUENCE))
        .and_then(|measures| text(measures, tags::PIXEL_SPACING))
        .and_then(|value| {
            let parts: Vec<f64> = value
                .split('\\')
                .filter_map(|part| part.trim().parse::<f64>().ok())
                .collect();
            // NaN or infinite spacing (DS text such as "NaN") is no spacing: absent, as without PixelSpacing.
            (parts.len() == 2 && parts.iter().all(|part| part.is_finite()))
                .then(|| [parts[0], parts[1]])
        });
    Ok(WsiLevelInfo {
        index: 0,
        input_index,
        total_columns,
        total_rows,
        tile_columns,
        tile_rows,
        number_of_frames,
        dimension_organization: organization,
        focal_planes,
        optical_paths,
        samples_per_pixel: uint(object, tags::SAMPLES_PER_PIXEL).unwrap_or(1) as u16,
        photometric_interpretation: text(object, tags::PHOTOMETRIC_INTERPRETATION)
            .unwrap_or_else(|| "MONOCHROME2".to_owned()),
        transfer_syntax_uid: object
            .meta()
            .transfer_syntax()
            .trim_end_matches(['\0', ' '])
            .to_owned(),
        image_type: text(object, tags::IMAGE_TYPE)
            .map(|value| value.split('\\').map(|v| v.trim().to_owned()).collect())
            .unwrap_or_default(),
        sop_instance_uid,
        series_instance_uid: text(object, tags::SERIES_INSTANCE_UID),
        pixel_spacing_mm,
        downsample: 1.0,
    })
}

/// The extra image kind ImageType value 3 names (trimmed, any case), or `None` for a level.
/// The one rule for both [`describe_wsi`] and [`describe_wsi_layout`].
pub(super) fn extra_kind(value3: Option<&str>) -> Option<WsiExtraKind> {
    match value3?.trim().to_ascii_uppercase().as_str() {
        "LABEL" => Some(WsiExtraKind::Label),
        "OVERVIEW" => Some(WsiExtraKind::Overview),
        _ => None,
    }
}

fn build_pyramid(objects: &[&DefaultDicomObject]) -> Result<Vec<WsiLevelInfo>, RenderError> {
    if objects.is_empty() {
        return Err(wsi_error("no input instances"));
    }
    let mut levels = Vec::with_capacity(objects.len());
    for (input_index, object) in objects.iter().enumerate() {
        levels.push(level_info(object, input_index)?);
    }
    if levels.len() > 1 {
        check_one_series(&levels)?;
        // LABEL / OVERVIEW images share the series but aren't pyramid levels.
        levels.retain(|level| extra_kind(level.image_type.get(2).map(String::as_str)).is_none());
        if levels.is_empty() {
            return Err(wsi_error(
                "none of the inputs is a pyramid level (all are LABEL/OVERVIEW images)",
            ));
        }
    }
    Ok(pyramid_from(levels))
}

pub(super) fn check_one_series<'a>(
    levels: impl IntoIterator<Item = &'a WsiLevelInfo>,
) -> Result<(), RenderError> {
    let mut levels = levels.into_iter();
    let Some(first) = levels.next() else {
        return Ok(());
    };
    if levels.any(|level| level.series_instance_uid != first.series_instance_uid) {
        return Err(wsi_error(
            "the inputs belong to different series; pass the levels of one pyramid",
        ));
    }
    Ok(())
}

/// Orders levels base first (stable, so of two same-size instances the first given wins),
/// drops same-size duplicates and sets each level's `index` and `downsample`.
fn pyramid_from(mut levels: Vec<WsiLevelInfo>) -> Vec<WsiLevelInfo> {
    levels.sort_by_key(|level| std::cmp::Reverse((level.total_columns, level.total_rows)));
    levels.dedup_by(|b, a| a.total_columns == b.total_columns && a.total_rows == b.total_rows);
    let Some(base_columns) = levels.first().map(|base| f64::from(base.total_columns)) else {
        return levels;
    };
    for (index, level) in levels.iter_mut().enumerate() {
        level.index = index;
        level.downsample = base_columns / f64::from(level.total_columns);
    }
    levels
}

/// A level's tile layout: its grid for TILED_FULL, every frame for TILED_SPARSE.
fn level_tiles(
    object: &InMemDicomObject,
    level: &WsiLevelInfo,
) -> Result<WsiTileLayout, RenderError> {
    Ok(match level.dimension_organization {
        WsiDimensionOrganization::TiledFull => WsiTileLayout::Full {
            tiles_across: level.total_columns.div_ceil(level.tile_columns),
            tiles_down: level.total_rows.div_ceil(level.tile_rows),
        },
        WsiDimensionOrganization::TiledSparse => WsiTileLayout::Sparse {
            frames: sparse_tiles(object, level)?,
        },
    })
}

/// A [`WsiSkippedInstance::reason`]: the error's message without the "whole slide image"
/// prefix.
fn skip_reason(error: RenderError) -> String {
    match error {
        RenderError::WholeSlide(message) => message,
        other => other.to_string(),
    }
}

/// [`level_info`] for a layout level candidate, which must also be a whole slide image and,
/// when it has more than one frame, declare its total pixel matrix (a multi-frame instance
/// without one can't be tiled; a single-frame one is its own one-tile matrix, as for render).
pub(super) fn layout_level_info(
    object: &DefaultDicomObject,
    input_index: usize,
) -> Result<WsiLevelInfo, String> {
    let name =
        text(object, tags::SOP_INSTANCE_UID).unwrap_or_else(|| format!("input {input_index}"));
    if !is_whole_slide_object(object) {
        return Err(format!("{name} is not a VL Whole Slide Microscopy Image"));
    }
    let level = level_info(object, input_index).map_err(skip_reason)?;
    if level.number_of_frames > 1 {
        for (tag, keyword) in [
            (tags::TOTAL_PIXEL_MATRIX_COLUMNS, "TotalPixelMatrixColumns"),
            (tags::TOTAL_PIXEL_MATRIX_ROWS, "TotalPixelMatrixRows"),
        ] {
            if uint(object, tag).is_none() {
                return Err(format!(
                    "{name} has {} frames but no {keyword}",
                    level.number_of_frames
                ));
            }
        }
    }
    Ok(level)
}

/// The `OpticalPathSequence` items of `object` (one path from the top level without one).
fn optical_path_infos(object: &InMemDicomObject) -> Vec<WsiOpticalPathInfo> {
    let path_items = items(object, tags::OPTICAL_PATH_SEQUENCE);
    if path_items.is_empty() {
        return vec![WsiOpticalPathInfo {
            identifier: "1".to_owned(),
            description: None,
            objective_lens_power: None,
            has_icc_profile: object.get(tags::ICC_PROFILE).is_some(),
        }];
    }
    path_items
        .iter()
        .enumerate()
        .map(|(index, item)| WsiOpticalPathInfo {
            identifier: text(item, tags::OPTICAL_PATH_IDENTIFIER)
                .unwrap_or_else(|| (index + 1).to_string()),
            description: text(item, tags::OPTICAL_PATH_DESCRIPTION),
            objective_lens_power: float(item, tags::OBJECTIVE_LENS_POWER)
                .filter(|power| power.is_finite()),
            has_icc_profile: item.get(tags::ICC_PROFILE).is_some(),
        })
        .collect()
}

/// The TILED_FULL frame of tile (`column`, `row`) of focal plane `plane` and optical path
/// `path` (see [`WsiTileLayout::Full`]); `None` on overflow.
fn full_frame(
    tiles_across: u64,
    tiles_down: u64,
    focal_planes: u64,
    path: u64,
    plane: u64,
    column: u64,
    row: u64,
) -> Option<u64> {
    path.checked_mul(focal_planes)?
        .checked_add(plane)?
        .checked_mul(tiles_down)?
        .checked_add(row)?
        .checked_mul(tiles_across)?
        .checked_add(column)
}

/// The optical path of TILED_FULL frame `frame`: the inverse of [`full_frame`] for the path,
/// whose frames are the `focal_planes x tiles_down x tiles_across` after the previous path's.
/// `None` on overflow or an empty grid.
fn full_frame_path(
    tiles_across: u64,
    tiles_down: u64,
    focal_planes: u64,
    frame: u64,
) -> Option<u64> {
    frame.checked_div(
        focal_planes
            .checked_mul(tiles_down)?
            .checked_mul(tiles_across)?,
    )
}

/// Every TILED_SPARSE frame of `object` with its position, focal plane index (ascending Z
/// offset) and optical path index, in frame order. With one optical path every frame belongs
/// to it; with more, a frame belongs to the first path whose identifier equals its own, a frame
/// matching none belongs to no path (it is left out), and a frame with no identifier is an
/// error. A frame with no position, or one before the matrix's origin, is an error.
fn sparse_tiles(
    object: &InMemDicomObject,
    level: &WsiLevelInfo,
) -> Result<Vec<WsiSparseTile>, RenderError> {
    let per_frame = items(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
    if per_frame.len() < level.number_of_frames {
        return Err(wsi_error(format!(
            "TILED_SPARSE level has {} frames but only {} PerFrameFunctionalGroupsSequence items",
            level.number_of_frames,
            per_frame.len()
        )));
    }
    let planes = sorted_focal_planes(object);
    let path_ids = optical_path_identifiers(object);
    let several_paths = level.optical_paths > 1 || path_ids.len() > 1;
    // With no identifier at all no frame can be given a path (render_wsi refuses every path):
    // the level fails, so it is skipped, rather than described with no tile.
    if several_paths && path_ids.iter().all(|id| id.is_empty()) {
        return Err(wsi_error(format!(
            "TILED_SPARSE level has {} optical paths but no OpticalPathSequence item has an OpticalPathIdentifier, \
             so its frames can't be assigned to a path",
            level.optical_paths.max(path_ids.len())
        )));
    }
    let mut tiles = Vec::with_capacity(level.number_of_frames);
    for (frame_index, item) in per_frame.iter().take(level.number_of_frames).enumerate() {
        let (column, row, z) = sparse_position(item).ok_or_else(|| {
            wsi_error(format!(
                "TILED_SPARSE frame {frame_index} has no PlanePositionSlideSequence column/row position"
            ))
        })?;
        let optical_path = if several_paths {
            let actual = frame_optical_path(object, frame_index).ok_or_else(|| {
                wsi_error(format!(
                    "TILED_SPARSE frame {frame_index} has no OpticalPathIdentificationSequence identifier, \
                     so it can't be assigned to one of the slide's {} optical paths",
                    level.optical_paths.max(path_ids.len())
                ))
            })?;
            match path_ids
                .iter()
                .position(|id| !id.is_empty() && *id == actual)
            {
                Some(index) => index,
                None => continue,
            }
        } else {
            0
        };
        let (Ok(column_px), Ok(row_px)) = (u32::try_from(column), u32::try_from(row)) else {
            return Err(wsi_error(format!(
                "TILED_SPARSE frame {frame_index} is at column {} row {} (1-based), outside the total pixel matrix",
                column + 1,
                row + 1
            )));
        };
        // `planes` holds every frame's key, so the search always succeeds.
        let focal_plane = planes.binary_search(&z_key(z)).unwrap_or(0);
        tiles.push(WsiSparseTile {
            frame: u32::try_from(frame_index)
                .map_err(|_| wsi_error("TILED_SPARSE level has more than 2^32 frames"))?,
            column_px,
            row_px,
            focal_plane: focal_plane as u32,
            optical_path: optical_path as u32,
        });
    }
    Ok(tiles)
}

/// Where every frame of a tiled image lies.
pub(super) struct TilePlaces {
    /// Columns and rows of the whole image.
    pub(super) matrix: (u32, u32),
    /// Columns and rows of a frame.
    pub(super) tile: (u32, u32),
    /// The column and row that the first pixel of each frame lies on, counted from 0, whatever its
    /// focal plane and optical path.
    pub(super) places: Vec<(i64, i64)>,
}

/// The places of the frames of a tiled image, which a whole slide image is, and others may be; or
/// `None` if each frame is an image of its own. An error if a place can't be told for sure.
pub(super) fn tile_places(object: &DefaultDicomObject) -> Result<Option<TilePlaces>, RenderError> {
    let has = |tag| object.get(tag).is_some();
    let has_matrix = has(tags::TOTAL_PIXEL_MATRIX_COLUMNS) && has(tags::TOTAL_PIXEL_MATRIX_ROWS);
    let declared = text(object, tags::DIMENSION_ORGANIZATION_TYPE).unwrap_or_default();
    let tiled = is_whole_slide_object(object)
        || has(tags::TOTAL_PIXEL_MATRIX_COLUMNS)
        || has(tags::TOTAL_PIXEL_MATRIX_ROWS)
        || declared.starts_with("TILED");
    if !tiled {
        return Ok(None);
    }
    let unknown = |reason: &str| {
        wsi_error(format!(
            "the redaction boxes can't be placed on the tiles of this image: {reason}"
        ))
    };
    let level = level_info(object, 0)?;
    let frames = level.number_of_frames;
    if frames > 1 && !has_matrix {
        return Err(unknown(
            "it has no TotalPixelMatrixColumns or no TotalPixelMatrixRows",
        ));
    }
    let has_tiles = level.total_columns > level.tile_columns || level.total_rows > level.tile_rows;
    if has_tiles && !matches!(declared.as_str(), "" | "TILED_FULL" | "TILED_SPARSE") {
        return Err(unknown(&format!(
            "its total pixel matrix is larger than a frame, but its DimensionOrganizationType is \
             {declared}"
        )));
    }

    let per_frame = items(object, tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE);
    let shared =
        first_item(object, tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE).and_then(sparse_position);
    let given = (0..frames).map(|frame| {
        let own = per_frame.get(frame).and_then(sparse_position);
        own.or(shared).map(|(column, row, _)| (column, row))
    });
    let any_given = shared.is_some() || given.clone().any(|place| place.is_some());
    let places = if declared == "TILED_SPARSE" || (declared != "TILED_FULL" && any_given) {
        given
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| unknown("a frame has no position in the total pixel matrix"))?
    } else {
        // Row by row, and that again for each focal plane and optical path (PS3.3 C.7.6.17.3).
        let across = u64::from(level.total_columns.div_ceil(level.tile_columns));
        let down = u64::from(level.total_rows.div_ceil(level.tile_rows));
        // A part of an image that is in several files says how many frames come before its own.
        let before = uint(object, tags::CONCATENATION_FRAME_OFFSET_NUMBER);
        let is_part = has(tags::CONCATENATION_UID) || has(tags::IN_CONCATENATION_NUMBER);
        if is_part && before.is_none() {
            return Err(unknown(
                "it is a part of a concatenation without a frame offset",
            ));
        }
        if !is_part && before.is_none() && !(frames as u64).is_multiple_of(across * down) {
            return Err(unknown(&format!(
                "{frames} frames do not fill {across} by {down} tiles"
            )));
        }
        let places: Vec<(i64, i64)> = (0..frames as u64)
            .map(|frame| frame.wrapping_add(before.unwrap_or(0)) % (across * down))
            .map(|cell| {
                (
                    (cell % across * u64::from(level.tile_columns)) as i64,
                    (cell / across * u64::from(level.tile_rows)) as i64,
                )
            })
            .collect();
        if given
            .zip(&places)
            .any(|(given, place)| given.is_some_and(|given| given != *place))
        {
            return Err(unknown(
                "it says TILED_FULL, but its frames have other positions",
            ));
        }
        places
    };
    Ok(Some(TilePlaces {
        matrix: (level.total_columns, level.total_rows),
        tile: (level.tile_columns, level.tile_rows),
        places,
    }))
}

struct RenderPlan {
    level: WsiLevelInfo,
    base_region: Region,
    level_region: Region,
    output: (u32, u32),
    /// Source pixels per canvas pixel across and down (see [`Canvas`]).
    decimation: (u32, u32),
}

/// `compute_output_dimensions` for u32 sizes.
fn requested_output(
    width: u32,
    height: u32,
    options: &RenderPipelineOptions,
) -> Result<Option<(u32, u32)>, RenderError> {
    match (
        options.output_width,
        options.output_height,
        options.scale_max_size,
    ) {
        (None, None, None) => Ok(None),
        (Some(w), Some(h), None) => Ok(Some((w, h))),
        (Some(w), None, None) => Ok(Some((w, scale_by_ratio(height, width, w)))),
        (None, Some(h), None) => Ok(Some((scale_by_ratio(width, height, h), h))),
        (None, None, Some(max)) => Ok(Some(scale_to_max_dimension(width, height, max))),
        _ => Err(wsi_error(
            "scale_max_size can't be combined with output_width/output_height",
        )),
    }
}

fn plan_render(
    levels: &[WsiLevelInfo],
    options: &WsiRenderOptions,
) -> Result<RenderPlan, RenderError> {
    let base = &levels[0];
    let full = Region::new(0, 0, base.total_columns, base.total_rows);
    let base_region = options
        .render
        .region
        .unwrap_or(full)
        .clamp_to(u64::from(base.total_columns), u64::from(base.total_rows))?;
    let target = requested_output(base_region.width, base_region.height, &options.render)?;
    if let Some((width, height)) = target {
        if width == 0 || height == 0 {
            return Err(wsi_error("output width/height must be greater than zero"));
        }
    }

    let level = match options.level {
        Some(index) => levels.get(index).ok_or_else(|| {
            wsi_error(format!(
                "level {index} is out of range; the pyramid has {} level(s)",
                levels.len()
            ))
        })?,
        None => match target {
            // The coarsest level that still has (to within a pixel of rounding) at least the
            // output's resolution across the region.
            Some((width, height)) => levels
                .iter()
                .rev()
                .find(|level| {
                    let columns = f64::from(base_region.width) * f64::from(level.total_columns)
                        / f64::from(base.total_columns);
                    let rows = f64::from(base_region.height) * f64::from(level.total_rows)
                        / f64::from(base.total_rows);
                    columns + 1.0 + 1e-9 >= f64::from(width)
                        && rows + 1.0 + 1e-9 >= f64::from(height)
                })
                .unwrap_or(base),
            None => base,
        },
    };

    // Map the base region onto the level, rounding outward so it is fully covered.
    let fx = f64::from(base.total_columns) / f64::from(level.total_columns);
    let fy = f64::from(base.total_rows) / f64::from(level.total_rows);
    let left = (base_region.x as f64 / fx).floor() as i64;
    let top = (base_region.y as f64 / fy).floor() as i64;
    let right = ((base_region.right() as f64 / fx).ceil() as i64)
        .clamp(left + 1, i64::from(level.total_columns));
    let bottom = ((base_region.bottom() as f64 / fy).ceil() as i64)
        .clamp(top + 1, i64::from(level.total_rows));
    let level_region = Region::new(left, top, (right - left) as u32, (bottom - top) as u32);

    let output = target.unwrap_or((level_region.width, level_region.height));
    // Square padding (`pad` with `scale_max_size`) enlarges the final image past `output`, so
    // the limit applies to the padded size.
    let final_size = match options.render.scale_max_size {
        Some(max_dim) if options.render.pad => {
            let side = max_dim.max(output.0).max(output.1);
            (side, side)
        }
        _ => output,
    };
    let pixels = u64::from(final_size.0) * u64::from(final_size.1);
    if final_size.0 > u32::from(u16::MAX)
        || final_size.1 > u32::from(u16::MAX)
        || pixels > options.max_output_pixels
    {
        let padded = if final_size == output {
            String::new()
        } else {
            format!(" ({}x{} before padding)", output.0, output.1)
        };
        return Err(wsi_error(format!(
            "the stitched output would be {}x{} pixels{padded}, over the limit ({} pixels, 65535 per side); \
             request a smaller region or a downsampled output (output_width/output_height/scale_max_size)",
            final_size.0, final_size.1, options.max_output_pixels
        )));
    }

    // Box-average kx x ky source pixels into each canvas pixel while stitching, so a large
    // downsample never materializes the full-resolution region; the final resize to the exact
    // output size then works on a canvas under 2x the output per side. Each axis gets its own
    // factor: one shared factor taken from the less-reduced axis would let an extreme aspect
    // ratio request (say 50000x50000 -> 50000x1) stitch the full region before resizing. So the
    // canvas is bounded by the output (itself within `max_output_pixels`), not by the region.
    let max_side = u32::from(u16::MAX);
    let axis = |region_side: u32, output_side: u32| {
        let k = if target.is_some() {
            (region_side / output_side).max(1)
        } else {
            1
        };
        k.max(region_side.div_ceil(max_side))
    };
    let decimation = (
        axis(level_region.width, output.0),
        axis(level_region.height, output.1),
    );

    Ok(RenderPlan {
        level: level.clone(),
        base_region,
        level_region,
        output,
        decimation,
    })
}

/// Positions (frame index, 0-based column, 0-based row) of the tiles of the chosen focal plane
/// and optical path that intersect `region` (level pixels, within the matrix), in frame order.
fn tile_positions(
    object: &DefaultDicomObject,
    level: &WsiLevelInfo,
    options: &WsiRenderOptions,
    region: Region,
) -> Result<Vec<(usize, i64, i64)>, RenderError> {
    let tile_w = i64::from(level.tile_columns);
    let tile_h = i64::from(level.tile_rows);
    let right = region.right().min(i64::from(level.total_columns));
    let bottom = region.bottom().min(i64::from(level.total_rows));
    let intersects = |column: i64, row: i64| {
        column < right && column + tile_w > region.x && row < bottom && row + tile_h > region.y
    };
    if options.focal_plane_index >= level.focal_planes {
        return Err(wsi_error(format!(
            "focal plane {} is out of range; the level has {} focal plane(s)",
            options.focal_plane_index, level.focal_planes
        )));
    }
    if options.optical_path_index >= level.optical_paths {
        return Err(wsi_error(format!(
            "optical path {} is out of range; the level has {} optical path(s)",
            options.optical_path_index, level.optical_paths
        )));
    }
    match level.dimension_organization {
        WsiDimensionOrganization::TiledFull => {
            let tiles_x = u64::from(level.total_columns.div_ceil(level.tile_columns));
            let tiles_y = u64::from(level.total_rows.div_ceil(level.tile_rows));
            let frame_of = |tx: u64, ty: u64| {
                full_frame(
                    tiles_x,
                    tiles_y,
                    level.focal_planes as u64,
                    options.optical_path_index as u64,
                    options.focal_plane_index as u64,
                    tx,
                    ty,
                )
                .ok_or_else(|| wsi_error("TILED_FULL frame offsets overflow"))
            };
            // One past the plane's last frame.
            let last = frame_of(tiles_x - 1, tiles_y - 1)?
                .checked_add(1)
                .ok_or_else(|| wsi_error("TILED_FULL frame offsets overflow"))?;
            if last > level.number_of_frames as u64 {
                return Err(wsi_error(format!(
                    "TILED_FULL level {}x{} with {}x{} tiles needs {} frames for focal plane {} / optical path {}, but NumberOfFrames is {}",
                    level.total_columns,
                    level.total_rows,
                    level.tile_columns,
                    level.tile_rows,
                    last,
                    options.focal_plane_index,
                    options.optical_path_index,
                    level.number_of_frames
                )));
            }
            // Only the tile index ranges the region touches (the region is inside the matrix,
            // so x, y >= 0), row by row: ascending frame order, as the frames are stored. Every
            // frame index is below `last` <= NumberOfFrames (a usize), so it fits a usize.
            if right <= region.x || bottom <= region.y {
                return Ok(Vec::new());
            }
            let tx_range = (region.x / tile_w) as u64..(right as u64).div_ceil(tile_w as u64);
            let ty_range = (region.y / tile_h) as u64..(bottom as u64).div_ceil(tile_h as u64);
            let mut positions = Vec::new();
            for ty in ty_range {
                for tx in tx_range.clone() {
                    positions.push((
                        frame_of(tx, ty)? as usize,
                        (tx * u64::from(level.tile_columns)) as i64,
                        (ty * u64::from(level.tile_rows)) as i64,
                    ));
                }
            }
            Ok(positions)
        }
        WsiDimensionOrganization::TiledSparse => {
            // With more than one optical path the selected one must be identified, or no
            // frame could be matched to it.
            let path_ids = optical_path_identifiers(object);
            if level.optical_paths > 1 || path_ids.len() > 1 {
                path_ids
                    .get(options.optical_path_index)
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| {
                        wsi_error(format!(
                            "optical path {} has no OpticalPathSequence item with an OpticalPathIdentifier",
                            options.optical_path_index
                        ))
                    })?;
            }
            // The same placement the layout reports ([`sparse_tiles`]), filtered to the
            // selected plane, path and region.
            Ok(sparse_tiles(object, level)?
                .into_iter()
                .filter(|tile| {
                    tile.focal_plane as usize == options.focal_plane_index
                        && tile.optical_path as usize == options.optical_path_index
                        && intersects(i64::from(tile.column_px), i64::from(tile.row_px))
                })
                .map(|tile| {
                    (
                        tile.frame as usize,
                        i64::from(tile.column_px),
                        i64::from(tile.row_px),
                    )
                })
                .collect())
        }
    }
}

/// Monochrome tiles are windowed with ONE mapping for the whole slide (explicit window, else
/// the full BitsStored range), not each tile's own data-driven default - a per-tile automatic
/// window would give every tile different contrast.
struct MonochromeMapping {
    center: Option<f64>,
    width: Option<f64>,
    bits_stored: u32,
    invert: bool,
}

impl MonochromeMapping {
    fn map(&self, value: f64) -> u8 {
        let mapped = match (self.center, self.width) {
            (Some(center), Some(width)) if width > 0.0 => {
                let lower = center - 0.5 - (width - 1.0) / 2.0;
                let upper = center - 0.5 + (width - 1.0) / 2.0;
                if value <= lower {
                    0.0
                } else if value > upper {
                    255.0
                } else {
                    ((value - (center - 0.5)) / (width - 1.0).max(1.0) + 0.5) * 255.0
                }
            }
            _ if self.bits_stored <= 8 => value,
            _ => value * 255.0 / ((1u64 << self.bits_stored.min(32)) - 1) as f64,
        };
        let byte = mapped.round().clamp(0.0, 255.0) as u8;
        if self.invert {
            255 - byte
        } else {
            byte
        }
    }
}

/// ICC color conversion for color tiles. A WSI keeps its ICCProfile in each
/// OpticalPathSequence item rather than at the top level, so the selected optical path's
/// profile is used when it has one, else a top-level ICCProfile. Either is turned into a
/// transform once for the whole stitch, not looked up and parsed again for every tile.
struct TileIcc {
    /// None when ICC is off, there is no profile, or it can't be used.
    transform: Option<IccTransform>,
}

impl TileIcc {
    fn new(object: &DefaultDicomObject, options: &WsiRenderOptions) -> Result<Self, RenderError> {
        if !options.render.apply_icc_profile {
            return Ok(Self { transform: None });
        }
        fn profile_of(owner: &InMemDicomObject) -> Option<std::borrow::Cow<'_, [u8]>> {
            owner
                .get(tags::ICC_PROFILE)
                .and_then(|element| element.to_bytes().ok())
                .filter(|bytes| !bytes.is_empty())
        }
        let profile = items(object, tags::OPTICAL_PATH_SEQUENCE)
            .get(options.optical_path_index)
            .and_then(profile_of)
            .or_else(|| profile_of(object));
        let transform = match profile {
            Some(bytes) => icc_profile_to_srgb_transform(&bytes)?,
            None => None,
        };
        Ok(Self { transform })
    }
}

struct DecodedTile {
    column: i64,
    row: i64,
    width: u32,
    height: u32,
    samples_per_pixel: u16,
    bytes: Vec<u8>,
}

fn decode_tile(
    object: &DefaultDicomObject,
    frame_index: usize,
    column: i64,
    row: i64,
    mono: Option<&MonochromeMapping>,
    icc: &TileIcc,
) -> Result<DecodedTile, RenderError> {
    let tile_options = RenderPipelineOptions {
        frame_index,
        // The profile is applied below, from the transform built once per stitch.
        apply_icc_profile: false,
        show_overlays: false,
        ..Default::default()
    };
    let Some(mapping) = mono else {
        let mut frame = render_dicom_frame_pixels(object, &tile_options)?;
        if let Some(transform) = &icc.transform {
            if frame.samples_per_pixel == 3 && frame.bytes.len().is_multiple_of(3) {
                let _ = transform.transform(&mut frame.bytes);
            }
        }
        return Ok(DecodedTile {
            column,
            row,
            width: u32::from(frame.width),
            height: u32::from(frame.height),
            samples_per_pixel: frame.samples_per_pixel,
            bytes: frame.bytes,
        });
    };
    let raw = render_dicom_frame(object, RenderOutputFormat::Raw, &tile_options)?;
    let signed = object
        .get(tags::PIXEL_REPRESENTATION)
        .and_then(|element| element.to_int::<u16>().ok())
        .unwrap_or(0)
        == 1;
    let bytes = match raw.bits_allocated {
        8 => raw
            .bytes
            .iter()
            .map(|&value| {
                let value = if signed {
                    f64::from(value as i8)
                } else {
                    f64::from(value)
                };
                mapping.map(value)
            })
            .collect(),
        16 => raw
            .bytes
            .chunks_exact(2)
            .map(|pair| {
                let word = u16::from_le_bytes([pair[0], pair[1]]);
                let value = if signed {
                    f64::from(word as i16)
                } else {
                    f64::from(word)
                };
                mapping.map(value)
            })
            .collect(),
        other => return Err(RenderError::UnsupportedBitsAllocated(other)),
    };
    Ok(DecodedTile {
        column,
        row,
        width: u32::from(raw.width),
        height: u32::from(raw.height),
        samples_per_pixel: 1,
        bytes,
    })
}

/// Stitching target: the level region at 1/`kx` resolution across and 1/`ky` down.
struct Canvas {
    region: Region,
    kx: u32,
    ky: u32,
    width: u32,
    height: u32,
    samples: usize,
    background: [u8; 3],
    /// kx == ky == 1: final pixels, background-filled, tiles copied in (later tiles win).
    direct: Vec<u8>,
    /// Otherwise: per-sample sums and per-pixel contribution counts.
    sums: Vec<u64>,
    counts: Vec<u64>,
}

impl Canvas {
    fn new(region: Region, (kx, ky): (u32, u32), samples: usize, background: [u8; 3]) -> Self {
        let width = region.width.div_ceil(kx);
        let height = region.height.div_ceil(ky);
        let pixels = width as usize * height as usize;
        let background = if samples == 1 {
            [rgb_to_luma(background); 3]
        } else {
            background
        };
        let (direct, sums, counts) = if kx == 1 && ky == 1 {
            let mut direct = Vec::with_capacity(pixels * samples);
            for _ in 0..pixels {
                direct.extend_from_slice(&background[..samples]);
            }
            (direct, Vec::new(), Vec::new())
        } else {
            (Vec::new(), vec![0u64; pixels * samples], vec![0u64; pixels])
        };
        Self {
            region,
            kx,
            ky,
            width,
            height,
            samples,
            background,
            direct,
            sums,
            counts,
        }
    }

    /// Adds the part of `tile` inside the region and inside the level's matrix (`matrix_w` x
    /// `matrix_h`, clipping edge tiles' padding).
    fn add(&mut self, tile: &DecodedTile, matrix_w: i64, matrix_h: i64) {
        let x0 = tile.column.max(self.region.x);
        let x1 = (tile.column + i64::from(tile.width))
            .min(self.region.right())
            .min(matrix_w);
        let y0 = tile.row.max(self.region.y);
        let y1 = (tile.row + i64::from(tile.height))
            .min(self.region.bottom())
            .min(matrix_h);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let samples = self.samples;
        let tile_stride = tile.width as usize * samples;
        if self.kx == 1 && self.ky == 1 {
            let row_len = (x1 - x0) as usize * samples;
            for gy in y0..y1 {
                let src =
                    (gy - tile.row) as usize * tile_stride + (x0 - tile.column) as usize * samples;
                let dst = ((gy - self.region.y) as usize * self.width as usize
                    + (x0 - self.region.x) as usize)
                    * samples;
                self.direct[dst..dst + row_len].copy_from_slice(&tile.bytes[src..src + row_len]);
            }
            return;
        }
        let kx = i64::from(self.kx);
        let ky = i64::from(self.ky);
        for gy in y0..y1 {
            let dy = ((gy - self.region.y) / ky) as usize;
            let src_row = (gy - tile.row) as usize * tile_stride;
            for gx in x0..x1 {
                let dx = ((gx - self.region.x) / kx) as usize;
                let pixel = dy * self.width as usize + dx;
                let src = src_row + (gx - tile.column) as usize * samples;
                for sample in 0..samples {
                    self.sums[pixel * samples + sample] += u64::from(tile.bytes[src + sample]);
                }
                self.counts[pixel] += 1;
            }
        }
    }

    fn finish(self) -> RenderedFramePixels {
        let samples = self.samples;
        let bytes = if self.kx == 1 && self.ky == 1 {
            self.direct
        } else {
            let (kx, ky) = (self.kx, self.ky);
            let mut bytes =
                Vec::with_capacity(self.width as usize * self.height as usize * samples);
            // A bin covers up to kx x ky source pixels (each a u32, so that is up to ~2^64), so
            // the background term and rounding are done in u128.
            for dy in 0..self.height {
                let rows = ky.min(self.region.height - dy * ky);
                for dx in 0..self.width {
                    let columns = kx.min(self.region.width - dx * kx);
                    let expected = u128::from(rows) * u128::from(columns);
                    let pixel = dy as usize * self.width as usize + dx as usize;
                    let count = u128::from(self.counts[pixel]);
                    // Uncovered source pixels count as background.
                    let missing = expected.saturating_sub(count);
                    let total = count.max(expected).max(1);
                    for sample in 0..samples {
                        let sum = u128::from(self.sums[pixel * samples + sample])
                            + missing * u128::from(self.background[sample]);
                        bytes.push(((sum + total / 2) / total) as u8);
                    }
                }
            }
            bytes
        };
        RenderedFramePixels {
            width: self.width as u16,
            height: self.height as u16,
            samples_per_pixel: samples as u16,
            bytes,
        }
    }
}

fn render_planned(
    object: &DefaultDicomObject,
    plan: RenderPlan,
    output_format: RenderOutputFormat,
    options: &WsiRenderOptions,
) -> Result<WsiRenderOutput, RenderError> {
    let level = &plan.level;
    let region = plan.level_region;
    let monochrome = level.photometric_interpretation.starts_with("MONOCHROME");
    // Checked up front, from the header: with no tile in the region nothing decodes to say
    // otherwise, and the background fill only has 1 (monochrome) or 3 (color) samples.
    // PALETTE COLOR (1 sample) decodes to RGB.
    let supported = if monochrome {
        level.samples_per_pixel == 1
    } else {
        matches!(level.samples_per_pixel, 1 | 3)
    };
    if !supported {
        return Err(wsi_error(format!(
            "SamplesPerPixel {} is not supported for a {} whole slide image",
            level.samples_per_pixel, level.photometric_interpretation
        )));
    }
    let wanted = tile_positions(object, level, options, region)?;
    let matrix_w = i64::from(level.total_columns);
    let matrix_h = i64::from(level.total_rows);

    let mono = monochrome.then(|| {
        let bits_stored = uint(object, tags::BITS_STORED)
            .or_else(|| uint(object, tags::BITS_ALLOCATED))
            .unwrap_or(8) as u32;
        let (center, width) = match (options.render.window_center, options.render.window_width) {
            (Some(center), Some(width)) => (Some(center), Some(width)),
            _ => super::render::resolve_default_window(object, 0),
        };
        MonochromeMapping {
            center,
            width,
            bits_stored,
            invert: resolve_grayscale_invert(object, &level.photometric_interpretation),
        }
    });

    let icc = if mono.is_some() {
        TileIcc { transform: None }
    } else {
        TileIcc::new(object, options)?
    };
    let decode = |&(frame_index, column, row): &(usize, i64, i64)| {
        decode_tile(object, frame_index, column, row, mono.as_ref(), &icc)
    };
    // Tiles are folded into the canvas as they decode, in frame order (so an overlapping later
    // frame still wins at decimation 1), and the canvas takes its sample count from the first
    // tile. Only one batch of decoded tiles is alive at a time, so peak memory is the canvas
    // plus a batch, not every decoded tile of the region.
    let mut canvas: Option<Canvas> = None;
    let mut fold = |tile: Result<DecodedTile, RenderError>| -> Result<(), RenderError> {
        let tile = tile?;
        let canvas = canvas.get_or_insert_with(|| {
            let samples = if mono.is_some() {
                1
            } else {
                usize::from(tile.samples_per_pixel)
            };
            Canvas::new(region, plan.decimation, samples, options.background_color)
        });
        if usize::from(tile.samples_per_pixel) != canvas.samples {
            return Err(wsi_error("tiles decode to different sample counts"));
        }
        canvas.add(&tile, matrix_w, matrix_h);
        Ok(())
    };
    #[cfg(not(target_arch = "wasm32"))]
    {
        let batch = rayon::current_num_threads().max(1) * 4;
        for chunk in wanted.chunks(batch) {
            let decoded: Vec<Result<DecodedTile, RenderError>> =
                chunk.par_iter().map(decode).collect();
            for tile in decoded {
                fold(tile)?;
            }
        }
    }
    #[cfg(target_arch = "wasm32")]
    for position in &wanted {
        fold(decode(position))?;
    }
    let tiles_decoded = wanted.len();
    let canvas = canvas.unwrap_or_else(|| {
        let samples = if mono.is_some() { 1 } else { 3 };
        Canvas::new(region, plan.decimation, samples, options.background_color)
    });
    let stitched = canvas.finish();

    let resize_options = RenderPipelineOptions {
        output_width: Some(plan.output.0),
        output_height: Some(plan.output.1),
        ..Default::default()
    };
    let mut frame = maybe_resize_frame(stitched, &resize_options)?;
    let boxes = &options.render.bounding_boxes;
    warn_of_boxes_beside(boxes, u32::from(frame.width), u32::from(frame.height));
    draw_bounding_boxes(&mut frame, boxes, options.render.bounding_box_color);
    let frame = maybe_pad_frame(frame, &options.render);
    let encoded = encode_rendered_frame(&frame, output_format, options.render.jpeg_quality)?;
    Ok(WsiRenderOutput {
        frame: encoded,
        level: plan.level,
        region: plan.base_region,
        level_region: plan.level_region,
        tiles_decoded,
    })
}
