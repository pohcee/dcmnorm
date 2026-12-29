/**
 * Colour maps: named lookup tables that turn a windowed value (0 at the window's lower edge, 1 at its upper
 * edge) into a colour, for a pane's own series (a PET alone, a parametric / perfusion map) and for the overlay layer
 * of a fusion (PET or SPECT over CT / MR, MR over CT). Pure: no DOM, no WebGL (gpu-fusion.js uploads the tables).
 *
 * A colour map is piecewise-linear control points [t, r, g, b] over t in 0..1 (r/g/b 0..1). The lookup table has the
 * format transfer-functions.js uses for 3D (one format for both): RGBA8, `size` entries spread evenly over the
 * range, entry i at t = (i + 0.5) / size, alpha 255 (opacity is the fusion layer's own setting, not the table's).
 *
 * Hot iron is DICOM's HOT_IRON palette as its three ramps (red over the first half, green over the second, blue over
 * the last quarter). Hot metal blue and PET follow the shape of DICOM's HOT_METAL_BLUE and PET palettes (PS3.6 Annex B)
 * with a few control points; they are the conventional PET scales, not those palettes' exact 256 entries.
 */
(function (DV) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
const CM_LUT_SIZE = 256;

// A map is found and kept by its id; its label (a getter) is the name shown, in the language of the moment.
const CM_COLORMAPS = Object.freeze([
  Object.freeze({ id: "grayscale", get label() { return t("Grayscale"); }, points: [[0, 0, 0, 0], [1, 1, 1, 1]] }),
  Object.freeze({ id: "inverted", get label() { return t("Inverted gray"); }, points: [[0, 1, 1, 1], [1, 0, 0, 0]] }),
  Object.freeze({ id: "hot-iron", get label() { return t("Hot iron"); }, points: [[0, 0, 0, 0], [0.5, 1, 0, 0], [0.75, 1, 0.5, 0], [1, 1, 1, 1]] }),
  Object.freeze({
    id: "hot-metal-blue", get label() { return t("Hot metal blue"); },
    points: [[0, 0, 0, 0], [0.2, 0, 0, 0.45], [0.38, 0.2, 0, 0.62], [0.55, 0.75, 0.12, 0.3], [0.75, 1, 0.6, 0], [1, 1, 1, 1]],
  }),
  Object.freeze({
    id: "pet", label: "PET",
    points: [[0, 0, 0, 0], [0.2, 0, 0.1, 0.55], [0.4, 0.5, 0, 0.62], [0.6, 1, 0.15, 0.08], [0.8, 1, 0.75, 0], [1, 1, 1, 1]],
  }),
  Object.freeze({
    id: "jet", get label() { return t("Rainbow (jet)"); },
    points: [[0, 0, 0, 0.5], [0.11, 0, 0, 1], [0.36, 0, 1, 1], [0.62, 1, 1, 0], [0.87, 1, 0, 0], [1, 0.5, 0, 0]],
  }),
  // For values on both sides of 0, with 0 in the middle.
  Object.freeze({
    id: "blue-white-red", get label() { return t("Blue, white, red"); },
    points: [[0, 0.02, 0.19, 0.58], [0.25, 0.26, 0.58, 0.86], [0.5, 1, 1, 1], [0.75, 0.9, 0.38, 0.3], [1, 0.55, 0, 0.1]],
  }),
]);

const cmOfBytes = (rows) => rows.map(([at, ...rgb]) => [at / 255, ...rgb.map((v) => v / 255)]);
// The palettes of PS3.6 Annex B that a file can name (Palette Color Lookup Table UID): [entry, red, green, blue].
const CM_DICOM_PALETTES = Object.freeze({
  HOT_IRON: () => cmFindColormap("hot-iron").points,
  PET: () => cmOfBytes([[0, 0, 0, 0], [63, 0, 128, 125], [128, 128, 0, 255], [192, 255, 128, 0], [255, 255, 255, 255]]),
  HOT_METAL_BLUE: () => cmOfBytes([
    [0, 0, 0, 0], [85, 0, 0, 167], [102, 50, 0, 200], [119, 90, 0, 150], [136, 140, 32, 50], [153, 190, 64, 0], [170, 255, 96, 0], [244, 255, 235, 219], [255, 255, 255, 255],
  ]),
  // Steps: each colour goes on to where the next begins.
  PET_20_STEP: () => cmOfBytes([
    [0, 0, 0, 0], [13, 96, 0, 80], [26, 48, 48, 80], [39, 48, 48, 112], [51, 80, 80, 128], [64, 96, 96, 176], [77, 112, 112, 192], [90, 128, 128, 224], [102, 48, 96, 48], [115, 48, 144, 48],
    [128, 80, 192, 80], [141, 64, 224, 64], [153, 224, 224, 80], [166, 208, 208, 96], [179, 208, 176, 64], [192, 208, 144, 0], [204, 192, 96, 0], [217, 176, 48, 0], [230, 255, 0, 0], [243, 255, 255, 255],
  ].flatMap((step, i, all) => [step, [(all[i + 1] || [255.001])[0] - 0.001, ...step.slice(1)]])),
  SPRING: () => [[0, 1, 0, 1], [1, 1, 1, 0]],
  SUMMER: () => [[0, 0, 1, 0], [0.5, 0, 0.75, 0], [1, 0, 0.5, 1]],
  FALL: () => [[0, 1, 1, 0], [1, 1, 0, 0]],
  WINTER: () => [[0, 0, 0, 1], [0.5, 0, 0.5, 0.75], [1, 0.5, 1, 0.5]],
});
const cmDicomPalette = (name) => (Object.hasOwn(CM_DICOM_PALETTES, name || "") ? CM_DICOM_PALETTES[name]() : null);

const CM_IDS = Object.freeze(CM_COLORMAPS.map((c) => c.id));

function cmFindColormap(id) {
  return CM_COLORMAPS.find((c) => c.id === id) || cmGiven.get(id) || null;
}

// The colour maps that presentation states brought with them (colour-state.js): found by their id, and not in the menus' list.
const cmGiven = new Map();
function cmAddColormap(id, rgba) {
  const size = rgba.length / 4;
  const points = Array.from({ length: size }, (_, i) => [(i + 0.5) / size, ...[0, 1, 2].map((c) => rgba[i * 4 + c] / 255)]);
  cmGiven.set(id, Object.freeze({ id, get label() { return t("The state's own"); }, points }));
}

function cmNormalizeModality(modality) {
  return String(modality || "").trim().toUpperCase();
}

// The colour map an overlay starts with: PET / SPECT (functional) in hot iron, any other (MR or CT over CT / MR) in
// grayscale, blended. A pane's own series has no colour until the reader picks one.
function cmDefaultColormap(modality) {
  const m = cmNormalizeModality(modality);
  return m === "PT" || m === "NM" ? "hot-iron" : "grayscale";
}

// Whether values at or below the window's lower edge are left out of an overlay (the base shows through). On for the
// functional scales (where "no uptake" is not a colour), off for a grayscale blend of two anatomical series.
function cmTransparentBelowDefault(modality) {
  const m = cmNormalizeModality(modality);
  return m === "PT" || m === "NM";
}

// Piecewise-linear [r, g, b] of `points` at `t` (end points hold outside 0..1).
function cmEvaluate(points, t) {
  if (!points || !points.length) return [0, 0, 0];
  if (!(t > points[0][0])) return points[0].slice(1, 4);
  const last = points[points.length - 1];
  if (t >= last[0]) return last.slice(1, 4);
  for (let i = 1; i < points.length; i++) {
    const b = points[i];
    if (t > b[0]) continue;
    const a = points[i - 1];
    const span = b[0] - a[0];
    const f = span > 0 ? (t - a[0]) / span : 1;
    return [1, 2, 3].map((k) => a[k] + (b[k] - a[k]) * f);
  }
  return last.slice(1, 4);
}

// RGBA8 lookup table of a colour map (an id or the map itself), `size` entries.
function cmBuildLookupTable(colormap, size = CM_LUT_SIZE) {
  const map = typeof colormap === "string" ? cmFindColormap(colormap) : colormap;
  const table = new Uint8Array(size * 4);
  const points = map ? map.points : CM_COLORMAPS[0].points;
  for (let i = 0; i < size; i++) {
    const rgb = cmEvaluate(points, (i + 0.5) / size);
    for (let k = 0; k < 3; k++) table[i * 4 + k] = Math.max(0, Math.min(255, Math.round(rgb[k] * 255)));
    table[i * 4 + 3] = 255;
  }
  return table;
}

// A CSS linear-gradient for a colour bar (bottom = window low, top = window high).
function cmCssGradient(colormap, steps = 16) {
  const map = typeof colormap === "string" ? cmFindColormap(colormap) : colormap;
  const points = map ? map.points : CM_COLORMAPS[0].points;
  const stops = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const [r, g, b] = cmEvaluate(points, t).map((v) => Math.round(v * 255));
    stops.push(`rgb(${r}, ${g}, ${b}) ${(t * 100).toFixed(1)}%`);
  }
  return `linear-gradient(to top, ${stops.join(", ")})`;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    CM_LUT_SIZE, CM_COLORMAPS, CM_IDS, cmFindColormap, cmDefaultColormap, cmTransparentBelowDefault, cmEvaluate, cmBuildLookupTable, cmCssGradient,
    cmDicomPalette, cmAddColormap,
  };
}

// What other files use.
Object.assign(DV, { CM_COLORMAPS, cmFindColormap, cmDefaultColormap, cmTransparentBelowDefault, cmBuildLookupTable,
  cmCssGradient, cmDicomPalette, cmAddColormap });
})((globalThis.DV = globalThis.DV || {}));
