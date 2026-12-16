/**
 * pixel-probe.js - hover pixel/voxel value probe. Resolves the screen point under
 * the cursor to a raw GPU-texture sample (GpuVolumeRenderer's readFrameValue/readStackValue/
 * readVolumeValue - see that file's own doc on why this is a single-texel readback rather than a
 * retained CPU-side samples array), converts it to a physical value via rescale slope/intercept -
 * the same formula the display shaders already apply for windowing (gpu-volume-renderer.js's
 * `physicalValue = value * uRescaleSlope + uRescaleIntercept`) - and formats it per-modality.
 *
 * GPU-texture-tier only: the server-rendered JPEG/PNG fallback tier ships no raw pixel data to the
 * client at all (see ViewportController._resolveGpuProbeSource's own doc), so there is nothing to
 * probe there.
 *
 * PET: SUVbw when the instance's own DICOM (study metadata) has weight, dose, half-life and
 * times (suv.js suvBodyWeightFactor), else Bq/ml when its Units say so, else the plain value.
 * pxpFormatProbeValue is the one place that decides.
 *
 * Reuses mpr-controller.js's vec3 helpers (mprSub/mprDot) and pane-link-geometry.js's
 * plgScreenPointToPixel/plgPatientPointFromPixel - plain globals, safe to reference for the same
 * "runs after every classic <script> tag has executed" reason those files already document.
 */
(function (DV) {

// A 2d pane basis's pixel space (DICOM Columns/Rows) isn't always the resident GPU texture's OWN
// resolution - a progressively-loaded texture can still be at its coarse pass (see gpu-volume-
// renderer.js's nativeWidth/nativeHeight fields) while the basis reflects full native dimensions.
// Rescales a basis-space pixel into the texture's own sample grid.
function pxpScaleToTexture(px, py, basis, textureWidth, textureHeight) {
  return {
    x: (px / basis.width) * textureWidth,
    y: (py / basis.height) * textureHeight,
  };
}

// Projects a patient-space (LPS mm) point onto a volume's own voxel grid, using the orthonormal
// rowDir/colDir/normalDir basis gpu-volume-renderer.js's volumeMeta already carries - a plain
// dot-product projection (no matrix inverse needed) since IOP-derived row/col directions are unit
// and mutually perpendicular by DICOM convention, and normalDir is their cross product.
// Voxel i's centre is i.
function pxpVoxelFromPatientPoint(volumeMeta, patientPoint) {
  const offset = DV.mprSub(patientPoint, volumeMeta.origin);
  return {
    x: DV.mprDot(offset, volumeMeta.rowDir) / volumeMeta.colSpacingMm,
    y: DV.mprDot(offset, volumeMeta.colDir) / volumeMeta.rowSpacingMm,
    z: DV.mprDot(offset, volumeMeta.normalDir) / volumeMeta.sliceSpacingMm,
  };
}

// The voxel that a patient point is in, {x, y, z}, or null outside the volume, which ends where it is drawn to
// (GPU_VOLUME_EDGE): on that very edge it is the outermost voxel.
function pxpVoxelAt(volumeMeta, patientPoint) {
  const at = pxpVoxelFromPatientPoint(volumeMeta, patientPoint);
  const voxel = {};
  for (const [axis, size] of [["x", volumeMeta.width], ["y", volumeMeta.height], ["z", volumeMeta.depth]]) {
    if (!(at[axis] >= -DV.GPU_VOLUME_EDGE && at[axis] <= size - 1 + DV.GPU_VOLUME_EDGE)) return null;
    voxel[axis] = Math.max(0, Math.min(size - 1, Math.round(at[axis])));
  }
  return voxel;
}

// Resolves the raw GPU sample under (clientX, clientY) for `controller`'s currently displayed
// pane, or null if there's no resident GPU texture to read (nothing selected, non-image content,
// the cursor is outside the image, or the pane is still on the server-rendered fallback tier).
function pxpReadRawSampleAtScreenPoint(controller, clientX, clientY) {
  const source = controller._resolveGpuProbeSource();
  if (!source) return null;
  const resolved = DV.plgScreenPointToPixel(controller, clientX, clientY);
  if (!resolved) return null;
  const { basis, px, py } = resolved;

  if (source.kind === "volume") {
    // An MPR plane, or a 2D slice drawn from the resident volume: either way a patient point.
    const patientPoint = DV.plgPatientPointFromPixel(basis, px, py);
    const voxel = pxpVoxelAt(source.meta, patientPoint);
    const raw = voxel && source.renderer.readVolumeValue(voxel.x, voxel.y, voxel.z);
    return raw == null ? null : { raw, meta: source.meta };
  }

  if (basis.mode !== "2d") return null;
  if (px < 0 || py < 0 || px >= basis.width || py >= basis.height) return null;
  const texel = pxpScaleToTexture(px, py, basis, source.meta.width, source.meta.height);
  const raw = source.kind === "stack"
    ? source.renderer.readStackValue(source.layer, Math.floor(texel.x), Math.floor(texel.y))
    : source.renderer.readFrameValue(Math.floor(texel.x), Math.floor(texel.y));
  return raw == null ? null : { raw, meta: source.meta };
}

// CT: literally Hounsfield units by definition of the rescale. MR (arbitrary units) and anything
// else: the same rescaled physical value with no unit claim attached.
// A volume (MPR) sample is the R16F texture's stored float (volumeMeta's rescaleSlope is
// its power-of-two valueScale, effectiveIntercept 0), exact up to |2048| and within half-float
// rounding above (at most 1 HU up to 3071 HU) - shown as-is, rounded like every other value.
// PT with what suv.js needs in `metadata`: SUVbw, else Bq/ml when the units say so.
function pxpFormatProbeValue(rawSample, meta, modality, metadata = null) {
  const physicalValue = rawSample * meta.rescaleSlope + meta.effectiveIntercept;
  const rounded = Math.round(physicalValue);
  const m = String(modality || "").trim().toUpperCase();
  if (m === "PT" && metadata && typeof DV.suvBodyWeightFactor === "function") {
    const suv = DV.suvBodyWeightFactor(metadata);
    if (suv.factor > 0) return `SUVbw ${(physicalValue * suv.factor).toFixed(2)}`;
    if (String(metadata.Units || "").toUpperCase() === "BQML") return `${rounded} Bq/ml`;
  }
  return m === "CT" ? `${rounded} HU` : `${rounded}`;
}

// Top-level entry point used by ViewportController's hover handler. Returns the formatted string
// to display, or null to hide the readout.
function pxpProbeAtScreenPoint(controller, clientX, clientY, modality, metadata = null) {
  const sample = pxpReadRawSampleAtScreenPoint(controller, clientX, clientY);
  return sample ? pxpFormatProbeValue(sample.raw, sample.meta, modality, metadata) : null;
}

// What other files use.
Object.assign(DV, { pxpVoxelFromPatientPoint, pxpVoxelAt, pxpProbeAtScreenPoint });
})((globalThis.DV = globalThis.DV || {}));
