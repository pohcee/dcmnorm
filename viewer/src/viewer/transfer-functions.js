/**
 * Volume rendering presets: what a 3D pane shows and how the GPU ray caster
 * (gpu-volume-renderer.js drawVolume) maps a physical value (HU for CT) to colour and opacity.
 *
 * A preset is either
 *  - mode "composite": a transfer function, piecewise-linear colour + opacity control points over
 *    physical values, composited front to back along each ray (optionally shaded), or
 *  - mode "mip" / "minip" / "average": a projection of the whole ray (3D MIP / MinIP / AvgIP),
 *    shown through the ordinary window/level.
 *
 * Window/level in a 3D pane: every preset has a reference window (center/width). A composite preset's
 * lookup table covers exactly that window, and the shader maps the pane's CURRENT window onto it, so
 * dragging window/level slides (level) and stretches (width) the whole curve. For the projections the
 * window is the plain VOI window, seeded from the preset (or kept from MPR when the preset has none).
 *
 * Opacities are per reference sample distance (VR_REFERENCE_STEP_MM); the renderer corrects them for
 * its actual step size, so changing quality changes speed, not how opaque tissue looks.
 *
 * The lookup-table format (RGBA8, `size` entries spread evenly over the reference window, entry i at
 * low + (i + 0.5) / size * width) is meant to be shared with the 2D colormap work.
 */
(function (DV) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
const VR_REFERENCE_STEP_MM = 1;
const VR_LUT_SIZE = 1024;

// Control points: [value, r, g, b, opacity] with r/g/b/opacity in 0..1, ascending values. Below the first
// point and above the last the end point holds.
const VR_PRESETS = Object.freeze([
  Object.freeze({
    id: "ct-bone",
    get label() { return t("CT Bone"); },
    modalities: ["CT"],
    mode: "composite",
    shading: true,
    window: { center: 700, width: 2000 },
    points: [
      [-300, 0, 0, 0, 0],
      [140, 0.55, 0.25, 0.15, 0],
      [220, 0.85, 0.6, 0.42, 0.18],
      [400, 0.95, 0.86, 0.7, 0.55],
      [800, 1, 0.96, 0.88, 0.85],
      [1700, 1, 1, 1, 1],
    ],
  }),
  Object.freeze({
    id: "ct-soft-tissue",
    get label() { return t("CT Soft tissue"); },
    modalities: ["CT"],
    mode: "composite",
    shading: true,
    window: { center: 100, width: 1200 },
    points: [
      [-500, 0, 0, 0, 0],
      [-160, 0.6, 0.45, 0.3, 0],
      [-60, 0.85, 0.65, 0.45, 0.02],
      [20, 0.75, 0.3, 0.25, 0.06],
      [80, 0.85, 0.4, 0.35, 0.22],
      [250, 0.95, 0.85, 0.75, 0.5],
      [600, 1, 0.97, 0.92, 0.9],
    ],
  }),
  Object.freeze({
    id: "ct-lung",
    get label() { return t("CT Lung"); },
    modalities: ["CT"],
    mode: "composite",
    shading: true,
    window: { center: -500, width: 1000 },
    points: [
      [-1000, 0, 0, 0, 0],
      [-930, 0.75, 0.5, 0.45, 0],
      [-850, 0.85, 0.6, 0.55, 0.03],
      [-650, 0.95, 0.72, 0.65, 0.07],
      [-450, 0.9, 0.6, 0.55, 0.04],
      [-300, 0.6, 0.3, 0.3, 0],
    ],
  }),
  Object.freeze({
    id: "ct-angio",
    get label() { return t("CT Angio"); },
    modalities: ["CT"],
    mode: "composite",
    shading: true,
    window: { center: 500, width: 1400 },
    points: [
      [-200, 0, 0, 0, 0],
      [130, 0.5, 0.05, 0.05, 0],
      [200, 0.8, 0.12, 0.08, 0.25],
      [320, 0.95, 0.35, 0.2, 0.6],
      [550, 1, 0.9, 0.8, 0.8],
      [1200, 1, 1, 1, 1],
    ],
  }),
  // Projections: no transfer function. A null window keeps the pane's current window (from MPR / 2D).
  Object.freeze({ id: "mip", label: "MIP", modalities: null, mode: "mip", shading: false, window: null, ctWindow: { center: 300, width: 1200 } }),
  // CT MinIP counts only the part of each ray inside the body (first to last sample above -500 HU): air around the
  // patient would otherwise be every ray's minimum.
  Object.freeze({ id: "minip", label: "MinIP", modalities: null, mode: "minip", shading: false, window: null, ctWindow: { center: -700, width: 600 }, ctMinipFloor: -500 }),
  Object.freeze({ id: "average", label: "AvgIP", modalities: null, mode: "average", shading: false, window: null, ctWindow: { center: -300, width: 1400 } }),
]);

const VR_RENDER_MODE_CODES = Object.freeze({ composite: 0, mip: 1, minip: 2, average: 3 });

function vrNormalizeModality(modality) {
  return String(modality || "").trim().toUpperCase();
}

function vrFindPreset(id) {
  return VR_PRESETS.find((preset) => preset.id === id) || null;
}

// The presets a series of `modality` can use: its own transfer functions, then the projections.
function vrPresetsForModality(modality) {
  const m = vrNormalizeModality(modality);
  return VR_PRESETS.filter((preset) => !preset.modalities || preset.modalities.includes(m));
}

// The preset a 3D pane opens with: CT angiography -> CT Angio, lung/chest-lung series -> CT Lung, other CT ->
// CT Bone; MR / PT (no HU, no portable transfer function yet) -> MIP.
function vrDefaultPreset(modality, seriesDescription = "") {
  const m = vrNormalizeModality(modality);
  if (m !== "CT") return vrFindPreset("mip");
  const description = String(seriesDescription || "").toUpperCase();
  if (/\b(CTA|ANGIO|ARTERIAL|AORTA|RUNOFF|COW)\b/.test(description)) return vrFindPreset("ct-angio");
  if (/\bLUNG\b/.test(description)) return vrFindPreset("ct-lung");
  return vrFindPreset("ct-bone");
}

// The window a preset seeds the pane with: its reference window, a CT projection's own default, or null (keep the
// current window).
function vrPresetWindow(preset, modality) {
  if (!preset) return null;
  if (preset.window) return { ...preset.window };
  if (preset.ctWindow && vrNormalizeModality(modality) === "CT") return { ...preset.ctWindow };
  return null;
}

// The MinIP floor for a preset on `modality` (GpuVolumeRenderer.drawVolume minipFloor), or null (the whole ray).
function vrPresetMinipFloor(preset, modality) {
  return preset && preset.mode === "minip" && preset.ctMinipFloor != null && vrNormalizeModality(modality) === "CT" ? preset.ctMinipFloor : null;
}

// Piecewise-linear [r, g, b, a] of `points` at `value` (end points hold outside the range).
function vrEvaluateTransferFunction(points, value) {
  if (!points || points.length === 0) return [0, 0, 0, 0];
  if (value <= points[0][0]) return points[0].slice(1, 5);
  const last = points[points.length - 1];
  if (value >= last[0]) return last.slice(1, 5);
  for (let i = 1; i < points.length; i++) {
    const b = points[i];
    if (value > b[0]) continue;
    const a = points[i - 1];
    const span = b[0] - a[0];
    const t = span > 0 ? (value - a[0]) / span : 1;
    return [1, 2, 3, 4].map((k) => a[k] + (b[k] - a[k]) * t);
  }
  return last.slice(1, 5);
}

// RGBA8 lookup table of a composite preset over its reference window (see the module doc), `size` entries.
function vrBuildLookupTable(preset, size = VR_LUT_SIZE) {
  const table = new Uint8Array(size * 4);
  if (!preset || preset.mode !== "composite" || !preset.window) return table;
  const low = preset.window.center - preset.window.width / 2;
  const width = preset.window.width;
  for (let i = 0; i < size; i++) {
    const value = low + ((i + 0.5) / size) * width;
    const rgba = vrEvaluateTransferFunction(preset.points, value);
    for (let k = 0; k < 4; k++) table[i * 4 + k] = Math.max(0, Math.min(255, Math.round(rgba[k] * 255)));
  }
  return table;
}

// The step (mm) a ray takes at a quality: "full" samples at 3/4 of the finest voxel spacing (sub-voxel, enough to
// keep thin cortex continuous), "interactive" at twice that. At most `maxSamples` samples across the volume's
// diagonal, so a huge volume still finishes a ray.
function vrStepMm(meta, quality, maxSamples = 2048) {
  const spacings = [meta.rowSpacingMm, meta.colSpacingMm, meta.sliceSpacingMm].filter((s) => s > 0);
  const finest = spacings.length ? Math.min(...spacings) : 1;
  const diagonalMm = Math.hypot(meta.width * (meta.colSpacingMm || 1), meta.height * (meta.rowSpacingMm || 1), meta.depth * (meta.sliceSpacingMm || 1));
  const base = Math.max(finest * 0.75, diagonalMm / maxSamples);
  return quality === "interactive" ? base * 2 : base;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    VR_PRESETS, VR_RENDER_MODE_CODES, VR_REFERENCE_STEP_MM, VR_LUT_SIZE,
    vrFindPreset, vrPresetsForModality, vrDefaultPreset, vrPresetWindow, vrPresetMinipFloor, vrEvaluateTransferFunction, vrBuildLookupTable, vrStepMm,
  };
}

// What other files use.
Object.assign(DV, { VR_REFERENCE_STEP_MM, vrPresetsForModality, vrDefaultPreset, vrPresetWindow, vrPresetMinipFloor,
  vrBuildLookupTable, vrStepMm });
})((globalThis.DV = globalThis.DV || {}));
