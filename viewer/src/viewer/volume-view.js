/**
 * 3D pane view helpers (docs/workstation-architecture.md section 6). Pure: no DOM, no
 * viewer globals; MprController's "3d" view and the MPR panel's 3D section use them, test/volume-rendering.test.js
 * exercises them directly.
 *
 * - Standard views: which side the camera looks from (A/P/L/R/S/I) as an MPR plane basis in patient LPS millimetres
 *   (rowDir = screen right, colDir = screen down, rays along rowDir x colDir).
 * - Crop box: GpuVolumeRenderer.drawVolume's cropMin/cropMax are fractions along the volume's TEXEL axes; the panel
 *   shows them as cuts from each patient side (Right/Left, Anterior/Posterior, Inferior/Superior), whichever texel axis
 *   runs closest to that patient axis.
 * - Clip plane: the plane of an MPR pane of the same series, drawn as a half-space (what lies beyond the plane as that
 *   MPR pane looks at it; flip keeps the other half).
 * - First frame: the downsampled volume's size (studies.mprVolumeTexture targetMaxDim) when a cold 3D switch is worth one.
 */
(function (DV) {

// Camera sides. The bases are the radiological conventions: anterior = a coronal seen from the front (patient's right on
// the screen's left), left/right = sagittals, inferior = an axial seen from the feet, superior from above the head.
const VR_CAMERA_SIDES = Object.freeze(["anterior", "posterior", "left", "right", "superior", "inferior"]);
const VR_STANDARD_VIEWS = Object.freeze({
  anterior: Object.freeze({ rowDir: [1, 0, 0], colDir: [0, 0, -1], letter: "A", label: "Anterior" }),
  posterior: Object.freeze({ rowDir: [-1, 0, 0], colDir: [0, 0, -1], letter: "P", label: "Posterior" }),
  left: Object.freeze({ rowDir: [0, 1, 0], colDir: [0, 0, -1], letter: "L", label: "Left" }),
  right: Object.freeze({ rowDir: [0, -1, 0], colDir: [0, 0, -1], letter: "R", label: "Right" }),
  superior: Object.freeze({ rowDir: [-1, 0, 0], colDir: [0, 1, 0], letter: "S", label: "Superior" }),
  inferior: Object.freeze({ rowDir: [1, 0, 0], colDir: [0, 1, 0], letter: "I", label: "Inferior" }),
});

// side -> { rowDir, colDir } (fresh arrays), or null for an unknown side.
function vrStandardViewBasis(side) {
  const view = Object.prototype.hasOwnProperty.call(VR_STANDARD_VIEWS, side) ? VR_STANDARD_VIEWS[side] : null;
  return view ? { rowDir: view.rowDir.slice(), colDir: view.colDir.slice() } : null;
}

// The side a camera basis looks from (its view direction within ~1 degree of a standard view's), else null.
function vrStandardViewOf(rowDir, colDir) {
  if (!Array.isArray(rowDir) || !Array.isArray(colDir)) return null;
  const view = vrUnit(vrCross(rowDir, colDir));
  for (const side of VR_CAMERA_SIDES) {
    const basis = VR_STANDARD_VIEWS[side];
    const standard = vrCross(basis.rowDir, basis.colDir);
    if (vrDot(view, standard) > 0.9998) return side;
  }
  return null;
}

// ---- Crop box ----

// Patient axes in LPS: the low side is the negative direction (x- = Right, y- = Anterior, z- = Inferior).
const VR_CROP_PATIENT_AXES = Object.freeze([
  Object.freeze({ id: "rl", low: "R", high: "L", lowLabel: "Right", highLabel: "Left" }),
  Object.freeze({ id: "ap", low: "A", high: "P", lowLabel: "Anterior", highLabel: "Posterior" }),
  Object.freeze({ id: "is", low: "I", high: "S", lowLabel: "Inferior", highLabel: "Superior" }),
]);
// The thinnest the box gets along an axis (a fraction of the volume), so a crop never leaves nothing to draw.
const VR_CROP_MIN_SPAN = 0.02;

function vrFullCrop() {
  return { min: [0, 0, 0], max: [1, 1, 1] };
}

function vrIsFullCrop(crop) {
  return !crop || (crop.min.every((v) => v <= 0) && crop.max.every((v) => v >= 1));
}

// A crop as the renderer takes it: numbers in 0..1, max at least VR_CROP_MIN_SPAN above min on every axis.
function vrClampCrop(crop) {
  const out = vrFullCrop();
  if (!crop || !Array.isArray(crop.min) || !Array.isArray(crop.max)) return out;
  for (let axis = 0; axis < 3; axis++) {
    let lo = Number(crop.min[axis]);
    let hi = Number(crop.max[axis]);
    lo = Number.isFinite(lo) ? Math.max(0, Math.min(1 - VR_CROP_MIN_SPAN, lo)) : 0;
    hi = Number.isFinite(hi) ? Math.max(VR_CROP_MIN_SPAN, Math.min(1, hi)) : 1;
    if (hi - lo < VR_CROP_MIN_SPAN) hi = Math.min(1, lo + VR_CROP_MIN_SPAN);
    if (hi - lo < VR_CROP_MIN_SPAN) lo = hi - VR_CROP_MIN_SPAN;
    out.min[axis] = lo;
    out.max[axis] = hi;
  }
  return out;
}

// Which texel axis runs closest to each patient axis (volumeMeta rowDir = texel x, colDir = y, normalDir = z), and
// whether it runs towards that axis's high side. -> [{ ...VR_CROP_PATIENT_AXES[i], texelAxis, positive }] per patient
// axis; a volume whose texel axes are not one per patient axis (a 45 degree acquisition) still gets one each, in order
// of how well they align.
function vrCropAxes(volumeMeta) {
  const dirs = volumeMeta && [volumeMeta.rowDir, volumeMeta.colDir, volumeMeta.normalDir];
  const valid = dirs && dirs.every((d) => Array.isArray(d) && d.length === 3 && d.every(Number.isFinite));
  const texelDirs = valid ? dirs : [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const pairs = [];
  for (let texel = 0; texel < 3; texel++) {
    for (let patient = 0; patient < 3; patient++) pairs.push({ texel, patient, weight: Math.abs(texelDirs[texel][patient]) });
  }
  pairs.sort((a, b) => b.weight - a.weight);
  const byPatient = [null, null, null];
  const usedTexel = new Set();
  for (const pair of pairs) {
    if (byPatient[pair.patient] || usedTexel.has(pair.texel)) continue;
    byPatient[pair.patient] = { ...VR_CROP_PATIENT_AXES[pair.patient], texelAxis: pair.texel, positive: texelDirs[pair.texel][pair.patient] >= 0 };
    usedTexel.add(pair.texel);
  }
  return byPatient;
}

// How much of the volume is cut away from one patient side (0..1): side "low" (R, A, I) or "high" (L, P, S).
function vrCropCut(crop, axis, side) {
  const c = crop || vrFullCrop();
  const fromMin = (axis.positive ? side === "low" : side === "high");
  return fromMin ? c.min[axis.texelAxis] : 1 - c.max[axis.texelAxis];
}

// A new crop with `cut` (0..1) taken from one patient side; the opposite side gives way so the box keeps
// VR_CROP_MIN_SPAN.
function vrSetCropCut(crop, axis, side, cut) {
  const next = vrClampCrop(crop);
  const value = Math.max(0, Math.min(1 - VR_CROP_MIN_SPAN, Number(cut) || 0));
  const t = axis.texelAxis;
  const fromMin = (axis.positive ? side === "low" : side === "high");
  if (fromMin) {
    next.min[t] = value;
    if (next.max[t] - value < VR_CROP_MIN_SPAN) next.max[t] = Math.min(1, value + VR_CROP_MIN_SPAN);
  } else {
    next.max[t] = 1 - value;
    if (next.max[t] - next.min[t] < VR_CROP_MIN_SPAN) next.min[t] = Math.max(0, next.max[t] - VR_CROP_MIN_SPAN);
  }
  return vrClampCrop(next);
}

// ---- Clip plane ----

// An MPR plane (origin, rowDir, colDir) -> drawVolume's clipPlane: the half-space beyond the plane as that MPR pane
// looks at it (along rowDir x colDir), or the near half with `flip`. Null without a complete plane.
function vrClipPlaneFromMpr(plane, flip) {
  if (!plane || !vrIsVec3(plane.origin) || !vrIsVec3(plane.rowDir) || !vrIsVec3(plane.colDir)) return null;
  const normal = vrUnit(vrCross(plane.rowDir, plane.colDir));
  if (!(Math.abs(normal[0]) + Math.abs(normal[1]) + Math.abs(normal[2]) > 0)) return null;
  return { point: plane.origin.slice(), normal: flip ? normal.map((v) => (v === 0 ? 0 : -v)) : normal };
}

// ---- Downsampled first frame ----

// The coarse volume's longest side. ~40x fewer voxels than a 512 x 512 x 400 CT: a few MB on the wire.
const VR_FIRST_FRAME_MAX_DIM = 192;

// The targetMaxDim of a downsampled first frame for a series whose volume is `dims` ({columns, rows, slices}), or null
// when the full volume is small enough that a second request would cost more than it saves (longest side at most
// 1.5x the coarse one, or the dims are unknown).
function vrFirstFrameTargetDim(dims, maxDim = VR_FIRST_FRAME_MAX_DIM) {
  if (!dims) return null;
  const longest = Math.max(Number(dims.columns) || 0, Number(dims.rows) || 0, Number(dims.slices) || 0);
  if (!(longest > 0) || longest <= maxDim * 1.5) return null;
  return maxDim;
}

// ---- small vector helpers (mpr-controller.js has its own; this module stands alone) ----

function vrIsVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
}
function vrCross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function vrDot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function vrUnit(a) {
  const n = Math.hypot(a[0], a[1], a[2]);
  return n < 1e-12 ? [0, 0, 0] : [a[0] / n, a[1] / n, a[2] / n];
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    VR_CAMERA_SIDES, VR_STANDARD_VIEWS, VR_CROP_PATIENT_AXES, VR_CROP_MIN_SPAN, VR_FIRST_FRAME_MAX_DIM,
    vrStandardViewBasis, vrStandardViewOf, vrFullCrop, vrIsFullCrop, vrClampCrop, vrCropAxes, vrCropCut, vrSetCropCut,
    vrClipPlaneFromMpr, vrFirstFrameTargetDim,
  };
}

// What other files use.
Object.assign(DV, { vrStandardViewBasis, vrStandardViewOf, vrIsFullCrop, vrClampCrop, vrCropAxes, vrCropCut,
  vrSetCropCut, vrClipPlaneFromMpr, vrFirstFrameTargetDim });
})((globalThis.DV = globalThis.DV || {}));
