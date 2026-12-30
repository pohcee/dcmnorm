//! Volumes and frame stacks assembled from frames decoded one at a time (`FrameDecoder`, or a
//! page's own JPEG decoder), so no whole file is read and no f32 copy of a stack is made just to
//! quantize it:
//!
//! - [`plan_volume_from_headers_bytes`]: `build_volume`'s slice order and geometry from each
//!   file's compact header (the bytes before Pixel Data), with its checks and error messages;
//! - [`pack_stored_layers`]: same-sized layers of stored values, each with its own rescale, packed
//!   with the exact quantization rule of `pack_frame_stack_texture` / `pack_volume_texture`;
//! - [`plan_volume_from_geometry`]: the same plan for slices a caller already holds decoded, and
//!   [`VolumeFramePlan::build_volume`] their `Volume`;
//! - [`finish_volume`]: the f32 `Volume` built from stored layers, desheared and/or downsampled,
//!   then `pack_volume_texture` - what `build_volume_from_bytes` + `pack_volume_texture` give;
//! - [`finished_volume_size`]: how large that texture is, before any frame is decoded.
//!
//! A layer's modality value is `stored * slope + intercept` rounded to f32, exactly as
//! `decode_frame_grayscale_values` (then `as f32`) gives it, so the textures are byte-equal.

#[cfg(not(target_arch = "wasm32"))]
use rayon::prelude::*;

use dcmnorm_dictionary::tags;

use super::io::read_dicom_bytes;
use super::texture_export::{
    downsampled_dims, pack_volume_texture, window_or_range, ContentKind, PackedTexture,
    QuantizeRule, SampleStats, TextureCompression, TextureExportError, TextureMeta,
};
use super::volume::{
    deshear_grid, deshear_if_needed, dot3, extract_file_header, plan_volume_from_headers,
    FileHeader, Volume, VolumeError, VolumePlan,
};

type Vec3 = [f64; 3];

/// Same-sized layers of stored grey samples (little-endian `u16`, or `i16` when signed), layer
/// after layer, each with its own rescale.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredLayers {
    pub width: u32,
    pub height: u32,
    pub depth: u32,
    /// Whether the samples are `i16` (every layer, unless `layer_signed` says per layer).
    pub signed: bool,
    pub slopes: Vec<f64>,
    pub intercepts: Vec<f64>,
    /// Per layer, when the layers mix `u16` and `i16` samples; empty: every layer is `signed`.
    pub layer_signed: Vec<bool>,
}

impl StoredLayers {
    fn layer_is_signed(&self, layer: usize) -> bool {
        self.layer_signed.get(layer).copied().unwrap_or(self.signed)
    }

    /// The plane length, after checking the layers against `samples`.
    fn check(&self, samples: &[u8]) -> Result<usize, TextureExportError> {
        if self.width == 0 || self.height == 0 || self.depth == 0 {
            return Err(TextureExportError::InvalidDimensions);
        }
        let plane = self.width as usize * self.height as usize;
        let expected = plane * self.depth as usize;
        if samples.len() != expected * 2 {
            return Err(TextureExportError::SampleCountMismatch {
                expected,
                found: samples.len() / 2,
            });
        }
        let depth = self.depth as usize;
        for found in [self.slopes.len(), self.intercepts.len()] {
            if found != depth {
                return Err(TextureExportError::SampleCountMismatch {
                    expected: depth,
                    found,
                });
            }
        }
        if !self.layer_signed.is_empty() && self.layer_signed.len() != depth {
            return Err(TextureExportError::SampleCountMismatch {
                expected: depth,
                found: self.layer_signed.len(),
            });
        }
        Ok(plane)
    }

    /// Layer `k`'s modality values (f32), in sample order.
    fn layer_values<'a>(&self, layer: usize, bytes: &'a [u8]) -> impl Iterator<Item = f32> + 'a {
        let signed = self.layer_is_signed(layer);
        let (slope, intercept) = (self.slopes[layer], self.intercepts[layer]);
        bytes.chunks_exact(2).map(move |pair| {
            let stored = if signed {
                f64::from(i16::from_le_bytes([pair[0], pair[1]]))
            } else {
                f64::from(u16::from_le_bytes([pair[0], pair[1]]))
            };
            (stored * slope + intercept) as f32
        })
    }
}

/// `build_volume`'s slice order and geometry, from compact headers only.
#[derive(Clone, Debug, PartialEq)]
pub struct VolumeFramePlan {
    /// `(file, frame)` per volume slice, in slice order; `file` indexes the headers given.
    pub slices: Vec<(usize, usize)>,
    pub width: u32,
    pub height: u32,
    pub depth: u32,
    pub row_spacing_mm: f64,
    pub col_spacing_mm: f64,
    /// The nominal spacing (`Volume::nominal_slice_spacing_mm`).
    pub slice_spacing_mm: f64,
    pub origin: Vec3,
    pub row_dir: Vec3,
    pub col_dir: Vec3,
    pub normal_dir: Vec3,
    /// Gantry tilt: [`finish_volume`] must resample in-plane.
    pub needs_deshear: bool,
    /// Slice gaps differ (`Volume::has_irregular_spacing`): `pack_volume_texture` resamples by
    /// position, so [`finish_volume`] is needed for a uniform lattice.
    pub irregular_spacing: bool,
    /// Each slice's `ImagePositionPatient`, for the deshear.
    pub positions: Vec<Vec3>,
}

impl VolumeFramePlan {
    /// The plan's geometry as a `Volume` holding `samples`.
    fn volume(&self, samples: Vec<f32>) -> Volume {
        let slice_zs = self
            .positions
            .iter()
            .map(|&position| dot3(position, self.normal_dir))
            .collect();
        Volume {
            samples,
            rows: self.height,
            cols: self.width,
            num_slices: self.depth,
            origin: self.origin,
            row_vector: self.row_dir,
            col_vector: self.col_dir,
            slice_normal: self.normal_dir,
            col_spacing_mm: self.col_spacing_mm,
            row_spacing_mm: self.row_spacing_mm,
            slice_zs,
            modality: None,
            frame_of_reference_uid: None,
            series_instance_uid: None,
            study_instance_uid: None,
            gantry_tilt_deg: 0.0,
            desheared: false,
            warning: None,
        }
    }

    /// The volume `build_volume` makes, without its samples: for a sheared stack its Rows and
    /// Columns are the straightened grid's, larger than the plan's.
    pub fn built_geometry(&self) -> Result<Volume, VolumeError> {
        let mut volume = self.volume(Vec::new());
        if let Some(grid) = deshear_grid(&volume, &self.positions)? {
            grid.apply(&mut volume);
        }
        Ok(volume)
    }

    /// The `Volume` of the plan's slices: `samples` are their modality values, slice after slice
    /// in plan order. A sheared stack is desheared, as `build_volume` does.
    pub fn build_volume(
        &self,
        samples: Vec<f32>,
        modality: Option<String>,
    ) -> Result<Volume, VolumeError> {
        let expected = u64::from(self.width) * u64::from(self.height) * u64::from(self.depth);
        if samples.len() as u64 != expected || self.positions.len() != self.depth as usize {
            return Err(VolumeError::InconsistentDimensions);
        }
        let mut volume = self.volume(samples);
        volume.modality = modality;
        deshear_if_needed(&mut volume, &self.positions)?;
        Ok(volume)
    }
}

/// The geometry of same-sized parallel slices whose pixels a caller already holds.
#[derive(Clone, Debug, PartialEq)]
pub struct SliceStackGeometry {
    pub rows: u16,
    pub cols: u16,
    /// Direction as the column index increases (`ImageOrientationPatient[0..3]`).
    pub row_vector: Vec3,
    /// Direction as the row index increases (`ImageOrientationPatient[3..6]`).
    pub col_vector: Vec3,
    /// Each slice's `ImagePositionPatient`, in any order.
    pub positions: Vec<Vec3>,
    pub row_spacing_mm: f64,
    pub col_spacing_mm: f64,
}

/// Largest size or distance (mm) a stack's geometry may have: ten times a patient. Damaged
/// positions would otherwise size the grids of whoever works on the volume.
const MAX_EXTENT_MM: f64 = 20_000.0;

/// `build_volume`'s plan for `geometry`, with its checks and messages: at least two slices at
/// different positions, a deshear that fits. `slices` gives each volume slice's index in
/// `positions` as `frame`. Numbers no header could give (not finite, a spacing of 0, axes that are
/// not at right angles, a stack larger than any patient) are refused here too.
pub fn plan_volume_from_geometry(
    geometry: &SliceStackGeometry,
) -> Result<VolumeFramePlan, VolumeError> {
    if geometry.rows == 0 || geometry.cols == 0 {
        return Err(VolumeError::MissingGeometry("Rows/Columns"));
    }
    let length = |v: Vec3| dot3(v, v).sqrt();
    let (row, col) = (geometry.row_vector, geometry.col_vector);
    let (row_length, col_length) = (length(row), length(col));
    if ![row_length, col_length]
        .iter()
        .all(|&l| l.is_finite() && l > 1e-6)
    {
        return Err(VolumeError::MissingGeometry("ImageOrientationPatient"));
    }
    if (dot3(row, col) / (row_length * col_length)).abs() > 1e-2 {
        return Err(VolumeError::InconsistentGeometry(
            "ImageOrientationPatient's row and column directions are not at right angles"
                .to_owned(),
        ));
    }
    let spacings = [geometry.row_spacing_mm, geometry.col_spacing_mm];
    if !spacings.iter().all(|&s| s.is_finite() && s > 0.0) {
        return Err(VolumeError::MissingGeometry("PixelSpacing"));
    }
    if geometry.positions.iter().flatten().any(|v| !v.is_finite()) {
        return Err(VolumeError::MissingGeometry("ImagePositionPatient"));
    }
    let sizes = [
        f64::from(geometry.rows) * geometry.row_spacing_mm,
        f64::from(geometry.cols) * geometry.col_spacing_mm,
    ];
    if geometry
        .positions
        .iter()
        .flatten()
        .chain(&sizes)
        .any(|v| v.abs() > MAX_EXTENT_MM)
    {
        return Err(VolumeError::InconsistentGeometry(format!(
            "the stack reaches more than {MAX_EXTENT_MM} mm from the origin"
        )));
    }
    let header = FileHeader::from_positions(
        (geometry.rows, geometry.cols),
        (row, col),
        &geometry.positions,
        (geometry.row_spacing_mm, geometry.col_spacing_mm),
    );
    frame_plan(&plan_volume_from_headers(std::slice::from_ref(&header))?)
}

/// `build_volume_from_bytes`'s plan from each file's compact header (`FrameIndex::header`, the
/// bytes before Pixel Data; a whole file is fine too, also one with no File Meta). The same
/// checks with the same messages: consistent Rows/Columns, parallel orientation, at least two
/// distinct positions, a deshear that fits. A header that names a colour
/// PhotometricInterpretation is refused as the decode would refuse it.
pub fn plan_volume_from_headers_bytes(headers: &[&[u8]]) -> Result<VolumeFramePlan, VolumeError> {
    plan_volume_of_frames_from_headers_bytes(headers, &[])
}

/// [`plan_volume_from_headers_bytes`] of some of the frames: `frames[file]` holds the indices
/// (from 0) of that file's frames that are slices of the volume, `None` (or no entry) all of
/// them. For an object that holds several volumes, such as the time points of a perfusion scan.
/// An index past the file's frames is refused.
pub fn plan_volume_of_frames_from_headers_bytes(
    headers: &[&[u8]],
    frames: &[Option<Vec<usize>>],
) -> Result<VolumeFramePlan, VolumeError> {
    if headers.is_empty() {
        return Err(VolumeError::Empty);
    }
    let objects = headers
        .iter()
        .map(read_dicom_bytes)
        .collect::<Result<Vec<_>, _>>()?;
    let file_headers = objects
        .iter()
        .enumerate()
        .map(|(file, object)| {
            let mut header = extract_file_header(object, file)?;
            if let Some(wanted) = frames.get(file).and_then(Option::as_ref) {
                if let Some(frame) = wanted.iter().find(|&&frame| frame >= header.frames.len()) {
                    return Err(VolumeError::InconsistentGeometry(format!(
                        "file {file} has {} frames, no frame {frame}",
                        header.frames.len()
                    )));
                }
                header.frames.retain(|one| wanted.contains(&one.frame));
            }
            Ok(header)
        })
        .collect::<Result<Vec<_>, VolumeError>>()?;
    let plan = plan_volume_from_headers(&file_headers)?;
    for &index in &plan.kept {
        let object = &objects[plan.frames[index].file];
        let photometric = object
            .get(tags::PHOTOMETRIC_INTERPRETATION)
            .and_then(|element| element.to_str().ok())
            .map(|text| text.trim().to_owned());
        if let Some(value) = photometric {
            if !matches!(value.as_str(), "MONOCHROME1" | "MONOCHROME2") {
                return Err(VolumeError::UnsupportedPhotometricInterpretation(value));
            }
        }
    }
    frame_plan(&plan)
}

/// The plan of `plan`'s frames, its spacing and shear questions answered.
fn frame_plan(plan: &VolumePlan) -> Result<VolumeFramePlan, VolumeError> {
    let first = plan.frames[plan.kept[0]];
    let positions: Vec<Vec3> = plan
        .kept
        .iter()
        .map(|&index| plan.frames[index].position)
        .collect();
    let mut out = VolumeFramePlan {
        slices: plan
            .kept
            .iter()
            .map(|&index| (plan.frames[index].file, plan.frames[index].frame))
            .collect(),
        width: u32::from(plan.cols),
        height: u32::from(plan.rows),
        depth: plan.kept.len() as u32,
        row_spacing_mm: first.row_spacing_mm,
        col_spacing_mm: first.col_spacing_mm,
        slice_spacing_mm: 0.0,
        origin: first.position,
        row_dir: plan.row_vector,
        col_dir: plan.col_vector,
        normal_dir: plan.slice_normal,
        needs_deshear: false,
        irregular_spacing: false,
        positions,
    };
    // Geometry only: a Volume with no samples answers the spacing and shear questions.
    let geometry = out.volume(Vec::new());
    out.slice_spacing_mm = geometry.nominal_slice_spacing_mm();
    out.irregular_spacing = geometry.has_irregular_spacing();
    out.needs_deshear = deshear_grid(&geometry, &out.positions)?.is_some();
    Ok(out)
}

/// Min/max/integrality of every layer's modality values: one pass, in parallel by layer.
fn layer_stats(samples: &[u8], layers: &StoredLayers, plane: usize) -> SampleStats {
    let stats_of = |(k, bytes): (usize, &[u8])| {
        let mut stats = SampleStats::empty();
        for value in layers.layer_values(k, bytes) {
            stats.push(value);
        }
        stats
    };
    #[cfg(not(target_arch = "wasm32"))]
    let stats = samples
        .par_chunks(plane * 2)
        .enumerate()
        .map(stats_of)
        .reduce(SampleStats::empty, SampleStats::combine);
    #[cfg(target_arch = "wasm32")]
    let stats = samples
        .chunks(plane * 2)
        .enumerate()
        .map(stats_of)
        .fold(SampleStats::empty(), SampleStats::combine);
    stats
}

/// Packs same-sized layers of stored values, each with its own slope/intercept, as one
/// `kind` texture: the quantization rule of `pack_frame_stack_texture` over the layers'
/// modality values (two passes over the stored values: stats, then quantize; no f32 copy).
/// `FrameStack`: the meta `pack_frame_stack_texture` gives (no geometry, no invert, no
/// per-layer windows: the caller adds those). `Volume`: identity geometry, which the caller
/// replaces with the plan's. Uncompressed. The default window is `default_window`, else the
/// span of every value (`window_from_stats`).
pub fn pack_stored_layers(
    samples: &[u8],
    layers: &StoredLayers,
    kind: ContentKind,
    default_window: Option<(f64, f64)>,
) -> Result<PackedTexture, TextureExportError> {
    let plane = layers.check(samples)?;
    let stats = layer_stats(samples, layers, plane);
    let rule = QuantizeRule::for_stats(&stats);
    let mut payload = vec![0u8; samples.len()];
    let encode = |(k, (out, bytes)): (usize, (&mut [u8], &[u8]))| {
        for (dst, value) in out.chunks_exact_mut(2).zip(layers.layer_values(k, bytes)) {
            dst.copy_from_slice(&rule.encode(value));
        }
    };
    #[cfg(not(target_arch = "wasm32"))]
    payload
        .par_chunks_mut(plane * 2)
        .zip(samples.par_chunks(plane * 2))
        .enumerate()
        .for_each(encode);
    #[cfg(target_arch = "wasm32")]
    payload
        .chunks_mut(plane * 2)
        .zip(samples.chunks(plane * 2))
        .enumerate()
        .for_each(encode);
    let (sample_format, rescale_slope, rescale_intercept, lossless) = rule.output();
    let (default_window, window_from_range) = window_or_range(default_window, &stats);
    let bytes = payload.len() as u64;
    let native_dims = (layers.width, layers.height, layers.depth);
    let meta = TextureMeta {
        content_kind: kind,
        sample_format,
        compression: TextureCompression::None,
        lossless,
        width: layers.width,
        height: layers.height,
        depth: layers.depth,
        rescale_slope,
        rescale_intercept,
        row_spacing_mm: 1.0,
        col_spacing_mm: 1.0,
        slice_spacing_mm: 0.0,
        origin: [0.0, 0.0, 0.0],
        row_dir: [1.0, 0.0, 0.0],
        col_dir: [0.0, 1.0, 0.0],
        normal_dir: [0.0, 0.0, 1.0],
        default_window_center: Some(default_window.0),
        default_window_width: Some(default_window.1),
        default_window_from_range: window_from_range,
        invert: false,
        layer_default_windows: Vec::new(),
        layer_window_from_range: Vec::new(),
        layer_invert: Vec::new(),
        warning: None,
        layer_warnings: Vec::new(),
        native_dims,
        downsampled: false,
        payload_bytes_raw: bytes,
        payload_bytes_stored: bytes,
    };
    Ok(PackedTexture { meta, payload })
}

/// The size (columns, rows, slices) of the texture [`finish_volume`] gives for `plan`, without its
/// samples.
pub fn finished_volume_size(
    plan: &VolumeFramePlan,
    target_max_dim: Option<u32>,
) -> Result<(u32, u32, u32), VolumeError> {
    if plan.positions.is_empty() {
        return Err(VolumeError::Empty);
    }
    let built = plan.built_geometry()?;
    let native = (built.cols, built.rows, plan.depth);
    Ok(downsampled_dims(native, target_max_dim).unwrap_or(native))
}

/// The volume texture of `plan`'s slices from their stored layers (in plan order): the f32
/// `Volume` with each layer's rescale, desheared when the plan says so, then
/// `pack_volume_texture` (downsampled to `target_max_dim`, resampled by position when the
/// spacing is irregular), uncompressed - the texture `build_volume_from_bytes` +
/// `pack_volume_texture` give for the same files.
pub fn finish_volume(
    samples: &[u8],
    plan: &VolumeFramePlan,
    layers: &StoredLayers,
    target_max_dim: Option<u32>,
    default_window: Option<(f64, f64)>,
) -> Result<PackedTexture, TextureExportError> {
    let plane = layers.check(samples)?;
    if (layers.width, layers.height) != (plan.width, plan.height) {
        return Err(TextureExportError::FrameDimensionMismatch {
            expected: (plan.width, plan.height),
            found: (layers.width, layers.height),
        });
    }
    if layers.depth != plan.depth || plan.positions.len() != plan.depth as usize {
        // The caller's layers and plan disagree (a pipeline error, not a property of the series): not a VolumeError,
        // whose geometry messages read as a refusal of the series for good.
        return Err(TextureExportError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "the stored layers hold {} slices and the plan {} positions ({} expected)",
                layers.depth,
                plan.positions.len(),
                plan.depth
            ),
        )));
    }
    let mut values = vec![0f32; samples.len() / 2];
    let fill = |(k, (out, bytes)): (usize, (&mut [f32], &[u8]))| {
        for (dst, value) in out.iter_mut().zip(layers.layer_values(k, bytes)) {
            *dst = value;
        }
    };
    #[cfg(not(target_arch = "wasm32"))]
    values
        .par_chunks_mut(plane)
        .zip(samples.par_chunks(plane * 2))
        .enumerate()
        .for_each(fill);
    #[cfg(target_arch = "wasm32")]
    values
        .chunks_mut(plane)
        .zip(samples.chunks(plane * 2))
        .enumerate()
        .for_each(fill);
    let mut volume = plan.volume(values);
    deshear_if_needed(&mut volume, &plan.positions).map_err(TextureExportError::Volume)?;
    pack_volume_texture(
        &volume,
        target_max_dim,
        default_window,
        TextureCompression::None,
    )
}
