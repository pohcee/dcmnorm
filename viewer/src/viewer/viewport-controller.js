/**
 * ViewportController - one instance per visible pane in the multi-viewport grid
 * (viewport-grid.js). Owns everything of one viewport:
 * selected series/image/frame, zoom/pan/rotation/window-level state, Presentation
 * State resolution, multiframe playback, and the render pipeline (image/PDF/SR/
 * KOS/PR). Clones its DOM from the <template id="viewport-pane-template"> in
 * src/shell/markup.js and scopes per-pane lookups through this.$root instead of global
 * ids, since several instances share the same markup shape at once.
 *
 * Toolbar chrome (buttons/sliders/menus) is NOT per-pane - there is exactly one
 * toolbar/tool-settings row shared by the whole grid (src/shell/markup.js), matching
 * how radiology workstations keep per-viewport chrome to a minimal corner HUD and
 * drive everything else from a single global control surface acting on whichever
 * pane is "active" (this.isActivePane, set by ViewportGrid.setActive). Every
 * method that paints that shared toolbar checks isActivePane first and no-ops
 * otherwise - state (viewerToolMode, viewerImageState, windowLevelPresets, ...)
 * always updates regardless, so a background pane keeps rendering correctly and
 * repaints the toolbar faithfully the moment it becomes active (see paintToolbar).
 * Per-pane identity (series description, image/frame position) is shown via a
 * small always-on corner HUD (this.$root's .hud-title/.hud-subtitle) instead.
 *
 * Public surface consumed by ViewportGrid: loadStudySeries(studyEntry, seriesIndex),
 * setActive(bool) (also repaints the shared toolbar when becoming active),
 * getViewportSize(), showSelectedInstanceMetadata(), destroy(), plus the toolbar
 * action methods (setViewerToolMode, rotateViewerImage, etc.) that ViewportGrid's
 * shared toolbar wiring dispatches to on whichever controller is currently
 * viewportGrid.activeController. A Presentation State is on or off over the series
 * that its images are of; choosing its own entry of the series list
 * (_selectSeriesIndex) turns it on too; see getDisplayablePresentationStateInstances (study-store.js) and showPresentationState.
 */
(function (DV, $) {
// The viewer's words in its language (i18n.js); in a context without it (a test's own), in English.
const { t } = typeof DVI18n !== "undefined" ? DVI18n : typeof require === "function" ? require("./i18n.js") : vcEnglish();

function vcEnglish() {
  return { t: (text, params) => text.replace(/\{(\w+)\}/g, (all, name) => (params && Object.hasOwn(params, name) ? String(params[name]) : all)) };
}

// ---- Pure helpers (no DOM, no instance state) ----

function vcParseBackslashNumbers(value) {
  if (value == null) return [];
  return String(value)
    .split("\\")
    .map((token) => Number(token.trim()))
    .filter((number) => Number.isFinite(number));
}

function vcParseBackslashStrings(value) {
  if (value == null) return [];
  return String(value).split("\\");
}

// A failure of a stack slab that isn't about any of its frames: the host's storage failed or hasn't the data yet, no decode
// worker could be started, the source was closed, the study is gone or denied, or (a remote source) the server failed or the
// request timed out. Asking for the slab's frames one by one would fail the same way.
const VC_NOT_A_FRAME_CODES = new Set(["DV_DATA_PENDING", "DV_STORAGE_FAILED", "DV_WORKERS_UNAVAILABLE", "LOCAL_SOURCE_CLOSED", "DV_STUDY_NOT_FOUND",
  "DV_ACCESS_DENIED", "DV_LOAD_FAILED", "DV_CODEC_UNSUPPORTED"]);
function vcNotAboutAFrame(error) {
  if (!error) return false;
  if (VC_NOT_A_FRAME_CODES.has(error.code)) return true;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  if (typeof error.code === "string" && /TIMEOUT|TIMEDOUT|ECONN|NETWORK/i.test(error.code)) return true;
  const status = Number(error.status || error.statusCode);
  return status >= 500 || status === 408 || status === 429;
}

// Whether `source` gives overlay planes apart from the picture; they are then drawn over it (overlay-planes.js).
const vcGivesPlanes = (source) => !!source && typeof source.can === "function" && source.can("overlays");
// What studies.render is asked for in addition, for a picture that the planes are drawn over.
const vcWithoutPlanes = (source) => (vcGivesPlanes(source) ? { showOverlays: false } : {});

// Whether an image is drawn with an overlay plane in its picture: it has one (groups 6000 to 601E, by each group's Overlay Rows), and
// `source` can't give it apart (capability `overlays`). Such an image stays on studies.render, whatever the graphics card can do: a
// texture has the stored pixels alone, and the plane would be missing without a word. Of a source that can, overlay-planes.js draws them.
//
// The dictionary only assigns a public KEYWORD to the repeating group family's base entry, group
// 6000 - dcmnorm's JSON writer names that group's own tags "OverlayRows" etc. (plain keyword,
// like any other standard tag), and only falls back to a hex-tag key ("60020010") for additional
// overlay groups (6002-601E) beyond the first, which have no keyword of their own. A hex-only
// scan (as this used to be) never matches the common single-overlay case at all - group 6000's
// own field is never hex-keyed - so this checks the keyword first, then hex for 6002+.
function vcHasOverlayPlane(metadata, source) {
  if (!metadata || vcGivesPlanes(source)) return false;
  if (metadata.OverlayRows != null) return true;
  for (let group = 0x6002; group <= 0x601e; group += 2) {
    const key = group.toString(16).padStart(4, "0").toUpperCase() + "0010";
    if (metadata[key] != null) return true;
  }
  return false;
}

// Whether `metadata` describes a color instance (true RGB/YBR variants, or PALETTE COLOR) as
// opposed to grayscale. On its own this says nothing about GPU-texture eligibility - dcmnorm's
// texture-export path now has a full color decode (RGB/YBR + PALETTE COLOR, see
// dicom_io::render::decode_frame_texture_rgb_values), so most color images DO reach the GPU tier;
// see vcColorPassthroughEligible below for the one color case that's excluded from it instead.
// Window/level is the one thing that stays exclusively grayscale (isWindowLevelToolAvailable
// checks this directly) - color has no window/level concept regardless of source lossy/lossless
// status.
function vcIsColorImage(metadata) {
  if (!metadata) return false;
  const samplesPerPixel = Number(metadata.SamplesPerPixel);
  if (Number.isFinite(samplesPerPixel) && samplesPerPixel > 1) return true;
  const photometric = String(metadata.PhotometricInterpretation || "").toUpperCase();
  return photometric === "PALETTE COLOR";
}

// A color instance eligible for the server's byte-for-byte JPEG-Baseline passthrough (see
// viewer-core's isColorPassthroughEligible) doesn't need - and gains nothing from - the GPU texture
// pipeline: passthrough is strictly cheaper (zero decode) for that one case, and it's already a
// one-shot DONE state, not a "pending upgrade." Every OTHER color instance - lossless, or
// lossy-but-not-passthrough-eligible (JPEG Extended, JPEG2000 lossy, MPEG/H.264/HEVC video, ...) -
// benefits from the SAME decode-once/texture-cache mechanism grayscale already gets for any
// transfer syntax; it just needs the color-aware decode/texture packing dcmnorm now has (see
// pack_dicom_rgb_frame_texture and friends). The GPU-path badge already labels a lossy-source
// texture correctly via sourceIsLossy, independent of anything the texture response itself
// reports (see classifyDisplayQuality), so serving one is exactly as honest as doing so for
// grayscale today. Overlay presence is excluded separately by the existing vcHasOverlayPlane
// check at every call site below, so it isn't duplicated here.
// `source`: the pane's study source. A source that draws the stored image (`textureFirst`: the files or a host's storage
// are in this page, studySourceDrawsStoredImage) has no passthrough: for it a colour JPEG is decoded once, in the decode
// workers, into the frame stack like any other colour image, and a cine of it plays from that stack by the clock. Without
// a source the rule is the remote one.
function vcColorPassthroughEligible(metadata, source) {
  if (source && DV.studySourceDrawsStoredImage(source)) return false;
  return vcIsColorImage(metadata)
    && String((metadata && metadata.TransferSyntaxUID) || "").trim() === DV.JPEG_BASELINE_TRANSFER_SYNTAX_UID;
}

// The panes that play a cine now, and who is told: { playing (any pane), panes (how many), started (this pane: true, it
// started; false, it stopped) } and the pane's study, series and sop, with fps and clock (whether it plays by the clock) when
// it started, whenever one starts or stops (viewer-main.js makes it the session's "playback" event, so that a host
// can make way for it: docs/viewer-host-contract.md section 8). One set for the page: the panes of every window are here.
const vcPlayback = {
  playing: new Map(), // controller -> what it plays
  listener: null,
  set(controller, what) {
    const was = this.playing.get(controller);
    if (!what && !was) return;
    if (what) this.playing.set(controller, what);
    else this.playing.delete(controller);
    this._hold(controller);
    this._tell(what || was, !!what);
  },
  // Each study store of a pane that played or plays holds its own prefetch while any cine plays (StudyStore.setPlaying).
  _hold(controller) {
    const stores = new Set([controller, ...this.playing.keys()].map((c) => c && c.studyStore).filter((store) => store && typeof store.setPlaying === "function"));
    const playing = [...this.playing.values()];
    for (const store of stores) store.setPlaying(playing);
  },
  // A playing pane's cine began or ended waiting for decoded frames: told with started still true.
  buffer(controller, on) {
    const what = this.playing.get(controller);
    if (!what || !!what.buffering === on) return;
    what.buffering = on;
    this._tell(what, true);
  },
  _tell(what, started) {
    const { fps, clock, buffering, ...where } = what;
    const detail = { playing: this.playing.size > 0, panes: this.playing.size, started, ...where, ...(started ? { fps, clock } : {}), buffering: started && !!buffering };
    if (this.listener) {
      try {
        this.listener(detail);
      } catch (error) {
        console.warn("[viewer] the playback listener failed", error);
      }
    }
  },
};

// DV.vcOnPlayback(fn): fn is told of every start and stop of a pane's cine (vcPlayback); null: no one. -> the panes playing now.
function vcOnPlayback(fn) {
  vcPlayback.listener = typeof fn === "function" ? fn : null;
  return vcPlayback.playing.size;
}

// A window's center or width as text: whole, with decimals for a window narrower than 1 (an image of small values).
function vcWindowNumber(value, width) {
  if (!(width > 0 && width < 1)) return `${Math.round(value)}`;
  return `${Number(Number(value).toFixed(Math.min(20, 2 - Math.floor(Math.log10(width)))))}`;
}

function vcGetWindowLevelPresets(instanceMetadata) {
  if (!instanceMetadata) return [];
  const centers = vcParseBackslashNumbers(instanceMetadata.WindowCenter);
  const widths = vcParseBackslashNumbers(instanceMetadata.WindowWidth);
  const explanations = vcParseBackslashStrings(instanceMetadata.WindowCenterWidthExplanation);
  const count = Math.min(centers.length, widths.length);
  const presets = [];
  for (let i = 0; i < count; i++) {
    if (!(widths[i] > 0)) continue; // no window
    const label = (explanations[i] || "").trim();
    presets.push({
      center: centers[i],
      width: widths[i],
      label: label || t("WW {width} / WL {level}", { width: Math.round(widths[i]), level: Math.round(centers[i]) }),
    });
  }
  // The modality's standard windows after the image's own: the image's keep their 1-9 keys, a standard one the
  // image already carries is not listed twice. CT only: its values are Hounsfield units on every scanner; MR/PT/XA
  // values have no common scale to preset. The host's config may have its own for a modality (windowPresets).
  const modality = String(instanceMetadata.Modality || "").toUpperCase();
  const ofHost = DV.viewerConfig ? DV.viewerConfig.windowPresets(modality) : null;
  (ofHost || VC_MODALITY_WINDOW_PRESETS[modality] || []).forEach((preset) => {
    if (presets.some((p) => Math.abs(p.center - preset.center) < 0.5 && Math.abs(p.width - preset.width) < 0.5)) return;
    // The viewer's own presets name themselves in the viewer's language; the host's are as it gave them.
    const label = typeof preset.label === "function" ? preset.label() : preset.label;
    presets.push({ ...preset, label, standard: true });
  });
  return presets;
}

// The longest side Save as DICOM captures (Rows and Columns are US).
const SC_MAX_SIDE = 65535;

// A right press that moved less is a click: it opens the pane's menu where the button has a tool too.
const MENU_PRESS_PX = 3;

const VC_MODALITY_WINDOW_PRESETS = Object.freeze({
  CT: Object.freeze([
    { label: () => t("Soft tissue"), center: 40, width: 400 },
    { label: () => t("Lung"), center: -600, width: 1500 },
    { label: () => t("Bone"), center: 480, width: 2500 },
    { label: () => t("Brain"), center: 40, width: 80 },
    { label: () => t("Mediastinum"), center: 50, width: 350 },
    { label: () => t("Liver"), center: 60, width: 160 },
  ]),
});

// Window/Level drag/slider bounds for an instance, derived from the physical value range its
// stored pixels can actually take (BitsStored/PixelRepresentation through RescaleSlope/Intercept)
// instead of fixed CT-sized limits - a 16-bit unsigned DX/MG reads WL ~28000 / WW ~56000, which
// the old hardcoded [-2000, 2000] / [1, 4000] clamps snapped to all-white on the first drag tick.
// The CT-sized limits stay as a floor so nothing gets narrower than before; centers may sit up to
// one full span outside the data so a window can still be pushed all the way to one end.
// windowLevelPresetActiveIndex sentinels besides 0..n-1 (windowLevelPresets): -1 = each image's
// own default (tags, else server min/max), -2 = a custom manual window, -3 = Auto (computed from
// the displayed pixels' histogram, per image - see GpuVolumeRenderer.computeAutoWindow).
const VC_WINDOW_LEVEL_DEFAULT_INDEX = -1;
const VC_WINDOW_LEVEL_AUTO_INDEX = -3;
// The image line's tooltip on a stack (src/shell/markup.js has the same; an MPR / 3D pane sets its own).
const vcImageLineTitle = () => t("Image: scroll tool, first/last image, cine, MPR / 3D and this pane's link group");

const VC_DEFAULT_WINDOW_LEVEL_BOUNDS = { centerMin: -2000, centerMax: 2000, widthMax: 4000 };

function vcGetWindowLevelBounds(instanceMetadata) {
  const bitsStored = instanceMetadata ? vcParseBackslashNumbers(instanceMetadata.BitsStored)[0] : undefined;
  if (!Number.isFinite(bitsStored) || bitsStored < 1 || bitsStored > 32) return { ...VC_DEFAULT_WINDOW_LEVEL_BOUNDS };
  const signed = vcParseBackslashNumbers(instanceMetadata.PixelRepresentation)[0] === 1;
  const slope = vcParseBackslashNumbers(instanceMetadata.RescaleSlope)[0] || 1;
  const intercept = vcParseBackslashNumbers(instanceMetadata.RescaleIntercept)[0] || 0;
  const storedMin = signed ? -(2 ** (bitsStored - 1)) : 0;
  const storedMax = signed ? 2 ** (bitsStored - 1) - 1 : 2 ** bitsStored - 1;
  const physicalA = storedMin * slope + intercept;
  const physicalB = storedMax * slope + intercept;
  const low = Math.min(physicalA, physicalB);
  const high = Math.max(physicalA, physicalB);
  const span = Math.max(high - low, 1);
  return {
    centerMin: Math.min(VC_DEFAULT_WINDOW_LEVEL_BOUNDS.centerMin, low - span),
    centerMax: Math.max(VC_DEFAULT_WINDOW_LEVEL_BOUNDS.centerMax, high + span),
    widthMax: Math.max(VC_DEFAULT_WINDOW_LEVEL_BOUNDS.widthMax, span * 2),
  };
}

// --- Orientation markers (HUD edge labels) ---
// DICOM patient space is LPS: +X = toward patient Left, +Y = toward patient Posterior,
// +Z = toward patient Head (Superior). A direction cosine vector's dominant component(s) map to
// a compound label (e.g. "R", or "RA" for an oblique direction with two significant components),
// ordered most-to-least dominant so oblique series - not just axis-aligned axial/sagittal/coronal
// - get a meaningful marker instead of just the single nearest cardinal direction.
function vcOrientationLabelForVector(vector) {
  const [x, y, z] = vector;
  const axes = [
    { abs: Math.abs(x), label: x < 0 ? "R" : "L" },
    { abs: Math.abs(y), label: y < 0 ? "A" : "P" },
    { abs: Math.abs(z), label: z < 0 ? "F" : "H" },
  ];
  return axes
    .filter((axis) => axis.abs > 0.05)
    .sort((a, b) => b.abs - a.abs)
    .map((axis) => axis.label)
    .join("");
}

// Derives the four edge labels (what direction you're looking toward at the top/right/bottom/
// left of the DISPLAYED image) from an instance's ImageOrientationPatient (row + column direction
// cosines) plus the pane's own rotation/flip transform, so a manually rotated/flipped view - or
// an obliquely-prescribed series - still shows correct markers rather than only the four values a
// naive un-transformed axis-aligned lookup would produce. Returns null when the instance carries
// no ImageOrientationPatient (common for CR/DX/secondary-capture, not just CT/MR).
function vcComputeOrientationLabels(imageOrientationPatient, rotationDeg, flipH, flipV) {
  const values = DV.splitDicomMultiValue(imageOrientationPatient);
  if (values.length < 6) return null;
  const rowVector = values.slice(0, 3); // direction of increasing column index (moving right)
  const colVector = values.slice(3, 6); // direction of increasing row index (moving down)
  const negate = (v) => v.map((n) => -n);

  let top = vcOrientationLabelForVector(negate(colVector));
  let right = vcOrientationLabelForVector(rowVector);
  let bottom = vcOrientationLabelForVector(colVector);
  let left = vcOrientationLabelForVector(negate(rowVector));

  // Flip is visually innermost (applied to the image before rotation - see
  // applyViewerImageState's transform string), so swap left/right and top/bottom first.
  if (flipH) { const t = left; left = right; right = t; }
  if (flipV) { const t = top; top = bottom; bottom = t; }

  const steps = (((Math.round(rotationDeg / 90) * 90) % 360) + 360) % 360 / 90;
  for (let i = 0; i < steps; i++) {
    const next = { top: left, right: top, bottom: right, left: bottom };
    top = next.top; right = next.right; bottom = next.bottom; left = next.left;
  }

  return { top, right, bottom, left };
}

// Converts a PR's pixel-space DisplayedAreaSelectionSequence crop into the same
// {zoom, panX, panY} baseline the manual zoom/pan tools already use, so a PR-driven crop is
// just a different starting point for the exact same transform pipeline. Returns null if
// there's no crop or it's effectively the full image.
function vcComputeCropZoomPan(crop, columns, rows, boxWidth, boxHeight) {
  if (!crop || !(columns > 0) || !(rows > 0) || !(boxWidth > 0) || !(boxHeight > 0)) return null;
  const left = crop.left - 1;
  const top = crop.top - 1;
  const cropWidth = crop.right - left;
  const cropHeight = crop.bottom - top;
  if (!(cropWidth > 0) || !(cropHeight > 0)) return null;

  const coverageFraction = (cropWidth * cropHeight) / (columns * rows);
  if (coverageFraction > 0.98) return null;

  const scaleFull = Math.min(boxWidth / columns, boxHeight / rows);
  const scaleCrop = Math.min(boxWidth / cropWidth, boxHeight / cropHeight);
  const zoom = Math.max(0.1, Math.min(8, scaleCrop / scaleFull));

  const cropCenterX = left + cropWidth / 2;
  const cropCenterY = top + cropHeight / 2;
  return {
    zoom,
    panX: -scaleCrop * (cropCenterX - columns / 2),
    panY: -scaleCrop * (cropCenterY - rows / 2),
  };
}

// --- Display rules - the geometry is src/viewer/display-geometry.js's ---

const VC_OPPOSITE_DIRECTION = Object.freeze({ A: "P", P: "A", R: "L", L: "R", H: "F", F: "H" });

// A pane's `display` rule as the controller keeps it: {orient?, align?, size?} (a copy), or null for nothing usable.
function vcNormalizeDisplayRule(rule) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return null;
  const out = {};
  if (rule.orient != null) out.orient = Array.isArray(rule.orient) ? rule.orient.slice() : rule.orient;
  if (rule.align != null) out.align = Array.isArray(rule.align) ? rule.align.slice() : [rule.align];
  if (rule.size === "fit" || rule.size === "group" || rule.size === "true") out.size = rule.size;
  return Object.keys(out).length ? out : null;
}

// [toRight, toBottom] main letters of a direction pair ("P\\L", ["P", "L"]) or null - the rule's own `orient`.
function vcDirectionPair(raw) {
  const parts = Array.isArray(raw) ? (raw.length === 1 ? String(raw[0]).split("\\") : raw) : String(raw == null ? "" : raw).split("\\");
  if (parts.length !== 2) return null;
  const letters = parts.map((p) => String(p == null ? "" : p).trim().toUpperCase().charAt(0));
  return letters.every((l) => VC_OPPOSITE_DIRECTION[l]) ? letters : null;
}

// The screen sides ("left" | "right" | "top" | "bottom") a rule's `align` directions end up on: the rule's `orient`
// says which patient direction points right and down, so this needs no image.
function vcDisplayAlignedSides(rule) {
  const orient = rule && rule.orient ? vcDirectionPair(rule.orient) : null;
  if (!orient || !rule.align) return [];
  const sides = [];
  for (const raw of rule.align) {
    const d = String(raw == null ? "" : raw).trim().toUpperCase().charAt(0);
    const side = d === orient[0] ? "right" : d === VC_OPPOSITE_DIRECTION[orient[0]] ? "left"
      : d === orient[1] ? "bottom" : d === VC_OPPOSITE_DIRECTION[orient[1]] ? "top" : null;
    if (side && !sides.includes(side)) sides.push(side);
  }
  return sides;
}

// Which side of the STORED raster (the server render is never flipped or rotated: that is CSS) holds the image edge
// in the rule's first align direction - the tissue box's alignEdge. Null without orientation or align.
function vcRasterAlignEdge(metadata, frameIndex, rule) {
  if (typeof DVDisplayGeometry === "undefined" || !rule || !rule.align || !rule.align.length) return null;
  const stored = DVDisplayGeometry.patientOrientation(metadata, frameIndex, rule.orient);
  const d = String(rule.align[0] == null ? "" : rule.align[0]).trim().toUpperCase().charAt(0);
  if (!stored || !VC_OPPOSITE_DIRECTION[d]) return null;
  if (d === stored[0]) return "right";
  if (d === VC_OPPOSITE_DIRECTION[stored[0]]) return "left";
  if (d === stored[1]) return "bottom";
  if (d === VC_OPPOSITE_DIRECTION[stored[1]]) return "top";
  return null;
}

// A screen vector through a view's flip then rotation (applyViewerImageState's order) - a PR crop's pan is computed
// for the unoriented image, so an oriented pane turns it the same way as the image.
function vcOrientVector([x, y], { rotation = 0, flipH = false, flipV = false }) {
  const fx = flipH ? -x : x;
  const fy = flipV ? -y : y;
  const rad = (Number(rotation) * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad));
  const sin = Math.round(Math.sin(rad));
  return [fx * cos - fy * sin, fx * sin + fy * cos];
}

// The breast (tissue) bounding box of an image in image pixels, from a server render (`{blob}` or `{url}`, a blob:
// URL of this realm): drawn into a canvas of at most 256 px, DVDisplayGeometry.tissueBoundingBox, scaled to
// columns x rows. Never throws: any failure is null (the whole image is used).
async function vcComputeTissueBox(source, columns, rows, alignEdge) {
  try {
    if (typeof DVDisplayGeometry === "undefined" || typeof createImageBitmap !== "function") return null;
    const blob = source.blob || (await (await fetch(source.url)).blob());
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    let canvas;
    if (typeof OffscreenCanvas !== "undefined") {
      canvas = new OffscreenCanvas(width, height);
    } else {
      canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, width, height);
    if (typeof bitmap.close === "function") bitmap.close();
    const box = DVDisplayGeometry.tissueBoundingBox(ctx.getImageData(0, 0, width, height), { alignEdge });
    return box ? DVDisplayGeometry.scaleBox(box, width, height, columns, rows) : null;
  } catch (error) {
    console.warn("[viewer] tissue box", error && error.message ? error.message : error);
    return null;
  }
}

// What a document of the pane is called where it isn't there (_documentNotHere): "This report", "Report 2 of 3".
function vcDocumentWhich(kind, index, count) {
  const params = { index: index + 1, count };
  const many = count > 1;
  switch (kind) {
    case "pdf": return many ? t("Document {index} of {count}", params) : t("This document");
    case "sr": return many ? t("Report {index} of {count}", params) : t("This report");
    case "kos": return many ? t("Key object selection {index} of {count}", params) : t("This key object selection");
    case "pr": return many ? t("Presentation state {index} of {count}", params) : t("This presentation state");
    default: return many ? t("Object {index} of {count}", params) : t("This object");
  }
}
// A pane lower than this has no room for every line of its HUD.
const VC_LOW_PANE_PX = 220;
const VC_SVG_NS = "http://www.w3.org/2000/svg";

// --- DICOM Structured Report (SR) pure rendering helpers ---

function vcGetSrCodeMeaning(codeSequence) {
  if (Array.isArray(codeSequence) && codeSequence[0]) {
    return codeSequence[0].CodeMeaning || codeSequence[0].CodeValue || null;
  }
  return null;
}

function vcGetSrConceptLabel(node) {
  return node ? vcGetSrCodeMeaning(node.ConceptNameCodeSequence) : null;
}

function vcFormatSrDateTime(value) {
  const str = String(value == null ? "" : value).trim();
  const match = str.match(/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/);
  if (!match) return str || null;
  const [, y, mo, d, h, mi, s] = match;
  let out = `${y}-${mo}-${d}`;
  if (h != null) out += ` ${h}:${mi || "00"}:${s || "00"}`;
  return out;
}

function vcFormatSrDate(value) {
  const str = String(value == null ? "" : value).trim();
  const match = str.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!match) return str || null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function vcFormatSrNodeValue(node) {
  switch (node.ValueType) {
    case "TEXT":
      return node.TextValue != null ? String(node.TextValue) : null;
    case "CODE":
      return vcGetSrCodeMeaning(node.ConceptCodeSequence);
    case "NUM": {
      const measured = Array.isArray(node.MeasuredValueSequence) ? node.MeasuredValueSequence[0] : null;
      if (!measured || measured.NumericValue == null) return null;
      const unit = vcGetSrCodeMeaning(measured.MeasurementUnitsCodeSequence);
      return unit ? `${measured.NumericValue} ${unit}` : String(measured.NumericValue);
    }
    case "DATETIME":
      return vcFormatSrDateTime(node.DateTime);
    case "DATE":
      return vcFormatSrDate(node.Date);
    case "TIME":
      return node.Time != null ? String(node.Time) : null;
    case "UIDREF":
      return node.UID != null ? String(node.UID) : null;
    case "PNAME": {
      const pn = node.PersonName;
      if (pn == null) return null;
      return typeof pn === "string" ? pn : (pn.Alphabetic || JSON.stringify(pn));
    }
    case "IMAGE": {
      const ref = Array.isArray(node.ReferencedSOPSequence) ? node.ReferencedSOPSequence[0] : null;
      return ref ? (ref.ReferencedSOPInstanceUID || null) : null;
    }
    default:
      return null;
  }
}

function vcRenderSrNodeHtml(node, depth) {
  if (!node || typeof node !== "object") return "";
  const label = vcGetSrConceptLabel(node);
  const children = Array.isArray(node.ContentSequence) ? node.ContentSequence : [];
  const childrenHtml = children.map((child) => vcRenderSrNodeHtml(child, depth + 1)).join("");

  if (node.ValueType === "CONTAINER") {
    return `
      <div class="sr-node sr-node-container">
        <div class="sr-node-title">${DV.escapeHtml(label || t("Section"))}</div>
        <div class="sr-node-children">${childrenHtml}</div>
      </div>
    `;
  }

  const value = vcFormatSrNodeValue(node);
  let valueHtml = value != null
    ? DV.escapeHtml(value)
    : `<span class="sr-node-empty">&mdash;</span>`;

  if (node.ValueType === "IMAGE" && value) {
    valueHtml = `<a href="#" class="sr-image-link" data-sop-instance-uid="${DV.escapeHtml(value)}">${DV.escapeHtml(value)}</a>`;
  }

  return `
    <div class="sr-node sr-node-leaf">
      ${label ? `<span class="sr-node-label">${DV.escapeHtml(label)}:</span> ` : ""}<span class="sr-node-value">${valueHtml}</span>
      ${childrenHtml ? `<div class="sr-node-children">${childrenHtml}</div>` : ""}
    </div>
  `;
}

function vcRenderSrDocument(instance) {
  const title = vcGetSrConceptLabel(instance) || t("Structured Report");
  const metaParts = [];
  if (instance.CompletionFlag) metaParts.push(t("Completion: {value}", { value: instance.CompletionFlag }));
  if (instance.VerificationFlag) metaParts.push(t("Verification: {value}", { value: instance.VerificationFlag }));
  if (instance.ContentDate) metaParts.push(t("Content Date: {value}", { value: vcFormatSrDate(instance.ContentDate) }));
  if (instance.AccessionNumber) metaParts.push(t("Accession: {value}", { value: instance.AccessionNumber }));

  const rootChildren = Array.isArray(instance.ContentSequence) ? instance.ContentSequence : [];
  const bodyHtml = rootChildren.map((child) => vcRenderSrNodeHtml(child, 0)).join("")
    || `<div class='sr-empty'>${DV.escapeHtml(t("No structured content available."))}</div>`;

  return `
    <div class="sr-report">
      <div class="sr-report-title">${DV.escapeHtml(title)}</div>
      ${metaParts.length ? `<div class="sr-report-meta">${DV.escapeHtml(metaParts.join(" · "))}</div>` : ""}
      <div class="sr-report-body">${bodyHtml}</div>
    </div>
  `;
}

// --- Key Object Selection (KOS) pure reference-collection helpers ---
// (image-reference collection itself - collectSrImageReferences - now lives in study-store.js,
// shared with series-panel.js's KOS thumbnail resolution)

function vcCollectSrTextItems(nodes, out) {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    if (node.ValueType === "TEXT" && node.TextValue) {
      out.push({ label: vcGetSrConceptLabel(node), value: String(node.TextValue) });
    }
    if (Array.isArray(node.ContentSequence)) {
      vcCollectSrTextItems(node.ContentSequence, out);
    }
  }
}

// Debounce for the settle-triggered background GPU upgrade (see _scheduleGpuUpgrade) - a rapid
// continuous scroll never fires a single upgrade attempt until navigation actually stops, so the
// fast server-side path (below) is the only thing paying a cost per scroll tick. Mirrors
// mpr-controller.js's own MPR_IDLE_SETTLE_MS in spirit, kept separate since the two paths' costs
// differ (a single-frame texture fetch vs. a whole-volume one).
const GPU_UPGRADE_SETTLE_MS = 400;

// How often one render loads its frame's texture when another load keeps taking the renderer's frame slot
// (_renderCurrentSeriesImageViaGpu).
const GPU_FRAME_LOAD_ATTEMPTS = 3;
// How long a slide's pane is only blank while it waits for the rest of the slide, before it says so (_waitForSlide).
const SLIDE_WAIT_SAID_MS = 400;
// Two values are shown apart (_twoValuesWindow) once this many frames had no third one, or all of them where there are fewer, when
// the file's own window leaves less than this share of the greys between them.
const TWO_VALUES_SEEN = 16;
const TWO_VALUES_APART = 0.1;

// Whether the renderer's frame slot (its frameMeta) holds the picture a load got `loaded` for: the same meta, or that of
// another load of the same picture (frameId: image, frame, version and pixels, gpu-volume-renderer.js gpuFrameId).
function gpuSlotHoldsFrame(slotMeta, loaded) {
  return slotMeta === loaded || (!!slotMeta && loaded.frameId != null && slotMeta.frameId === loaded.frameId);
}

// Vertical pixels of click-drag movement, in Scroll tool mode, that equal one wheel "tick" -
// see ViewportController._wireEvents' "scroll" dragState handling. Tuned to feel similar to a
// single mouse-wheel notch rather than 1:1 with pixels, which would blow through an entire
// stack on a short drag.
const SCROLL_DRAG_PIXELS_PER_STEP = 15;
// How far the arrow keys scroll a PDF.
const PDF_SCROLL_PX = 60;

// ---- ViewportController ----

class ViewportController {
  // How long a frame that couldn't be shown stays black before it is asked for again (_retryUnshownFrames).
  static UNSHOWN_RETRY_MS = 10000;
  static FIRST_MS = 5000; // how long a pane shows nothing until it is known which image of its series is the first one
  static OPENING_MS = 120000; // for how long a series that is opened may still go to its first image

  constructor({ index, studyStore, source, template, container, onSelectionChanged, onActivate, onInteraction, paneLink }) {
    this.index = index;
    this.studyStore = studyStore;
    // The StudySource (study-source.js) every request of this pane goes through.
    this.source = source;
    this.onSelectionChanged = onSelectionChanged || (() => {});
    this.selectionWatches = new Set(); // () => void: before an image is drawn, whoever chose it (study-objects.js showKeyImages)
    this.onActivate = onActivate || (() => {});
    // Cross-pane linking (see pane-link-controller.js) - fired via
    // _notifyLinkInteraction() at this pane's own natural "the user just changed something"
    // points. _applyingLinkedUpdate is set around every applyLinked*() call (PaneLinkController's
    // own _guardApply) so applying a linked update to THIS pane never itself re-broadcasts.
    this.onInteraction = onInteraction || (() => {});
    this._applyingLinkedUpdate = false;
    // The grid-wide PaneLinkController instance (shared reference, not owned here) - the
    // Crosshair tool reads its own .enabled to decide whether clicking would actually DO
    // anything (see _updateCrosshairToolButton); everything else about linking is driven the
    // other way, via onInteraction above.
    this.paneLink = paneLink || null;

    // Whether this pane is the one the single shared toolbar currently drives - set by
    // ViewportGrid via setActive(). Every method that paints the shared toolbar checks this
    // first; internal state (below) always stays correct regardless, so switching which pane
    // is active repaints the toolbar faithfully via paintToolbar().
    this.isActivePane = false;

    // Whether the reader put this pane's series here (a drop or a thumbnail click, set by
    // ViewportGrid.activateSeriesInPane as soon as they ask), as opposed to a hanging protocol.
    this.userAssigned = false;
    // The message of a pane reserved by showReserved(), else null; whether that is only waiting (quiet-open: the pane is
    // black with its line, and says it only after a while), not why something can't be shown.
    this._reservedMessage = null;
    this.reservedWaits = false;

    this.studyEntry = null;
    this.seriesIndex = -1;
    this.selectedSeries = null;
    this.selectedSeriesImageIndex = 0;
    this.selectedFrameIndex = 0;
    this.viewerToolMode = "browse";
    this._configTool = DV.viewerConfig ? DV.viewerConfig.defaultTool() : null; // the left button's tool, by the host
    this.viewerImageState = {
      zoom: 1, panX: 0, panY: 0, window: 1, level: 0.5,
      rotation: 0, flipH: false, flipV: false, invert: false,
    };
    // Display rule of a hanging protocol pane (see "Display rules" below):
    // the rule in force for this pane's series, or null. _pendingDisplayRule is what setDisplayRule() left for the
    // next series selection (undefined: none). displayOverridden: the reader has zoomed/panned/rotated/flipped this
    // pane since the rule was applied, so it is not re-applied until the next series or a Reset.
    this.displayRule = null;
    this._pendingDisplayRule = undefined;
    this.displayOverridden = false;
    // CSS px per mm of the grid's `size: "group"` members (ViewportGrid._refreshDisplay), or null.
    this.displayGroupScale = null;
    // The view the rule last produced ({zoom, panX, panY, rotation, flipH, flipV}) and its notes, the image
    // (`sop:frame`) and pane size (`WxH`) it was computed for.
    this._displayView = null;
    this._displayNotes = [];
    this._displayImageKey = null;
    this._displaySizeKey = null;
    // Set by applyPresentationStateVisualsForCurrentImage when it has just written a PR crop's (unoriented) pan.
    this._cropJustApplied = false;
    // Grid hooks (ViewportGrid._createController): the shared tissue-box cache (`sop:frame` -> box | null; undefined
    // while computing), the screen calibration of this pane's surface (mm per CSS px or null), and "my display
    // input changed" (the group scale and the back-to-back joins are recomputed).
    this.displayTissueBoxes = null;
    this.getScreenCalibration = null;
    this.onDisplayChanged = null;
    this.onResized = null; // the pane was drawn at a new size, in the frame that shows it
    this.currentRenderedImageSrc = "";
    this.currentRenderedMimeType = "";
    this.dragState = null;
    // rAF-throttle guard for the hover pixel/voxel probe - see _wireEvents' own
    // mousemove-probe handler.
    this._probeRafPending = false;
    this.currentWindowCenter = null;
    this.currentWindowWidth = null;
    this.windowLevelPresets = [];
    this.windowLevelPresetActiveIndex = 0;
    this.windowLevelPresetSopInstanceUID = null;
    this.windowLevelPanelOpen = false;
    this.zoomPanelOpen = false;
    this.mprPanelOpen = false;
    this.zoomBounds = { min: 0.25, max: 3 };
    this.seriesWindowLevelOverride = null;
    this.seriesWindowLevelOverrideSeriesUid = null;
    // Auto W/L mode (see selectWindowLevelPreset): sticky across images/series in this pane until
    // the user picks a preset/Default or drags W/L. Windows are computed per image (a series can
    // mix value ranges), cached by `${sopInstanceUID}:${frameIndex}`.
    this.autoWindowLevelActive = false;
    this._autoWindowCache = new Map();
    this.selectedPresentationStateSopUid = null;
    this.activePresentationStatePlan = null;
    this.activePresentationStateSops = []; // its objects: several that were saved together are one to the reader
    this._stateHeld = null; // { sops }: one that is to come on again once its object is here (_holdPresentationState)
    this.activePresentationStateWarmedSeriesIds = []; // seriesList ids (one per split part)
    this.pendingPresentationStateCropApply = false;
    // The displayed-area crop last applied as the zoom/pan baseline (as "l,t,r,b"), so scrolling
    // re-applies only when the next image's own crop differs.
    this.appliedPresentationStateCropKey = null;
    // Which "container" instance (a PDF/SR/KOS/PR document - see _containerInstanceKindAndList)
    // within the current series is active, for series whose Instance level isn't just "the Nth
    // real image" - those already have their own index (selectedSeriesImageIndex). Reset to 0
    // whenever _selectSeriesIndex switches series.
    this.activeContainerInstanceIndex = 0;
    this.playbackTimer = null;
    this.playbackRenderInFlight = false;
    this.playbackClock = null; // a cine's DVPaneVideo.CineClock, from its last start
    this.playbackFps = 15;
    this._resizeTimer = null;
    this._resizeObserver = null;
    // `${sopInstanceUID}:${frameIndex}` of whatever's currently uploaded into
    // mprController.gpuRenderer's 2D frame texture, or null - lets
    // _renderCurrentSeriesImageViaGpu tell "window/level changed on the same image" (redraw only,
    // no network) apart from "a different image is now selected" (needs a fresh texture fetch).
    this._gpuFrameTextureKey = null;
    // "instance:<sopUID>" or "series:<seriesUID>" of whatever's currently uploaded into
    // mprController.gpuRenderer's stack texture array, or null - same "redraw vs. re-fetch"
    // distinction _gpuFrameTextureKey makes, for the frame-stack tier (see
    // _performFrameStackUpgrade/_resolveStackLayerIfResident).
    this._stackTextureKey = null;
    // Set true by clearViewport() (the one reliable "a genuinely new series was just selected"
    // hook) - consumed by the first successful server-side render landing in
    // renderCurrentSeriesImage to fire the background GPU upgrade IMMEDIATELY instead of on the
    // usual settle timer. The settle debounce exists to damp rapid SCROLLING; it has no reason
    // to also delay the very first paint of a series the user just chose to open, especially now
    // that a whole-series volume/stack upgrade benefits every image in it equally (see
    // isCurrentSeriesSelection), not just whichever one happened to be selected when it fired.
    this._freshSeriesSelection = false;
    // stackKey of a frame-stack fetch/upload CURRENTLY in flight, or null - see
    // _performFrameStackUpgrade's own comment on why this is a separate guard from
    // _stackTextureKey (which only reflects "already landed", not "already being fetched").
    this._stackUpgradeInFlightKey = null;
    // "server" or "client" (or null, nothing rendered yet) - the `mode` of the most recent
    // classifyDisplayQuality call (src/viewer/lib/utils.js), tracked here (not re-derived) so
    // isWindowLevelToolAvailable() can gate on it without a display-text string match - see that
    // method's own doc for why server mode disables Window/Level. Kept in sync by
    // updateQualityHud, which every paint goes through.
    this._currentDisplayMode = null;
    this._eventNamespace = `.vp${index}-${Math.random().toString(36).slice(2)}`;
    // The pane's own document/window: its container may live in another same-origin window
    // (a secondary-screen surface sharing this realm). Whatever depends on where the pane is shown
    // - drag listeners, rAF, ResizeObserver, timers, computed style, devicePixelRatio, new nodes -
    // comes from there: events, frames and resizes happen in that window, and its timers are not
    // throttled when only this page is hidden. Plain document/window for a pane on this page.
    this.doc = container.ownerDocument || document;
    this.win = this.doc.defaultView || window;

    const fragment = template.content.cloneNode(true);
    this.$root = $(fragment).find(".viewport-pane");
    $(container).append(this.$root);
    this._defaultPlaceholderText = this.$root.find(".viewer-placeholder").text();

    // MPR (Multiplanar Reformation): plane state/interaction lives in its own composed class
    // (mpr-controller.js) rather than folded into this already-large one - see that file's own
    // header comment. The orientation-cube widget is purely visual/interactive and only ever
    // relevant while mprController.active, but is created unconditionally here (hidden by
    // default) like every other per-pane HUD element.
    this.mprController = new DV.MprController(this);
    this.orientationCube = new DV.OrientationCube(this.$root.find(".viewport-orientation-cube")[0]);
    this.orientationCube.onDragRotate = (deltaX, deltaY) => this.mprController.handleDragMove(deltaX, deltaY);

    // Measurements and annotations (src/viewer/measurements.js): an SVG overlay in pane pixels, records in
    // the StudyStore. Optional so a page without measurements.js still works.
    this.measurePanelOpen = false;
    this.measureOverlay = typeof DVMeasurements !== "undefined" ? new DVMeasurements.MeasurementOverlay(this) : null;
    // The segments over the image (src/viewer/segmentation-layer.js).
    this.segmentationLayer = DV.SegmentationLayer ? new DV.SegmentationLayer(this) : null;
    // What CAD reports of the study marked (src/viewer/cad-marks.js).
    this.cadLayer = DV.cadMarks ? new DV.cadMarks.CadLayer(this) : null;
    // What the study has for the image that isn't an image itself, and whether it is on (src/viewer/study-objects.js).
    this.keyImageNotes = [];
    this.objectIcons = DV.studyObjects ? new DV.studyObjects.PaneIcons(this) : null;
    this.segmentPanelOpen = false;
    this.segmentTool = DV.SegmentTool ? new DV.SegmentTool(this) : null;
    // The whole slide viewport (src/viewer/slide-viewport.js), made when this pane first opens a slide.
    this.slideViewport = null;
    // Its overlay (src/viewer/slide-hud.js): made with an open slide, gone with it.
    this.slideHud = null;
    // The slide tray (src/viewer/slide-tray.js), made when the pane first shows a slide of a study with 2+; whether this
    // pane shows it (toggleSlideTray) is the pane's own setting.
    this.slideTray = null;
    this.slideTrayShown = true;
    // Tile mode (src/viewer/tile-mode.js), made when this pane first shows a grid (setTileGrid). The window every gray
    // cell is drawn with is this.tileMode.window: the reader's, else null (each image's own default).
    this.tileMode = null;
    // The GpuTileLayer the slide viewport and tile mode share on this pane's .viewer-tile-canvas (_paneTileLayer).
    this._tileLayer = null;

    // The time points of a scan over time, and the bar for them (src/viewer/time-browse.js).
    this.time = DV.PaneTime ? new DV.PaneTime(this) : null;

    this._wireEvents();
    this._resizeObserver = new this.win.ResizeObserver((entries) => {
      // A pane hidden behind a maximized one has no size: nothing to render until it shows again,
      // which is another resize.
      const rect = entries && entries[0] && entries[0].contentRect;
      if (rect && (rect.width === 0 || rect.height === 0)) return;
      // No room for every line of the HUD: viewer.css .pane-low says which stay.
      if (rect) this.$root.toggleClass("pane-low", rect.height < VC_LOW_PANE_PX);
      if (rect && DV.viewerConfig && DV.viewerConfig.paneResized) DV.viewerConfig.paneResized(this, rect.height);
      if (this._isPdfShown()) this._pdfView.relayout();
      const settled = !this._resizeTimer;
      this.scheduleViewportRender();
      this._drawAtNewSize({ settled });
      this._renderMeasurements();
    });
    this._resizeObserver.observe(this.$root.find(".viewport-area")[0]);

    this.clearViewport({ resetImageCache: false });
  }

  // ---- Public surface (used by ViewportGrid) ----

  setActive(isActive) {
    this.$root.toggleClass("active", !!isActive);
    this.isActivePane = !!isActive;
    if (this.isActivePane) this.paintToolbar();
  }

  // Full repaint of the single shared toolbar/tool-settings row from this pane's current
  // internal state - called by setActive() when this pane becomes active, so switching which
  // pane the toolbar drives always shows that pane's real tool mode/zoom/W-L/overlays, not
  // whatever the previous pane last left behind.
  paintToolbar() {
    if (!this.isActivePane) return;
    this._syncToolbarForToolMode();
    this.updateWindowLevelPresetToolbar();
    this.updateViewerToolControls();
    this.updateNavToolbar();
    this._applyToolbarKind();
  }

  // Tools by viewport kind (src/viewer/viewport-kinds.js): after the paint above has shown and hidden the toolbar by
  // content, the controls this pane's kind can't use are hidden too (inline display, so secondary screens' ToolbarMirror
  // and the context menu follow), and a tool mode whose control is hidden falls back (toolFallback). The toolbar is the
  // owner page's, also for a pane on another screen.
  _applyToolbarKind() {
    if (!this.isActivePane || typeof DV.ViewportKinds === "undefined") return;
    const kind = DV.ViewportKinds.viewportKindOf(this);
    DV.ViewportKinds.applyToolbarKind(document, kind, DV.ViewportKinds.kindOptionsOf(this));
    this._applyToolFallback();
  }

  // A tool mode this pane's kind can't use becomes that kind's fallback (ViewportKinds.toolFallback). Active or not: a
  // pane's tool decides what its first drag does, before a press makes it active.
  _applyToolFallback() {
    if (typeof DV.ViewportKinds === "undefined") return;
    const mode = DV.ViewportKinds.toolFallback(DV.ViewportKinds.viewportKindOf(this), this.viewerToolMode, DV.ViewportKinds.kindOptionsOf(this));
    if (mode !== this.viewerToolMode) this.setViewerToolMode(mode);
  }

  // Enables/disables the shared toolbar's Series/Instance/Frame stepper buttons (#btn-nav-group
  // in src/shell/markup.js) to reflect whether there's actually somewhere to go at each level for the
  // CURRENT selection - e.g. "next Instance" stays disabled on a series with only one image, or
  // "next Series" on the last series in the study. Unlike most of the rest of the toolbar (which
  // shows/hides by content kind), these buttons are always relevant enough to stay visible and
  // just gray out - mirrors navigateSeries/navigateInstance/navigateSelectedImageFrames's own
  // bounds checks exactly, so a button is enabled if and only if clicking it would actually move.
  updateNavToolbar() {
    if (!this.isActivePane) return;

    $("#btn-nav-series-prev").prop("disabled", this._nextSeriesIndex(-1) < 0);
    $("#btn-nav-series-next").prop("disabled", this._nextSeriesIndex(1) < 0);

    // Mirrors navigateInstance's own routing: a plain image series pages through real images,
    // everything else (including a KOS/PR pseudo-series, even while its resolved images are what
    // this pane is currently showing) pages through _containerInstanceKindAndList's instances.
    const isReferencePseudoSeries = !!(this.selectedSeries && this.selectedSeries.isKosReference);
    let instanceIndex = -1;
    let instanceCount = 0;
    if (this.isImageSelectionActive() && !isReferencePseudoSeries) {
      instanceCount = DV.getSeriesImageInstances(this.selectedSeries).length;
      instanceIndex = this.selectedSeriesImageIndex;
    } else {
      const info = this._containerInstanceKindAndList();
      if (info) {
        instanceCount = info.instances.length;
        instanceIndex = this.activeContainerInstanceIndex;
      }
    }
    // In tile mode the selection is the first tile, which stops at the last full page of what the grid lists.
    const lastFirst = (count) => Math.max(0, count - DVTileGrid.GRIDS[this.tileMode.grid].reduce((a, b) => a * b, 1));
    const instanceLast = this._tileGridLists("images") ? lastFirst(instanceCount) : instanceCount - 1;
    $("#btn-nav-instance-prev").prop("disabled", instanceIndex <= 0);
    $("#btn-nav-instance-next").prop("disabled", instanceIndex < 0 || instanceIndex >= instanceLast);

    if (this.time && this.time.steps) return void this._paintTimeNavigation();
    // A PDF's pages are its frames.
    const pdf = this.isPdfSelected();
    const pages = this._isPdfShown() ? this._pdfView.pageCount() : 0;
    const frameCount = pdf ? pages : this.getSelectedImageFrameCount();
    const frameIndex = pdf ? (pages ? this._pdfView.pageIndex : 0) : this.selectedFrameIndex;
    const frameLast = this._tileGridLists("frames") ? lastFirst(frameCount) : frameCount - 1;
    $("#btn-nav-frame-prev").prop("disabled", frameCount <= 1 || frameIndex <= 0).attr("title", pdf ? t("Previous page (Page Up)") : t("Previous frame"));
    $("#btn-nav-frame-next").prop("disabled", frameCount <= 1 || frameIndex >= frameLast).attr("title", pdf ? t("Next page (Page Down)") : t("Next frame"));
    // A slide (also while it loads, before its kind hides them): no frame or instance to step to.
    if (this._slideOwnsPane()) $("#btn-nav-instance-prev, #btn-nav-instance-next, #btn-nav-frame-prev, #btn-nav-frame-next").prop("disabled", true);
    this._paintSlideToolbar();
  }

  // The steppers in a scan over time: Up and Down go through the slices, Left and Right through the time points.
  _paintTimeNavigation() {
    const { scan } = this.time;
    const at = this.time.place(scan);
    $("#btn-nav-frame-prev").prop("disabled", !at || at.k === 0).attr("title", t("Previous frame"));
    $("#btn-nav-frame-next").prop("disabled", !at || at.k === scan.slices - 1).attr("title", t("Next frame"));
    $("#btn-nav-instance-prev").prop("disabled", !at || at.t === 0);
    $("#btn-nav-instance-next").prop("disabled", !at || at.t === scan.points.length - 1);
    this._paintSlideToolbar();
  }

  // The previous / next slide and slide tray buttons (#btn-nav-group): only while the pane shows a slide of a study with
  // 2+ slides (slideTrayState).
  _paintSlideToolbar() {
    if (!this.isActivePane) return;
    const tray = this.slideTrayState();
    const $buttons = $("#btn-nav-slide-prev, #btn-slide-tray, #btn-nav-slide-next");
    $buttons.css("display", tray ? "" : "none");
    if (!tray) return;
    $("#btn-nav-slide-prev").prop("disabled", tray.position <= 0);
    $("#btn-nav-slide-next").prop("disabled", tray.position >= tray.slides.length - 1);
    $("#btn-slide-tray").toggleClass("active", !!this.slideTrayShown).attr("aria-pressed", this.slideTrayShown ? "true" : "false");
  }

  // The instance record of the level the open slide uses as its base: the layout can leave out the largest instance (its
  // frames can't be placed), so this is not always the series' own image. null when no slide is open.
  slideBaseInstance() {
    const sv = this.slideViewport;
    if (!sv || !sv.active || !sv.slide || !sv.slide.base) return null;
    const g = this.selectedSeries && this.selectedSeries.slide;
    const sop = sv.slide.base.sop;
    const found = g ? [...g.levels, ...(g.members || [])].find((inst) => inst && inst.sopInstanceUID === sop) : null;
    return found || this.getSelectedImageInstance();
  }

  // Whether tile mode is on and its grid lists `what` ("frames" of the selected image, or the series' "images").
  _tileGridLists(what) {
    if (!this.tileMode || !this.tileMode.active || !this.isImageSelectionActive()) return false;
    const frames = DVTileGrid.isFrames(this.selectedSeries, this.getSelectedImageInstance());
    return what === "frames" ? frames : !frames;
  }

  getViewportSize() {
    const node = this.$root.find(".viewport-area")[0];
    const rect = DV.ownRect(node);
    return {
      width: Math.max(Math.floor(rect.width), 256),
      height: Math.max(Math.floor(rect.height), 256),
    };
  }

  // CSS px of the pane per px of that size, which is fitted into it: under 1 in a pane under 256 px.
  getViewScale() {
    const view = this.getViewportSize();
    const pane = this._paneCssSize();
    return pane ? Math.min(pane.width / view.width, pane.height / view.height) : 1;
  }

  // ---- What is on the screen (src/viewer/load-events.js) ----

  // Not behind a maximized pane, and its window is there and seen: not a minimized one, or a tab in the background.
  get isOnScreen() {
    if (this._paneWindowGone()) return false;
    return !this.doc.hidden && !this.win.closed && this.$root[0].getClientRects().length > 0;
  }

  // Whether the pane shows what it is to show: the selected image (in tile mode every one of the page), the plane, the volume
  // at its own size, the slide or the document.
  get showsItsContent() {
    if (!this.studyEntry || !this.selectedSeries || this.waitsForImage || this._contentGone || this._loadFailureShown) return false;
    if (this.tileMode && this.tileMode.active) return this.tileMode.isDrawn;
    if (this._slideOwnsPane()) return !!this.slideViewport && this.slideViewport.isDrawn;
    if (this.$root.hasClass("mpr-awaiting-plane") || this.mprController._coarseVolume) return false;
    // A plane of a volume still going up, not yet all in: the rest of it is still to come.
    if (this.mprController.showsPartialPlane()) return false;
    const picture = this.$root.find(".viewer-image")[0];
    if (picture.style.display !== "none") {
      if (picture.complete) return picture.naturalWidth > 0;
      picture.addEventListener("load", () => this.onPainted && this.onPainted(), { once: true });
      return false;
    }
    if (this.$root.find(".viewer-gpu-canvas, .viewer-pdf, .viewer-sr").toArray().some((el) => el.style.display !== "none")) return true;
    // Nothing of such a series can be drawn: the message is what there is to see.
    const of = this._containerInstanceKindAndList();
    return !!of && of.kind === "other";
  }

  // ---- A study that is still arriving (src/viewer/study-arrival.js) ----

  // The pane shows nothing of the image: nothing of another one is on the screen under its name.
  _blankPicture() {
    this._nothingShown(true);
    this.$root.find(".viewer-image, .viewer-gpu-canvas").hide();
    this.$root.find(".viewer-placeholder").hide();
    this.clearPresentationStateAnnotations();
    this.updateQualityHud(null);
    this._hidePixelProbe();
  }

  // What is drawn over the image (measurements, orientation letters, reference lines) is hidden with it. `_drawnKey`: which
  // image and frame the pane shows (_frameKey), "" for none, for a plane and for tiles.
  // `_drawnFrame`: the frame (0-based) of that image, or null.
  _nothingShown(nothing) {
    const isOther = (mode) => !!mode && mode.active;
    const selected = nothing || isOther(this.mprController) || isOther(this.tileMode) ? null : this.getSelectedImageInstance();
    this._drawnKey = selected ? this._frameKey(selected, this.selectedFrameIndex) : "";
    this._drawnFrame = selected ? this.selectedFrameIndex : null;
    this._drawnHeader = selected ? this._headerOf(selected) : null;
    if (this.$root.hasClass("nothing-shown") === nothing) return;
    this.$root.toggleClass("nothing-shown", nothing);
    if (this.onPainted) this.onPainted(); // another state (pictureShown)
  }

  // The metadata of an image as the study has it now, to tell whether it is still what a picture was drawn with.
  _headerOf(image) {
    return this.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID) || null;
  }

  // The pane shows the image as drawing it again would: the same frame, with the same header. For a source whose pictures don't
  // get better as more of the series comes (drawsStoredImageDirectly). A fused picture is made of whole series: never.
  _isDrawnAsItIs(selected) {
    if (this._fusion && this._fusion.active) return false;
    if (!this._drawnKey || this._drawnKey !== this._frameKey(selected, this.selectedFrameIndex) || !this.drawsStoredImageDirectly()) return false;
    const now = this._headerOf(selected);
    if (now !== this._drawnHeader && JSON.stringify(now) !== JSON.stringify(this._drawnHeader)) return false;
    this._drawnHeader = now;
    return true;
  }

  // Which of the series' images is shown. Set, the pane is there; the image that was removed under the reader (below) has none.
  get selectedSeriesImageIndex() {
    return this._imageIndex;
  }

  set selectedSeriesImageIndex(index) {
    this._imageIndex = index;
    this._shownWasRemoved = false;
  }

  _showNotHere(selected, frameIndex, error = null) {
    this._blankPicture();
    const frames = DV.getFrameCountForInstance(selected);
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    const which = frames > 1
      ? t("Frame {index} of {count}", { index: frameIndex + 1, count: frames })
      : images.length > 1 ? t("Image {index} of {count}", { index: this.selectedSeriesImageIndex + 1, count: images.length }) : t("This image");
    let state = this.source.instanceState(selected.studyInstanceUID, selected.sopInstanceUID);
    // Whether the reader can try it again (StorageStudySource's studyState): then the note doesn't also say that it is.
    const study = state && state.state === "failed" && typeof this.source.studyState === "function" ? this.source.studyState(selected.studyInstanceUID) : null;
    const failure = study ? study.failures.find((f) => f.sop === selected.sopInstanceUID) : null;
    this.drawAgain = false;
    // All here as far as the source knows, and not drawn all the same.
    if (error && !(state && state.error)) {
      const isOurs = error.code === "DV_WORKERS_UNAVAILABLE"; // the viewer's decoder isn't there: nothing is wrong with the image
      const told = isOurs ? { code: error.code, message: t("the viewer's own files are missing. Check the connection, then try again") } : { code: "DV_DATA_DAMAGED", message: t("it can't be drawn") };
      state = { state: "failed", error: { ...told, detail: error.message } };
      this.drawAgain = isOurs;
    }
    const again = this.drawAgain || !!(failure && failure.again);
    this._sayNotHere(DV.missingText(which, state, { again }), state ? state.state : "arriving", state && state.error ? state.error.detail : "");
  }

  // detail: what the decoder said about it, for who asks (the title).
  _sayNotHere(text, state, detail = "") {
    this.waitsForImage = true;
    this.$root.find(".viewer-not-here").text(text).attr({ "data-state": state, title: detail || "" }).prop("hidden", false);
    if (this.onPainted) this.onPainted(); // perhaps another state (loadFailed)
    this._labelFailure();
  }

  _hideNotHere() {
    if (!this.waitsForImage) return;
    this.waitsForImage = this.drawAgain = false;
    this.$root.find(".viewer-not-here").prop("hidden", true).removeAttr("data-state").text("");
    this._labelFailure();
  }

  // "Try again" beside the note, and the reasons of the series: StudyArrival's, for a source that says what has
  // arrived; else only an image that this pane couldn't draw has the button.
  _labelFailure() {
    if (DV.studyArrival) DV.studyArrival.labelFailure(this);
    else {
      this.$root.find(".viewer-again").prop("hidden", !(this.waitsForImage && this.drawAgain));
      this._sayAlert();
    }
  }

  // A low pane (.pane-low) has no room for the note, the reasons and "Try again" without covering its lines and
  // controls: it shows one button instead, whose name and tooltip say all of it, and which tries again where that can
  // help.
  _sayAlert() {
    const shown = (selector) => {
      const el = this.$root.find(selector)[0];
      return el && !el.hidden ? el.textContent.trim() : "";
    };
    const note = this.waitsForImage ? shown(".viewer-not-here") : "";
    const failure = shown(".hud-failure") ? this.$root.find(".hud-failure-text").text().trim() : "";
    // Each part a sentence: a host's reason may begin in lower case.
    const sentence = (line) => line.charAt(0).toUpperCase() + line.slice(1);
    const lines = [...new Set([note, failure].filter(Boolean).map(sentence))];
    const again = !this.$root.find(".viewer-again").prop("hidden") || (!!failure && !this.$root.find(".hud-again").prop("hidden"));
    const isFailed = (!!note && this.$root.find(".viewer-not-here").attr("data-state") === "failed") || !!failure;
    const said = lines.map((line) => line.replace(/\.$/, "")).join(". ");
    this.$root.find(".hud-alert").prop("hidden", !lines.length).toggleClass("try-again", again).attr({
      "aria-label": lines.length ? (again ? t("{text}. Try again", { text: said }) : said) : null,
      title: lines.length ? (again ? `${lines.join("\n")}\n${t("Click to try again")}` : lines.join("\n")) : null,
      "aria-disabled": lines.length && !again ? "true" : null,
      "data-failed": isFailed ? "true" : null,
    });
  }

  // The reader's "Try again": what the viewer failed to read of the series is asked for again, and an image that only
  // couldn't be drawn is drawn again.
  tryAgain() {
    if (this.destroyed || !this.selectedSeries || !this.studyEntry) return;
    const isOurs = this.waitsForImage && this.drawAgain;
    if (isOurs) {
      this.drawAgain = false;
      this._sayNotHere(t("Trying again..."), "arriving");
    }
    if (typeof this.source.tryAgain === "function") this.source.tryAgain(this.studyEntry.studyInstanceUID, this.selectedSeries.seriesInstanceUID);
    if (isOurs) this.renderCurrentSeriesImage().catch((error) => this.setStatusText(error.message || t("Failed to render the image")));
  }

  // Content of this pane's study is no longer what it was (`replaced`: SOP Instance UIDs): what was made of it goes from the
  // screen now. The study's metadata is read again after this, then arrivalChanged draws what there is.
  contentReplaced(replaced) {
    if (this.destroyed || !this.selectedSeries) return;
    if (this._document && this._document.sops.some((sop) => replaced.has(sop))) {
      this._blankDocument();
      this._contentGone = true;
      this._sayDocument();
      return;
    }
    // The image is still what it was, and nothing of the state may stay on it: it is drawn plain with the next step.
    const isState = this.activePresentationStateSops.some((sop) => replaced.has(sop));
    if (isState) {
      this._holdPresentationState();
      this._blankPicture();
    }
    const slide = this.selectedSeries.slide;
    const parts = slide ? [...slide.levels, ...(slide.members || []), slide.label, slide.overview].filter(Boolean) : [];
    const shows = [...(this.selectedSeries.instances || []), ...parts].some((inst) => replaced.has(inst.sopInstanceUID));
    const selected = this.getSelectedImageInstance();
    const plain = !!selected && !this.mprController.active && !(this.tileMode && this.tileMode.active) && !this._slideOwnsPane();
    if (plain ? !replaced.has(selected.sopInstanceUID) : !shows) return;
    if (this.tileMode && this.tileMode.active) {
      this.tileMode.contentReplaced(replaced);
      this._renderMeasurements();
      return;
    }
    if (plain) {
      if (this.studyStore.imageArrived(selected, this.selectedFrameIndex)) this._blankPicture();
      else this._showNotHere(selected, this.selectedFrameIndex);
      return;
    }
    if (this.mprController.active) {
      this._contentGone = true;
      this.mprController._handleGpuContextLost();
      this._blankPicture();
      this._sayPlaneWaits();
      return;
    }
    this.clearViewport({ resetImageCache: false });
    this._contentGone = true;
  }

  // contentReplaced. One that fails leaves nothing of the old content on the screen as if it were current: the pane is blank,
  // says so, and is drawn anew once the study is read again (arrivalChanged).
  followReplaced(replaced) {
    try {
      this.contentReplaced(replaced);
    } catch (error) {
      this._contentGone = true;
      const steps = [
        () => this.mprController.active && this.mprController._handleGpuContextLost(),
        () => this._blankPicture(),
        () => this._document && this._blankDocument(),
      ];
      for (const step of steps) {
        try {
          step();
        } catch (also) {
          console.error("[viewer] a pane could not be emptied", also);
        }
      }
      const text = t("This view could not follow a change of its images. It is shown again once they are read again; or choose the series again.");
      this._sayNotHere(text, "failed");
      throw error;
    }
  }

  // tile-mode.js: why a tile's frame isn't here.
  _tileMissing(what, instance, frameIndex) {
    if (!this.source || typeof this.source.instanceState !== "function") return null;
    const state = this.source.instanceState(instance.studyInstanceUID, instance.sopInstanceUID);
    const undecoded = !!(state && state.error && state.error.frameIndex === frameIndex);
    if (!undecoded && this.studyStore.imageArrived(instance, frameIndex)) return null;
    return { text: DV.missingText(what, state), failed: !!state && state.state === "failed" };
  }

  // Over a plane that went with an image of its volume: what it waits for.
  _sayPlaneWaits() {
    const study = this.source.studyState(this.studyEntry.studyInstanceUID);
    const series = study && study.series.get(this.selectedSeries.seriesInstanceUID);
    const failure = series && series.failures[0];
    const states = (this.selectedSeries.instances || []).map((one) => this.source.instanceState(this.studyEntry.studyInstanceUID, one.sopInstanceUID));
    const isReplaced = states.some((state) => state && state.replaced && state.state !== "complete");
    const what = failure
      ? DV.missingText(failure.number ? t("Image {number}", { number: failure.number }) : t("An image of this series"), { state: "failed", error: failure }).replace(/\.$/, "")
      : isReplaced ? t("An image of this series was replaced") : t("An image of this series was withdrawn");
    this._sayNotHere(t("{what}. The view comes back when the series is complete.", { what }), failure ? "failed" : "arriving");
  }

  // The study changed: `changed` (SOP Instance UIDs) came, failed or have other content; null: anything may have.
  arrivalChanged(changed) {
    if (this.destroyed || !this.selectedSeries || !this.studyEntry) return;
    const isStateChanged = this._followPresentationState();
    // A slide's tray: a slide (or its thumbnail) that arrived since.
    if (this.slideTray && this.slideTray.shown) this._updateSlideTray();
    const series = this.selectedSeries;
    const mpr = this.mprController;
    const all = this.studyStore.seriesArrived(this.studyEntry.studyInstanceUID, series);
    if (mpr.active || mpr.buildingVolume) {
      if (mpr.buildingVolume) mpr.sayWhatIsMissing();
      if (this._contentGone && !all) this._sayPlaneWaits();
      if (!mpr._holdsSelectedVolume()) mpr.keepVolumeMeanwhile(series);
      if (all && !mpr.buildingVolume && (this._contentGone || mpr._volumeOutOfDate)) {
        this._contentGone = false;
        mpr.reloadVolume();
      }
      return;
    }
    if (this._contentGone || this._documentShown !== this._documentKey()) {
      // A slide, a grid, a report or a document whose object was replaced, corrected, or failed and came after all: opened
      // again.
      this._contentGone = false;
      if (this._document ? this._document.removed : this.seriesIndex < 0) {
        this._blankDocument();
        if (this._document) this._sayDocument();
        else this._sayNotHere(t("This series was removed from the study"), "removed");
        this._documentShown = this._documentKey();
        this.paintToolbar();
      } else this._selectSeriesIndex(this.seriesIndex, { document: this._document });
      return;
    }
    if (this.tileMode && this.tileMode.active) {
      if (this.seriesIndex < 0) {
        this._blankDocument();
        this._sayNotHere(t("This series was removed from the study"), "removed");
        this.paintToolbar();
        return;
      }
      this.tileMode.arrivalChanged(changed);
      // Images may have gone: the position, the selected image and the toolbar are of those that are there.
      this._renderTileMode();
      return;
    }
    // A slide of which only the label was here: its levels came, or nothing more is to come.
    const without = this._slideWithoutLevels;
    if (without && series.slide && this.seriesIndex >= 0 && (series.slide.levels.length || (without.isComing && !this._slideIsComing(series)))) {
      this._selectSeriesIndex(this.seriesIndex);
      return;
    }
    const selected = this.getSelectedImageInstance();
    if (this._shownWasRemoved) this.renderCurrentSeriesImage();
    if (!selected || this._slideOwnsPane()) return;
    const isAnother = !changed && !this._isDrawnAsItIs(selected);
    const draw = isAnother || isStateChanged || (changed && changed.has(selected.sopInstanceUID)) || this.waitsForImage || this.shownSopInstanceUID !== selected.sopInstanceUID;
    // Drawn already: only what is said of it may be another (how many images the series has).
    if (!draw) {
      this._sayImage();
      this._renderMeasurements();
    }
    const drawn = draw ? this.renderCurrentSeriesImage() : Promise.resolve();
    drawn.catch((error) => {
      if (this._loadAbandoned(error)) return;
      console.warn("[viewer] the image could not be drawn", error);
      this.setStatusText(error.message || t("Render failed"));
    }).then(() => {
      // All of the series is here now: its one texture, as when a series that is all there is opened.
      const now = this.getSelectedImageInstance();
      if (this.destroyed || !now || this.mprController.active || this._freshSeriesSelection || !this.drawsStoredImageDirectly()) return;
      if (this._seriesTextureAskedFor === this._seriesTextureKey(now) || !this.studyStore.imageArrived(now, this.selectedFrameIndex)) return;
      const metadata = this.findInstanceMetadataBySop(now.seriesInstanceUID, now.sopInstanceUID);
      if (!DV.resolveGpuRenderMode() || vcHasOverlayPlane(metadata, this.source) || vcColorPassthroughEligible(metadata, this.source)) return;
      this._startSeriesTexture(now, this.selectedFrameIndex, null, null, metadata && metadata.TransferSyntaxUID);
    });
  }

  // ---- The document (report, key object, presentation state, PDF, other object) that the pane shows ----
  // `_document`: {kind, sops, series, which, removed}, kept only for a source whose studies change; null for images. What it
  // says is on the screen only while its header is the host's current one (a PDF: while its file is here).

  // The pane is to show `instances[index]`, or the objects `sops`, of `series`. -> whether it isn't here: the pane says so then.
  _documentNotHere(kind, series, instances, index, sops = [instances[index].sopInstanceUID]) {
    if (!this.source || typeof this.source.instanceState !== "function") return false;
    const which = vcDocumentWhich(kind, index, instances.length);
    this._document = { kind, sops, series, which, removed: false };
    if (this.waitsForImage) {
      this._hideNotHere();
      this._nothingShown(false);
      this._drawnKey = "";
    }
    return this._sayDocument();
  }

  _documentHere(sop) {
    const { studyInstanceUID } = this.studyEntry;
    const state = this.source.instanceState(studyInstanceUID, sop);
    if (!state || state.state === "failed" || state.state === "removed") return false;
    return this._document.kind === "pdf" ? this.source.arrived(studyInstanceUID, sop, null) : state.headed !== false;
  }

  // -> whether the document isn't here. Nothing of it is in the pane then, and the pane says why. (Of several presentation
  // states that are one to the reader, the ones that are here are shown.)
  _sayDocument() {
    const { sops, series, which } = this._document;
    if (sops.some((sop) => this._documentHere(sop))) return false;
    this._showNothingOfDocument();
    this._setHud(DV.getSeriesDisplayLabel(series), "");
    if (this.isActivePane) $("#viewer-tool-settings").removeClass("visible");
    this.showMetadataOnlyToolbar();
    const states = sops.map((sop) => this.source.instanceState(this.studyEntry.studyInstanceUID, sop));
    const state = states.find((one) => one && one.state === "failed") || states[0];
    this._sayNotHere(DV.missingText(which, state), state ? state.state : "arriving", state && state.error ? state.error.detail : "");
    return true;
  }

  _showNothingOfDocument() {
    // A key object's or presentation state's pane had the images it names.
    this.selectedSeries = this._document.series;
    this._blankPicture();
    this._hidePdfDocument();
    this.$root.find(".viewer-sr").hide().empty();
    this.keyImageNotes = [];
  }

  // What the pane showed of its study is off the screen, the pane stays with it.
  _blankDocument() {
    this._clearActivePresentationStateInternal();
    this.clearViewport({ resetImageCache: false });
    if (this._document) this._showNothingOfDocument();
    else this._blankPicture();
  }

  // Everything that what the pane shows of its document is made of: another one, and it is opened again. "" for images.
  _documentKey() {
    const doc = this._document;
    if (!doc || !this.studyEntry) return "";
    const { studyInstanceUID, seriesList } = this.studyEntry;
    const { isKosReference, kosSlideOf } = this.selectedSeries || {};
    // A key object or presentation state that names images that aren't listed yet.
    const images = isKosReference || kosSlideOf || !["kos", "pr"].includes(doc.kind) ? 0 : seriesList.reduce((n, of) => n + DV.getSeriesImageInstances(of).length, 0);
    const objects = doc.sops.map((sop) => {
      const state = this.source.instanceState(studyInstanceUID, sop);
      return [sop, this._documentHere(sop), state && state.state === "failed" ? state.error : null, this.findInstanceMetadataBySop(doc.series.seriesInstanceUID, sop) || null];
    });
    return JSON.stringify([doc.removed, images, (doc.series.instances || []).map((inst) => inst.sopInstanceUID), objects]);
  }

  // The study's series list was built anew: the document is where its object is now, or was removed from the study. The others of
  // its series are a step away then.
  _followDocument(list) {
    const doc = this._document;
    let index = list.findIndex((of) => (of.instances || []).some((inst) => doc.sops.includes(inst.sopInstanceUID)));
    doc.removed = index < 0;
    if (doc.removed) index = list.findIndex((of) => of.id === doc.series.id);
    const shown = this.selectedSeries === doc.series;
    this.seriesIndex = index;
    if (index < 0) return;
    doc.series = list[index];
    if (shown) this.selectedSeries = doc.series;
    const info = doc.removed ? null : this._containerInstanceKindAndList();
    const at = info ? info.instances.findIndex((inst) => doc.sops.includes(inst.sopInstanceUID)) : -1;
    if (at >= 0) this.activeContainerInstanceIndex = at;
  }

  // The study's series list was built anew: the same image or document stays selected, wherever it is now. -> whether
  // seriesIndex was settled here (-1: what the pane shows is in no series any more).
  followShownImage() {
    const list = this.studyEntry ? this.studyEntry.seriesList : [];
    if (this._document) {
      this._followDocument(list);
      return true;
    }
    const sop = this.shownSopInstanceUID;
    const reference = this.selectedSeries && this.selectedSeries.isKosReference;
    if (!this.selectedSeries || reference) return false;
    let index = list.indexOf(this.selectedSeries);
    if (index < 0 || (sop && !(this.selectedSeries.instances || []).some((inst) => inst.sopInstanceUID === sop))) {
      const holds = sop ? list.findIndex((s) => (s.instances || []).some((inst) => inst.sopInstanceUID === sop)) : -1;
      index = holds >= 0 ? holds : index >= 0 ? index : list.findIndex((s) => s.seriesInstanceUID === this.selectedSeries.seriesInstanceUID);
    }
    this.seriesIndex = index;
    if (index < 0) return true;
    this.selectedSeries = list[index];
    if (!sop) return true;
    const at = DV.getSeriesImageInstances(this.selectedSeries).findIndex((inst) => inst.sopInstanceUID === sop);
    if (at >= 0) this.selectedSeriesImageIndex = at;
    // No other image takes its place by itself: the reader goes on from between its neighbours. (A grid closes up.)
    else if (!(this.tileMode && this.tileMode.active) && DV.getSeriesImageInstances(this.selectedSeries).length) this._shownWasRemoved = true;
    return true;
  }

  // A series that is opened begins at its first image, but which one that is isn't known while its images are still being
  // listed, in any order: until then, for OPENING_MS at most, and until the reader does anything in the pane or goes to
  // another image or frame, the pane goes to it once it is known (settleOnFirstImage). A mask goes to where it holds something, however long that
  // takes to be known (_goToMarkedUnasked).
  _watchOpening() {
    this._endOpening();
    const [image] = DV.getSeriesImageInstances(this.selectedSeries);
    const root = this.$root && this.$root[0];
    if (!image || !root || !root.addEventListener || !this.source) return;
    const touched = () => {
      this._waitNoLonger();
      this._endOpening();
    };
    for (const type of ["pointerdown", "wheel"]) root.addEventListener(type, touched, true);
    const waits = !this._isFirstByNumber(image) && !!DV.studyArrival && DV.studyArrival.isStillListed(this.studyEntry, this.selectedSeries.seriesInstanceUID);
    const timer = waits ? setTimeout(() => this._waitNoLonger(), ViewportController.FIRST_MS) : null;
    this._opening = {
      waits, // nothing is shown yet: which image is the first one is about to be known
      sop: image.sopInstanceUID,
      isSet: !!(this.selectedSeries.virtual && this.selectedSeries.virtual.set),
      until: Date.now() + ViewportController.OPENING_MS,
      off: () => { clearTimeout(timer); for (const type of ["pointerdown", "wheel"]) root.removeEventListener(type, touched, true); },
    };
  }

  _isFirstByNumber(image) {
    return image.InstanceNumber != null && image.InstanceNumber !== "" && Number(image.InstanceNumber) <= 1;
  }

  // Which image is the first one isn't known yet, and the pane shows what there is.
  _waitNoLonger() {
    if (!this._opening || !this._opening.waits) return;
    this._opening.waits = false;
    if (this.destroyed || !this.selectedSeries) return;
    this.renderCurrentSeriesImage().catch((error) => {
      if (!this._loadAbandoned(error)) console.error(error);
    });
  }

  // The pane was given an image to show, or waits for it: that is where it stays, as if the reader had gone there.
  holdImage() {
    this._endOpening();
  }

  _endOpening() {
    if (this._opening) this._opening.off();
    this._opening = null;
  }

  // The image that the pane goes to by itself once it is here (settleOnFirstImage), "" for none: it is needed first.
  get awaitedImage() {
    return (this._opening && Date.now() <= this._opening.until && this._opening.next) || "";
  }

  // isListed: all images of the series are known. The first one also is once an image numbered 1 is there.
  settleOnFirstImage(isListed) {
    const opening = this._opening;
    if (!opening) return;
    const isOther = this.destroyed || this.isHeld || !this.selectedSeries || !this.isImageSelectionActive() || this.shownSopInstanceUID !== opening.sop
      || (this.mprController && this.mprController.active) || (this.tileMode && this.tileMode.active) || !!this.activePresentationStatePlan;
    if (isOther) this._endOpening();
    if (isOther || opening.isSettled || Date.now() > opening.until) return;
    // One that failed before anything was known of it, not even its number, has the first place in the list.
    const { source } = this;
    const isNumbered = (image) => image.InstanceNumber != null && image.InstanceNumber !== "";
    const failed = (image) => !isNumbered(image) && typeof source.instanceState === "function" && (source.instanceState(image.studyInstanceUID, image.sopInstanceUID) || {}).state === "failed";
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    const at = Math.max(0, images.findIndex((image) => !failed(image)));
    const first = images[at];
    const isFirstKnown = isListed || this._isFirstByNumber(first);
    if (!isFirstKnown) return;
    // One that is made of sets since it was opened: of its first set.
    const { seriesList } = this.studyEntry;
    const index = seriesList.findIndex((one) => one.seriesInstanceUID === this.selectedSeries.seriesInstanceUID);
    const isOtherSet = isListed && !opening.isSet && !!this.selectedSeries.virtual && !!this.selectedSeries.virtual.set && seriesList[index] !== this.selectedSeries;
    // Known, but not here yet: what the pane shows stays until it is, and the pane changes once, from picture to picture.
    const next = isOtherSet ? DV.getSeriesImageInstances(seriesList[index])[0] : first;
    const isShown = !opening.waits && this.studyStore.imageArrived(this.getSelectedImageInstance(), this.selectedFrameIndex || 0);
    opening.next = "";
    if (next && next.sopInstanceUID !== opening.sop && isShown && !this.studyStore.imageArrived(next, 0)) {
      opening.next = next.sopInstanceUID;
      return;
    }
    opening.isSettled = true;
    if (isOtherSet) {
      this._pendingDisplayRule = this.displayRule;
      this._selectSeriesIndex(index).catch((error) => console.error(error));
      return;
    }
    if (first.sopInstanceUID === opening.sop) {
      this._waitNoLonger();
      return;
    }
    opening.waits = false;
    opening.sop = first.sopInstanceUID;
    this.selectedSeriesImageIndex = at;
    this.selectedFrameIndex = 0;
    this.applyDefaultFrameRateForSelection();
    this.renderCurrentSeriesImage().catch((error) => {
      if (this._loadAbandoned(error)) return;
      console.error(error);
      this.setStatusText(error.message || t("Render failed"));
    });
    this.onSelectionChanged();
    this.paintToolbar();
  }

  // Points this pane at a (possibly different) study and shows one of its series. The
  // StudyEntry itself is owned by StudyStore and shared with the series accordion / other
  // panes - nothing here re-fetches or rebuilds series data.
  async loadStudySeries(studyEntry, seriesIndex) {
    if (this.checkStudy) this.checkStudy(studyEntry);
    this.clearReserved();
    this._clearLoadFailure();
    this.studyEntry = studyEntry;
    this._dropPresentationState();
    this._stateHeld = null;
    await this._selectSeriesIndex(seriesIndex);
  }

  // The reader chose what this pane shows: it is theirs from now on, and no hanging protocol fills it again by itself
  // (ViewportGrid.activateSeriesInPane, HangingController). Every choice of theirs comes here; what the viewer does by
  // itself doesn't: a protocol's fill, a linked pane's step, a restored view. -> the number of this choice, for a load
  // that fails: it gives the pane back only if no later choice was made.
  claimForReader() {
    this.userAssigned = true;
    return (this._readerAttempt = (this._readerAttempt || 0) + 1);
  }

  // Holds this pane for a series still to come (a hanging protocol's prior, "Looking for prior..."): no series,
  // the message in the pane's placeholder. Whatever the pane showed is gone, and it no longer counts as the reader's.
  // Any loadStudySeries ends it. Work still in flight for a previous series sees it is no longer selected and stops.
  // waits: the message only says that something is still to come (DV.RevealGate keeps such a pane black with its line for a
  // while); without it only an empty message does.
  showReserved(message, { waits } = {}) {
    if (this.destroyed) return;
    const hadSeries = !!this.studyEntry;
    if (this._fusion) this._fusion.onBaseSeriesChanged();
    this.studyEntry = null;
    this.seriesIndex = -1;
    this.selectedSeries = null;
    this.selectedSeriesImageIndex = 0;
    this.selectedFrameIndex = 0;
    this.activeContainerInstanceIndex = 0;
    this._dropPresentationState();
    this._stateHeld = null;
    this._pendingDisplayRule = undefined;
    this._setDisplayRuleNow(null);
    this._document = null;
    this._documentShown = "";
    this.clearViewport({ resetImageCache: false });
    this.userAssigned = false;
    this._endOpening();
    this._reservedMessage = String(message == null ? "" : message);
    this.reservedWaits = waits === undefined ? this._reservedMessage === "" : !!waits;
    this.$root.find(".viewer-placeholder").text(this._reservedMessage).show();
    if (hadSeries) this.onSelectionChanged();
  }

  clearReserved() {
    if (this._reservedMessage == null) return;
    this._reservedMessage = null;
    this.reservedWaits = false;
    this._showDropHint();
  }

  // The empty pane's own words, which the pane shows only while the pointer is over it or a series is dragged onto it
  // (src/shell/viewer.css .dv-drop-hint): a pane that the hanging leaves empty is plain black.
  _showDropHint() {
    $("<span class='dv-drop-hint'></span>", this.doc).text(this._defaultPlaceholderText).appendTo(this.$root.find(".viewer-placeholder").empty());
  }

  // The next series selected (from any route: loadStudySeries, the series panel, Shift+Up/Down) ends a load failure: the
  // pane's message goes, and so does its status, only while it is still the one the failure wrote (owned by this pane,
  // or a status equal to its message, which the render's caller writes).
  _clearLoadFailure() {
    if (!this._loadFailureShown) return;
    this._loadFailureShown = false;
    this.refused = null;
    this._showDropHint();
    if (this._loadFailureStatus != null && typeof DV.clearStatusTextOf === "function") DV.clearStatusTextOf(this._loadFailureToken);
    else if ($("#status-text").text() === this._loadFailureMessage) this.setStatusText("");
    this._loadFailureStatus = null;
  }

  // A series this pane could not show (the local viewer's video or over-size file): a plain message in the pane's
  // placeholder, until the next series loads here. statusText: also written to the status bar, and cleared with the message.
  showLoadFailure(message, statusText = null) {
    if (this.destroyed) return;
    this.refused = null;
    this._loadFailureShown = true;
    this._loadFailureMessage = String(message == null ? "" : message);
    this._loadFailureStatus = statusText == null ? null : String(statusText);
    this.$root.find(".viewer-placeholder").text(this._loadFailureMessage).show();
    this._loadFailureToken = {}; // this failure's own status (clearStatusTextOf), not any later one
    if (this._loadFailureStatus != null) this.setStatusText(this._loadFailureStatus, this._loadFailureToken);
  }

  // Empties the pane, whatever it shows, and says why. `entry`: the study that isn't shown for its patient's sake
  // (ViewportGrid.checkStudy); `refused` says so for as long as the message is there.
  showInstead(message, entry = null) {
    this.showReserved("");
    this.clearReserved();
    this.showLoadFailure(message);
    this.refused = entry && { entry, series: null };
  }

  // The study that the pane shows may not be shown any more. A pane that the reader filled stays theirs, and `refused`
  // keeps the series, for when it may again (SurfaceManager).
  refuseShown(message) {
    const { studyEntry, selectedSeries, userAssigned } = this;
    this.showInstead(message, studyEntry);
    if (!userAssigned) return;
    this.refused.series = selectedSeries;
    this.userAssigned = true;
  }

  updateRefusal(message) {
    if (message === this._loadFailureMessage) return;
    const { refused } = this;
    this.showLoadFailure(message);
    this.refused = refused;
  }

  endRefusal() {
    this._clearLoadFailure();
  }

  // Whether the pane shows its series: a picture, a plane or a document (in tile mode every image of the page), and not a
  // message that one is to come, or nothing while that is drawn.
  get pictureShown() {
    if (this.waitsForImage || this.$root.hasClass("nothing-shown")) return false;
    if (this.tileMode && this.tileMode.active && !this.tileMode.isFull) return false;
    const $placeholder = this.$root.find(".viewer-placeholder");
    if (this.$root.hasClass("mpr-awaiting-plane")) return false;
    if ($placeholder[0].style.display === "none") return true;
    // Nothing of such a series can be drawn: the message is what there is to see.
    const shown = $placeholder.text() !== this._defaultPlaceholderText && this._containerInstanceKindAndList();
    return !!shown && shown.kind === "other";
  }

  // Whether it says that its series, what that refers to, or the image (in tile mode one of the page) can't be shown.
  get loadFailed() {
    if (this._loadFailureShown) return true;
    if (this.waitsForImage) return this.$root.find(".viewer-not-here").attr("data-state") === "failed";
    if (this.tileMode && this.tileMode.active && this.tileMode.hasFailed) return true;
    const $placeholder = this.$root.find(".viewer-placeholder");
    return !this.isReserved && $placeholder[0].style.display !== "none" && $placeholder.text() !== this._defaultPlaceholderText && !this.pictureShown;
  }

  // The instance of the document shown (a PDF, an SR, a KOS), or null.
  shownDocument() {
    if (this._document && this._document.removed) return null; // the pane says so; its place in the list is another's now
    const info = this._containerInstanceKindAndList();
    return (info && info.instances[this.activeContainerInstanceIndex]) || null;
  }

  // The reader has the picture in hand: a drag with a tool, or a measurement that isn't finished.
  get isHeld() {
    const { measureOverlay, slideViewport } = this;
    return !!(this.dragState || (measureOverlay && measureOverlay.isEditing) || (slideViewport && slideViewport.isDragged) || (this.segmentTool && this.segmentTool.isBusy));
  }

  get isReserved() {
    return this._reservedMessage != null;
  }

  get reservedMessage() {
    return this._reservedMessage;
  }

  destroy() {
    // Async render work still in flight for this pane (a GPU upload) checks this and stops quietly.
    this.destroyed = true;
    this._endOpening();
    if (this._unshownRetryTimer) this.win.clearTimeout(this._unshownRetryTimer);
    this._unshownRetryTimer = null;
    if (this._resizeObserver) this._resizeObserver.disconnect();
    if (this._gpuUpgradeTimer) {
      this.win.clearTimeout(this._gpuUpgradeTimer);
      this._gpuUpgradeTimer = null;
    }
    this.stopMultiframePlayback();
    if (this._pdfView) this._pdfView.close();
    if (this._fusion) this._fusion.destroy(); // the overlay volume's renderer
    // Releases this pane's GPU textures (its holds on the window's shared ones) and, with one
    // context per pane (?gpuShared=0), the WebGL2 context - browsers cap the number of live contexts
    // a page may hold, so it is freed deterministically on pane teardown, not by garbage collection.
    if (this.mprController) this.mprController.disposeGpuRenderer();
    if (this.slideHud) this.slideHud.destroy();
    if (this.slideTray) this.slideTray.destroy();
    if (this.slideViewport) this.slideViewport.destroy(); // its tiles, requests and tile layer (and what was loaded ahead)
    if (this.tileMode) this.tileMode.destroy(); // the same for tile mode
    if (this._tileLayer) this._tileLayer.dispose(); // the layer both drew with
    this._tileLayer = null;
    if (this.measureOverlay) this.measureOverlay.destroy();
    if (this.time && this.time.curve) this.time.curve.destroy();
    if (this.segmentTool) this.segmentTool.destroy();
    if (this.segmentationLayer) this.segmentationLayer.destroy();
    if (this.cadLayer) this.cadLayer.destroy();
    if (this.objectIcons) this.objectIcons.destroy();
    if (this._touchInput) this._touchInput.destroy();
    $(this.win).off(this._eventNamespace);
    if (this.orientationCube) this.orientationCube.destroy();
    this.$root.remove();
    this.isActivePane = false; // the toolbar is another pane's now, or another session's
  }

  // The page's status line (viewer-main.js setStatusText). A pane that is gone says nothing more there.
  setStatusText(text, owner) {
    if (!this.destroyed) DV.setStatusText(text, owner);
  }

  // ---- Per-pane HUD (corner/edge overlay identifying what this pane is showing) ----
  // Unlike the shared toolbar, every HUD element is per-pane and always kept up to date
  // regardless of isActivePane - it's what makes a specific viewport identifiable when several
  // are on screen at once, not shared chrome that only makes sense for "the" active pane.

  _setHud(title, subtitle) {
    this.$root.find(".hud-title").text(title || "");
    this._setImageLineMenu(null);
    this.$root.find(".hud-subtitle").text(subtitle || "");
    this.$root.find(".viewport-hud-top-left").toggleClass("has-content", !!(title || subtitle));
    if (DV.viewerExtensions) DV.viewerExtensions.paneShows(this, !!(title || subtitle));
  }

  // Another picture is on the screen, or the same one in another quality: `status` is classifyDisplayQuality's
  // (src/viewer/lib/utils.js), `null` without an image (a document, a placeholder, nothing selected yet). Nothing of it
  // is written on the image; the pane says it with its attribute data-picture, for tests and who looks into the page.
  // paintSource ("server" | "memory" | "opfs"; GPU paints leave it unset) is only for viewer
  // metrics - where the image just painted came from.
  updateQualityHud(status, { paintSource } = {}) {
    if (this.onPainted) this.onPainted();
    this._reportPaintToMetrics(status, paintSource);
    const nextMode = status ? status.mode : null;
    const modeChanged = nextMode !== this._currentDisplayMode;
    this._currentDisplayMode = nextMode;
    this.$root.attr("data-picture", status ? status.picture : null);
    this.$root.find(".hud-lossy").prop("hidden", !(status && this._showsLossyImage()));
    // Values of a region that couldn't be had are asked for again once another picture was shown (regionValueSource).
    const shown = status && this.getSelectedImageInstance();
    if (this._ownValues && this._ownValues.failed && (!shown || this._frameKey(shown, this.selectedFrameIndex) !== this._ownValues.key)) this._ownValues = null;
    // Window/Level availability depends on display mode (see isWindowLevelToolAvailable) - a
    // silent background GPU upgrade landing (server -> client) must re-enable the button without
    // waiting for the next full render's own toolbar sync, since a background upgrade's own
    // finishRenderUi is a deliberate no-op (see _performGpuUpgrade's doc on why).
    if (modeChanged) this._syncToolbarForToolMode();
    // Every GPU-tier landing (fast path or background upgrade) passes through here - the point
    // where Auto W/L first has raw pixels to compute from for the image now on screen.
    if (status && status.mode === "client") this._maybeApplyAutoWindowLevel();
    this.updateVideoNote();
    this._syncDataMissing();
    this._syncTwoValues();
    // A paint (or a GPU upgrade landing) is when another image's measurements show, and when ROI statistics
    // become computable from the now-resident texture.
    this._renderMeasurements();
  }

  // Whether what the pane shows is, or is made from, an image that was compressed with loss.
  _showsLossyImage() {
    return this._showsImageThat((image) => DV.isLossyImage(this.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID)));
  }

  // Whether `test(image, frameIndex)` holds for the image that the pane shows; in MPR and 3D for any of the series, as each is in
  // the volume (frameIndex null: any of its frames); with tiles for any of those that are shown.
  _showsImageThat(test) {
    const selected = this.getSelectedImageInstance();
    if (!selected) return false;
    if (this.mprController && this.mprController.active) return DV.getSeriesImageInstances(this.selectedSeries).some((image) => test(image, null));
    const tiles = this.tileMode;
    if (!tiles || !tiles.active) return test(selected, this.selectedFrameIndex || 0);
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    const [rows, cols] = DVTileGrid.GRIDS[tiles.grid] || [1, 1];
    return Array.from({ length: rows * cols }, (_, i) => tiles.cellPosition(i)).some((p) => p && images[p.imageIndex] && test(images[p.imageIndex], p.frameIndex || 0));
  }

  // Says what is wrong with the files of the images that the picture is of (the source's frameWarnings): part of their data is
  // missing, or their colors or values can't be told for certain. They are shown, as what is there may be needed, but never without
  // this. It is known once a frame is decoded, so it's asked with every paint. Of several faults, the first here is named.
  _syncDataMissing() {
    const { source } = this;
    const hasFault = (fault, studyUid, sop, frameIndex) => {
      const frames = studyUid && typeof source.frameWarnings === "function" ? source.frameWarnings(studyUid, sop) : null;
      return !!frames && frames.some((f) => f.warning === fault && (frameIndex === null || f.frameIndex === frameIndex));
    };
    const slide = this.slideViewport && this.slideViewport.active ? this.slideViewport : null;
    const isOne = !slide && !(this.mprController && this.mprController.active) && !(this.tileMode && this.tileMode.active);
    const shows = (fault) => {
      if (slide) return slide.shownTiles.some(({ sop, frame }) => hasFault(fault, this.studyEntry && this.studyEntry.studyInstanceUID, sop, frame));
      return !!this._currentDisplayMode && !!source && this._showsImageThat((image, frameIndex) => hasFault(fault, image.studyInstanceUID, image.sopInstanceUID, frameIndex));
    };
    let label = null;
    let text = null;
    if (shows("image_data_missing")) {
      label = t("Image data missing");
      if (slide) text = t("The file of this slide lacks part of its image data. Areas may be blurred or blank, and detail may be lost.");
      else if (isOne) text = t("The file lacks part of this image's data. Areas may be blurred or blank, and detail may be lost.");
      else text = t("The files of some of these images lack part of their data. Areas may be blurred or blank, and detail may be lost.");
    } else if (shows("color_order_uncertain")) {
      label = t("Colors uncertain");
      text = t("The colors are stored in a way that DICOM doesn't have. Red and blue may be swapped.");
    } else if (shows("bit_depth_uncertain")) {
      label = t("Values uncertain");
      text = t("The file says two different things about the bit depth. The values are shown as they are stored, but the window and what is measured may be off.");
    }
    if (text === this._dataMissing) return; // the same text again would be read out again (role="status")
    this._dataMissing = text;
    const el = this.$root.find(".viewer-data-missing");
    el.find(".data-missing-label").attr("title", text).text(label || "");
    el.find(".data-missing-more").text(text || "");
    if (!text) this._openNote(el.find(".data-missing-label")[0], false);
    el.prop("hidden", !text);
  }

  // The long words of a note over the picture. label: its button.
  _openNote(label, isOpen) {
    if (!label) return;
    label.setAttribute("aria-expanded", String(isOpen));
    for (const more of label.parentElement.querySelectorAll(".data-missing-more, .two-values-go")) more.hidden = !isOpen || !more.textContent;
  }

  // ---- series of two values (docs/viewer.md "Two values") ----

  // A mask that was saved as an image often has the window of the scan it was drawn on, which shows its two values as the same
  // grey. The window of `selected` that tells them apart, with {low, high}, or null: for any other series, one of which too little
  // was decoded to say, and one whose own window shows them apart.
  _twoValuesWindow(selected) {
    const { source, selectedSeries } = this;
    // The window of a saved view counts, also where it is the file's own.
    if (this._givenWindowOf && selectedSeries && this._givenWindowOf.seriesInstanceUID === selectedSeries.seriesInstanceUID) return null;
    if (!selected || !selectedSeries || selected.seriesInstanceUID !== selectedSeries.seriesInstanceUID || !source || typeof source.seriesValues !== "function" || !this.studyEntry) return null;
    const values = source.seriesValues(this.studyEntry.studyInstanceUID, selected.seriesInstanceUID);
    if (!values || values.seen < Math.min(TWO_VALUES_SEEN, this._frameTotal())) return null;
    const own = this._fileWindow(selected);
    if (!own) return null;
    const { low, high } = values;
    const grey = (value) => Math.min(1, Math.max(0, (value - (own.center - 0.5)) / Math.max(own.width - 1, 1e-6) + 0.5));
    if (grey(high) - grey(low) >= TWO_VALUES_APART) return null;
    const range = high - low;
    return { ...(range < 1 ? { center: (low + high) / 2, width: range } : { center: (low + high) / 2 + 0.5, width: range + 1 }), values };
  }

  _frameTotal() {
    return DV.getSeriesImageInstances(this.selectedSeries).reduce((n, image) => n + DV.getFrameCountForInstance(image), 0);
  }

  // The source has something new to say of the values of the shown series.
  seriesValuesChanged() {
    if (this.destroyed || this._valuesTurn) return;
    // Many frames are decoded at once.
    this._valuesTurn = true;
    setTimeout(() => {
      this._valuesTurn = false;
      const selected = this.destroyed ? null : this.getSelectedImageInstance();
      if (!selected || this.waitsForImage) return;
      const found = this._twoValuesWindow(selected);
      const was = this._twoValues;
      this._syncTwoValues();
      if (found && found.values.seen >= this._frameTotal() && this._goToMarkedUnasked(found.values)) return;
      if (!!found === !!was || !this.isImageSelectionActive()) return;
      this.renderCurrentSeriesImage().catch((error) => {
        if (!this._loadAbandoned(error)) console.error(error);
      });
    }, 0);
  }

  // Opened on an image of the mask that holds nothing, and left as it was: the image that holds most of it.
  _goToMarkedUnasked({ marked }) {
    const opening = this._opening;
    const sop = this.shownSopInstanceUID;
    if (!opening || opening.sop !== sop || this.isHeld || (this.mprController && this.mprController.active) || (this.tileMode && this.tileMode.active)) return false;
    this._endOpening();
    return !marked.some((one) => one.sop === sop && one.frameIndex === (this.selectedFrameIndex || 0)) && this.goToMarked();
  }

  // -> whether it went there.
  goToMarked() {
    const at = this._mostMarked();
    if (!at) return false;
    this.stopMultiframePlayback();
    this.selectedSeriesImageIndex = at.imageIndex;
    this.selectedFrameIndex = at.frameIndex;
    this.applyDefaultFrameRateForSelection();
    this.renderCurrentSeriesImage().catch((error) => {
      if (this._loadAbandoned(error)) return;
      console.error(error);
      this.setStatusText(error.message || t("Image navigation failed"));
    });
    this.onSelectionChanged();
    this.paintToolbar();
    return true;
  }

  _mostMarked() {
    const values = this.source.seriesValues(this.studyEntry.studyInstanceUID, this.selectedSeries.seriesInstanceUID);
    if (!values || !values.marked.length) return null;
    const { sop, frameIndex } = values.marked.reduce((a, b) => (b.pixels > a.pixels ? b : a));
    const imageIndex = DV.getSeriesImageInstances(this.selectedSeries).findIndex((image) => image.sopInstanceUID === sop);
    return imageIndex < 0 ? null : { imageIndex, frameIndex };
  }

  // Says that the picture isn't in its file's window, and why, with a way to the image that holds most of the mask.
  _syncTwoValues() {
    const selected = this.isImageSelectionActive() ? this.getSelectedImageInstance() : null;
    const found = selected && this.askedWindow(selected);
    const values = (found && found.values) || null;
    const isPicture = !!values && !(this.mprController && this.mprController.active);
    this._twoValues = values;
    const at = isPicture ? this._mostMarked() : null;
    const frames = selected ? DV.getFrameCountForInstance(selected) : 1;
    const isThere = at && at.imageIndex === this.selectedSeriesImageIndex && at.frameIndex === (this.selectedFrameIndex || 0);
    const text = isPicture ? t("This series holds only two values, {low} and {high}, as a mask does. They are shown as black and white, because the window in its files shows both as nearly the same gray.", { low: values.low, high: values.high }) : "";
    const go = at && !isThere && !(this.tileMode && this.tileMode.active) ? t("Go to image {number}, which holds most of it", { number: (frames > 1 ? at.frameIndex : at.imageIndex) + 1 }) : "";
    if (this._twoValuesSaid === text + go) return;
    this._twoValuesSaid = text + go;
    const el = this.$root.find(".viewer-two-values");
    const label = el.find(".data-missing-label").attr("title", text)[0];
    el.find(".data-missing-more").text(text);
    el.find(".two-values-go").text(go);
    this._openNote(label, !!text && !!label && label.getAttribute("aria-expanded") === "true");
    el.prop("hidden", !text);
  }

  _renderMeasurements() {
    if (this.segmentationLayer) this.segmentationLayer.render({ fromView: true });
    if (this.cadLayer) this.cadLayer.render();
    if (this.objectIcons) this.objectIcons.render();
    if (this.measureOverlay) this.measureOverlay.render();
    if (this.segmentTool) this.segmentTool.render();
  }

  _autoWindowCacheKey(selected) {
    return `${selected.sopInstanceUID}:${this.selectedFrameIndex}`;
  }

  // Computes (once per image) and applies the Auto window for whatever GPU texture is on screen.
  // Deferred a microtask so it never re-enters the render call that is reporting the landing;
  // the re-render finds the cached window and so does not loop.
  _maybeApplyAutoWindowLevel() {
    if (!this.autoWindowLevelActive || this.mprController.active || (this.tileMode && this.tileMode.active)) return;
    const selected = this.getSelectedImageInstance();
    if (!selected || this._autoWindowCache.has(this._autoWindowCacheKey(selected))) return;
    const source = this._resolveGpuProbeSource();
    const autoWindow = source ? source.renderer.computeAutoWindow(source) : null;
    if (!autoWindow) return;
    this._autoWindowCache.set(this._autoWindowCacheKey(selected), autoWindow);
    Promise.resolve().then(() => {
      if (!this.autoWindowLevelActive) return;
      this.renderCurrentSeriesImage().catch((error) => {
        console.error(error);
        this.setStatusText(error.message || t("Auto Window/Level failed"));
      });
    });
  }

  // Window/Level and zoom-factor readouts (bottom-left/bottom-right corners).
  _updateHudReadouts(nativeInfo) {
    if (DV.viewerExtensions) DV.viewerExtensions.viewMayHaveChanged(this);
    // MPR and 3D: the zoom is the drawn plane's or the camera's, so the readout always comes from it.
    if (nativeInfo == null && this.mprController && this.mprController.active) nativeInfo = this.getNativeZoomInfo();
    // None on a slide: its overlay's magnification and scale bar say it, and the 2D zoom is not its camera's.
    const pdf = this._isPdfShown();
    const hasZoom = pdf || (this.isImageSelectionActive() && !this._slideOwnsPane());
    if (pdf) {
      this.$root.find(".hud-zoom").text(`${Math.round(this._pdfView.zoom * 100)}%`);
    } else if (hasZoom) {
      const zoomPercent = Math.round(this.zoomToNativePercent(this.viewerImageState.zoom, nativeInfo));
      this.$root.find(".hud-zoom").text(`${zoomPercent}%`);
    } else {
      this.$root.find(".hud-zoom").text("");
    }
    this.$root.find(".viewport-hud-bottom-right").toggleClass("has-content", hasZoom);

    const hasWindowLevel = this.currentWindowCenter != null && this.currentWindowWidth != null;
    if (hasWindowLevel) {
      this.$root.find(".hud-windowlevel").text(t("WL {level} / WW {width}", { level: vcWindowNumber(this.currentWindowCenter, this.currentWindowWidth), width: vcWindowNumber(this.currentWindowWidth, this.currentWindowWidth) }));
    } else {
      this.$root.find(".hud-windowlevel").text("");
    }
    this.$root.find(".viewport-hud-bottom-left").toggleClass("has-content", hasWindowLevel);
  }

  // Orientation markers (top/right/bottom/left edges) derived from the selected instance's
  // ImageOrientationPatient plus this pane's own rotation/flip - see vcComputeOrientationLabels.
  _updateOrientationHud() {
    let labels;
    if (this.mprController && this.mprController.active) {
      labels = this.mprController.getOrientationLabels();
    } else {
      const instanceMetadata = this.getSelectedInstanceMetadata();
      const iop = instanceMetadata && instanceMetadata.ImageOrientationPatient;
      labels = iop
        ? vcComputeOrientationLabels(iop, this.viewerImageState.rotation, this.viewerImageState.flipH, this.viewerImageState.flipV)
        : null;
    }
    this.$root.find(".hud-orientation-top").text(labels ? labels.top : "");
    this.$root.find(".hud-orientation-right").text(labels ? labels.right : "");
    this.$root.find(".hud-orientation-bottom").text(labels ? labels.bottom : "");
    this.$root.find(".hud-orientation-left").text(labels ? labels.left : "");
  }

  // MPR-mode replacement for the top-left HUD subtitle: "Image 1/140" (renderCurrentSeriesImage's
  // own subtitle, left over from before MPR was activated - see that method's own _setHud call)
  // has no meaning once reformatting is continuous rather than frame-indexed, and was never
  // updated while scrolling/rotating - a stale, misleading readout. Shows the current view name
  // and where the plane sits within the volume along its own normal instead - see
  // MprController.getDepthPosition. Called from every MPR interaction that moves or reorients the
  // plane (setView/rotate/handleWheel), not just once at activation.
  //
  // the line also says the pane's MPR / 3D settings (slab + projection; 3D preset, shading, crop, clip) and opens
  // their menu (ViewportContextMenu.mprHudLine / "mpr").
  _updateMprDepthHud() {
    if (!this.mprController || !this.mprController.active) return;
    let line = null;
    if (typeof DV.ViewportContextMenu !== "undefined") {
      line = DV.ViewportContextMenu.mprHudLine(DV.ViewportContextMenu.readMpr(this));
    } else {
      const m = this.mprController;
      const view = typeof m.labelView === "function" ? m.labelView() : m.currentView;
      const viewLabel = { axial: t("Axial"), coronal: t("Coronal"), sagittal: t("Sagittal"), oblique: t("Oblique"), "3d": "3D" }[view] || "";
      line = { text: viewLabel, title: "" };
    }
    if (this.time) this.time.update();
    const time = this.time ? this.time.planeLine() : "";
    const subtitle = [line ? line.text : "", time].filter(Boolean).join(" · ");
    this.$root.find(".hud-title").text(this.selectedSeries ? DV.getSeriesDisplayLabel(this.selectedSeries) : "");
    this._setImageLineMenu(line);
    this.$root.find(".hud-subtitle").text(subtitle);
    this.$root.find(".viewport-hud-top-left").toggleClass("has-content", !!(subtitle || this.selectedSeries));
    if (DV.viewerExtensions) DV.viewerExtensions.paneShows(this, !!this.selectedSeries);
    // A new plane: measurements drawn on another plane hide, those on this one show.
    this._renderMeasurements();
  }

  // The image line's menu: an MPR / 3D pane's settings ({ title } from mprHudLine), else the stack's navigation.
  _setImageLineMenu(mprLine) {
    const $line = this.$root.find(".hud-subtitle");
    const menu = mprLine ? "mpr" : "navigation";
    if ($line.attr("data-hud-menu") === menu && (!mprLine || $line.attr("title") === mprLine.title)) return;
    $line.attr("data-hud-menu", menu);
    $line.attr("title", mprLine ? mprLine.title : vcImageLineTitle());
  }

  // ---- Pixel/voxel value probe ----
  // GPU-texture-tier only: the server-rendered JPEG/PNG fallback tier (studies.render,
  // ctx.drawImage) ships no raw pixel data to the client at all, so there is nothing to probe
  // there - hovering over a pane still on that tier simply shows no readout. Mirrors, in the same
  // volume > stack > frame priority order, the exact same three "is a GPU texture already resident
  // for what's on screen right now" checks renderCurrentSeriesImage's own fast paths use (see
  // lines ~2230-2333) - kept independent (not shared code) since those checks are entangled with
  // the surrounding render/upload flow in ways that would make a shared helper more confusing than
  // three short re-checks here.
  // Whether the picture on the screen is of the resident volume as the series is now: a plane that waits for an image of
  // its volume, or whose volume is of images that changed, has nothing to read values from.
  _showsResidentVolume() {
    const isWaiting = this._contentGone || this.waitsForImage || this.$root.hasClass("mpr-awaiting-plane");
    return this.mprController._holdsSelectedVolume() && !isWaiting;
  }

  _resolveGpuProbeSource() {
    const renderer = this.mprController && this.mprController.gpuRenderer;
    if (!renderer) return null;
    if (this.mprController.active) {
      // A 3D pixel is a whole ray, not a voxel: no probe.
      if (this._isVolumeRendering()) return null;
      if (!renderer.volumeTexture || !renderer.volumeMeta || !this._showsResidentVolume()) return null;
      return { kind: "volume", renderer, meta: renderer.volumeMeta };
    }
    const selected = this.getSelectedImageInstance();
    if (!selected) return null;
    const seriesInfo = this._resolveGpuTierSeriesInfo(selected);
    const stackLayer = this._resolveStackLayerIfResident(selected, this.selectedFrameIndex, seriesInfo);
    if (stackLayer != null && renderer.stackTexture) {
      return { kind: "stack", renderer, meta: renderer.stackMeta, layer: stackLayer };
    }
    const frameKey = this._frameKey(selected, this.selectedFrameIndex);
    if (this._gpuFrameTextureKey === frameKey && renderer.frameTexture) {
      return { kind: "frame", renderer, meta: renderer.frameMeta };
    }
    // The 2D slice drawn from the series' resident volume (drawInstanceAsPlaneFromVolume): the volume.
    const last = renderer._lastDraw;
    const isDrawnFromVolume = renderer.volumeTexture && renderer.volumeMeta && last && last.method === "drawPlane";
    if (this.mprController.isResidentVolumeFor(seriesInfo) && isDrawnFromVolume && this._showsResidentVolume()) {
      return { kind: "volume", renderer, meta: renderer.volumeMeta };
    }
    return null;
  }

  // Where a region's numbers on the 2D image that is shown are read: that image's own stored values, never a lossy or
  // downsampled stack's nor the series' volume (which holds the values rounded and maybe resampled). Its texture in the frame
  // slot is read first; a lossless, full-size stack layer is read as it is; else the image's own texture is loaded into the
  // frame slot (the picture stays as it is drawn). -> the source, null (none: colour, or no GPU), {pending: true} while it
  // loads (`_renderMeasurements` once it has), or {unavailable: true} once it couldn't be loaded (no numbers; asked again
  // when another picture was shown). A slot that lost the image's texture since is asked again.
  regionValueSource() {
    const source = this._resolveGpuProbeSource();
    const selected = this.getSelectedImageInstance();
    if (this.mprController.active || !selected || !DV.resolveGpuRenderMode()) return source;
    const metadata = this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    if (metadata && Number(metadata.SamplesPerPixel) > 1) return source; // colour: no numbers
    const frame = this.selectedFrameIndex;
    const key = this._frameKey(selected, frame);
    const held = this.mprController.gpuRenderer;
    if (held && this._gpuFrameTextureKey === key && held.frameTexture) return { kind: "frame", renderer: held, meta: held.frameMeta };
    if (source && source.kind === "stack" && source.meta.lossless && !source.meta.downsampled) return source;
    const own = this._ownValues;
    if (own && own.key === key && (own.loading || own.failed)) return own.failed ? { unavailable: true } : { pending: true };
    // Loaded but its slot taken before it was read, three times in a row: no numbers, rather than loading it for ever.
    const tries = own && own.key === key ? own.tries + 1 : 1;
    const asked = (this._ownValues = { key, loading: true, failed: false, tries });
    const renderer = this.mprController.ensureGpuRenderer();
    const isWanted = () => !this.destroyed && this._ownValues === asked && !this.mprController.active
      && !!this.getSelectedImageInstance() && this._frameKey(this.getSelectedImageInstance(), this.selectedFrameIndex) === key;
    this._loadGpuFrameTexture(renderer, selected, frame, { isWanted }).then((loaded) => {
      if (loaded && gpuSlotHoldsFrame(renderer.frameMeta, loaded)) {
        this._gpuFrameTextureKey = key;
        asked.tries = 0;
      } else if (tries >= 3) asked.failed = true;
    }, (error) => {
      console.warn("[viewport] the image's values for a region could not be had:", error && error.message ? error.message : error);
      asked.failed = true;
    }).then(() => {
      asked.loading = false;
      if (!this.destroyed && this._ownValues === asked) this._renderMeasurements();
    });
    return { pending: true };
  }

  _updatePixelProbe(clientX, clientY) {
    // Tile mode: the probe reads the 1x1 view's texture, which is not what is under the pointer.
    const isOfImage = this.isImageSelectionActive() && !(this.tileMode && this.tileMode.active);
    const selected = isOfImage ? this.getSelectedImageInstance() : null;
    const metadata = selected && this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    const modality = (selected && selected.modality) || (metadata && metadata.Modality) || "";
    const baseText = isOfImage ? DV.pxpProbeAtScreenPoint(this, clientX, clientY, modality, metadata) : null;
    // A fused overlay's value too: "40 HU · PT SUVbw 3.21".
    const overlayText = isOfImage && this._fusion ? this._fusion.probeSuffix(clientX, clientY).slice(3) : "";
    // And a parametric map's, also in a tile and on a slide.
    const mapText = this.segmentationLayer ? this.segmentationLayer.maps.textAt(clientX, clientY) : "";
    const text = [baseText, overlayText, mapText].filter(Boolean).join(" · ");
    if (!text) {
      this._hidePixelProbe();
      return;
    }
    const el = this.$root.find(".viewport-probe-value");
    const at = DV.ownPoint({ clientX, clientY }, this.doc);
    el.text(text).css({ left: `${at.x}px`, top: `${at.y}px` }).show();
  }

  _hidePixelProbe() {
    if (this.segmentationLayer) this.segmentationLayer.maps.leave();
    this.$root.find(".viewport-probe-value").hide();
  }

  // ---- Viewport clearing / state reset ----

  clearViewport(opts = {}) {
    const resetImageCache = !!opts.resetImageCache;
    // A plane's basis is specific to the series it was built from - switching series (thumbnail
    // click/drag, related-study selection, ...) always routes through here, so this is the one
    // place that needs to guarantee MPR mode doesn't survive a series switch. Deliberately NOT
    // mprController.deactivate() - that also kicks off a renderCurrentSeriesImage() for the OLD
    // series/image, which is wasted work (a new one is about to be loaded) and could race with
    // it; this replicates deactivate()'s other cleanup instead (see its own comments for why
    // each piece matters).
    // abandon() also drops a build still in flight (its awaiting-plane state, its late failure).
    if (this.mprController && (this.mprController.active || this.mprController.buildingVolume)) {
      const wasActive = this.mprController.active;
      if (typeof this.mprController.abandon === "function") this.mprController.abandon();
      if (wasActive) {
        this.viewerToolMode = "scroll";
        this.$root.find(".viewport-area").attr("data-tool-cursor", "scroll");
      }
    }
    this.stopMultiframePlayback();
    if (this.slideHud) {
      this.slideHud.destroy();
      this.slideHud = null;
    }
    if (this.slideViewport) this.slideViewport.close();
    // Another series (or none): back to one image.
    this._closeTileMode();
    this._hideNotHere();
    this._nothingShown(false);
    this._drawnKey = "";
    this.shownSopInstanceUID = null;
    this._contentGone = false;
    this.currentRenderedImageSrc = "";
    this.currentRenderedMimeType = "";
    this._gpuFrameTextureKey = null;
    this._stackTextureKey = null;
    this._freshSeriesSelection = true;
    this.$root.find(".viewer-image").hide();
    this.$root.find(".viewer-gpu-canvas").hide();
    this._hidePdfDocument();
    this.$root.find(".viewer-sr").hide().empty();
    this.keyImageNotes = [];
    this.$root.find(".viewer-placeholder").show();
    this.$root.find(".viewer-image").css({ transform: "none", filter: "none" });
    this._setHud("", "");
    this.updateQualityHud(null);
    this._hidePixelProbe();
    this.currentWindowCenter = null;
    this.currentWindowWidth = null;
    this.clearPresentationStateAnnotations();
    this.setCrosshairOverlay([], null);
    this.windowLevelPresets = [];
    this.windowLevelPresetActiveIndex = 0;
    this.windowLevelPresetSopInstanceUID = null;
    this.seriesWindowLevelOverride = null;
    this.seriesWindowLevelOverrideSeriesUid = null;
    this._autoWindowCache.clear();
    this.updateWindowLevelPresetToolbar();
    if (resetImageCache) {
      this.studyStore.seriesImageCache = {};
    }
    this.setViewerToolMode("browse");
    this.resetViewerImageState();
    // The tray stays (and keeps its room) from one slide of the study to the next; anything else hides it.
    this._updateSlideTray();
  }

  // The rate that an instance's header or its video stream gives, or null.
  ownFrameRate(instanceInfo) {
    const streamRate = Number(instanceInfo && instanceInfo.videoFrameRate);
    return DV.headerFrameRate(instanceInfo || {}) || (streamRate > 0 ? streamRate : null);
  }

  getDefaultFrameRateForInstance(instanceInfo) {
    return Math.max(0.1, Math.min(120, this.ownFrameRate(instanceInfo) || 15));
  }

  getSelectedImageInstance() {
    if (!this.selectedSeries || this._shownWasRemoved) return null;
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    if (this.selectedSeriesImageIndex < 0 || this.selectedSeriesImageIndex >= images.length) return null;
    return images[this.selectedSeriesImageIndex] || null;
  }

  // What is in the pane, for something that was asked of it and is done later (the pane's menu, a save): `series` is
  // another value once the pane has another study, series (or part of a split one) or overlay, the planes of a volume
  // instead of its images, or another patient (a corrected header); `image` once it is at another image, frame, page or
  // plane of the same.
  shownContent() {
    const { studyEntry, selectedSeries, mprController: mpr } = this;
    const patient = (studyEntry && studyEntry.metadata) || {};
    const overlay = this._fusion && this._fusion.overlay;
    const planes = !!(mpr && mpr.active);
    const instance = this.getSelectedImageInstance();
    return {
      series: JSON.stringify([
        studyEntry && studyEntry.studyInstanceUID,
        patient.PatientID, patient.PatientName, patient.PatientBirthDate,
        // By id, not by place: the list is sorted anew when the study is read again. The slide of a key object has the
        // id of the slide's own series.
        selectedSeries && [selectedSeries.id, selectedSeries.kosSlideOf], this.selectedPresentationStateSopUid,
        overlay && [overlay.studyEntry.studyInstanceUID, overlay.seriesInfo.id],
        planes && (this._isVolumeRendering() ? "3d" : "mpr"),
      ]),
      image: JSON.stringify([
        instance && instance.sopInstanceUID, this.selectedFrameIndex, this.activeContainerInstanceIndex,
        planes && [mpr.currentView, mpr.origin, mpr.rowDir, mpr.colDir],
      ]),
    };
  }

  getSelectedImageFrameCount() {
    return DV.getFrameCountForInstance(this.getSelectedImageInstance());
  }

  _playbackFpsText() {
    return String(Number((this.playbackFps || 15).toPrecision(3)));
  }

  applyDefaultFrameRateForSelection() {
    const selected = this.getSelectedImageInstance();
    this._timeRate = (this.time && this.time.plays && this.time.rate) || null;
    this.playbackFps = this._defaultFps = this._timeRate || this.getDefaultFrameRateForInstance(selected);
    if (this.isActivePane) $("#multiframe-fps").val(this._playbackFpsText());
  }

  // Whether this pane's StudySource can do `capability`: one without can (a test's fake) can do everything.
  sourceCan(capability) {
    const source = this.source;
    return !source || typeof source.can !== "function" || source.can(capability);
  }

  // The source holds the study's files (`textureFirst`: the local viewer's WasmSource): draw the stored image
  // from its texture first and only, no lossy render before it. Never assumed: a source without can() says no.
  drawsStoredImageDirectly() {
    return DV.studySourceDrawsStoredImage(this.source);
  }

  updateMultiframeControls() {
    if (this.time) this.time.update();
    if (!this.isActivePane) return;
    const selected = this.getSelectedImageInstance();
    const frameCount = DV.getFrameCountForInstance(selected);
    const throughTime = !!this.time && this.time.plays;
    // The time points are known once enough of the study has arrived. A rate that the reader set stays.
    if (throughTime && !this.playbackTimer && this.playbackFps === this._defaultFps && this.time.rate !== this._timeRate) this.applyDefaultFrameRateForSelection();
    const isMultiframe = frameCount > 1 || throughTime;
    $("#multiframe-controls").toggle(isMultiframe);
    this._updateSaveMovieButton();
    // Buffering changes the label's look, not its text: a longer one would move the toolbar's controls while they are used.
    const buffering = !!this.playbackTimer && !!this._buffering;
    $("#multiframe-frame-label")
      .text(throughTime ? this.time.pointLine() : t("Frame {index}/{count}", { index: Math.min(this.selectedFrameIndex + 1, frameCount), count: frameCount }))
      .attr("data-buffering", buffering ? "" : null)
      .attr("title", buffering ? t("Buffering") : null);
    $("#btn-multiframe-play").toggleClass("active", !!this.playbackTimer);
    $("#btn-multiframe-play .glyphicon")
      .toggleClass("glyphicon-play", !this.playbackTimer)
      .toggleClass("glyphicon-stop", !!this.playbackTimer);
    const playLabel = this.playbackTimer ? t("Stop") : t("Play");
    $("#btn-multiframe-play").attr("title", playLabel);
    $("#btn-multiframe-play-label").text(playLabel);
    // Not while a rate is typed there: this also runs for each frame that plays.
    if (DV.focused()?.id !== "multiframe-fps") $("#multiframe-fps").val(this._playbackFpsText());
    $("#btn-multiframe-play").prop("disabled", !isMultiframe);
    $("#multiframe-fps").prop("disabled", !isMultiframe);
  }

  // "Buffering" on the pane (data-buffering), in the frame label and in the playback event while a cine waits for decoded
  // frames.
  _showBuffering(on) {
    if (this._buffering === on) return;
    this._buffering = on;
    vcPlayback.buffer(this, on);
    if (this.$root) this.$root.attr("data-buffering", on ? "" : null);
    this.updateMultiframeControls();
  }

  // A press of a drawing tool on a cine that plays stops it at the frame that is on the screen, so that what is drawn is on
  // the frame that the reader saw. The next one may be on its way already (playbackRenderInFlight): it isn't shown any more.
  holdPlayedFrame() {
    if (!this.playbackTimer) return;
    if (this.time && this.time.plays) return void this.time.hold();
    const selected = this.getSelectedImageInstance();
    const drawn = this._drawnFrame;
    const isDrawn = !!selected && drawn != null && this._drawnKey === this._frameKey(selected, drawn);
    this.stopMultiframePlayback();
    if (!isDrawn || drawn === this.selectedFrameIndex) return;
    this.selectedFrameIndex = drawn;
    this.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Frame navigation failed"));
    });
  }

  stopMultiframePlayback() {
    if (this.playbackTimer) {
      this.win.clearInterval(this.playbackTimer);
      this.playbackTimer = null;
    }
    vcPlayback.set(this, null);
    this._buffering = false;
    if (this.$root) this.$root.attr("data-buffering", null);
    this.playbackRenderInFlight = false;
    if (this.mprController && this.mprController.gpuRenderer) this.mprController.gpuRenderer.setStackPlaying?.(false);
    if (this.time) this.time.stopped();
    this.updateMultiframeControls();
  }

  // Cine playback's own trigger for the frame-stack background upgrade (see
  // _performFrameStackUpgrade) - fired immediately when playback STARTS, unlike the settle-timer
  // trigger (_scheduleGpuUpgrade) that ordinary discrete stack-scrolling uses: the playback
  // interval never goes idle, so a settle timer would simply never fire for it. Until the stack
  // lands, each tick keeps working exactly as today (startMultiframePlayback's own interval
  // calls renderCurrentSeriesImage() per tick, JPEG-cache-backed) - no separate per-tick draw
  // path is needed here, since that SAME renderCurrentSeriesImage() call already picks up a
  // newly-resident stack automatically via its own "already-warm" fast path once this lands.
  _triggerImmediateFrameStackUpgrade() {
    const selected = this.getSelectedImageInstance();
    if (!selected || !this.studyStore.imageArrived(selected)) return;
    if (this._stackTextureKey === this._paneStackKey("instance", selected)) return; // already resident/in flight
    const instanceMetadata = this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    const eligible = DV.resolveGpuRenderMode() && !vcHasOverlayPlane(instanceMetadata, this.source) && !vcColorPassthroughEligible(instanceMetadata, this.source);
    if (!eligible) return;
    const lossySourceSyntax = DV.lossySourceSyntax(instanceMetadata);
    const asked = this.askedWindow(selected);
    this._performFrameStackUpgrade({
      kind: "instance",
      selected,
      requestFrameIndex: this.selectedFrameIndex,
      effectiveWindowCenter: asked ? asked.center : null,
      effectiveWindowWidth: asked ? asked.width : null,
      lossySourceSyntax,
    }).catch((error) => {
      console.warn("[viewer] cine frame-stack upgrade failed, staying on per-tick server render", error);
    });
  }

  startMultiframePlayback() {
    if (this.time && this.time.plays) {
      this.stopMultiframePlayback();
      vcPlayback.set(this, this.time.play());
      this.updateMultiframeControls();
      return;
    }
    const frameCount = this.getSelectedImageFrameCount();
    if (frameCount <= 1) {
      this.stopMultiframePlayback();
      return;
    }
    this.stopMultiframePlayback();
    this._triggerImmediateFrameStackUpgrade();
    this._retryUnshownFrames();
    const fps = this.playbackFps || 15;
    // A cine played from its frame stack (_cinePlaysByClock: a local video too) goes by the clock (CineClock) and never
    // skips a frame: it buffers about a second of decoded frames before it moves and stalls when decoding falls behind.
    // Anything else shows every frame, however long each takes. The timer runs twice as often as the clock, so that a frame
    // is not late by a whole tick.
    const selected = this.getSelectedImageInstance();
    const clock = this._cinePlaysByClock(selected) ? new DVPaneVideo.CineClock(this.selectedFrameIndex, frameCount, fps, performance.now()) : null;
    this.playbackClock = clock;
    if (clock && DV.resolveGpuRenderMode()) this.mprController.ensureGpuRenderer().setStackPlaying(true);
    const intervalMs = clock ? Math.max(4, 500 / fps) : Math.max(16, Math.round(1000 / fps));
    this.playbackTimer = this.win.setInterval(() => {
      if (this.playbackRenderInFlight) return;
      const next = clock ? this._dueClockFrame(clock, selected) : (this.selectedFrameIndex + 1) % frameCount;
      this._showBuffering(!!clock && clock.buffering === true && next === null);
      if (next === null) return;
      this.playbackRenderInFlight = true;
      this.selectedFrameIndex = next;
      this.renderCurrentSeriesImage()
        .catch((error) => {
          console.error(error);
          this.stopMultiframePlayback();
          this.setStatusText(error.message || t("Multiframe playback failed"));
        })
        .finally(() => {
          this.playbackRenderInFlight = false;
        });
    }, intervalMs);
    // Buffering from the start only when the frames it buffers aren't there already (a host is told of it).
    const readiness = clock ? this._clockReadiness(clock, selected) : null;
    const buffering = !!clock && !clock.ready(readiness.isReady, readiness.maxLead);
    vcPlayback.set(this, selected ? { study: selected.studyInstanceUID, series: selected.seriesInstanceUID, sop: selected.sopInstanceUID, fps, clock: !!clock, buffering } : { buffering });
    this._buffering = null;
    this._showBuffering(buffering);
    this.updateMultiframeControls();
  }

  // Whether a cine of `selected` plays by the clock from the pane's frame stack, as a video does: a local video, and in a
  // source that draws the stored image (`textureFirst`) on a GPU client any multiframe image whose frames go to the stack
  // (no overlay plane: vcColorPassthroughEligible is false there, so a colour JPEG's too). Its frames are decoded once, in
  // the decode workers, ahead of the clock.
  _cinePlaysByClock(selected) {
    if (!selected || typeof DVPaneVideo === "undefined") return false;
    if (this._isLocalVideo(selected)) return true;
    if (!this.drawsStoredImageDirectly() || !DV.resolveGpuRenderMode()) return false;
    const metadata = this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    return !!metadata && !vcHasOverlayPlane(metadata, this.source) && !vcColorPassthroughEligible(metadata, this.source);
  }

  // The next frame of a cine played by the clock to draw, or null. Once its stack is there only frames that are in it are
  // drawn: one decoded for itself would take the time of a worker that is needed for those to come.
  // The clock waits for the layers of its stack, for the whole stack while it is still being opened, and, with no stack
  // coming, for nothing (each frame is then drawn for itself and the next tick waits for that draw).
  _dueClockFrame(clock, selected) {
    const { isReady, maxLead, renderer } = this._clockReadiness(clock, selected);
    const next = clock.due(performance.now(), this.selectedFrameIndex, isReady, maxLead);
    if (renderer && next === null && clock.waitingFor !== null) renderer.prioritizeStackLayer(clock.waitingFor);
    return next;
  }

  // What the clock of `selected` waits for: {isReady(frame), maxLead, renderer (null: no stack is current)}.
  _clockReadiness(clock, selected) {
    const renderer = this.mprController.gpuRenderer;
    const stackKey = this._paneStackKey("instance", selected);
    const inStack = renderer && renderer.stackTexture && this._stackTextureKey === stackKey;
    if (!inStack) return { isReady: this._stackUpgradeInFlightKey === stackKey ? () => false : () => true, maxLead: clock.count - 1, renderer: null };
    const layers = renderer.stackMeta.residentLayers || clock.count;
    return { isReady: (frame) => renderer.isStackLayerUploaded(frame), maxLead: Math.floor(layers / 2), renderer };
  }

  _isLocalVideo(selected) {
    return typeof DVPaneVideo !== "undefined" && !!selected && DVPaneVideo.isVideo(this.source, selected.studyInstanceUID, selected.sopInstanceUID);
  }

  // Says what is damaged or missing in the video on screen, or which frames of another multiframe image on screen could not
  // be decoded into its stack (each is black there: the source's frameDamage). Damage is found as the frames are decoded, so
  // this is asked again with every paint.
  updateVideoNote() {
    const selected = this._currentDisplayMode ? this.getSelectedImageInstance() : null;
    let text = null;
    if (this._isLocalVideo(selected)) {
      text = DVPaneVideo.note(this.source.videoStatus(selected.studyInstanceUID, selected.sopInstanceUID), this.selectedFrameIndex);
    } else if (selected && typeof DVPaneVideo !== "undefined" && this.source && typeof this.source.frameDamage === "function") {
      const damage = this.source.frameDamage(selected.studyInstanceUID, selected.sopInstanceUID);
      if (damage) text = DVPaneVideo.note({ ...damage, incomplete: null, declaredFrames: null }, this.selectedFrameIndex);
      if (damage && damage.unshownFrames && damage.unshownFrames.length && !this._unshownRetryTimer) {
        this._unshownRetryTimer = this.win.setTimeout(() => {
          this._unshownRetryTimer = null;
          this._retryUnshownFrames();
        }, ViewportController.UNSHOWN_RETRY_MS);
      }
    }
    const el = this.$root.find(".viewer-video-note");
    if (text === this._videoNote) return; // the same text again would be read out again (role="status")
    this._videoNote = text;
    el.text(text || "").prop("hidden", !text);
  }

  // The frames of the multiframe image on screen that couldn't be shown (the source's frameDamage().unshownFrames: black in
  // its stack, for a reason that may pass) asked for again, each as a 1-frame slab, and written over its black layer once it
  // decodes. A stack that is a window around the frame on screen asks for its slabs again as the window comes back to them;
  // one that is whole on the GPU never would, so this does it: on the next Play, and UNSHOWN_RETRY_MS after the note named
  // them (updateVideoNote), so the note's "tried again" is true. One retry at a time; the note is updated after it.
  async _retryUnshownFrames() {
    if (this._unshownRetrying || this.destroyed || !this.studyEntry || !this.source || typeof this.source.frameDamage !== "function") return false;
    const selected = this.getSelectedImageInstance();
    if (!selected) return false;
    const damage = this.source.frameDamage(selected.studyInstanceUID, selected.sopInstanceUID);
    const frames = ((damage && damage.unshownFrames) || []).map((f) => f.frameIndex).filter(Number.isInteger);
    const renderer = this.mprController.gpuRenderer;
    const seriesInfo = this._resolveGpuTierSeriesInfo(selected);
    const stackKey = this._paneStackKey("instance", selected, seriesInfo);
    const current = () => !this.destroyed && this._stackTextureKey === stackKey && renderer.canRewriteStackLayers();
    if (!frames.length || !renderer || !current()) return false;
    const count = this.getSelectedImageFrameCount();
    const single = { totalFrames: count, frameBytes: 0, slabFrames: 1, slabCount: count, residency: "full", slots: count };
    this._unshownRetrying = true;
    let wrote = false;
    try {
      for (const frame of frames) {
        if (frame < 0 || frame >= count) continue;
        const response = await this.studyStore.fetchStackSlab(this.studyEntry, "instance", selected, seriesInfo, single, frame).catch(() => null);
        if (!current()) return wrote;
        if (!response || !response.texture || !response.dataBytes || response.texture.incomplete) continue;
        try {
          if (renderer.rewriteStackLayers({ start: frame, count: 1 }, response)) wrote = true;
        } catch (error) {
          console.warn(`[viewer] frame ${frame} came again but can't go into its stack`, error);
        }
      }
    } finally {
      this._unshownRetrying = false;
    }
    if (wrote && !this.playbackTimer && !this.destroyed) await this.renderCurrentSeriesImage().catch(() => {});
    if (!this.destroyed) this.updateVideoNote();
    return wrote;
  }

  toggleMultiframePlayback() {
    if (this.playbackTimer) {
      this.stopMultiframePlayback();
    } else {
      this.startMultiframePlayback();
    }
  }

  isImageSelectionActive() {
    return !!this.selectedSeries && DV.getSeriesImageInstances(this.selectedSeries).length > 0;
  }

  // The series is one of PDFs: its pages are drawn by pdf-document.js, with a zoom of their own.
  isPdfSelected() {
    return !!this.selectedSeries && !this.isImageSelectionActive() && DV.getSeriesPdfInstances(this.selectedSeries).length > 0;
  }

  // Scroll is only useful when there's actually more than one instance or frame to move between,
  // including for non-displayable series (GSPS, SR, KOS, ...) that have multiple instances.
  isScrollToolAvailable() {
    if (!this.selectedSeries) return false;
    if (this.isImageSelectionActive()) {
      if (DV.getSeriesImageInstances(this.selectedSeries).length > 1) return true;
      return this.getSelectedImageFrameCount() > 1;
    }
    if (DV.getSeriesPdfInstances(this.selectedSeries).length > 0) return false;
    if (DV.getSeriesSrInstances(this.selectedSeries).length > 1) return true;
    return DV.getSeriesOtherInstances(this.selectedSeries).length > 1;
  }

  // Cheap gate for showing the MPR toolbar button - see MprController.isSeriesEligible for what
  // it actually checks. The authoritative per-instance geometry check runs once, in
  // activateMpr(), not on every toolbar repaint.
  isMprAvailable() {
    if (this.selectedSeries && this.selectedSeries.slide) return false;
    // The slices of one time point make the volume, not all of the images.
    const scan = this.time ? this.time.scan : null;
    if (scan && scan.slices < DV.MprController.MIN_IMAGE_COUNT) return false;
    return DV.MprController.isMprAvailable(this.selectedSeries, (series, sop) => this.findInstanceMetadataBySop(series, sop));
  }

  // Window/Level only means something for grayscale pixel data - a true-color (RGB/YBR) or
  // PALETTE COLOR instance has no single windowable channel (see vcIsColorImage), so the tool is
  // hidden/unavailable for it rather than left showing a control with nothing meaningful to do.
  // Deliberately resolves the selected instance/metadata the same way the GPU-eligibility check
  // above does (getSelectedImageInstance() + findInstanceMetadataBySop), NOT via
  // getSelectedInstanceMetadata() - that one indexes this.selectedSeries.instances (the
  // series' full, unfiltered instance list) by selectedSeriesImageIndex, which is actually an
  // index into the FILTERED image-only list (see getSelectedImageInstance) and only happens to
  // agree with it when a series has no non-image instances interleaved among its images.
  isWindowLevelToolAvailable() {
    const selected = this.getSelectedImageInstance();
    if (!selected) return false;
    if (vcIsColorImage(this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID))) return false;
    // Server-side ("mode: server", see classifyDisplayQuality) Window/Level means a full
    // studies.render round trip per drag tick - too slow to be interactive. The tool stays
    // disabled until the background GPU upgrade lands and W/L becomes a local shader-uniform
    // redraw instead (see renderCurrentSeriesImage's single-frame/stack/volume tiers) -
    // _currentDisplayMode is kept in sync by updateQualityHud, which also re-syncs the toolbar
    // the moment that upgrade lands so this doesn't wait for the next full render.
    return this._currentDisplayMode !== "server";
  }

  // See vcGetWindowLevelBounds. Widened to include the current window so an image whose own
  // tags already sit outside the computed range (or has no BitsStored) never snaps on first drag.
  getWindowLevelBounds() {
    const selected = this.getSelectedImageInstance();
    const metadata = selected ? this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID) : null;
    const bounds = vcGetWindowLevelBounds(metadata);
    if (this.currentWindowCenter != null) {
      bounds.centerMin = Math.min(bounds.centerMin, this.currentWindowCenter);
      bounds.centerMax = Math.max(bounds.centerMax, this.currentWindowCenter);
    }
    if (this.currentWindowWidth != null) bounds.widthMax = Math.max(bounds.widthMax, this.currentWindowWidth);
    return bounds;
  }

  // "Turn this tool off" fallback for whenever a tool stops applying out from under the current
  // selection (MPR deactivating, a color image making Window/Level unavailable, ...) - MPR's own
  // default (Rotate) while MPR is active, since Scroll (series navigation) doesn't apply to a
  // reformatted plane. Mirrored by viewport-grid.js's own defaultToolMode for toolbar clicks.
  // The host's config may name another, or have hidden this one (src/config/apply.js defaultMode).
  getDefaultToolMode() {
    const own = this.slideViewport && this.slideViewport.active ? "pan" : this.mprController && this.mprController.active ? "mpr-rotate" : "scroll";
    if (!DV.viewerConfig) return own;
    return DV.viewerConfig.defaultMode(own, (mode) => mode === own || this._canUseMode(mode), this.measureOverlay && this.measureOverlay.lastTool);
  }

  // Whether a tool mode does something on what this pane shows.
  _canUseMode(mode) {
    const mpr = !!(this.mprController && this.mprController.active);
    const slide = this.slideViewport && this.slideViewport.active ? this.slideViewport : null;
    if (slide) return mode === "pan" || mode === "zoom" || (mode === "window" && slide.monochrome) || mode.startsWith("measure-") || (mode.startsWith("segment-") && mode !== "segment-grow" && !!this.segmentTool && this.segmentTool.isAvailable());
    if (mode === "scroll") return !mpr;
    if (mode === "mpr-rotate") return mpr;
    if (mode.startsWith("measure-")) return this.isMeasureToolAvailable();
    if (mode.startsWith("segment-")) return mode !== "segment-shape" && !!this.segmentTool && this.segmentTool.isAvailable();
    if (mode === "crosshair") return this.isCrosshairToolAvailable();
    if (this.isPdfSelected()) return mode === "zoom" || mode === "pan";
    if (!this.isImageSelectionActive() && !mpr) return false;
    if (mode !== "window") return true;
    // Not isWindowLevelToolAvailable: that is false while the first frames come, and the default is asked for then.
    const selected = this.getSelectedImageInstance();
    return !!selected && !vcIsColorImage(this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID));
  }

  // The host's config changed (viewer-main.js followConfig): the tool, the windows and the toolbar follow.
  configChanged() {
    if (this.destroyed) return;
    const config = DV.viewerConfig;
    // A text being typed is kept before its tool goes.
    if (config.toolOff("measure-text") && this.measureOverlay && this.measureOverlay.textInput) this.measureOverlay._commitText();
    if (this._fusion) this._fusion.configChanged();
    const left = config.defaultTool();
    // The left button's tool is the pane's when the host changes it; a tool that is hidden now is none.
    const lost = this.viewerToolMode === "browse" || config.modeOff(this.viewerToolMode);
    if ((lost || left !== this._configTool) && this._canUseMode("pan")) this.setViewerToolMode(this.getDefaultToolMode());
    this._configTool = left;
    this.windowLevelPresetSopInstanceUID = null;
    const selected = this.getSelectedImageInstance();
    if (selected && this.studyEntry) this._refreshWindowLevelPresets(selected);
    if (this.isActivePane) this.paintToolbar();
    this._renderMeasurements();
    if (this.time) this.time.update();
  }

  // Cross-pane linking - the Crosshair tool needs a resolvable patient-space plane
  // (see pane-link-geometry.js's plgResolvePaneBasis) to have anywhere meaningful to project a
  // click into; unavailable for PDF/SR/KOS panes or an instance missing ImageOrientationPatient/
  // ImagePositionPatient (some CR/DX/secondary-capture).
  isCrosshairToolAvailable() {
    return !!DV.plgResolvePaneBasis(this);
  }

  // Two independent reasons Crosshair might not work right now - the pane's own content (no
  // resolvable orientation - PDF/SR/KOS, or an image missing ImageOrientationPatient/
  // ImagePositionPatient) or Link being off (clicking would silently do nothing -
  // PaneLinkController.handlePaneInteraction no-ops entirely while !enabled). Same convention as
  // every other tool within an image-capable toolbar mode (see showFullImageToolbar's own doc):
  // the button stays visible and is disabled, with a tooltip naming whichever reason applies,
  // rather than disappearing outright - disappearing would bury the one thing that actually
  // explains why it doesn't work behind a button the user can no longer see at all.
  _updateCrosshairToolButton() {
    if (!this.isActivePane) return;
    const contentSupportsCrosshair = this.isCrosshairToolAvailable();
    const linkOn = !!(this.paneLink && this.paneLink.enabled);
    // A pane out of the link has no one to send a crosshair point to.
    const linked = linkOn && (typeof this.paneLink.isPaneLinked !== "function" || this.paneLink.isPaneLinked(this));
    $("#btn-tool-crosshair-group").show();
    $("#btn-tool-crosshair")
      .prop("disabled", !contentSupportsCrosshair || !linked)
      .attr("title", !contentSupportsCrosshair
        ? t("Crosshair isn't available for this content")
        : linked
          ? t("Click or drag to place the crosshair: linked panes with the same frame of reference jump to and mark the same point")
          : linkOn ? t("This pane is not linked: put it in a link group to use the crosshair tool") : t("Turn on Link to use the crosshair tool"));
  }

  // Single funnel every user- or link-driven interaction worth broadcasting to other linked
  // panes passes through - see PaneLinkController.handlePaneInteraction for what happens next.
  // No-ops while this pane is itself the TARGET of an incoming linked update (_applyingLinkedUpdate),
  // so applying one linked update never cascades into another broadcast.
  _notifyLinkInteraction(kind, detail) {
    if (this._applyingLinkedUpdate) return;
    this.onInteraction(this, kind, detail);
  }

  // ---- Cross-pane linked updates (applied TO this pane by PaneLinkController) ----

  // Linked "scroll": moves this pane to whatever slice/depth in ITS OWN series/plane corresponds
  // to `patientPoint` (already in this pane's frame of reference: PaneLinkController applied the
  // registration) - an MPR-active pane just tracks depth (setDepthFromPatientPoint keeps its
  // own in-plane framing/orientation untouched); a plain 2D series jumps to the nearest instance,
  // or frame of an enhanced multi-frame object, by anatomic position. A point outside the
  // series' range by more than one slice leaves the pane where it is and says so in the HUD
  // (`linkOutOfRange`), rather than pinning it to the end slice.
  applyLinkedScrollPosition(patientPoint) {
    if (this.mprController && this.mprController.active) {
      const moved = this.mprController.setDepthFromPatientPoint(patientPoint);
      this._setLinkOutOfRange(moved === false);
      return;
    }
    if (!this.isImageSelectionActive()) return;
    const nearest = DV.plgNearestInstanceByPosition(this, patientPoint);
    if (!nearest) return;
    this._setLinkOutOfRange(!!nearest.outside);
    if (nearest.outside) return;
    if (nearest.imageIndex === this.selectedSeriesImageIndex && (nearest.frameIndex || 0) === (this.selectedFrameIndex || 0)) return;
    // Tile mode: the grid's first tile goes to that image (or frame), clamped so the last page is full.
    if (this._applyLinkedTileFirst(nearest.imageIndex, nearest.frameIndex || 0)) return;
    // Its slice at the time point that is shown.
    const scan = this.time && this.time.steps ? this.time.scan : null;
    const at = scan && scan.at(nearest.sopInstanceUID, nearest.frameIndex || 0);
    if (at) {
      this.time.goTo(this.time.place(scan).t, at.k);
      return;
    }
    this.selectedSeriesImageIndex = nearest.imageIndex;
    this.selectedFrameIndex = nearest.frameIndex || 0;
    this.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Linked navigation failed"));
    });
  }

  // A linked scroll in tile mode: the first tile goes to (imageIndex, frameIndex) - a one-image step of the source moves
  // the grid by one image, not a row (TileMode.setFirst, clamped). -> whether tile mode took it.
  _applyLinkedTileFirst(imageIndex, frameIndex) {
    if (!this.tileMode || !this.tileMode.active) return false;
    // A grid of images finds the frame's image. An image the grid does not hold (a grid of another image's frames) is
    // not taken: the caller selects it, and the grid is built again for it.
    const target = this.tileMode.positions.indexOf(imageIndex, frameIndex);
    if (target < 0) return false;
    this.tileMode.setFirst(target);
    return true;
  }

  _setLinkOutOfRange(outside) {
    if (this._linkOutOfRange === outside) return;
    this._linkOutOfRange = outside;
    if (this.paneLink && this.paneLink.registration) this.paneLink.registration.renderHud(this);
  }

  // The pane left or entered 3D: the link and its registration take it as it is now (a pair that 3D held back is registered),
  // and its registration line is said again.
  refreshLink() {
    if (this.paneLink && typeof this.paneLink.refreshOverlays === "function") this.paneLink.refreshOverlays();
  }

  // The pane's registration line in the HUD (PaneRegistration.hudFor): `{ text, title, tone }`
  // or null to hide it. Clicking it opens the registration menu.
  setRegistrationHud(state) {
    if (!this.$root) return;
    const $el = this.$root.find(".hud-registration");
    if (!$el.length) return;
    const text = state ? state.text : "";
    if ($el.text() !== text) $el.text(text);
    $el.attr("title", state ? state.title || "" : "");
    $el.attr("data-tone", state ? state.tone || "" : "");
    $el.toggleClass("hidden", !state);
  }

  // The pane's link group chip in the HUD (PaneLinkController.hudLinkFor): `{ text, group, title }` or null to
  // hide it. Clicking it opens the pane's link menu.
  setLinkGroupHud(state) {
    if (!this.$root) return;
    // Called on every linked interaction: write only when it changed.
    const key = state ? `${state.group}|${state.text}|${state.title}` : "";
    if (key === this._linkHudKey) return;
    this._linkHudKey = key;
    const $el = this.$root.find(".hud-link");
    if (!$el.length) return;
    const text = state ? state.text : "";
    $el.find(".hud-link-text").text(text);
    $el.attr("title", state ? state.title || "" : "");
    $el.attr("aria-label", state ? (state.group ? t("Link group {group}", { group: state.group }) : t("Not linked")) : t("Link group"));
    $el.attr("data-group", state && state.group ? state.group : "none");
    $el.toggleClass("hidden", !state);
  }

  // Linked "zoom/pan": copies the raw zoom value (same numeric zoom, matching how Window/Level
  // linking copies raw center/width - see PaneLinkController's own doc), then recenters this
  // pane's pan so `patientPoint` (whatever anatomic point was centered in the SOURCE pane) ends
  // up centered here too, via plgComputeRecenterPan - computed AFTER the zoom change, so the
  // recenter math reflects this pane's own new zoom level. `patientPoint` is null whenever the
  // SOURCE pane had no resolvable patient-space geometry (plain CR/DX/secondary-capture, ...) -
  // the zoom value still syncs in that case, just without any recentering.
  // { pxPerMm }: the source's physical scale (CSS px per mm), sent when it has a group/true display rule;
  // a pane with one too takes that scale instead of the fit multiple, so linked panes stay the same size, and keeps
  // its alignment (_setPhysicalScale). Recentering never moves an aligned pane off its aligned axis.
  applyLinkedZoomPan(zoom, patientPoint, { pxPerMm = null } = {}) {
    if (pxPerMm > 0 && this.displayPhysicalScale() != null) {
      this._setPhysicalScale(pxPerMm);
    } else if (Number.isFinite(zoom)) {
      this.noteReaderView();
      this.viewerImageState.zoom = Math.max(this.zoomBounds.min, Math.min(this.zoomBounds.max, zoom));
      this.applyViewerImageState();
    }
    if (!patientPoint) return;
    const recenter = DV.plgComputeRecenterPan(this, patientPoint);
    if (!recenter) return;
    const sides = this.getDisplayAlignedSides();
    this.noteReaderView();
    if (!sides.includes("left") && !sides.includes("right")) this.viewerImageState.panX = recenter.panX;
    if (!sides.includes("top") && !sides.includes("bottom")) this.viewerImageState.panY = recenter.panY;
    this.applyViewerImageState();
  }

  // Fallback "position" for linked scroll when THIS pane has no resolvable patient-space
  // geometry to report a real anatomic point from (see PaneLinkController._broadcastPosition) -
  // null if there's nothing to scroll (no image selection, or only one image/depth position).
  // Also the position between panes without a shared frame of reference (tomo slabs of
  // different views compared side by side). A series of one multi-frame object (an enhanced
  // breast tomosynthesis) is a stack of its frames.
  getStackPositionFraction() {
    if (this.mprController && this.mprController.active) {
      const depth = this.mprController.getDepthPosition();
      return depth ? depth.percent / 100 : null;
    }
    if (!this.isImageSelectionActive()) return null;
    const at = this.time && this.time.steps ? this.time.place() : null;
    if (at) return this.time.scan.slices > 1 ? at.k / (this.time.scan.slices - 1) : null;
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    if (images.length === 1) {
      const frameCount = DV.getFrameCountForInstance(images[0]);
      return frameCount > 1 ? this.selectedFrameIndex / (frameCount - 1) : null;
    }
    if (images.length <= 1) return null;
    return this.selectedSeriesImageIndex / (images.length - 1);
  }

  // Linked "scroll" fallback counterpart to applyLinkedScrollPosition - applied when the SOURCE
  // pane had no resolvable geometry (see PaneLinkController._broadcastPosition), so there's no
  // real anatomic point to target, only a [0,1] fraction of ITS OWN stack/depth extent. Maps
  // that same fraction onto THIS pane's own stack (by image index) or MPR depth range - not
  // anatomically precise, but keeps Link doing something reasonable for series with no 3D
  // coordinate system at all (plain CR/DX/secondary-capture, ...) instead of nothing.
  applyLinkedScrollFraction(fraction) {
    if (!Number.isFinite(fraction)) return;
    if (this.mprController && this.mprController.active) {
      this.mprController.setDepthFromFraction(fraction);
      return;
    }
    if (!this.isImageSelectionActive()) return;
    const at = this.time && this.time.steps ? this.time.place() : null;
    if (at) {
      this.time.goTo(at.t, Math.round(Math.max(0, Math.min(1, fraction)) * (this.time.scan.slices - 1)));
      return;
    }
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    if (images.length === 1) {
      const frameCount = DV.getFrameCountForInstance(images[0]);
      const frameIndex = Math.round(Math.max(0, Math.min(1, fraction)) * (frameCount - 1));
      if (frameCount <= 1 || frameIndex === this.selectedFrameIndex) return;
      if (this._applyLinkedTileFirst(0, frameIndex)) return;
      this.selectedFrameIndex = frameIndex;
      this.renderCurrentSeriesImage().catch((error) => {
        console.error(error);
        this.setStatusText(error.message || t("Linked navigation failed"));
      });
      this.paintToolbar();
      return;
    }
    if (images.length <= 1) return;
    const targetIndex = Math.round(fraction * (images.length - 1));
    if (targetIndex === this.selectedSeriesImageIndex) return;
    if (this._applyLinkedTileFirst(targetIndex, 0)) return;
    this.selectedSeriesImageIndex = targetIndex;
    this.selectedFrameIndex = 0;
    this.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Linked navigation failed"));
    });
  }

  // Draws this pane's live crosshair/reference-line overlay - `items` (from
  // PaneLinkController.refreshOverlays) is a list of `{type:"line",x1,y1,x2,y2}` or
  // `{type:"point",px,py}` entries, one per OTHER comparable linked pane, plus the group's
  // `{type:"crosshair",px,py,onPlane}` point, already in THIS pane's own pixel/viewBox
  // space (see plgComputeReferenceGeometryForTarget / plgCrosshairMarkerForTarget). `basis`
  // (needed to (re)sync the overlay's viewBox to what this pane is currently showing) is
  // null/omitted only when clearing.
  setCrosshairOverlay(items, basis) {
    const svg = this.$root.find(".viewport-crosshair-overlay")[0];
    if (!svg) return;
    if (basis) DV.plgSyncOverlayViewBox(this, basis);
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    (items || []).forEach((item) => {
      const colorClass = `pane-link-color-${(item.colorIndex || 0) % 4}`;
      if (item.type === "line") {
        const line = this.doc.createElementNS(VC_SVG_NS, "line");
        line.setAttribute("x1", item.x1);
        line.setAttribute("y1", item.y1);
        line.setAttribute("x2", item.x2);
        line.setAttribute("y2", item.y2);
        line.setAttribute("class", `crosshair-line ${colorClass}`);
        svg.appendChild(line);
      } else if (item.type === "point" && basis) {
        const circle = this.doc.createElementNS(VC_SVG_NS, "circle");
        circle.setAttribute("cx", item.px);
        circle.setAttribute("cy", item.py);
        circle.setAttribute("r", Math.max(1, basis.width * 0.012));
        circle.setAttribute("class", `crosshair-marker ${colorClass}`);
        svg.appendChild(circle);
      } else if (item.type === "crosshair" && basis) {
        // Four arms around an open center, so the point itself stays visible.
        const arm = Math.max(4, basis.width * 0.035);
        const gap = Math.max(1, basis.width * 0.008);
        const group = this.doc.createElementNS(VC_SVG_NS, "g");
        group.setAttribute("class", `crosshair-point ${colorClass}${item.onPlane === false ? " off-plane" : ""}`);
        [[-1, 0], [1, 0], [0, -1], [0, 1]].forEach(([dx, dy]) => {
          const line = this.doc.createElementNS(VC_SVG_NS, "line");
          line.setAttribute("x1", item.px + dx * gap);
          line.setAttribute("y1", item.py + dy * gap);
          line.setAttribute("x2", item.px + dx * (gap + arm));
          line.setAttribute("y2", item.py + dy * (gap + arm));
          group.appendChild(line);
        });
        svg.appendChild(group);
      }
    });
  }

  // The pane's link color tag: a bar along its top edge in the color its reference
  // lines and crosshair marker take in the other panes; null while it takes part in no linking.
  setPaneLinkColor(colorIndex) {
    const tagged = Number.isInteger(colorIndex) && colorIndex >= 0;
    const next = tagged ? colorIndex % 4 : null;
    if (this._paneLinkColor === next) return;
    this._paneLinkColor = next;
    for (let i = 0; i < 4; i++) this.$root.toggleClass(`pane-link-tag-${i}`, next === i);
    this.$root.toggleClass("pane-link-tagged", tagged);
  }

  async activateMpr(view) {
    // MPR and 3D are never tiled: tile mode goes off first (MPR draws the pane itself; if it can't, the 1x1 image).
    const tiled = this._closeTileMode();
    const activated = await this.mprController.activate(view);
    if (!activated) {
      if (tiled) this._afterTileModeChange();
      return;
    }
    this.paintToolbar();
  }

  // Whether this pane shows 3D: MPR's "3d" view.
  _isVolumeRendering() {
    const mpr = this.mprController;
    return !!(mpr && typeof mpr.isVolumeRendering === "function" && mpr.isVolumeRendering());
  }

  // 3D needs an MPR-eligible series and the GPU tier.
  isVolumeRenderingAvailable() {
    return this.isMprAvailable() && typeof DV.MprController !== "undefined" && DV.MprController.isVolumeRenderingAvailable();
  }

  // The 3D toolbar button: into 3D (from 2D or an MPR plane), or out of it back to the series.
  async toggleVolumeRendering() {
    const mpr = this.mprController;
    if (mpr.isVolumeRendering()) return this.exitMpr();
    if (!this.isVolumeRenderingAvailable()) return undefined;
    if (mpr.active) {
      const entering = mpr.setView("3d");
      this.paintToolbar();
      return entering;
    }
    return this.activateMpr("3d");
  }

  exitMpr() {
    if (!this.mprController.active) return;
    this.mprController.deactivate();
    this.paintToolbar();
  }

  // ---- MPR / 3D settings ----
  // One method per setting, called alike by the toolbar's MPR / 3D panel (ViewportGrid, volume-panel.js), the pane
  // menu's MPR / 3D submenu and the image line's menu (ViewportContextMenu.perform): each changes the MprController,
  // then repaints the toolbar panel (the active pane's) and this pane's image line.

  _afterMprSetting() {
    this._updateMprToolControls();
    this._updateMprDepthHud();
  }

  // "axial" | "coronal" | "sagittal" | "3d": that view of the MPR pane, or into MPR in it from the stack.
  setMprView(view) {
    const mpr = this.mprController;
    if (view === "3d") {
      if (mpr.active) return mpr.setView("3d");
      return this.isVolumeRenderingAvailable() ? this.activateMpr("3d") : undefined;
    }
    if (!["axial", "coronal", "sagittal"].includes(view)) return undefined;
    if (mpr.active) return mpr.setView(view);
    return this.isMprAvailable() ? this.activateMpr(view) : undefined;
  }

  setMprSlabThickness(mm) {
    if (!this.mprController.active || this._isVolumeRendering()) return;
    this.mprController.setSlabThickness(mm);
    this._afterMprSetting();
  }

  setMprSlabProjection(projection) {
    if (!this.mprController.active || this._isVolumeRendering()) return;
    this.mprController.setSlabProjection(projection);
    this._afterMprSetting();
  }

  // The plane back to its standard view (rotation, Match plane and depth undone).
  resetMprPlane() {
    if (!this.mprController.active || this._isVolumeRendering()) return;
    this.mprController.resetPlane();
    this._afterMprSetting();
  }

  setVolumePreset(id) {
    if (!this._isVolumeRendering()) return;
    this.mprController.setVolumePreset(id);
    this._afterMprSetting();
  }

  setVolumeShading(enabled) {
    if (!this._isVolumeRendering()) return;
    this.mprController.setVolumeShading(enabled);
    this._afterMprSetting();
  }

  // "over" the tissue, "only", "off": the segmentations in 3D.
  setVolumeSegments(segments) {
    if (!this._isVolumeRendering()) return;
    this.mprController.setVolumeSegments(segments);
    this._afterMprSetting();
  }

  setVolumeCameraSide(side) {
    if (!this._isVolumeRendering()) return;
    this.mprController.setVolumeCameraSide(side);
    this._afterMprSetting();
  }

  // patientAxis "rl" | "ap" | "is", side "low" | "high", cut 0..1 (the crop sliders, toolbar only).
  setVolumeCrop(patientAxis, side, cut, options) {
    if (!this._isVolumeRendering()) return;
    this.mprController.setVolumeCrop(patientAxis, side, cut, options);
    this._afterMprSetting();
  }

  resetVolumeCrop() {
    if (!this._isVolumeRendering()) return;
    this.mprController.resetVolumeCrop();
    this._afterMprSetting();
  }

  // { follow, flip }: clip at the MPR plane, keep the other half.
  setVolumeClip(options) {
    if (!this._isVolumeRendering()) return;
    this.mprController.setVolumeClip(options);
    this._afterMprSetting();
  }

  // The toolbar's MPR / 3D panel, open (where the crop sliders are).
  openMprPanel() {
    if (!this.mprController.active) return;
    this.mprPanelOpen = true;
    this.updateToolSettingsVisibility();
    this._updateMprToolControls();
  }

  // Looks up the full (unfiltered) DICOM JSON for an instance by SOP, optionally scoped to a
  // series. Series-scoped by default, but callers that only know the SOPInstanceUID (e.g. a Key
  // Object Selection reference into another series) can omit seriesInstanceUID.
  findInstanceMetadataBySop(seriesInstanceUID, sopInstanceUID) {
    if (!this.studyEntry) return null;
    return DV.findInstanceMetadataInStudy(this.studyEntry.metadata, seriesInstanceUID, sopInstanceUID);
  }

  // The DICOM JSON of what the pane shows: for an image series the selected IMAGE (selectedSeriesImageIndex indexes
  // the image-only list, getSelectedImageInstance, also for a KOS/PR reference series), else the series' instance at
  // that index (an SR/PDF/... document). Indexing selectedSeries.instances for an image series gave another
  // instance's attributes (zoom readout, orientation markers, display rules) whenever non-image instances sat among
  // its images. Of a series of documents it is the one that was stepped to (shownDocument); of a slide the instance of the
  // level that is drawn.
  getSelectedInstanceMetadata() {
    if (!this.selectedSeries) return null;
    if (this.isImageSelectionActive()) {
      const image = this.getSelectedImageInstance();
      const slide = this._openSlideViewport();
      const level = slide && slide.shownLevel;
      const drawn = image && level && this.findInstanceMetadataBySop(image.seriesInstanceUID, level.sop);
      return drawn || (image ? this.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID) : null);
    }
    if (this._document && this._document.removed) return null;
    const instances = this.selectedSeries.instances || [];
    const document = this.shownDocument() || instances[this.selectedSeriesImageIndex];
    return document ? this.findInstanceMetadataBySop(null, document.sopInstanceUID) : null;
  }

  resetViewerImageState() {
    this.viewerImageState = {
      zoom: 1, panX: 0, panY: 0, window: 1, level: 0.5,
      rotation: 0, flipH: false, flipV: false, invert: false,
    };
    this.updateViewerToolControls();
    this.applyViewerImageState();
  }

  // The whole slide viewport, when this pane shows a slide and it is open: every view action (transform, reset, W/L,
  // invert) goes to it, never to viewerImageState and the CSS transforms of the 1x1 view.
  _openSlideViewport() {
    return this.slideViewport && this.slideViewport.active ? this.slideViewport : null;
  }

  // This pane's series is a slide (open, still loading, failed, or on a source that can't show it): the 1x1 image
  // path never draws it, and frame / instance navigation has nothing to move through.
  _slideOwnsPane() {
    return !!(this.selectedSeries && this.selectedSeries.slide);
  }

  rotateViewerImage(degrees) {
    if (this._isPdfShown()) return void this._pdfView.setRotation(this._pdfView.rotation + degrees);
    const slide = this._openSlideViewport();
    if (slide) return void slide.rotate(degrees);
    if (this._slideOwnsPane()) return;
    this.noteReaderView();
    this.viewerImageState.rotation = ((this.viewerImageState.rotation + degrees) % 360 + 360) % 360;
    this.applyViewerImageState();
  }

  flipViewerImageHorizontal() {
    const slide = this._openSlideViewport();
    if (slide) return void slide.flip("h");
    if (this._slideOwnsPane()) return;
    this.noteReaderView();
    this.viewerImageState.flipH = !this.viewerImageState.flipH;
    this.applyViewerImageState();
  }

  flipViewerImageVertical() {
    const slide = this._openSlideViewport();
    if (slide) return void slide.flip("v");
    if (this._slideOwnsPane()) return;
    this.noteReaderView();
    this.viewerImageState.flipV = !this.viewerImageState.flipV;
    this.applyViewerImageState();
  }

  // With a display rule "reset" means back to the hanging: the rule's orientation, and with it its alignment
  // and size (they depend on the orientation), not an unflipped image.
  resetViewerTransform() {
    if (this._isPdfShown()) return void this._pdfView.setRotation(0);
    const slide = this._openSlideViewport();
    if (slide) return void slide.applySlideView({ ...slide.getSlideView(), rotation: 0, flipH: false, flipV: false });
    if (this._slideOwnsPane()) return;
    this.displayOverridden = false;
    if (this.displayRule && this._applyDisplayRule({ force: true })) return;
    this.viewerImageState.rotation = 0;
    this.viewerImageState.flipH = false;
    this.viewerImageState.flipV = false;
    this.applyViewerImageState();
  }

  toggleViewerImageInvert() {
    const slide = this._openSlideViewport();
    if (slide) {
      slide.setInvert(!slide.invert);
      if (this.isActivePane) $("#viewer-invert-toggle").prop("checked", slide.invert);
      return;
    }
    if (this._slideOwnsPane()) return;
    this.viewerImageState.invert = !this.viewerImageState.invert;
    this.applyViewerImageState();
  }

  // Whether the pane's image is drawn inverted: the slide's own state on a slide, else viewerImageState's.
  isViewInverted() {
    const slide = this._openSlideViewport();
    return slide ? slide.invert : !!(this.viewerImageState && this.viewerImageState.invert);
  }

  // The CSS scale factor at which the current image already fills the viewport (object-fit:
  // contain's own scale-to-fit, before viewerImageState.zoom is applied on top) plus its native
  // pixel dimensions. Returns null when there's no selected image or its Rows/Columns aren't
  // available yet.
  getNativeZoomInfo() {
    // MPR's reformatted plane is always requested at exactly the viewport's own pixel size (see
    // MprController._requestReformat), which is NOT what "native resolution" should mean for the
    // zoom% readout - that needs to match 2D's own meaning (the ORIGINAL acquisition's pixel
    // resolution) so the same percentage means the same thing, and so filling the viewport reads
    // as a comparable-in-spirit percentage in both modes rather than a constant "100%" that
    // conveys nothing once the reformat itself already fits the viewport by default. See
    // MprController.getNativeResolutionEquivalent, which derives the equivalent pixel count for
    // the CURRENT view's own physical extent (exactly the acquisition's Rows/Columns for axial;
    // the analogous figure for coronal/sagittal/oblique). The scale is the draw's own: spacingMm per px of the
    // view, and the view fitted into the pane.
    if (this.mprController && this.mprController.active) {
      const nativeInfo = this.mprController.getNativeResolutionEquivalent();
      const fitScale = (this.getViewScale() * this.mprController.nativeSpacingMm) / this.mprController.spacingMm;
      return nativeInfo && fitScale > 0 ? { ...nativeInfo, fitScale } : null;
    }

    const instanceMetadata = this.getSelectedInstanceMetadata();
    const nativeColumns = instanceMetadata ? Number(instanceMetadata.Columns) : NaN;
    const nativeRows = instanceMetadata ? Number(instanceMetadata.Rows) : NaN;
    if (!(nativeColumns > 0) || !(nativeRows > 0)) return null;
    const box = this._paneCssSize() || this.getViewportSize();
    if (!(box.width > 0) || !(box.height > 0)) return null;
    const fitScale = Math.min(box.width / nativeColumns, box.height / nativeRows);
    if (!(fitScale > 0)) return null;
    return { nativeColumns, nativeRows, fitScale };
  }

  zoomForNativeMultiple(multiple, nativeInfo) {
    const info = nativeInfo || this.getNativeZoomInfo();
    if (!info) return null;
    return multiple / info.fitScale;
  }

  zoomToNativePercent(zoom, nativeInfo) {
    const fitScale = nativeInfo ? nativeInfo.fitScale : 1;
    return zoom * fitScale * 100;
  }

  nativePercentToZoom(percent, nativeInfo) {
    const fitScale = nativeInfo ? nativeInfo.fitScale : 1;
    return (percent / 100) / fitScale;
  }

  // Fit the image to the pane (zoom 1, centred), from the HUD zoom menu; a display rule's size is
  // the hanging's fit, so it is re-applied instead. Links like any other zoom change.
  fitToPane() {
    if (this.slideViewport && this.slideViewport.active) return void this.slideViewport.zoomTo("fit");
    if (!this.isImageSelectionActive() || this._isVolumeRendering()) return;
    this.noteReaderView();
    this.viewerImageState.zoom = 1;
    this.viewerImageState.panX = 0;
    this.viewerImageState.panY = 0;
    this.displayOverridden = false;
    if (!this._applyDisplayRule({ force: true })) this.applyViewerImageState();
    this._notifyLinkInteraction("zoompan");
  }

  // A PDF's zoom: "auto" (as it opened), "page", "width", or a multiple of its real size.
  setPdfZoom(how) {
    if (this._isPdfShown()) this._pdfView.setZoom(how);
  }

  // The arrow keys on a PDF: a few lines down (1) or up (-1).
  scrollPdf(direction) {
    if (this._isPdfShown()) this._pdfView.panBy(0, -direction * PDF_SCROLL_PX);
  }

  // Another page of the PDF. -> whether there is one.
  navigatePdfPages(delta) {
    return this._isPdfShown() && this._pdfView.goToPage(this._pdfView.pageIndex + delta);
  }

  // The pane's corner and the page buttons say which page is read.
  _pdfPageChanged() {
    const pages = this._pdfView.pageCount();
    const info = this._containerInstanceKindAndList();
    const count = info ? info.instances.length : 1;
    this.$root.find(".hud-subtitle").text([
      count > 1 ? `PDF ${this.activeContainerInstanceIndex + 1}/${count}` : "PDF",
      ...(pages > 1 ? [t("Page {page} of {count}", { page: this._pdfView.pageIndex + 1, count: pages })] : []),
    ].join(" · "));
    this.updateNavToolbar();
  }

  setZoomToNativeMultiple(multiple) {
    // A slide: 1:1 is one base pixel per device pixel (SlideViewport.zoomTo), the other multiples scale from it.
    if (this.slideViewport && this.slideViewport.active) {
      if (multiple > 0) this.slideViewport.zoomTo(multiple === 1 ? "1:1" : this.slideViewport.nativeScale * multiple);
      return;
    }
    const zoom = this.zoomForNativeMultiple(multiple);
    if (zoom == null) return;
    this.noteReaderView();
    this.viewerImageState.zoom = zoom;
    if (multiple <= 1) {
      this.viewerImageState.panX = 0;
      this.viewerImageState.panY = 0;
    }
    this.applyViewerImageState();
    // Links like any other zoom change (the HUD zoom menu's presets; true size already did).
    this._notifyLinkInteraction("zoompan");
  }

  updateZoomBoundsForCurrentImage(nativeInfo) {
    if (nativeInfo) {
      const native1x = 1 / nativeInfo.fitScale;
      this.zoomBounds.min = Math.min(0.25, native1x * 0.5 * 0.95);
      this.zoomBounds.max = Math.max(3, native1x * 2 * 1.05);
    } else {
      this.zoomBounds.min = 0.25;
      this.zoomBounds.max = 3;
    }
    if (!this.isActivePane) return;
    $("#viewer-zoom-range").attr("min", Math.round(this.zoomToNativePercent(this.zoomBounds.min, nativeInfo)));
    $("#viewer-zoom-range").attr("max", Math.round(this.zoomToNativePercent(this.zoomBounds.max, nativeInfo)));
  }

  updateViewerToolControls() {
    const nativeInfo = this.getNativeZoomInfo();
    this.updateZoomBoundsForCurrentImage(nativeInfo);
    this.updateResetViewButton();
    this._updateHudReadouts(nativeInfo);
    this._updateOrientationHud();
    if (!this.isActivePane) return;

    // A slide's camera is not the 2D zoom: no slider or displayed size for it (Fit and 1x act on the slide).
    const slide = !!(this.slideViewport && this.slideViewport.active);
    const pdf = this.isPdfSelected();
    $("#viewer-zoom-range-row").css("display", slide ? "none" : "flex");
    $("#viewer-zoom-image-row").css("display", pdf ? "none" : "flex");
    $("#viewer-zoom-pdf-row").css("display", pdf ? "flex" : "none");
    if (pdf) return void this._updatePdfZoomControls();
    $("#viewer-zoom-displayed-size").toggle(!slide);
    const zoomPercent = Math.round(this.zoomToNativePercent(this.viewerImageState.zoom, nativeInfo));
    $("#viewer-zoom-range").val(zoomPercent);
    $("#viewer-zoom-value").text(`${zoomPercent}%`);

    if (slide) {
      const isNearMultiple = (multiple) => Math.abs(this.slideViewport.nativeMultiple - multiple) < 0.005 * multiple;
      $("#btn-zoom-native-050").toggleClass("active", isNearMultiple(0.5));
      $("#btn-zoom-native-100").toggleClass("active", isNearMultiple(1));
      $("#btn-zoom-native-200").toggleClass("active", isNearMultiple(2));
    } else if (nativeInfo) {
      const displayedWidth = Math.round(nativeInfo.nativeColumns * nativeInfo.fitScale * this.viewerImageState.zoom);
      const displayedHeight = Math.round(nativeInfo.nativeRows * nativeInfo.fitScale * this.viewerImageState.zoom);
      $("#viewer-zoom-displayed-size").text(`${displayedWidth} × ${displayedHeight} px`);
      const isNearMultiple = (multiple) => Math.abs(this.viewerImageState.zoom - this.zoomForNativeMultiple(multiple, nativeInfo)) < 0.005;
      $("#btn-zoom-native-050").toggleClass("active", isNearMultiple(0.5));
      $("#btn-zoom-native-100").toggleClass("active", isNearMultiple(1));
      $("#btn-zoom-native-200").toggleClass("active", isNearMultiple(2));
    } else {
      $("#viewer-zoom-displayed-size").text(t("N/A"));
      $("#btn-zoom-native-050, #btn-zoom-native-100, #btn-zoom-native-200").removeClass("active");
    }
    // True size: only for an image with a physical size; says when the screen is not calibrated.
    const trueSizeAvailable = this.canShowTrueSize();
    const pxPerMm = trueSizeAvailable ? this.cssPxPerMm() : null;
    const truePxPerMm = this._trueSizePxPerMm();
    $("#btn-zoom-true-size")
      .prop("disabled", !trueSizeAvailable)
      .toggleClass("active", pxPerMm != null && Math.abs(pxPerMm - truePxPerMm) < truePxPerMm * 0.005)
      .attr("title", !trueSizeAvailable
        ? t("True size needs an image with a pixel spacing")
        : this._screenMmPerCssPx()
          ? t("Display at true size (1 mm of the image = 1 mm on this screen)")
          : t("Display at true size - this screen is not calibrated (96 dpi assumed)"));

    if (this.currentWindowCenter != null && this.currentWindowWidth != null) {
      const bounds = this.getWindowLevelBounds();
      $("#viewer-window-range").attr("max", Math.ceil(bounds.widthMax)).val(this.currentWindowWidth);
      $("#viewer-level-range").attr({ min: Math.floor(bounds.centerMin), max: Math.ceil(bounds.centerMax) });
      $("#viewer-window-value").text(vcWindowNumber(this.currentWindowWidth, this.currentWindowWidth));
      $("#viewer-level-range").val(this.currentWindowCenter);
      $("#viewer-level-value").text(vcWindowNumber(this.currentWindowCenter, this.currentWindowWidth));
    } else {
      $("#viewer-window-range").val(100);
      $("#viewer-window-value").text(t("N/A"));
      $("#viewer-level-range").val(50);
      $("#viewer-level-value").text(t("N/A"));
    }

    $("#viewer-invert-toggle").prop("checked", this.isViewInverted());
  }

  _updatePdfZoomControls() {
    if (!this._isPdfShown()) return;
    const { zoom, bounds, how } = this._pdfView;
    const percent = Math.round(zoom * 100);
    $("#viewer-zoom-range").attr({ min: Math.floor(bounds.min * 100), max: Math.round(bounds.max * 100) }).val(percent);
    $("#viewer-zoom-value").text(`${percent}%`);
    $("#viewer-zoom-pdf-row [data-pdf-zoom]").each((_, button) => {
      const wanted = button.getAttribute("data-pdf-zoom");
      button.classList.toggle("active", wanted !== "auto" && wanted === String(how));
    });
  }

  // True once zoom, pan, or window/level has drifted from the plain default view - with a display rule, from
  // the view the rule gave (what Reset goes back to).
  isViewNonDefault() {
    // A slide: its own camera, level pin, window and invert (SlideViewport.resetView's defaults).
    const slide = this._openSlideViewport();
    if (slide) return !slide.isDefaultView;
    if (this._isPdfShown()) return this._pdfView.how !== "auto" || this._pdfView.rotation !== 0;
    const base = (this.displayRule && this._displayView) || { zoom: 1, panX: 0, panY: 0, rotation: 0, flipH: false, flipV: false };
    const state = this.viewerImageState;
    const zoomIsDefault = Math.abs(state.zoom - base.zoom) < 0.005;
    const panIsDefault = Math.abs(state.panX - base.panX) < 0.5 && Math.abs(state.panY - base.panY) < 0.5;
    const windowLevelIsDefault = !this.seriesWindowLevelOverride;
    const transformIsDefault = state.rotation === base.rotation && !!state.flipH === !!base.flipH && !!state.flipV === !!base.flipV
      && !state.invert;
    return !(zoomIsDefault && panIsDefault && windowLevelIsDefault && transformIsDefault);
  }

  // Unlike the rest of the shared toolbar, the Reset View affordance lives per-pane (a small
  // icon in the HUD's top-right corner - see src/shell/markup.js) rather than in the single toolbar row,
  // since it's cheap to show/hide correctly per pane and doesn't need "which pane is active" to
  // make sense - so this always updates, not gated on isActivePane.
  updateResetViewButton() {
    if (this._paneWindowGone()) return;
    this.$root.find(".btn-reset-view").toggle((this.isImageSelectionActive() || this._isPdfShown()) && this.isViewNonDefault());
  }

  // Resets this pane's zoom/pan/rotation/flip/invert and any manual Window/Level override back
  // to defaults - the HUD's per-pane Reset icon calls this directly (not routed through the
  // active-pane toolbar dispatch, since it's a control on a specific viewport, not shared chrome).
  // A pane with a display rule resets to the hanging (the rule's orientation, alignment and size), which is
  // what a reader expects of Reset in a hung mammogram, not to an unflipped, centred image.
  resetView() {
    if (this._isVolumeRendering()) {
      this.mprController.resetVolumeView();
      return;
    }
    if (this._isPdfShown()) {
      this._pdfView.setRotation(0);
      return void this.setPdfZoom("auto");
    }
    // A slide: fitted, auto level, no rotation, flips or invert, and its first tile's window again.
    const slide = this._openSlideViewport();
    if (slide) {
      slide.resetView();
      if (this.seriesWindowLevelOverride || this.autoWindowLevelActive || this.windowLevelPresetActiveIndex !== VC_WINDOW_LEVEL_DEFAULT_INDEX) {
        this.selectWindowLevelPreset(VC_WINDOW_LEVEL_DEFAULT_INDEX);
      }
      if (this.isActivePane) $("#viewer-invert-toggle").prop("checked", false);
      return;
    }
    if (this._slideOwnsPane()) return;
    this.viewerImageState.zoom = 1;
    this.viewerImageState.panX = 0;
    this.viewerImageState.panY = 0;
    this.viewerImageState.rotation = 0;
    this.viewerImageState.flipH = false;
    this.viewerImageState.flipV = false;
    this.viewerImageState.invert = false;
    this.displayOverridden = false;
    if (!this._applyDisplayRule({ force: true })) this.applyViewerImageState();
    if (this.seriesWindowLevelOverride || this.autoWindowLevelActive) this.selectWindowLevelPreset(VC_WINDOW_LEVEL_DEFAULT_INDEX);
  }

  applyViewerImageState() {
    if (DV.viewerExtensions) DV.viewerExtensions.viewMayHaveChanged(this);
    const flipXScale = this.viewerImageState.flipH ? -1 : 1;
    const flipYScale = this.viewerImageState.flipV ? -1 : 1;
    const transform = `translate(${this.viewerImageState.panX}px, ${this.viewerImageState.panY}px) `
      + `scale(${this.viewerImageState.zoom}) rotate(${this.viewerImageState.rotation}deg) scale(${flipXScale}, ${flipYScale})`;
    const filter = this.viewerImageState.invert ? "invert(1)" : "none";
    this.$root.find(".viewer-image").css({ transform, filter });
    // The GPU canvas (src/viewer/gpu-volume-renderer.js's 2D frame path) is drawn once at a fixed
    // fit-to-viewport scale (see _gpuFrameFitZoom) with no zoom/pan/rotation baked into the
    // shader itself - pan/zoom/rotate/flip/invert are plain CSS on the canvas element, exactly
    // like .viewer-image, rather than a second interactive shader-uniform-driven implementation.
    // Window/level is the one thing that stays shader-side (see
    // ViewportController._renderCurrentSeriesImageViaGpu) since CSS has no equivalent.
    this.$root.find(".viewer-gpu-canvas").css({ transform, filter });
    this.$root.find(".viewer-pr-annotations").css({ transform });
    // Cross-pane crosshair/reference-line overlay - carries the SAME transform so
    // pane-link-geometry.js's getScreenCTM-based coordinate conversions correctly account for
    // this pane's own pan/zoom/rotate/flip, exactly like .viewer-pr-annotations already does.
    this.$root.find(".viewport-crosshair-overlay").css({ transform });
    // Tile mode: the same view (zoom, pan, rotation, flips, invert) for every cell, drawn by its layer.
    if (this.tileMode && this.tileMode.active) this.tileMode.render();
    this.updateViewerToolControls();
    // Measurements are drawn in pane pixels (upright text), so they are re-projected rather than CSS-transformed.
    this._renderMeasurements();
  }

  // ---- Display rules ----
  // A hanging protocol pane's `display` ({orient, align, size}) becomes this pane's flip/rotation/zoom/pan through
  // DVDisplayGeometry.computeView over the shown image's DICOM attributes, written into viewerImageState, so both
  // render tiers (the <img> and the GPU canvas share applyViewerImageState's transform; a GPU upgrade landing only
  // re-applies it), the PR overlay and the measurement projection follow. Applied when the series' first image
  // shows, again when the instance/frame or the pane size changes (each image may need its own orientation; the group
  // scale stays the grid's), and when the grid's group scale or the screen calibration changes; never once the reader
  // has zoomed, panned, rotated or flipped this pane (displayOverridden) until the next series. Reset re-applies it.
  // A PR's displayed area (crop) wins over align/size; orient still applies.

  // The rule for the NEXT series this pane loads: ViewportGrid.activateSeriesInPane calls it just before
  // loadStudySeries ({display} of its options; null clears). Any other series change (thumbnail, drop, Shift+arrow,
  // a layout's auto-fill) shows the series without a rule.
  setDisplayRule(rule) {
    this._pendingDisplayRule = vcNormalizeDisplayRule(rule);
  }

  // The same, for the series already shown (e.g. a protocol re-hung over the same series): applied at once.
  applyDisplayRule(rule) {
    this._pendingDisplayRule = undefined;
    this._setDisplayRuleNow(vcNormalizeDisplayRule(rule));
    if (!this._applyDisplayRule({ force: true })) this.applyViewerImageState();
  }

  _setDisplayRuleNow(rule) {
    const had = !!this.displayRule;
    this.displayRule = rule || null;
    this.displayOverridden = false;
    this._displayView = null;
    this._displayImageKey = null;
    this._displaySizeKey = null;
    this._cropJustApplied = false;
    this._setDisplayNotes([]);
    if (had || this.displayRule) this._notifyDisplayChanged();
  }

  // Every reader zoom/pan/rotate/flip (and a linked one from another pane) calls this: the rule's view is theirs now.
  noteReaderView() {
    if (this.displayRule) this.displayOverridden = true;
  }

  _notifyDisplayChanged() {
    if (typeof this.onDisplayChanged === "function") this.onDisplayChanged(this);
  }

  // The pane's real CSS size (getViewportSize clamps to 256 for render requests; the CSS transform works on this).
  _paneCssSize() {
    const node = this.$root && this.$root.find(".viewport-area")[0];
    const rect = node && node.getBoundingClientRect ? DV.ownRect(node) : null;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
    return { width: rect.width, height: rect.height };
  }

  // The station's calibration, of one of the viewer's own px: where the page scales the viewer, it is another length.
  _screenMmPerCssPx() {
    const value = typeof this.getScreenCalibration === "function" ? Number(this.getScreenCalibration()) : NaN;
    return value > 0 ? value * DV.ownSpace(this.doc).x : null;
  }

  // The shown image: {selected, metadata, frameIndex, imageKey}, or null (no image, MPR, metadata not loaded).
  _displayImage() {
    if (this.mprController && this.mprController.active) return null;
    if (!this.isImageSelectionActive()) return null;
    const selected = this.getSelectedImageInstance();
    const metadata = selected && this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    if (!metadata) return null;
    const frameIndex = this.selectedFrameIndex || 0;
    return { selected, metadata, frameIndex, imageKey: `${selected.sopInstanceUID}:${frameIndex}${this._contentMark(selected)}` };
  }

  _tissueBoxFor(imageKey) {
    return (this.displayTissueBoxes && this.displayTissueBoxes.get(imageKey)) || null;
  }

  // What the grid's group coordinator reads (ViewportGrid._refreshDisplay): this pane's
  // {metadata, frameIndex, pane, rule, tissueBox} for DVDisplayGeometry.groupScale, or null unless it has a
  // `size: "group"` rule and shows an image.
  getDisplayGroupInput() {
    if (!this.displayRule || this.displayRule.size !== "group" || typeof DVDisplayGeometry === "undefined") return null;
    const shown = this._displayImage();
    const pane = shown && this._paneCssSize();
    if (!pane) return null;
    return { metadata: shown.metadata, frameIndex: shown.frameIndex, pane, rule: this.displayRule, tissueBox: this._tissueBoxFor(shown.imageKey) };
  }

  // The grid's group scale (CSS px per mm, or null): re-applies a `size: "group"` rule when it changed.
  setDisplayGroupScale(scale) {
    const next = scale > 0 ? scale : null;
    const same = next === this.displayGroupScale || (next && this.displayGroupScale && Math.abs(next - this.displayGroupScale) < next * 1e-6);
    this.displayGroupScale = next;
    if (same || !this.displayRule || this.displayRule.size !== "group") return;
    this._applyDisplayRule({ force: true });
  }

  // The surface's screen calibration changed (ViewportGrid.setSurfaceCalibration).
  onScreenCalibrationChanged() {
    if (this.displayRule && this.displayRule.size === "true") this._applyDisplayRule({ force: true });
    else this.updateViewerToolControls();
  }

  // The view the rule gives for the shown image in this pane, or null.
  _computeDisplayView(shown, pane) {
    const rule = this.displayRule;
    if (!rule || !shown || !pane || typeof DVDisplayGeometry === "undefined") return null;
    const tissueBox = this._tissueBoxFor(shown.imageKey);
    let groupScale = null;
    if (rule.size === "group") {
      // Until the grid has a scale (it recomputes on the next frame), the pane's own: no "fit, then resize" jump
      // for a pane that turns out to be the group's limiting one.
      groupScale = this.displayGroupScale
        || DVDisplayGeometry.groupScale([{ metadata: shown.metadata, frameIndex: shown.frameIndex, pane, rule, tissueBox }]);
    }
    return DVDisplayGeometry.computeView({
      metadata: shown.metadata,
      frameIndex: shown.frameIndex,
      pane,
      rule,
      groupScale,
      mmPerCssPx: this._screenMmPerCssPx(),
      tissueBox,
    });
  }

  // Applies the rule to the image now shown, when it has something new to say (another image, another pane size,
  // force) and the reader has not taken the view over. Returns whether it wrote the view.
  _applyDisplayRule({ force = false } = {}) {
    const cropJustApplied = this._cropJustApplied;
    this._cropJustApplied = false;
    if (!this.displayRule) return false;
    const shown = this._displayImage();
    const pane = shown && this._paneCssSize();
    if (!pane) return false;
    const sizeKey = `${Math.round(pane.width)}x${Math.round(pane.height)}`;
    const inputChanged = shown.imageKey !== this._displayImageKey || sizeKey !== this._displaySizeKey;
    this._displayImageKey = shown.imageKey;
    this._displaySizeKey = sizeKey;
    if (inputChanged) {
      this._maybeComputeTissueBox(shown);
      this._notifyDisplayChanged();
    }
    if (this.displayOverridden || !(force || inputChanged || cropJustApplied)) return false;
    const view = this._computeDisplayView(shown, pane);
    if (!view) return false;
    const state = this.viewerImageState;
    state.rotation = view.rotation;
    state.flipH = view.flipH;
    state.flipV = view.flipV;
    if (this.appliedPresentationStateCropKey) {
      // The crop's zoom/pan stand; its pan was written for the unoriented image, so it turns with the image once.
      if (cropJustApplied) [state.panX, state.panY] = vcOrientVector([state.panX, state.panY], view);
    } else {
      state.zoom = view.zoom;
      state.panX = view.panX;
      state.panY = view.panY;
    }
    this._displayView = { zoom: state.zoom, panX: state.panX, panY: state.panY, rotation: state.rotation, flipH: state.flipH, flipV: state.flipV };
    this._setDisplayNotes(view.notes);
    this.applyViewerImageState();
    return true;
  }

  // Short notes from computeView ("orientation unknown", "uncalibrated", "no physical size", ...) under the HUD's
  // series lines - only while a rule is in force.
  _setDisplayNotes(notes) {
    this._displayNotes = Array.isArray(notes) ? notes.filter((n) => n && n !== "no group scale") : [];
    if (!this.$root) return;
    const geometry = typeof DVDisplayGeometry !== "undefined" ? DVDisplayGeometry : null;
    const shown = (note) => (geometry && typeof geometry.noteText === "function" ? geometry.noteText(note) : note);
    const text = this.displayRule ? this._displayNotes.map(shown).join(" · ") : "";
    const $note = this.$root.find(".hud-display-note");
    if ($note.text() !== text) $note.text(text);
    $note.toggleClass("hidden", !text);
  }

  // The screen sides this pane's image is aligned to (back-to-back joins, linked pan): from the rule alone, so the
  // grid can join panes before their first image lands, unless the shown image's orientation turned out unknown
  // (then it was not reoriented, so nothing is aligned).
  getDisplayAlignedSides() {
    if (!this.displayRule || this._displayNotes.includes("orientation unknown")) return [];
    return vcDisplayAlignedSides(this.displayRule);
  }

  // A server render of the shown image for the tissue box: the memory cache (any window: the box is a threshold
  // above the background), else this render's OPFS copy. Null when there is none yet (a GPU-only paint): the next
  // server paint of the image tries again.
  async _serverRenderForTissueBox(selected, frameIndex) {
    const prefix = DV.getFrameCacheKey(selected.sopInstanceUID, frameIndex, null, null);
    const cache = (this.studyStore && this.studyStore.seriesImageCache) || {};
    const key = cache[prefix] ? prefix : Object.keys(cache).find((k) => k === prefix || k.startsWith(`${prefix}:`));
    if (key && cache[key] && cache[key].imageSrc) return { url: cache[key].imageSrc };
    if (typeof DV.opfsCache === "undefined" || !DV.opfsCache || typeof DV.opfsCache.get !== "function") return null;
    const cached = await DV.opfsCache.get(selected.studyInstanceUID, selected.seriesInstanceUID, selected.sopInstanceUID, frameIndex);
    if (!cached || !(cached.dataBytes instanceof Uint8Array) || !cached.dataBytes.length) return null;
    return { blob: new Blob([cached.dataBytes], { type: cached.mimeType || "image/jpeg" }) };
  }

  // Once per image (`sop:frame`, the grid's shared cache) for a `size: "group"` member: async, never blocks the
  // paint, never throws; a failure caches null (the whole image). Re-applies and tells the grid when it lands.
  _maybeComputeTissueBox(shown) {
    const rule = this.displayRule;
    const boxes = this.displayTissueBoxes;
    // Not per cine frame: the next paint after playback stops measures the frame it stopped on.
    if (!rule || rule.size !== "group" || !boxes || boxes.has(shown.imageKey) || this.playbackTimer) return;
    const columns = Number(shown.metadata.Columns);
    const rows = Number(shown.metadata.Rows);
    if (!(columns > 0) || !(rows > 0)) return;
    boxes.set(shown.imageKey, undefined); // computing
    const alignEdge = vcRasterAlignEdge(shown.metadata, shown.frameIndex, rule);
    Promise.resolve()
      .then(() => this._serverRenderForTissueBox(shown.selected, shown.frameIndex))
      .then((source) => {
        if (!source) {
          boxes.delete(shown.imageKey); // no server render yet: retried at the next paint of this image
          return undefined;
        }
        return vcComputeTissueBox(source, columns, rows, alignEdge).then((box) => {
          boxes.set(shown.imageKey, box || null);
          return box;
        });
      })
      .catch(() => {
        boxes.set(shown.imageKey, null);
        return null;
      })
      .then((box) => {
        if (!box || this.destroyed || this._displayImageKey !== shown.imageKey) return;
        this._applyDisplayRule({ force: true });
        this._notifyDisplayChanged();
      });
  }

  // ---- Physical scale: True size (Zoom panel) and linked zoom between physically sized panes ----

  // mm per image pixel of the shown image (geometric mean, DVDisplayGeometry.physicalSize), or null.
  _shownMmPerImagePx() {
    if (typeof DVDisplayGeometry === "undefined") return null;
    const shown = this._displayImage();
    const phys = shown && DVDisplayGeometry.physicalSize(shown.metadata, shown.frameIndex);
    return phys ? Math.sqrt(phys.mmPerPxRow * phys.mmPerPxCol) : null;
  }

  // The CSS fit scale of the shown image in this pane (object-fit: contain), or null.
  _shownFitScale() {
    const shown = this._displayImage();
    const pane = shown && this._paneCssSize();
    const columns = shown ? Number(shown.metadata.Columns) : NaN;
    const rows = shown ? Number(shown.metadata.Rows) : NaN;
    if (!pane || !(columns > 0) || !(rows > 0)) return null;
    return Math.min(pane.width / columns, pane.height / rows);
  }

  // CSS px per mm the pane shows the image at now, or null without a physical size.
  cssPxPerMm() {
    const mm = this._shownMmPerImagePx();
    const fit = mm && this._shownFitScale();
    return fit ? (this.viewerImageState.zoom * fit) / mm : null;
  }

  // The physical scale linked zoom carries: only for a pane whose rule sizes physically (group / true).
  displayPhysicalScale() {
    const rule = this.displayRule;
    if (!rule || (rule.size !== "group" && rule.size !== "true")) return null;
    return this.cssPxPerMm();
  }

  // True size needs a physical size; the screen's calibration is optional (96 dpi and an "uncalibrated" note).
  canShowTrueSize() {
    return this._shownMmPerImagePx() != null;
  }

  _trueSizePxPerMm() {
    const nominal = typeof DVDisplayGeometry !== "undefined" ? DVDisplayGeometry.NOMINAL_MM_PER_CSS_PX : 25.4 / 96;
    return 1 / (this._screenMmPerCssPx() || nominal * DV.ownSpace(this.doc).x);
  }

  // Zoom panel "True size": the reader's zoom (the rule's view is theirs from here), keeping orientation and alignment.
  setTrueSize() {
    if (!this.canShowTrueSize()) return;
    this._setPhysicalScale(this._trueSizePxPerMm());
    this._notifyLinkInteraction("zoompan");
  }

  // Zooms to `pxPerMm` CSS px per mm. When the pane still shows the rule's orientation, computeView places it (the
  // aligned edge stays on its pane edge, the fit box centred on the other axis); otherwise only the zoom changes,
  // about the pane centre.
  _setPhysicalScale(pxPerMm) {
    const mm = this._shownMmPerImagePx();
    const fit = mm && this._shownFitScale();
    if (!fit || !(pxPerMm > 0)) return;
    const state = this.viewerImageState;
    this.noteReaderView();
    const shown = this._displayImage();
    const pane = this._paneCssSize();
    const ruleView = this._displayView;
    const sameOrientation = ruleView && state.rotation === ruleView.rotation && !!state.flipH === !!ruleView.flipH && !!state.flipV === !!ruleView.flipV;
    if (this.displayRule && sameOrientation && typeof DVDisplayGeometry !== "undefined") {
      const view = DVDisplayGeometry.computeView({
        metadata: shown.metadata,
        frameIndex: shown.frameIndex,
        pane,
        rule: { ...this.displayRule, size: "true" },
        mmPerCssPx: 1 / pxPerMm,
        tissueBox: this._tissueBoxFor(shown.imageKey),
      });
      state.zoom = view.zoom;
      state.panX = view.panX;
      state.panY = view.panY;
    } else {
      const zoom = (pxPerMm * mm) / fit;
      const ratio = state.zoom > 0 ? zoom / state.zoom : 1;
      state.zoom = zoom;
      state.panX *= ratio;
      state.panY *= ratio;
    }
    this.applyViewerImageState();
  }

  // Shows/hides the settings row and its two independent child panels. Each panel is visible
  // only when its tool is BOTH the active tool AND explicitly expanded via
  // zoomPanelOpen/windowLevelPanelOpen.
  updateToolSettingsVisibility() {
    if (!this.isActivePane) return;
    const showZoom = this.viewerToolMode === "zoom" && this.zoomPanelOpen;
    const showWindowLevel = this.viewerToolMode === "window" && this.windowLevelPanelOpen;
    const showMpr = this.mprController.active && this.mprPanelOpen;
    const showMeasure = this.isMeasureToolMode() && this.measurePanelOpen;
    $("#zoom-tool-panel").toggle(showZoom);
    $("#windowlevel-tool-panel").toggle(showWindowLevel);
    $("#mpr-tool-panel").toggle(showMpr);
    $("#measure-tool-panel").toggle(showMeasure);
    const showSegment = this.segmentPanelOpen && String(this.viewerToolMode).startsWith("segment-");
    $("#segment-tool-panel").toggle(showSegment);
    $("#btn-tool-segment-toggle").toggleClass("active", showSegment);
    $("#viewer-tool-settings").toggleClass("visible", showZoom || showWindowLevel || showMpr || showMeasure || showSegment);
    if (showSegment) DV.segmentTools.paint(this);
    $("#btn-tool-zoom-toggle").toggleClass("active", showZoom);
    $("#btn-tool-window-toggle").toggleClass("active", showWindowLevel);
    $("#btn-tool-mpr-toggle").toggleClass("active", showMpr);
    $("#btn-tool-measure-toggle").toggleClass("active", showMeasure);
    if (showMeasure) this._renderMeasurements();
  }

  // Syncs #mpr-thickness-range/#mpr-projection-select from mprController's current state - called
  // whenever the MPR toolbar (re)paints (showMprToolbar()) so the panel never drifts from the
  // actual plane params being sent to the server.
  _updateMprToolControls() {
    if (!this.isActivePane) return;
    const mpr = this.mprController;
    // 3D: the panel's view row gains 3D, the slab section gives way to the preset and shading.
    const volume = this._isVolumeRendering();
    $("#mpr-slab-section").toggle(!volume);
    $("#vr-section").toggle(volume);
    $("#btn-mpr-3d").toggle(this.isVolumeRenderingAvailable());
    if (volume) {
      const select = $("#vr-preset-select");
      const presets = mpr.getVolumePresets();
      const signature = presets.map((p) => p.id).join(",");
      if (select.attr("data-presets") !== signature) {
        select.empty();
        for (const preset of presets) select.append($("<option>").val(preset.id).text(preset.label));
        select.attr("data-presets", signature);
      }
      select.val(mpr.vrPreset ? mpr.vrPreset.id : "");
      const composite = !!(mpr.vrPreset && mpr.vrPreset.mode === "composite");
      $("#vr-shading-toggle").prop("checked", composite && mpr.vrShading).prop("disabled", !composite);
      if (typeof DV.paintVolumePanel === "function") DV.paintVolumePanel(mpr); // views, crop, clip
    }
    $("#mpr-thickness-range").val(mpr.slabThicknessMm);
    $("#mpr-thickness-value").text(`${Math.round(mpr.slabThicknessMm)}mm`);
    $("#mpr-projection-select").val(mpr.slabProjection).prop("disabled", mpr.slabThicknessMm <= 0);
  }

  setViewerToolMode(wanted) {
    this._leavePen(wanted);
    const mode = DV.viewerConfig && DV.viewerConfig.modeOff(wanted) ? this.getDefaultToolMode() : wanted;
    this.viewerToolMode = mode;
    // Drives the per-mode cursor (see the [data-tool-cursor] rules next to .viewport-area in
    // app/css/viewer.css) - set unconditionally, unlike the toolbar DOM writes below, since each pane
    // keeps its own tool mode independent of which pane is currently "active" (see isActivePane)
    // and its cursor should reflect that regardless.
    this.$root.find(".viewport-area").attr("data-tool-cursor", mode);
    if (mode !== "zoom") {
      this.zoomPanelOpen = false;
    }
    if (mode !== "window") {
      this.windowLevelPanelOpen = false;
    }
    if (!this.mprController.active) {
      this.mprPanelOpen = false;
    }
    if (!this.isMeasureToolMode()) {
      this.measurePanelOpen = false;
    }
    if (!mode.startsWith("segment-")) this.segmentPanelOpen = false;
    if (this.measureOverlay) this.measureOverlay.abortEdit();
    if (this.segmentTool) this.segmentTool.dropUnfinished();
    if (!this.isImageSelectionActive()) {
      this.stopMultiframePlayback();
    }
    this._syncToolbarForToolMode();
    if (DV.viewerExtensions) DV.viewerExtensions.toolMayHaveChanged();
  }

  // The reader takes another tool than the one an extension gave the left button (config/apply.js pen): it is given back, in
  // every pane. Not where the pane can't use it (a document): the pane has a tool of its own then, and the others keep it.
  _leavePen(wanted) {
    const config = DV.viewerConfig;
    const pen = config && config.pen && config.pen();
    if (!pen || wanted === pen.mode || wanted === "browse" || !this._canUseMode(pen.mode)) return;
    // Another tool for the same segment.
    if (wanted.startsWith("segment-") && pen.mode.startsWith("segment-") && pen.label) return void config.setPen({ ...pen, mode: wanted });
    config.setPen(null);
    DV.eachPane(DV.viewportGrid ? DV.viewportGrid.controllers : [], "the tool", (c) => {
      if (c !== this && c.viewerToolMode === pen.mode) c.setViewerToolMode(c.getDefaultToolMode());
    });
  }

  // ---- Measurements ----

  isMeasureToolMode() {
    return typeof this.viewerToolMode === "string" && this.viewerToolMode.startsWith("measure-");
  }

  // Measuring needs an image (2D) or an MPR plane, and the toolkit loaded.
  isMeasureToolAvailable() {
    // Not in 3D: a rendered pixel has no single position to measure from; measure on an MPR plane.
    if (this._isVolumeRendering()) return false;
    return !!this.measureOverlay && (this.isImageSelectionActive() || !!(this.slideViewport && this.slideViewport.active) || !!(this.mprController && this.mprController.active));
  }

  // Selects measuring tool `type` (DVMeasurements.TOOLS); selecting the active one again goes back to the default tool.
  toggleMeasureTool(wanted) {
    if (!this.isMeasureToolAvailable() || !DVMeasurements.TOOLS[wanted]) return;
    // The last used one may be hidden by the host's config now: the first there is, then.
    const there = (name) => !DV.viewerConfig || !DV.viewerConfig.toolOff(`measure-${name}`);
    const type = there(wanted) ? wanted : DVMeasurements.TOOL_NAMES.find(there);
    if (!type) return;
    const mode = `measure-${type}`;
    // An extension's tool, asked for as the viewer's own: the drawing is the reader's from now on.
    if (DV.viewerConfig && DV.viewerConfig.penFor && DV.viewerConfig.penFor(type)) DV.viewerConfig.setPen(null);
    this.measureOverlay.lastTool = type;
    this.setViewerToolMode(this.viewerToolMode === mode ? this.getDefaultToolMode() : mode);
    this._renderMeasurements();
  }

  // Repaints the shared toolbar's tool-mode buttons/visibility from current state - the guarded
  // DOM-writing half of setViewerToolMode, factored out so paintToolbar() can call it too when
  // this pane becomes active without re-deriving mode/flags.
  _syncToolbarForToolMode() {
    if (!this.isActivePane) return;
    // The content paint below decides from the page's own state, not from what the last kind hid; the kind is applied
    // again right after, in the same task (nothing is drawn in between).
    if (typeof DV.ViewportKinds !== "undefined") DV.ViewportKinds.clearToolbarKind(document);
    this._paintToolModeToolbar();
    if (DV.segmentTools) DV.segmentTools.paint(this);
    this._applyToolbarKind();
  }

  _paintToolModeToolbar() {
    if (this.mprController.active) {
      this.showMprToolbar();
      $("#btn-tool-mpr-rotate").toggleClass("active", this.viewerToolMode === "mpr-rotate");
      $("#btn-tool-zoom").toggleClass("active", this.viewerToolMode === "zoom");
      $("#btn-tool-pan").toggleClass("active", this.viewerToolMode === "pan");
      $("#btn-tool-window").toggleClass("active", this.viewerToolMode === "window");
      $("#btn-tool-crosshair").toggleClass("active", this.viewerToolMode === "crosshair");
      $("#btn-tool-measure").toggleClass("active", this.isMeasureToolMode());
      this.updateToolSettingsVisibility();
      this._renderMeasurements();
      return;
    }
    const isImageMode = this.isImageSelectionActive();
    if (!isImageMode) {
      this.updateToolSettingsVisibility();
      // Always shown (toolbar-position stability - see showMetadataOnlyToolbar's own doc);
      // Scroll itself is disabled, not the row hidden, when there's nothing to scroll through
      // (a single PDF/SR/KOS/PR/other instance).
      this.showMetadataOnlyToolbar();
      $("#btn-tool-scroll").toggleClass("active", this.viewerToolMode === "scroll");
      $("#btn-tool-zoom").toggleClass("active", this.viewerToolMode === "zoom");
      $("#btn-tool-pan").toggleClass("active", this.viewerToolMode === "pan");
      return;
    }

    this.showFullImageToolbar();
    $("#viewer-toolbar-actions").show();
    this.updateToolSettingsVisibility();
    $("#btn-tool-scroll").toggleClass("active", this.viewerToolMode === "scroll");
    $("#btn-tool-zoom").toggleClass("active", this.viewerToolMode === "zoom");
    $("#btn-tool-pan").toggleClass("active", this.viewerToolMode === "pan");
    $("#btn-tool-window").toggleClass("active", this.viewerToolMode === "window");
    $("#btn-tool-crosshair").toggleClass("active", this.viewerToolMode === "crosshair");
    $("#btn-tool-measure").toggleClass("active", this.isMeasureToolMode());
    this._renderMeasurements();
    this.updateMultiframeControls();
  }

  // Every image this pane paints passes through updateQualityHud (server JPEG via
  // setViewerImageSource, every GPU tier directly) - the one place viewer metrics learn "an image
  // is on screen now, at this quality". Swallows its own errors.
  _reportPaintToMetrics(status, paintSource) {
    if (!status || typeof viewerMetrics === "undefined" || !viewerMetrics || !this.studyEntry) return;
    try {
      const seriesList = this.studyEntry.seriesList || [];
      // By id, not UID: a KOS/PR wrapper copies its own entry's id, and parts of a split series
      // share a UID but not an id.
      const selectedId = this.selectedSeries && this.selectedSeries.id;
      const seriesIndex = seriesList.findIndex((s) => s === this.selectedSeries || (selectedId && s.id === selectedId));
      viewerMetrics.onPaint({
        studyUid: this.studyEntry.studyInstanceUID,
        seriesInfo: seriesIndex >= 0 ? seriesList[seriesIndex] : this.selectedSeries,
        seriesIndex,
        status,
        paintSource,
        isActivePane: !!this.isActivePane,
      });
    } catch (error) {
      console.warn("[viewer] metrics paint report failed", error);
    }
  }

  setViewerImageSource(imageSrc, mimeType, { lossySourceSyntax, passthrough, paintSource } = {}) {
    this.currentRenderedImageSrc = imageSrc;
    this.currentRenderedMimeType = mimeType || "image/jpeg";
    this._nothingShown(false);
    this._hideNotHere();
    this.$root.find(".viewer-image").attr("src", imageSrc).show();
    this.$root.find(".viewer-gpu-canvas").hide();
    this._hidePdfDocument();
    this.$root.find(".viewer-sr").hide();
    this.$root.find(".viewer-placeholder").hide();
    this.applyViewerImageState();
    // A group member whose image first painted without a server render (GPU from cache) gets its tissue box now.
    if (this.displayRule && this.displayRule.size === "group") {
      const shown = this._displayImage();
      if (shown) this._maybeComputeTissueBox(shown);
    }
    // The ONLY caller of this method is a server-side-rendered JPEG (2D memory/OPFS cache hits,
    // a fresh studies.render, or MPR's fallback _requestReformat) - every one of those is an
    // 8-bit windowed JPEG by construction UNLESS sourceIsLossy short-circuits that below (a
    // lossy-source image, e.g. a JPEG-Baseline color passthrough, never gets any "better" no
    // matter which pipeline rendered it - see src/viewer/lib/utils.js's classifyDisplayQuality, which checks
    // sourceIsLossy before its own mode==="server" branch for exactly this reason). The GPU paths
    // set their own status directly (see mpr-controller.js's _applyGpuVolumeTexture and this
    // file's own _renderCurrentSeriesImageViaGpu).
    this.updateQualityHud(DV.classifyDisplayQuality({
      mode: "server",
      sourceIsLossy: !!lossySourceSyntax,
      passthrough: !!passthrough,
    }), { paintSource });
  }

  // Returns the pane's <canvas class="viewer-gpu-canvas"> DOM node WITHOUT touching any
  // surface's visibility - the inert counterpart to showGpuCanvas() below, for callers (GPU
  // renderer construction, texture upload) that need the element to bind a WebGL2 context to
  // but must NOT reveal it until its content is actually correct. Deliberately kept separate:
  // this canvas used to become visible as an early side effect of just getting a renderer
  // reference (mpr-controller.js's ensureGpuRenderer), which meant it popped into view showing
  // whatever stale/blank content was left in its buffer from a previous draw for the entire
  // fetch+decode+upload duration of every background upgrade - a visible blip on every
  // lossy->lossless swap. Draw first, reveal after - see showGpuCanvas's own doc.
  // Whether this pane's document has lost its window (a closed secondary screen): nothing can be shown there any more.
  _paneWindowGone() {
    const el = this.$root && this.$root[0];
    const doc = el && el.ownerDocument;
    return !doc || !doc.defaultView;
  }

  // A load that failed because nobody is waiting for it any more: the pane's window closed, or the page is being left and
  // a remote source failed what was in flight (PAGE_UNLOADING).
  _loadAbandoned(error) {
    return this._paneWindowGone() || !!(error && error.code === "PAGE_UNLOADING");
  }

  getGpuCanvasElement() {
    return this.$root.find(".viewer-gpu-canvas")[0];
  }

  // GPU volume/texture rendering path (see src/viewer/gpu-volume-renderer.js, wired in from
  // mpr-controller.js) - the counterpart to setViewerImageSource for a pane driving WebGL2
  // rather than displaying a server-rendered <img>. Callers must draw into the canvas (via
  // getGpuCanvasElement() + a GpuVolumeRenderer) BEFORE calling this - it only flips which
  // surface is visible, it never draws anything itself, so calling it early just reveals
  // whatever was already there (see getGpuCanvasElement's own doc for why that's exactly the
  // blip this split exists to avoid). Returns the raw <canvas> element, matching this method's
  // previous contract, for calls sites that still want it.
  showGpuCanvas() {
    // A render that finished after its pane's window closed (a secondary screen closed or re-laid out mid-render):
    // jQuery's show/hide read computed styles through the document's window, which is gone.
    if (this._paneWindowGone()) return null;
    this._nothingShown(false);
    this.$root.find(".viewer-image").hide();
    this._hidePdfDocument();
    this.$root.find(".viewer-sr").hide();
    this.$root.find(".viewer-placeholder").hide();
    this._hideNotHere();
    return this.$root.find(".viewer-gpu-canvas").show()[0];
  }

  // Tool AVAILABILITY within a toolbar mode (can this pane's current content actually use this
  // tool right now) is expressed by disabling the button, never by hiding it - so a button's
  // position never shifts as the user scrolls/steps between different instances that happen to
  // support different tools (e.g. a color image vs. a grayscale one, back to back in the same
  // series). Only a genuine toolbar-MODE change (this content type doesn't have this control AT
  // ALL - Transform/MPR/Save-Movie for a PDF, say) hides a button outright; see
  // showFullImageToolbar/showMprToolbar for the modes those actually exist in.
  showMetadataOnlyToolbar() {
    if (!this.isActivePane) return;
    $("#viewer-toolbar-actions").show();
    $("#btn-show-metadata").show();
    $("#btn-tool-histogram").hide();
    $("#multiframe-controls").hide();
    $("#btn-tool-scroll").prop("disabled", !this.isScrollToolAvailable());
    $("#btn-tool-mpr-rotate").hide();
    $("#btn-tool-zoom-group").toggle(this.isPdfSelected());
    $("#btn-tool-pan").toggle(this.isPdfSelected());
    $("#btn-transform-select").toggle(this.isPdfSelected());
    this._showFlips(false);
    $("#btn-mpr-select").hide();
    $("#btn-tool-mpr").removeClass("active mpr-3d");
    $("#btn-tool-window-group").hide();
    $("#btn-tool-crosshair-group").hide();
    $("#btn-tool-measure-group").hide();
    $("#btn-save-image").hide();
    $("#btn-save-image-dicom").hide();
    $("#btn-save-movie").hide();
  }

  // The flips of the Transform menu and the line over them: not on a PDF, whose text would be mirrored.
  _showFlips(shown) {
    const flip = $("#btn-transform-flip-h").parent();
    flip.add(flip.prev()).add($("#btn-transform-flip-v").parent()).toggle(shown);
  }

  showFullImageToolbar() {
    if (!this.isActivePane) return;
    this._showFlips(true);
    $("#btn-show-metadata").show();
    $("#btn-tool-histogram").show();
    $("#btn-tool-scroll").prop("disabled", !this.isScrollToolAvailable());
    $("#btn-tool-mpr-rotate").hide();
    $("#btn-tool-zoom-group").show();
    $("#btn-tool-pan").show();
    $("#btn-transform-select").show();
    $("#btn-mpr-select").toggle(this.isMprAvailable());
    $("#btn-tool-mpr").removeClass("active mpr-3d");
    $("#btn-tool-mpr .btn-label").text("MPR");
    $("#btn-tool-window-group").show();
    $("#btn-tool-window, #btn-tool-window-toggle").prop("disabled", !this.isWindowLevelToolAvailable());
    this._updateCrosshairToolButton();
    $("#btn-tool-measure-group").toggle(!!this.measureOverlay);
    $("#btn-save-image").show();
    this._showSaveImageDicom();
    this._updateSaveMovieButton();
  }

  // While MPR is active, Scroll/Transform don't apply (hidden rather than shown-but-inert) -
  // Zoom/Pan/Window/Level all still work exactly as they do in 2D (they operate on
  // viewerImageState/the displayed <img>, agnostic to whether its source is a normal render or
  // an MPR reformat), and a new Rotate mode (the MPR-specific "drag rotates the plane, wheel
  // scrolls depth" interaction - see ViewportController._wireEvents) joins them as a peer,
  // exclusively selectable the same way Scroll/Zoom/Pan/Window already are in 2D. The MPR button
  // itself stays visible and active throughout - clicking it again is how the user exits MPR
  // entirely (see ViewportGrid's #btn-tool-mpr handler).
  showMprToolbar() {
    if (!this.isActivePane) return;
    $("#viewer-toolbar-actions").show();
    $("#btn-show-metadata").show();
    $("#btn-tool-histogram").hide();
    $("#btn-tool-scroll").hide();
    $("#btn-tool-mpr-rotate").show();
    $("#btn-tool-zoom-group").show();
    $("#btn-tool-pan").show();
    $("#btn-transform-select").hide();
    $("#btn-mpr-select").show();
    const volume = this._isVolumeRendering();
    // One MPR / 3D control: lit in both, the cube and "3D" while in 3D; clicking it goes back to the series.
    $("#btn-tool-mpr").addClass("active").toggleClass("mpr-3d", volume);
    $("#btn-tool-mpr .btn-label").text(volume ? "3D" : "MPR");
    $("#btn-tool-window-group").show();
    $("#btn-tool-window, #btn-tool-window-toggle").prop("disabled", !this.isWindowLevelToolAvailable());
    this._updateCrosshairToolButton();
    if (volume) $("#btn-tool-crosshair-group").hide();
    $("#btn-tool-measure-group").toggle(!!this.measureOverlay && !volume);
    $("#btn-save-image").show();
    this._showSaveImageDicom();
    this._updateSaveMovieButton();
    $("#multiframe-controls").hide();
    this._updateMprToolControls();
    this.updateToolSettingsVisibility();
  }

  showSelectedInstanceMetadata() {
    const instance = this.getSelectedInstanceMetadata();
    vcMetadataShown = instance ? { entry: this.studyEntry, seriesInfo: this.selectedSeries, instance } : null;
    vcWriteMetadataDialog(instance, this.selectedSeries);
    $("#instance-metadata-modal").modal("show");
  }



  // Rasterizes the (already-transformed-in-CSS) annotation overlay into a standalone bitmap of
  // the given size, for compositing into a Save Image export.
  rasterizeAnnotationsSvg(svgEl, widthPx, heightPx) {
    return new Promise((resolve, reject) => {
      const clone = svgEl.cloneNode(true);
      clone.setAttribute("width", widthPx);
      clone.setAttribute("height", heightPx);
      clone.setAttribute("overflow", "visible");
      clone.style.transform = "none";
      const style = this.doc.createElementNS(VC_SVG_NS, "style");
      style.textContent = `
        .pr-annotation-text { font-family: monospace; paint-order: stroke; stroke: rgba(0, 0, 0, 0.85); stroke-width: 2px; stroke-linejoin: round; }
        .pr-annotation-line { fill: none; stroke-width: 1.5px; vector-effect: non-scaling-stroke; }
      `;
      clone.insertBefore(style, clone.firstChild);
      const svgMarkup = new XMLSerializer().serializeToString(clone);
      const url = URL.createObjectURL(new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" }));
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Failed to rasterize annotation overlay"));
      };
      img.src = url;
    });
  }

  // The GPU render path (MPR and 2D texture) draws into .viewer-gpu-canvas instead of setting
  // .viewer-image's src - pick whichever of the two is actually visible, and read its own
  // "natural" pixel dimensions the same way for either (an HTMLCanvasElement is just as valid a
  // drawImage() source as an <img>, so the compositing code below needs no other changes).
  _getActiveViewportImageSource() {
    const imgEl = this.$root.find(".viewer-image")[0];
    if (imgEl && this.win.getComputedStyle(imgEl).display !== "none" && imgEl.naturalWidth && imgEl.naturalHeight) {
      return { el: imgEl, naturalWidth: imgEl.naturalWidth, naturalHeight: imgEl.naturalHeight };
    }
    const canvasEl = this.$root.find(".viewer-gpu-canvas")[0];
    if (canvasEl && this.win.getComputedStyle(canvasEl).display !== "none" && canvasEl.width && canvasEl.height) {
      return { el: canvasEl, naturalWidth: canvasEl.width, naturalHeight: canvasEl.height };
    }
    return null;
  }

  // What the pane shows, composited into one PNG: the image (img or GPU canvas) with this pane's
  // zoom/pan/rotation/flip/invert, plus the Presentation State graphics (.viewer-pr-annotations), segments, CAD marks that
  // are on, and measurements.
  // Nothing else in .viewport-area is drawn: the HUD text (series description, image/frame
  // position, W/L and zoom readouts, orientation letters, the "PRIOR <date>" label, the quality
  // badge), the cross-pane crosshair overlay, the hover probe, the orientation cube, the KOS
  // caption - none of it is image content, and the snapshot a report embeds must not
  // carry text the report's own header already states. Save Image and captureSnapshot() share it.
  // `scale` multiplies the pane's CSS size (1 = Save Image's long-standing output).
  async composeViewportImageBlob({ scale = 1 } = {}) {
    const composed = await this._composeViewportCanvas({ scale });
    if (!composed) return null;
    return new Promise((resolve) => composed.canvas.toBlob(resolve, "image/png"));
  }

  async _composeViewportCanvas({ scale = 1 } = {}) {
    // A 3D pane mid-drag shows a half-resolution frame: Save Image and report snapshots take the full one.
    if (this._isVolumeRendering()) this.mprController.settleVolume();
    const source = this._getActiveViewportImageSource();
    if (!source) return null;
    const imgEl = source.el;
    // The GPU canvas's buffer doesn't survive a composite (see GpuVolumeRenderer.redrawLast). Nothing to
    // repeat: no image at all, which callers handle, rather than a black or wrong one.
    if (imgEl.tagName === "CANVAS") {
      const renderer = this.mprController && this.mprController.gpuRenderer;
      if (!renderer || !renderer.redrawLast()) return null;
    }

    const container = this.$root.find(".viewport-area")[0];
    const rect = DV.ownRect(container);
    const canvasWidth = Math.max(1, Math.round(rect.width));
    const canvasHeight = Math.max(1, Math.round(rect.height));
    const pixelScale = scale > 0 && Number.isFinite(scale) ? scale : 1;

    // Offscreen compositing canvas, deliberately in this (the owner) page's document: it is never
    // attached, drawImage() takes the pane's same-origin img/canvas from any window, and toBlob()
    // then completes here even if the pane's window closes meanwhile.
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(canvasWidth * pixelScale));
    canvas.height = Math.max(1, Math.round(canvasHeight * pixelScale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = this.win.getComputedStyle(container).backgroundColor || "#000";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    // Everything below is laid out in CSS pixels, exactly as on screen.
    ctx.scale(canvas.width / canvasWidth, canvas.height / canvasHeight);

    const containScale = Math.min(canvasWidth / source.naturalWidth, canvasHeight / source.naturalHeight);
    const fitWidth = source.naturalWidth * containScale;
    const fitHeight = source.naturalHeight * containScale;

    const { zoom, panX, panY, rotation, flipH, flipV } = this.viewerImageState;
    const finalWidth = fitWidth * zoom;
    const finalHeight = fitHeight * zoom;

    ctx.save();
    ctx.translate(canvasWidth / 2 + panX, canvasHeight / 2 + panY);
    ctx.scale(zoom, zoom);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
    ctx.filter = this.viewerImageState.invert ? "invert(1)" : "none";
    ctx.drawImage(imgEl, -fitWidth / 2, -fitHeight / 2, fitWidth, fitHeight);
    ctx.filter = "none";

    const annotationsSvg = this.$root.find(".viewer-pr-annotations")[0];
    if (annotationsSvg && annotationsSvg.childElementCount > 0 && this.win.getComputedStyle(annotationsSvg).display !== "none") {
      const drawn = JSON.stringify(this.shownContent());
      const view = JSON.stringify(this.viewerImageState);
      try {
        const annotationsImg = await this.rasterizeAnnotationsSvg(annotationsSvg, Math.round(finalWidth * pixelScale), Math.round(finalHeight * pixelScale));
        // Another image's measurements would come over this one, and a caller would name that one.
        if (JSON.stringify(this.shownContent()) !== drawn) return null;
        // Zoomed or moved meanwhile: what is drawn below would lie elsewhere than on this picture.
        if (JSON.stringify(this.viewerImageState) !== view) return this._composeViewportCanvas({ scale });
        ctx.drawImage(annotationsImg, -fitWidth / 2, -fitHeight / 2, fitWidth, fitHeight);
      } catch (error) {
        console.error(error);
      }
    }
    ctx.restore();

    if (this.segmentationLayer) this.segmentationLayer.drawToCanvas(ctx);
    if (this.cadLayer) this.cadLayer.drawToCanvas(ctx);
    // Measurements and annotations - drawn in pane pixels exactly as on screen (shapes and their values;
    // never selection handles or a half-drawn shape). Still no HUD text.
    if (this.measureOverlay) {
      try {
        this.measureOverlay.drawToCanvas(ctx);
      } catch (error) {
        console.error(error);
      }
    }

    return { canvas, width: canvas.width, height: canvas.height };
  }

  // ---- Report smart references ----
  // getViewState() / applyViewState(ref) / getActiveReference() / captureSnapshot() are what the
  // report adapter builds references from and opens them with. Pure
  // serialisation lives in view-state.js (DVViewState); nothing here runs unless reporting calls it.

  // The real (non-pseudo) seriesList entry holding `inst`, for its SeriesNumber.
  _seriesEntryForInstance(inst) {
    if (!this.studyEntry || !inst) return null;
    const index = DV.findSeriesIndexForInstance(this.studyEntry.seriesList, inst.seriesInstanceUID, inst.sopInstanceUID);
    return index >= 0 ? this.studyEntry.seriesList[index] : null;
  }

  // The pane's view, or null when it shows nothing. `layout` is the grid's (the pane does
  // not know it); the adapter passes it.
  getViewState({ layout } = {}) {
    if (!this.studyEntry || !this.selectedSeries) return null;
    const mprActive = !!(this.mprController && this.mprController.active);
    const nativeInfo = this.getNativeZoomInfo();
    // Only a window that was given: the range of the shown frame (or of the volume) is not the window of the other frames
    // or files that this view is kept with, and the picture gets it again without it. 3D keeps its transfer function's.
    const given = this._isVolumeRendering() || (mprActive ? this.mprController.windowGiven : this.shownWindowIsGiven());
    const window = given && this.currentWindowCenter != null && this.currentWindowWidth != null
      ? { center: Number(this.currentWindowCenter), width: Number(this.currentWindowWidth) }
      : null;
    const prActive = !mprActive && !!this.activePresentationStatePlan;
    let mpr = null;
    // A 3D pane is plane "3d": its camera as the plane, its preset / shading / crop / clip as `vr`.
    if (mprActive) {
      const m = this.mprController;
      const home = this._seriesEntryForInstance(this.getSelectedImageInstance()) || this.selectedSeries;
      mpr = {
        plane: m.currentView, rowDir: m.rowDir, colDir: m.colDir, origin: m.origin,
        slabMm: m.slabThicknessMm, projection: m.slabProjection, seriesUid: home && home.seriesInstanceUID,
        timePoint: this.time ? this.time.savedPoint() : null,
        vr: this._isVolumeRendering() ? m.getVolumeState() : undefined,
      };
    }
    return DVViewState.serializeView({
      imageState: this.viewerImageState,
      fitScale: nativeInfo ? nativeInfo.fitScale : 1,
      window,
      presentationState: prActive ? this.selectedPresentationStateSopUid : null,
      layout,
      mpr,
    });
  }

  // A smart reference (10.2) to what this pane shows now, with its view and no snapshot; null when
  // the pane is empty. An image -> "instance" (or "frame" for a multi-frame instance, 1-based); an
  // MPR plane -> "series" with view.mpr; a PDF/SR document -> "instance"; a KOS document ->
  // "kos" (a KOS's referenced images, once shown, are referenced as the images themselves).
  getActiveReference({ id, label, layout } = {}) {
    if (!this.studyEntry || !this.selectedSeries) return null;
    const studyUid = this.studyEntry.studyInstanceUID;
    // A slide is its base level: the KOS references that instance with no frame, and the view it was marked at (centre,
    // zoom, level, plane, path) rides along as slideView, kept in the viewer's draft only.
    if (this.slideViewport && this.slideViewport.active && this.isImageSelectionActive()) {
      const inst = this.slideBaseInstance();
      const slideView = this.slideViewport.getSlideView();
      if (!inst || !slideView) return null;
      const home = this._seriesEntryForInstance(inst);
      const ref = DVViewState.buildReference({
        kind: "image", id, label, studyUid, seriesUid: inst.seriesInstanceUID, sopUid: inst.sopInstanceUID, sopClass: inst.sopClassUID,
        seriesNumber: home ? home.seriesNumber : this.selectedSeries.seriesNumber, instanceNumber: inst.InstanceNumber,
      });
      ref.slideView = slideView;
      return ref;
    }
    const view = this.getViewState({ layout });
    if (this.isImageSelectionActive()) {
      const inst = this.getSelectedImageInstance();
      if (!inst) return null;
      const home = this._seriesEntryForInstance(inst);
      const seriesNumber = home ? home.seriesNumber : this.selectedSeries.seriesNumber;
      if (this.mprController && this.mprController.active) {
        return DVViewState.buildReference({ kind: "series", id, label, studyUid, seriesUid: inst.seriesInstanceUID, seriesNumber, view });
      }
      return DVViewState.buildReference({
        id, label, studyUid, seriesUid: inst.seriesInstanceUID, sopUid: inst.sopInstanceUID, sopClass: inst.sopClassUID,
        frameIndex: this.selectedFrameIndex, frameCount: DV.getFrameCountForInstance(inst),
        seriesNumber, instanceNumber: inst.InstanceNumber, view,
      });
    }
    const info = this._containerInstanceKindAndList();
    const inst = info && info.instances[Math.max(0, Math.min(this.activeContainerInstanceIndex, info.instances.length - 1))];
    const seriesNumber = this.selectedSeries.seriesNumber;
    if (!inst || !inst.sopInstanceUID || info.kind === "pr") {
      return DVViewState.buildReference({ kind: "series", id, label, studyUid, seriesUid: this.selectedSeries.seriesInstanceUID, seriesNumber, view });
    }
    return DVViewState.buildReference({
      kind: info.kind === "kos" ? "kos" : "instance", id, label, studyUid, seriesUid: inst.seriesInstanceUID || this.selectedSeries.seriesInstanceUID,
      sopUid: inst.sopInstanceUID, sopClass: inst.sopClassUID, seriesNumber, instanceNumber: inst.InstanceNumber, view,
    });
  }

  // "Save as DICOM" sits beside Save Image and shows only when the session's sink can store a Secondary Capture.
  _showSaveImageDicom() {
    const save = typeof DVStudySave !== "undefined" ? DVStudySave : null;
    $("#btn-save-image-dicom").toggle(!!(save && save.isActive() && save.can("sc")));
  }

  // The pane as shown, as RGB8 for a Secondary Capture: {rgb (width * height * 3, alpha dropped), width, height, ref} where
  // ref is the shown image {series, sop, sopClass, frame?} (frame, 1-based, for a multi-frame instance only; none for
  // an MPR or 3D view, which is no stored image). null for a pane without an image.
  async captureRgb() {
    if (!this._getActiveViewportImageSource()) return null;
    // Like captureSnapshot: at the device pixels, but neither side over 65535 (the Rows/Columns VR).
    const rect = DV.ownRect(this.$root.find(".viewport-area")[0]);
    const scale = DVViewState.snapshotScale(Math.round(rect.width), Math.round(rect.height), this.win.devicePixelRatio, SC_MAX_SIDE);
    let ref = null;
    const inst = this.isImageSelectionActive() && !(this.mprController && this.mprController.active) ? this.getSelectedImageInstance() : null;
    if (inst && inst.sopInstanceUID) {
      ref = { series: inst.seriesInstanceUID, sop: inst.sopInstanceUID, sopClass: inst.sopClassUID };
      if (DV.getFrameCountForInstance(inst) > 1) ref.frame = this.selectedFrameIndex + 1;
    }
    const composed = await this._composeViewportCanvas({ scale });
    if (!composed) return null;
    const { width, height } = composed;
    const rgba = composed.canvas.getContext("2d").getImageData(0, 0, width, height).data;
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgb[j] = rgba[i];
      rgb[j + 1] = rgba[i + 1];
      rgb[j + 2] = rgba[i + 2];
    }
    return { rgb, width, height, ref };
  }

  // PNG of exactly what the pane shows (composeViewportImageBlob: image + PR graphics, no HUD) at
  // the pane's device pixels, capped at maxDim on the long side (10.3). -> {blob, width, height},
  // or null for a pane without an image (PDF, SR, empty).
  async captureSnapshot({ maxDim = 2048 } = {}) {
    // A slide: its coarsest level from the tiles already cached (no new request), else the series panel's thumbnail. Never
    // the LABEL, and never composed from the 2D image path.
    if (this.slideViewport && this.slideViewport.active) return this._captureSlideSnapshot(maxDim);
    if (!this._getActiveViewportImageSource()) return null;
    const rect = DV.ownRect(this.$root.find(".viewport-area")[0]);
    const scale = DVViewState.snapshotScale(Math.round(rect.width), Math.round(rect.height), this.win.devicePixelRatio, maxDim);
    const composed = await this._composeViewportCanvas({ scale });
    if (!composed) return null;
    const blob = await new Promise((resolve) => composed.canvas.toBlob(resolve, "image/png"));
    return blob ? { blob, width: composed.width, height: composed.height } : null;
  }

  async _captureSlideSnapshot(maxDim) {
    const toBlob = (canvas) => new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const limit = Math.max(1, Math.min(Number(maxDim) || 2048, 2048));
    const sv = this.slideViewport;
    const base = sv.slide.base;
    const fit = Math.min(limit / base.columns, limit / base.rows, 1);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(base.columns * fit));
    canvas.height = Math.max(1, Math.round(base.rows * fit));
    const coarsest = sv.drawOverview(canvas, { complete: true });
    if (coarsest > 0) {
      const blob = await toBlob(canvas);
      if (blob) return { blob, width: canvas.width, height: canvas.height };
    }
    // Not all of the coarsest level is cached (or it is too large to count): the series thumbnail, which is never the label.
    // By the base SOP when the pane's series is not in the list (a slide opened from a KOS is a copy of its entry).
    const list = this.studyEntry ? this.studyEntry.seriesList : [];
    let index = list.indexOf(this.selectedSeries);
    if (index < 0) index = list.findIndex((s) => DV.slideOwnsSop(s, base.sop));
    const uid = this.studyEntry ? this.studyEntry.studyInstanceUID : "";
    const img = index < 0 ? null : DV.root.querySelector(`#studies-accordion .thumb-item[data-study-uid="${String(uid).replace(/["\\]/g, "")}"][data-index="${index}"] .series-thumb-media img`);
    if (!img || !img.complete || !img.naturalWidth) return null;
    const k = Math.min(limit / img.naturalWidth, limit / img.naturalHeight, 1);
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(img.naturalWidth * k));
    out.height = Math.max(1, Math.round(img.naturalHeight * k));
    out.getContext("2d").drawImage(img, 0, 0, out.width, out.height);
    const blob = await toBlob(out);
    return blob ? { blob, width: out.width, height: out.height } : null;
  }

  // Index into seriesList of the PR series holding `prSop`, and which displayable group it is in.
  _locatePresentationState(prSop) {
    const seriesList = this.studyEntry ? this.studyEntry.seriesList : [];
    for (let index = 0; index < seriesList.length; index++) {
      if (!DV.getSeriesPrInstances(seriesList[index]).some((inst) => inst.sopInstanceUID === prSop)) continue;
      const groups = DV.getDisplayablePresentationStateInstances(seriesList[index], this.studyEntry);
      const displayableIndex = groups.findIndex((g) => g.sopInstanceUID === prSop
        || (g.prMetadataList || []).some((md) => md && md.SOPInstanceUID === prSop));
      if (displayableIndex >= 0) return { index, displayableIndex };
    }
    return null;
  }

  // Shows `ref` (10.2) in this pane, which must already hold ref.study (the adapter loads a prior
  // into the pane first): series (or the PR group of view.presentationState), instance, frame,
  // then the MPR plane, window and zoom/pan/rotation/flip/invert. Resolves true once rendered,
  // false when the reference is not in this study. Never broadcasts to linked panes.
  // `byReader`: the reader opened it, so the pane is theirs (claimForReader) once the reference is found.
  // `isStale()`: whether the pane was given something else to show since, asked after each wait for the image.
  async applyViewState(ref, { byReader = false, isStale = () => false } = {}) {
    if (!ref || !this.studyEntry) return false;
    if (ref.study && ref.study !== this.studyEntry.studyInstanceUID) return false;
    const target = DVViewState.deserializeView(ref.view, {});
    const seriesList = this.studyEntry.seriesList;
    this._applyingLinkedUpdate = true;
    try {
      let seriesIndex = -1;
      let prLocation = null;
      if (target.presentationState && !target.mpr) prLocation = this._locatePresentationState(target.presentationState);
      if (prLocation) {
        seriesIndex = prLocation.index;
      } else if (ref.sop) {
        const located = this.findSeriesAndImageIndexForSop(ref.sop);
        seriesIndex = located ? located.seriesIndex : DV.findSeriesIndexForInstance(seriesList, ref.series, ref.sop);
        if (seriesIndex < 0 || !(seriesList[seriesIndex].instances || []).some((inst) => inst.sopInstanceUID === ref.sop)) {
          seriesIndex = seriesList.findIndex((s) => (s.instances || []).some((inst) => inst.sopInstanceUID === ref.sop));
        }
        // Another level, THUMBNAIL, OVERVIEW or LABEL of a slide (a KOS from elsewhere): the slide is the series entry
        // that owns it, and it opens fitted (or at its slideView). The extra is never shown or fetched for the ref.
        if (seriesIndex < 0) seriesIndex = seriesList.findIndex((s) => DV.slideOwnsSop(s, ref.sop));
      } else if (ref.series || (target.mpr && target.mpr.seriesUid)) {
        const uid = ref.series || target.mpr.seriesUid;
        seriesIndex = seriesList.findIndex((s) => s.seriesInstanceUID === uid && DV.getSeriesImageInstances(s).length > 0);
        if (seriesIndex < 0) seriesIndex = DV.findSeriesIndexForInstance(seriesList, uid, null);
      }
      if (seriesIndex < 0) {
        this.setStatusText(t("Referenced image was not found in this study."));
        return false;
      }
      if (byReader) this.claimForReader();
      // The slide this pane already shows is not reopened: that would close it and drop what is half drawn on it. Only
      // its view is restored, below.
      const targetSlide = seriesList[seriesIndex] && seriesList[seriesIndex].slide;
      const openSv = this.slideViewport;
      const sameSlide = !!(targetSlide && targetSlide.levels.length && this.selectedSeries && this.selectedSeries.slide
        && openSv && openSv.active && openSv.slide && openSv.slide.base && DV.slideOwnsSop(seriesList[seriesIndex], openSv.slide.base.sop));
      if (!sameSlide) {
        // A presentation state is chosen by its own series, and shown over that of the image where it is of that one.
        const images = prLocation && ref.sop ? this.findSeriesAndImageIndexForSop(ref.sop) : null;
        const selecting = this._selectSeriesIndex(seriesIndex, prLocation ? { state: target.presentationState, home: images } : {});
        const attempt = this._seriesSelectionCount;
        if (ref.sop) this.holdImage();
        await selecting;
        // Another selection replaced this one while it loaded: its view is not put on what the pane shows now.
        if (attempt !== this._seriesSelectionCount || isStale()) return false;
      }
      // Instance and frame within what the series (or PR group) now shows.
      if (target.window) this._givenWindowOf = this.selectedSeries;
      if (ref.sop) {
        const images = DV.getSeriesImageInstances(this.selectedSeries);
        const imageIndex = images.findIndex((inst) => inst.sopInstanceUID === ref.sop);
        if (imageIndex >= 0) {
          const frameCount = DV.getFrameCountForInstance(images[imageIndex]);
          const frameIndex = Number.isInteger(ref.frame) ? Math.max(0, Math.min(frameCount - 1, ref.frame - 1)) : 0;
          if (imageIndex !== this.selectedSeriesImageIndex || frameIndex !== this.selectedFrameIndex) {
            this.selectedSeriesImageIndex = imageIndex;
            this.selectedFrameIndex = frameIndex;
            this.applyDefaultFrameRateForSelection();
            await this.renderCurrentSeriesImage();
          }
        } else if (!this.isImageSelectionActive()) {
          const info = this._containerInstanceKindAndList();
          const docIndex = info ? info.instances.findIndex((inst) => inst.sopInstanceUID === ref.sop) : -1;
          if (docIndex > 0 && info.kind !== "pr") {
            this.activeContainerInstanceIndex = docIndex;
            if (info.kind !== "other") await this._renderContainer(info.kind);
          }
        }
        if (isStale()) return false;
      }

      // A slide (its base level is the one image): its saved view, else fitted. The 2D view state below does not apply.
      if (this.selectedSeries && this.selectedSeries.slide) {
        const sv = this.slideViewport;
        if (!sv || !sv.active) return false;
        // No saved view (a key image made from the thumbnail): the pane's own reset, so the window preset goes back to
        // Default with the slide's window.
        if (ref.slideView) sv.applySlideView(ref.slideView);
        else this.resetView();
        this.paintToolbar();
        return true;
      }

      if (target.mpr && target.mpr.timePoint && this.time) this.time.takeSavedPoint(target.mpr.timePoint);
      if (target.mpr && target.mpr.plane === "3d" && this.isVolumeRenderingAvailable()) {
        // A 3D view: into 3D, then its preset, shading, crop, clip and camera; the saved window last.
        const m = this.mprController;
        if (!m.isVolumeRendering()) await this.toggleVolumeRendering();
        if (m.isVolumeRendering() && !m.buildingVolume) {
          m.applyVolumeState({ ...(target.mpr.vr || {}), rowDir: target.mpr.rowDir, colDir: target.mpr.colDir, origin: target.mpr.origin });
          if (target.window) m.setWindowLevel(target.window.center, target.window.width);
          m.settleVolume();
          this.paintToolbar();
        }
      } else if (target.mpr && target.mpr.plane !== "3d" && this.isMprAvailable()) {
        await this.activateMpr(target.mpr.plane === "oblique" ? "axial" : target.mpr.plane);
        const m = this.mprController;
        if (m.active) {
          m.currentView = target.mpr.plane;
          if (target.mpr.rowDir && target.mpr.colDir) {
            m.rowDir = target.mpr.rowDir;
            m.colDir = target.mpr.colDir;
          }
          if (target.mpr.origin) m.origin = target.mpr.origin;
          m.slabThicknessMm = target.mpr.slabMm;
          m.slabProjection = target.mpr.projection;
          if (target.window) m._useWindow(target.window.center, target.window.width, true);
          m.spacingMm = m._computeFitSpacingMm(m.rowDir, m.colDir) || m.spacingMm;
          m._renderCube();
          this._updateOrientationHud();
          this._updateMprDepthHud();
          if (m.gpuMode) m._drawGpuPlane();
          else await m._requestReformat({ interpolation: "trilinear", settled: true });
        }
      } else if (target.window && this.isImageSelectionActive()) {
        const shown = this.currentWindowCenter != null && this.currentWindowWidth != null
          ? { center: Number(this.currentWindowCenter), width: Number(this.currentWindowWidth) }
          : null;
        if (this._twoValues || DVViewState.windowDiffers(target.window, shown)) await this.updateWindowLevel(target.window.center, target.window.width);
      }

      // Last, against the pane's fit scale for what is now shown (pan is stored in image pixels).
      const nativeInfo = this.getNativeZoomInfo();
      const restored = DVViewState.deserializeView(ref.view, { fitScale: nativeInfo ? nativeInfo.fitScale : 1 }).imageState;
      this.viewerImageState = { ...this.viewerImageState, ...restored };
      this.noteReaderView();
      this.applyViewerImageState();
      this.paintToolbar();
      return true;
    } finally {
      this._applyingLinkedUpdate = false;
    }
  }

  async downloadCurrentImage() {
    const switchedOff = () => {
      if (!DV.viewerConfig || DV.viewerConfig.allowed("exportImage")) return false;
      this.setStatusText(t("Not saved: saving images was switched off"));
      return true;
    };
    if (switchedOff()) return;
    // currentRenderedImageSrc is only ever set by the <img>-based (server-side) render path -
    // the GPU path (MPR and 2D texture) never touches it, so gating on it alone silently no-ops
    // Save Image whenever GPU mode is active. _getActiveViewportImageSource() checks both.
    if (!this.currentRenderedImageSrc && !this._getActiveViewportImageSource()) return;
    const button = $("#btn-save-image");
    button.prop("disabled", true);
    const name = (this.selectedSeries && this.selectedSeries.seriesDescription) || "viewer-image";
    const asked = this.shownContent();
    const watched = DV.watchPicture(this);
    try {
      const blob = await this.composeViewportImageBlob();
      const why = await watched.outdated();
      if (this.destroyed || switchedOff()) return;
      if (why) {
        this.setStatusText(t("Not saved: {why}", { why }));
        return;
      }
      const now = this.shownContent();
      if (now.series !== asked.series || (!blob && now.image !== asked.image)) {
        this.setStatusText(t("Not saved: the pane shows something else now"));
        return;
      }
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${name}.png`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error(error);
      this.setStatusText(error.message || t("Image export failed"));
    } finally {
      watched.end();
      button.prop("disabled", false);
    }
  }

  downloadCurrentMovie() {
    DVMovieSave.open(this);
  }

  // Save Movie: a multi-frame image, or a 3D pane (movie-save.js says whether one can be made here).
  _updateSaveMovieButton() {
    if (!this.isActivePane) return;
    const offered = typeof DVMovieSave !== "undefined" && DVMovieSave.canSave(this);
    $("#btn-save-movie").toggle(offered).prop("disabled", !offered);
  }

  zoomViewerImage(delta) {
    this.noteReaderView();
    this.viewerImageState.zoom = Math.max(this.zoomBounds.min, Math.min(this.zoomBounds.max, this.viewerImageState.zoom + delta));
    this.applyViewerImageState();
    this._notifyLinkInteraction("zoompan");
  }

  // The selected image's own seriesInstanceUID (not selectedSeries.seriesInstanceUID), since a
  // Key Object Selection's "series" is a reference container whose images actually live in
  // other series.
  getActiveSeriesInstanceUIDForOverride() {
    if (!this.selectedSeries) return null;
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    if (images.length === 0) return null;
    const activeImageIndex = Math.max(0, Math.min(this.selectedSeriesImageIndex, images.length - 1));
    return images[activeImageIndex].seriesInstanceUID;
  }

  // The seriesList entry `id` holding the selected image - this.selectedSeries itself for a
  // normal series, the referenced image's own entry (the right part, if its series is split) for
  // a KOS/PR wrapper. What a W/L change re-warms (refresh/prefetchSeriesForWindowLevelChange).
  // The override itself stays keyed by UID (seriesWindowLevelOverrideSeriesUid): it is cleared
  // whenever the pane selects another seriesList entry (clearViewport), so it can never reach a
  // sibling part, and within a KOS/PR wrapper the UID scope is the long-standing behaviour.
  getActiveSeriesIdForOverride() {
    if (!this.selectedSeries || !this.studyEntry) return null;
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    if (images.length === 0) return null;
    const active = images[Math.max(0, Math.min(this.selectedSeriesImageIndex, images.length - 1))];
    const index = DV.findSeriesIndexForInstance(this.studyEntry.seriesList, active.seriesInstanceUID, active.sopInstanceUID);
    return index >= 0 ? this.studyEntry.seriesList[index].id : null;
  }

  updateWindowLevel(newWindowCenter, newWindowWidth) {
    if (newWindowCenter == null || newWindowWidth == null) return;
    this.autoWindowLevelActive = false;
    this._notifyLinkInteraction("window");
    if (this.mprController && this.mprController.active) {
      this.mprController.setWindowLevel(newWindowCenter, newWindowWidth);
      return;
    }
    const activeSeriesInstanceUID = this.getActiveSeriesInstanceUIDForOverride();
    if (!activeSeriesInstanceUID) return;

    this.seriesWindowLevelOverride = { center: newWindowCenter, width: newWindowWidth };
    this.seriesWindowLevelOverrideSeriesUid = activeSeriesInstanceUID;
    this.windowLevelPresetActiveIndex = this.findMatchingPresetIndex(newWindowCenter, newWindowWidth);
    this.updateWindowLevelPresetToolbar();

    const activeSeriesId = this._slideOwnsPane() ? null : this.getActiveSeriesIdForOverride(); // a slide has no cached renders
    if (activeSeriesId) {
      this.studyStore.refreshCacheStateForWindowLevelChange(activeSeriesId, newWindowCenter, newWindowWidth);
      this.studyStore.prefetchSeriesForWindowLevelChange(this.studyEntry, activeSeriesId, newWindowCenter, newWindowWidth);
    }

    // Returned (settles once the re-render has landed) for applyViewState; other callers ignore it.
    return this.renderCurrentSeriesImage(newWindowCenter, newWindowWidth).catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Window/Level adjustment failed"));
    });
  }

  // Finds a preset in the current windowLevelPresets list matching the given values, so the
  // dropdown's checkmark reflects it. Returns -2 ("custom", no entry highlighted) when nothing
  // matches.
  findMatchingPresetIndex(center, width) {
    const EPSILON = 0.5;
    const index = this.windowLevelPresets.findIndex(
      (preset) => Math.abs(preset.center - center) < EPSILON && Math.abs(preset.width - width) < EPSILON
    );
    return index >= 0 ? index : -2;
  }

  selectWindowLevelPreset(index) {
    if (index === VC_WINDOW_LEVEL_DEFAULT_INDEX || index === VC_WINDOW_LEVEL_AUTO_INDEX) {
      const auto = index === VC_WINDOW_LEVEL_AUTO_INDEX;
      this.autoWindowLevelActive = auto;
      this._givenWindowOf = null;
      if (auto && this.mprController && this.mprController.active) {
        // MPR has no per-image render pass to hook - compute once over the resident volume.
        const source = this._resolveGpuProbeSource();
        const autoWindow = source ? source.renderer.computeAutoWindow(source) : null;
        this.windowLevelPresetActiveIndex = index;
        this.updateWindowLevelPresetToolbar();
        if (autoWindow) this.mprController.setWindowLevel(autoWindow.windowCenter, autoWindow.windowWidth);
        return;
      }
      const activeSeriesId = this.getActiveSeriesIdForOverride();
      if (this.time) this.time.releaseWindow();
      this.seriesWindowLevelOverride = null;
      this.seriesWindowLevelOverrideSeriesUid = null;
      if (auto) {
        // Recompute from scratch - picking Auto again is how a user asks for a fresh window.
        this._autoWindowCache.clear();
        // (A slide's Auto is its first tile's window, below: it waits for no full-quality image.)
        if (!this._openSlideViewport() && !this._resolveGpuProbeSource()) this.setStatusText(t("Auto Window/Level applies once the full-quality image has loaded"));
      }
      this.windowLevelPresetActiveIndex = index;
      this.updateWindowLevelPresetToolbar();
      // A slide: Default and Auto both go back to the window of its first tile (its stored window, else its pixel range).
      const slide = this._openSlideViewport();
      if (slide) {
        slide.setWindow(null, null);
        this._syncSlideWindow();
        return;
      }
      if (activeSeriesId) {
        this.studyStore.refreshCacheStateForWindowLevelChange(activeSeriesId, null, null);
        this.studyStore.prefetchSeriesForWindowLevelChange(this.studyEntry, activeSeriesId, null, null);
      }
      this.renderCurrentSeriesImage().catch((error) => {
        console.error(error);
        this.setStatusText(error.message || t("Window/Level selection failed"));
      });
      return;
    }
    const preset = this.windowLevelPresets[index];
    if (!preset) return;
    this.updateWindowLevel(preset.center, preset.width);
  }

  // Populates/shows the "Preset" dropdown from the currently selected instance's Window/Level
  // presets. Hidden entirely when the instance has fewer than two.
  updateWindowLevelPresetToolbar() {
    if (!this.isActivePane) return;
    const menu = $("#windowlevel-preset-menu");
    menu.empty();

    // Shown for every grayscale image, even with no stored presets - Default and Auto always
    // apply. Color images have no Window/Level at all (see isWindowLevelToolAvailable).
    const selected = this.getSelectedImageInstance();
    const metadata = selected ? this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID) : null;
    if (!selected || vcIsColorImage(metadata)) {
      $("#btn-windowlevel-preset-select").hide();
      return;
    }

    // Default (index -1) is bound to the 0 key, Auto to A, indices 0-8 to 1-9 (see ViewportGrid's
    // _wireKeyboardShortcuts) - shown here as a plain "(n)" suffix so the dropdown
    // itself documents the hotkey rather than requiring a separate help screen.
    const addItem = (index, label) => {
      const isActive = index === this.windowLevelPresetActiveIndex;
      const ownKey = index === VC_WINDOW_LEVEL_DEFAULT_INDEX ? "0"
        : index === VC_WINDOW_LEVEL_AUTO_INDEX ? "A"
        : (index >= 0 && index <= 8 ? String(index + 1) : null);
      const hotkeyDigit = ownKey && DV.viewerConfig ? DV.viewerConfig.keyFor(ownKey) : ownKey;
      const item = $("<li></li>");
      const link = $("<a href='#'></a>")
        .append($('<span class="glyphicon glyphicon-ok"></span>').css("visibility", isActive ? "visible" : "hidden"), " ")
        .append(document.createTextNode(hotkeyDigit ? `${label} (${hotkeyDigit})` : label))
        .on("click", (event) => {
          event.preventDefault();
          this.selectWindowLevelPreset(index);
        });
      item.append(link);
      menu.append(item);
    };

    addItem(VC_WINDOW_LEVEL_DEFAULT_INDEX, t("Default"));
    addItem(VC_WINDOW_LEVEL_AUTO_INDEX, t("Auto"));
    this.windowLevelPresets.forEach((preset, index) => addItem(index, preset.label));

    $("#btn-windowlevel-preset-select").show();
  }

  isCurrentImageSelection(seriesInstanceUID, sopInstanceUID, frameIndex) {
    const active = this.getSelectedImageInstance();
    if (!active) return false;
    if (String(active.seriesInstanceUID || "") !== String(seriesInstanceUID || "")) return false;
    if (String(active.sopInstanceUID || "") !== String(sopInstanceUID || "")) return false;
    return Number(this.selectedFrameIndex) === Number(frameIndex);
  }

  // Whether a lossy 2D picture for this image, read or rendered while the code waited, is no longer to be shown: the
  // pane is gone, the selection moved on, or the pane went into MPR or 3D (a late picture would hide that view's
  // canvas). Every landing of a 2D picture after a wait asks it; leaving MPR draws the pane's current slice again
  // (deactivate).
  _lateLossyPictureUnwanted(selected, frameIndex, frameKey = null) {
    if (frameKey !== null && frameKey !== this._frameKey(selected, frameIndex)) return true; // of content that was replaced meanwhile
    return !!this.destroyed || !!(this.mprController && this.mprController.active) || !this.isCurrentImageSelection(selected.seriesInstanceUID, selected.sopInstanceUID, frameIndex);
  }

  // Same series+instance check as isCurrentImageSelection, but ignoring frame index - for
  // staleness checks where ANY frame within the still-selected instance benefits from the same
  // already-fetched asset (the frame-stack tier's "instance"/cine kind). Requiring the EXACT
  // original frame index to still match, like isCurrentImageSelection does, would wrongly
  // discard a perfectly good, already-fetched stack just because the user scrolled to a
  // different frame of the SAME instance (or cine kept playing) while it was in flight.
  isCurrentImageInstanceSelection(seriesInstanceUID, sopInstanceUID) {
    const active = this.getSelectedImageInstance();
    if (!active) return false;
    if (String(active.seriesInstanceUID || "") !== String(seriesInstanceUID || "")) return false;
    return String(active.sopInstanceUID || "") === String(sopInstanceUID || "");
  }

  // Loosest of the three - is the given series still selected at all, regardless of which
  // image/frame within it. For staleness checks where the whole SERIES benefits from the same
  // already-fetched asset (a real MPR volume, or the frame-stack tier's "series" kind) -
  // requiring one SPECIFIC image to still be selected would wrongly discard an already-fetched
  // volume/stack (and, worse, skip caching it at all - see _loadGpuVolume/_performFrameStackUpgrade)
  // just because the user scrolled to a different image in the same still-relevant series.
  // Checks against the CURRENTLY SELECTED IMAGE's own real seriesInstanceUID, not
  // this.selectedSeries.seriesInstanceUID directly - identical for a normal series (the selected
  // image's series IS this.selectedSeries), but for a Presentation State/KOS reference-list
  // pseudo-series (see _resolveGpuTierSeriesInfo's own doc) this.selectedSeries.seriesInstanceUID
  // is the PR/KOS SOP's own (unrelated) series, so comparing against it would always report
  // "stale" and wrongly abandon (and fail to cache) an otherwise still-relevant volume/stack
  // upgrade for the real series being viewed through the wrapper.
  isCurrentSeriesSelection(seriesInstanceUID) {
    const active = this.getSelectedImageInstance();
    return !!active && String(active.seriesInstanceUID || "") === String(seriesInstanceUID || "");
  }

  // Narrows isCurrentSeriesSelection to one seriesList entry: for a part of a split series (see
  // splitIntoVirtualSeries) the selected image must be one of that part's own instances, since a
  // sibling part shares the UID but not the frame stack. Always true for an unsplit series.
  _isActiveImageInSeriesEntry(seriesInfo) {
    if (!seriesInfo || !seriesInfo.virtual) return true;
    const active = this.getSelectedImageInstance();
    return !!active && (seriesInfo.instances || []).some((inst) => inst.sopInstanceUID === active.sopInstanceUID);
  }

  // What the subtitle calls the images of a key object selection, with a "N/M" suffix when its series has more than one
  // document. null for any other series.
  getSeriesSubtitleKindLabel() {
    if (!this.selectedSeries || !this.selectedSeries.isKosReference) return null;
    const info = this._containerInstanceKindAndList();
    const suffix = info && info.instances.length > 1 ? ` ${this.activeContainerInstanceIndex + 1}/${info.instances.length}` : "";
    return `${t("Key Object Selection")}${suffix}`;
  }

  // "Image 3/40", "Key Image 2/5" (index and count from 1).
  getSeriesSubtitleImageLabel(index, count) {
    const params = { index, count };
    // Of a set the place in it, and the number that the image has in the series.
    const image = this.selectedSeries && this.selectedSeries.volumeSlices ? this.getSelectedImageInstance() : null;
    if (image && image.InstanceNumber) return t("Image {index}/{count} (no. {number})", { ...params, number: image.InstanceNumber });
    return this.selectedSeries && this.selectedSeries.isKosReference ? t("Key Image {index}/{count}", params) : t("Image {index}/{count}", params);
  }

  // The sets of the series that is shown each as a series, or all as one (study-store.js showSeriesWhole): the pane stays at its image.
  showSets(isApart) {
    return this.studyStore.showSeriesWhole(this.studyEntry.studyInstanceUID, this.selectedSeries.seriesInstanceUID, !isApart);
  }

  // The W/L presets of the selected image (its own windows, then the modality's), once per image.
  _refreshWindowLevelPresets(selected) {
    if (this.windowLevelPresetSopInstanceUID === selected.sopInstanceUID) return;
    this.windowLevelPresetSopInstanceUID = selected.sopInstanceUID;
    const instanceMetadata = this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    this.windowLevelPresets = vcGetWindowLevelPresets(instanceMetadata);
    if (this.autoWindowLevelActive) {
      this.windowLevelPresetActiveIndex = VC_WINDOW_LEVEL_AUTO_INDEX;
    } else if (this.seriesWindowLevelOverride && this.seriesWindowLevelOverrideSeriesUid === selected.seriesInstanceUID) {
      this.windowLevelPresetActiveIndex = this.findMatchingPresetIndex(this.seriesWindowLevelOverride.center, this.seriesWindowLevelOverride.width);
    } else {
      this.windowLevelPresetActiveIndex = this.windowLevelPresets.length > 0 ? 0 : -1;
    }
    this.updateWindowLevelPresetToolbar();
  }

  // A pane torn down while a render was in flight (layout change, a window on another screen closing)
  // ends quietly: no render for a destroyed pane, and a GPU renderer disposed mid-upload (rendererDisposed)
  // is not an error for any of the callers that log a failed render.
  async renderCurrentSeriesImage(overrideWindowCenter, overrideWindowWidth) {
    if (this.destroyed) return;
    for (const watch of this.selectionWatches) watch();
    // A slide draws itself (a resize, or any other repaint of this pane): what the new view needs is requested too. A
    // window given here (a W/L preset, a number key, linked W/L, updateWindowLevel) is the slide's window from now on.
    const slide = this._openSlideViewport();
    if (slide) {
      if (overrideWindowCenter != null && overrideWindowWidth != null) slide.setWindow(overrideWindowCenter, overrideWindowWidth);
      slide.relayout();
      return;
    }
    // A slide series whose viewport is not open (its layout still loading, a layout that failed, a source without
    // "wsi"): never the 1x1 path, which would draw one base-level tile as the image.
    if (this._slideOwnsPane()) return;
    // Tile mode draws its own cells; the ordinary 1x1 render below is untouched by it.
    if (this.tileMode && this.tileMode.active) {
      this._renderTileMode(overrideWindowCenter, overrideWindowWidth);
      return;
    }
    const asked = this.getSelectedImageInstance();
    const askedFrame = this.selectedFrameIndex;
    try {
      return await this._renderCurrentSeriesImage(overrideWindowCenter, overrideWindowWidth);
    } catch (error) {
      // !selectedSeries: the pane was reserved (showReserved) while this render was in flight.
      if (this.destroyed || !this.selectedSeries || (error && error.rendererDisposed)) return;
      if (this._paneWindowGone()) return; // closed or reloading: there is nothing to draw on
      // The local viewer's WasmSource refuses a video or an over-size file with a coded error: the pane and the
      // status bar get a plain sentence instead of the technical message. Another source's errors are shown as they are.
      const plain = ViewportController.localLoadFailureText(error);
      if (plain) {
        this.showLoadFailure(plain);
        const replaced = new Error(plain);
        replaced.code = error.code;
        replaced.localLoadFailure = true;
        replaced.cause = error;
        throw replaced;
      }
      // A study that changes while it is open: the pane says which image isn't shown and why, and shows no other.
      if (asked && this.source && typeof this.source.instanceState === "function" && !this._loadAbandoned(error)) {
        console.warn("[viewer] the image could not be drawn", error);
        if (this.mprController.active || (this.tileMode && this.tileMode.active)) return;
        if (this.getSelectedImageInstance() !== asked || this.selectedFrameIndex !== askedFrame) return;
        this._showNotHere(asked, askedFrame, error);
        return;
      }
      throw error;
    }
  }

  static localLoadFailureText(error) {
    const code = error && error.code;
    const brand = window.DVBranding;
    const named = brand && brand.current().name;
    const viewer = named && named !== brand.Branding.name ? named : null; // null: the dcmnorm Viewer
    if (code === "LOCAL_UNSUPPORTED_VIDEO") {
      const params = { viewer, reason: error.reason };
      if (viewer) {
        return error.reason
          ? t("This series is a video, which {viewer} can't play: {reason}. The rest of the study is shown.", params)
          : t("This series is a video, which {viewer} can't play. The rest of the study is shown.", params);
      }
      return error.reason
        ? t("This series is a video, which the dcmnorm Viewer can't play: {reason}. The rest of the study is shown.", params)
        : t("This series is a video, which the dcmnorm Viewer can't play. The rest of the study is shown.");
    }
    if (code === "LOCAL_VIDEO_UNREADABLE") return t("This series is a video, which could not be read: the file is damaged. The rest of the study is shown.");
    if (code === "LOCAL_FILE_TOO_LARGE") return t("This series is too large to open in the browser. The rest of the study is shown.");
    return null;
  }

  // The window that the shown frame of `selected` is to have instead of its own, or null: the reader's for the series, the
  // automatic one once it is known, a presentation state's. currentWindowCenter/Width is the window of the last draw, which
  // may be that frame's own and then is not another frame's.
  askedWindow(selected) {
    const series = this.seriesWindowLevelOverride;
    if (series && this.seriesWindowLevelOverrideSeriesUid === selected.seriesInstanceUID) return { center: series.center, width: series.width };
    const held = this.time && this.time.heldWindow(selected);
    if (held) return held;
    const auto = this.autoWindowLevelActive && this._autoWindowCache.get(this._autoWindowCacheKey(selected));
    if (auto) return { center: auto.windowCenter, width: auto.windowWidth };
    const planned = this.activePresentationStatePlan && this.activePresentationStatePlan.perImage.get(selected.sopInstanceUID);
    if (planned && planned.windowCenter != null && planned.windowWidth != null) return { center: planned.windowCenter, width: planned.windowWidth };
    return this._twoValuesWindow(selected);
  }

  // Whether the shown frame's window was given: by the reader or a presentation state (askedWindow), or by the file. If
  // not, currentWindowCenter/Width is the range of that frame's values, which says nothing about another picture.
  shownWindowIsGiven() {
    const selected = this.getSelectedImageInstance();
    if (!selected) return false;
    return !!(this.askedWindow(selected) || this._fileWindow(selected));
  }

  // The first window that the file gives the shown frame of `selected`, or null.
  _fileWindow(selected) {
    const md = this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    if (!md) return null;
    const groups = [DV.plgFgItem(md.PerFrameFunctionalGroupsSequence, this.selectedFrameIndex || 0), DV.plgFgItem(md.SharedFunctionalGroupsSequence)];
    for (const item of [md, ...groups.map((group) => group && DV.plgFgItem(group.FrameVOILUTSequence))]) {
      const [center] = item ? DV.splitDicomMultiValue(item.WindowCenter) : [];
      const [width] = item ? DV.splitDicomMultiValue(item.WindowWidth) : [];
      if (center != null && width > 0) return { center: Number(center), width: Number(width) };
    }
    return null;
  }

  // What the pane and the toolbar say of the image that is selected.
  _sayImage() {
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    const frameCount = DV.getFrameCountForInstance(images[this.selectedSeriesImageIndex]);
    const seriesLabel = DV.getSeriesDisplayLabel(this.selectedSeries);
    const inTime = this.time ? this.time.imageLine() : null;
    const subtitleParts = [
      this.getSeriesSubtitleKindLabel() || t("Series {number}", { number: this.selectedSeries.seriesNumber || this.seriesIndex + 1 }),
      inTime || this.getSeriesSubtitleImageLabel(this.selectedSeriesImageIndex + 1, images.length),
    ];
    if (frameCount > 1 && !inTime) {
      subtitleParts.push(t("Frame {index}/{count}", { index: this.selectedFrameIndex + 1, count: frameCount }));
    }
    this._setHud(seriesLabel, subtitleParts.join(" · "));
    if (this.viewerToolMode === "browse") {
      this.setViewerToolMode(this.getDefaultToolMode());
    } else if (this.viewerToolMode === "window" && !this.isWindowLevelToolAvailable()) {
      // Landed on a color image (e.g. scrolled from a grayscale image into a color one within
      // the same series) while Window/Level was active - that tool no longer applies, so fall
      // back the same way exiting MPR/losing any other tool's applicability would.
      this.setViewerToolMode(this.getDefaultToolMode());
    }
    // Unconditional, not just on the mode-transition branches above: a series can mix color
    // and grayscale instances (or - for a single multiframe instance - simply wasn't
    // re-evaluated since the series was first selected), so the Window/Level button's
    // availability can change on every image/frame navigation even while viewerToolMode itself
    // stays "scroll"/"zoom"/"pan" the whole time. setViewerToolMode() above already repaints
    // this when it fires; this covers every OTHER case.
    this._syncToolbarForToolMode();
    this.updateMultiframeControls();
    this.updateViewerToolControls();
  }

  async _renderCurrentSeriesImage(overrideWindowCenter, overrideWindowWidth) {
    if (!this.selectedSeries) return;
    // Measures this call's own start-to-paint time (cache hit or cold WS round trip alike),
    // reported unconditionally in finishRenderUi() below as the study's most recent Image timing
    // - see StudyStore.recordImageRenderTiming. Every render updates it (initial view, scroll,
    // window/level drag), same spirit as the per-instance lastRenderMs/lastWaitMs tooltip.
    const imageRenderStartedAt = performance.now();
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    if (images.length === 0) {
      return;
    }
    if (this._shownWasRemoved) {
      this._blankPicture();
      this._sayNotHere(t("The image that was shown here was removed from the study"), "removed");
      this._setHud(DV.getSeriesDisplayLabel(this.selectedSeries), t("Series {number}", { number: this.selectedSeries.seriesNumber || this.seriesIndex + 1 }));
      return;
    }
    if (this.selectedSeriesImageIndex < 0 || this.selectedSeriesImageIndex >= images.length) {
      this.selectedSeriesImageIndex = 0;
    }

    const selected = images[this.selectedSeriesImageIndex];
    if (this._isLocalVideo(selected) && DVPaneVideo.needsOpen(this.source, selected.studyInstanceUID, selected)) {
      // Its frames are only known once its stream has been read.
      const series = this.selectedSeries;
      const declared = DV.getFrameCountForInstance(selected);
      await this.studyStore.openVideo(this.studyEntry, selected);
      if (this.destroyed || this.selectedSeries !== series || this.getSelectedImageInstance() !== selected) return;
      // Stepping back from the next instance goes to the last frame, which is another one now.
      if (declared > 1 && this.selectedFrameIndex === declared - 1) this.selectedFrameIndex = DV.getFrameCountForInstance(selected) - 1;
      this.applyDefaultFrameRateForSelection();
    }
    const frameCount = DV.getFrameCountForInstance(selected);
    if (this.selectedFrameIndex < 0 || this.selectedFrameIndex >= frameCount) {
      this.selectedFrameIndex = 0;
    }
    // Keep the lossy-prefetch window centered on where the user is, at most every 150 ms.
    const nowMs = performance.now();
    if (this.studyEntry && (!this._lastWindowSlideAt || nowMs - this._lastWindowSlideAt > 150)) {
      this._lastWindowSlideAt = nowMs;
      // The active pane only: the window follows the study's lead pane (ViewportGrid._recomputeStudyVisibility), and
      // another pane rendering last must not take the prefetch focus from it.
      if (this.isActivePane) this.studyStore.slidePrefetchWindow(this.studyEntry.studyInstanceUID, this.seriesIndex, this.selectedSeriesImageIndex, this.selectedFrameIndex);
    }

    this._refreshWindowLevelPresets(selected);

    const asked = overrideWindowCenter == null && overrideWindowWidth == null ? this.askedWindow(selected) : null;
    const effectiveWindowCenter = asked ? asked.center : overrideWindowCenter;
    const effectiveWindowWidth = asked ? asked.width : overrideWindowWidth;

    const requestFrameIndex = this.selectedFrameIndex;
    const cacheKey = DV.getFrameCacheKey(selected.sopInstanceUID, this.selectedFrameIndex, effectiveWindowCenter, effectiveWindowWidth);
    const hasWindowOverride = effectiveWindowCenter != null && effectiveWindowWidth != null;
    const canUseOpfsCache = !hasWindowOverride;

    const shownKey = this._frameKey(selected, requestFrameIndex);
    this.shownSopInstanceUID = selected.sopInstanceUID;
    if (this._opening && (this._opening.sop !== selected.sopInstanceUID || requestFrameIndex > 0)) this._endOpening();
    if (DV.studyArrival) DV.studyArrival.viewChanged();

    if (this._opening && this._opening.waits) {
      this._blankPicture();
      this.waitsForImage = true;
      this._setHud(DV.getSeriesDisplayLabel(this.selectedSeries), "");
      return;
    }

    const finishRenderUi = ({ drawn = true } = {}) => {
      this._sayImage();
      if (drawn) this.studyStore.recordImageRenderTiming(this.studyEntry.studyInstanceUID, Math.round(performance.now() - imageRenderStartedAt));
    };

    // Not here (yet), or failed: the pane says which image and why, and shows no other in its place. It is drawn when the
    // study tells that it came (arrivalChanged).
    const ofChangingStudy = !!this.source && typeof this.source.instanceState === "function";
    const state = ofChangingStudy ? this.source.instanceState(selected.studyInstanceUID, selected.sopInstanceUID) : null;
    const undecoded = !!(state && state.error && state.error.frameIndex === requestFrameIndex);
    if (undecoded || !this.studyStore.imageArrived(selected, requestFrameIndex)) {
      this._showNotHere(selected, requestFrameIndex);
      finishRenderUi({ drawn: false });
      return;
    }
    this._hideNotHere();
    // Called before anything is waited for: the image shown until now goes first, and the pane names the one it waits for.
    // Not between the frames of a loop, where each stays until the next is drawn.
    const blankFirst = () => {
      if (!ofChangingStudy || this._drawnKey === shownKey || this.playbackTimer) return;
      this._blankPicture();
      finishRenderUi({ drawn: false });
    };

    // Auto-progressive (see decision #9's redefinition): server-side render is always the fast,
    // immediate baseline below - the GPU texture path (studies.imageTexture, or a resident
    // volume for a volumetric series) is a BACKGROUND upgrade scheduled after a successful server
    // render lands (see _scheduleGpuUpgrade, called from each of the three server-side landing
    // points below), never an upfront choice. Two per-instance safety exceptions always stay on
    // the server-side path regardless of GPU eligibility: an instance with a DICOM overlay
    // plane that the source can't give apart (see vcHasOverlayPlane) and
    // a color instance eligible for the server's own byte-for-byte JPEG-Baseline passthrough
    // instead (strictly cheaper than a GPU texture for that one case - see
    // vcColorPassthroughEligible's own doc). Every OTHER color instance IS GPU-eligible.
    const instanceMetadataForGpuCheck = this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    const gpuUpgradeEligible =
      DV.resolveGpuRenderMode() &&
      !vcHasOverlayPlane(instanceMetadataForGpuCheck, this.source) &&
      !vcColorPassthroughEligible(instanceMetadataForGpuCheck, this.source);
    const lossySourceSyntax = DV.lossySourceSyntax(instanceMetadataForGpuCheck);

    // ?render=client: QA escape hatch - skip the server-first paint entirely and go straight to
    // the GPU path, same as this whole function used to unconditionally do, and the same meaning
    // MprController.activate() now gives the same override.
    if (gpuUpgradeEligible && DV.getGpuRenderModeOverride() === true) {
      return this._renderCurrentSeriesImageViaGpu({
        selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, finishRenderUi,
        lossySourceSyntax,
      });
    }

    // Already-warm fast path: if this series' volume is already resident in this pane's GPU
    // renderer (a previous background upgrade landed - from plain 2D browsing OR a real MPR
    // activation earlier this session; getOrBuildVolume's server-side resident cache means
    // either path warms the other), redraw this instance's own native slice through it directly
    // - zero network, the same scroll fluidity MPR itself has, without waiting on another texture
    // fetch per slice.
    // Real home series, not this.selectedSeries directly - see _resolveGpuTierSeriesInfo's own
    // doc (a Presentation State/KOS reference-list pseudo-series' own seriesInstanceUID is never
    // the real series a resident volume was actually uploaded under).
    const residentCheckSeriesInfo = this._resolveGpuTierSeriesInfo(selected);
    const asWindowed = { windowCenter: effectiveWindowCenter, windowWidth: effectiveWindowWidth, lossySourceSyntax };
    if (gpuUpgradeEligible && this._drawFromVolume(selected, residentCheckSeriesInfo, asWindowed)) {
      finishRenderUi();
      return;
    }

    // Same already-warm idea, for the frame-stack tier (see _performFrameStackUpgrade): a
    // non-MPR-eligible multi-image series or a multiframe instance whose stack already landed
    // from a previous background upgrade redraws the resident texture array directly - zero
    // network per slice/frame, matching the volume fast path above.
    if (gpuUpgradeEligible) {
      // Real home series, not this.selectedSeries directly - see _resolveGpuTierSeriesInfo's own
      // doc. Harmless to recompute even for the "instance" stack kind (unused in that branch).
      const stackSeriesInfo = this._resolveGpuTierSeriesInfo(selected);
      let stackLayer = this._resolveStackLayerIfResident(selected, requestFrameIndex, stackSeriesInfo);
      const renderer = this.mprController.gpuRenderer;
      if (stackLayer != null) {
        // The rest of a stack still uploading follows the reader's scroll.
        renderer.prioritizeStackLayer(stackLayer);
      } else if (renderer && renderer.stackTexture) {
        // This stack is current but still uploading and this layer isn't in yet: it goes
        // up next and is drawn as soon as it lands (a few ms) - sooner than any lossy render, and
        // on a hot open the lossy frames were purged when the stack was first cached anyway.
        // A slab stack's layer may still be on the network: its slab is asked for next, the
        // lossy frame paints meanwhile, and the settle upgrade draws the layer once it lands.
        const pendingLayer = this._resolveStackLayer(selected, requestFrameIndex, stackSeriesInfo);
        if (pendingLayer != null && typeof renderer.isStackLayerLocal === "function" && !renderer.isStackLayerLocal(pendingLayer)) {
          renderer.prioritizeStackLayer(pendingLayer);
        } else if (pendingLayer != null) {
          blankFirst();
          const landed = await renderer.whenStackLayerUploaded(pendingLayer);
          if (!this.isCurrentImageSelection(selected.seriesInstanceUID, selected.sopInstanceUID, requestFrameIndex)) return;
          if (landed) stackLayer = this._resolveStackLayerIfResident(selected, requestFrameIndex, stackSeriesInfo);
        }
      }
      if (stackLayer != null && renderer && renderer.stackTexture) {
        this._drawFromStack(selected, stackLayer, asWindowed);
        finishRenderUi();
        return;
      }
    }

    // Same already-warm idea, for the single-frame tier: if THIS exact instance/frame's texture
    // is already uploaded to this pane's renderer (from an earlier lossless upgrade), a
    // window/level-only change needs nothing more than a local redraw with new shader uniforms -
    // the uploaded texture is unwindowed raw data, entirely unaffected by W/L (see
    // gpu-volume-renderer.js's own class doc). Unlike the volume/stack tiers above, the
    // single-frame tier has no separate "is the whole series' shared asset resident" concept to
    // check (every distinct image is its own independent texture) - but a pure W/L change never
    // changes WHICH image/frame is needed, only how it's drawn, so comparing frameKey directly
    // is exactly the right (and cheapest - no OPFS read, just a string compare) check. Without
    // this, EVERY window/level drag against an already-upgraded single image fell all the way
    // through to the lossy path below (nothing else re-checks _gpuFrameTextureKey until the
    // settle-debounced upgrade fires ~400ms later) - a lossy-then-lossless flash on every single
    // W/L adjustment, even though the texture that redraw needs was already sitting right there.
    //
    // Not routed through _renderCurrentSeriesImageViaGpu: nothing has to be fetched or waited for.
    if (gpuUpgradeEligible && this._drawFromFrameTexture(selected, requestFrameIndex, asWindowed)) {
      finishRenderUi();
      return;
    }

    // Neither of the above matched (nothing uploaded to THIS pane's own GPU renderer yet for
    // this selection) - but the lossless asset might already be sitting in OPFS cache (warmed
    // by the background lossless-prefetch queue, or an earlier visit to this series this
    // session - see study-store.js's enqueueSeriesForLosslessPrefetch). Only worth checking on
    // the very FIRST render of a freshly-opened series (_freshSeriesSelection, the same flag
    // _dispatchGpuUpgrade consumes below): every subsequent render of the SAME series either
    // already hit one of the "already uploaded" fast paths above, or is a genuinely new fetch
    // the settle-debounced upgrade further down will handle - checking OPFS on EVERY scroll
    // tick would reintroduce exactly the per-tick overhead Phase 2's server-first design exists
    // to avoid. cacheOnly means this never blocks on a network round trip - a genuine cache miss
    // falls through exactly as before, leaving _freshSeriesSelection untouched for
    // _dispatchGpuUpgrade to consume normally.
    //
    // That "only the series' first image" reasoning holds for the volume/stack tiers (ONE shared
    // asset for the whole series - once resident, the "already uploaded" fast paths above cover
    // every OTHER image for free) but not for the single-frame tier: each image's lossless
    // texture is independent, so a freshly-scrolled-to single-frame image was NEVER covered by
    // those fast paths and, without a check here, always painted lossy first even when its own
    // texture was already sitting in OPFS - background-prefetched, cached from an earlier visit,
    // or (see study-store.js's losslessUnavailableKeys) queued as a per-image fallback for a
    // multi-image series whose shared stack can never be built (mismatched Rows/Columns - common
    // for DX/CR). So the single-frame case gets its own check below, on EVERY render, not just
    // the series' first - deliberately NOT extended to the volume/multiframe-instance-stack tiers
    // (a CT series or cine loop can have hundreds of images/frames, exactly the rapid-scroll case
    // the per-tick-overhead concern above is about); a multi-image DX/CR-style series is small
    // enough that an extra local cache check per scroll tick doesn't reintroduce that cost, and
    // never flashing lossy over data already in hand is worth it.
    if (!this.studyStore.seriesImageCache[cacheKey] || gpuUpgradeEligible) blankFirst();
    if (gpuUpgradeEligible && this._freshSeriesSelection) {
      const handledFromCache = await this._performGpuUpgrade(
        selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax, { cacheOnly: true }
      );
      if (this.destroyed) return;
      if (handledFromCache) {
        this._freshSeriesSelection = false;
        finishRenderUi();
        return;
      }
    }
    if (
      gpuUpgradeEligible &&
      !this._freshSeriesSelection &&
      DV.getFrameCountForInstance(selected) <= 1 &&
      !(residentCheckSeriesInfo && DV.MprController.drawsImagesFromVolume(residentCheckSeriesInfo))
    ) {
      const handledFromCache = await this._performGpuUpgrade(
        selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax, { cacheOnly: true }
      );
      if (this.destroyed) return;
      if (handledFromCache) {
        finishRenderUi();
        return;
      }
    }

    // The source holds the files themselves (the local viewer's WasmSource: `textureFirst`): the stored image is
    // drawn from its texture as the first and only paint - no lossy render first, no upgrade after. The render action
    // below is only the fallback where the texture can't be drawn (it failed), and then no GPU upgrade follows it.
    let storedImageFailed = false;
    if (gpuUpgradeEligible && this.drawsStoredImageDirectly()) {
      const outcome = await this._renderStoredImage(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax);
      if (outcome === true) {
        if (!this.destroyed) finishRenderUi();
        return;
      }
      // Superseded by a newer selection (its own render draws it), or a series texture still landing draws it.
      if (outcome === null) return;
      storedImageFailed = true;
    }

    if (this.studyStore.seriesImageCache[cacheKey]) {
      const cached = this.studyStore.seriesImageCache[cacheKey];
      if (this._lateLossyPictureUnwanted(selected, requestFrameIndex)) return;
      // An entry the prefetch (or an earlier paint) read from OPFS is a browser-cache image, like the OPFS path below.
      this.setViewerImageSource(cached.imageSrc, cached.mimeType, { lossySourceSyntax, passthrough: cached.passthrough, paintSource: cached.origin === "opfs" ? "opfs" : "memory" });
      this.applyPresentationStateVisualsForCurrentImage(selected);
      this.currentWindowCenter = cached.windowCenter;
      this.currentWindowWidth = cached.windowWidth;
      finishRenderUi();
      if (gpuUpgradeEligible && !storedImageFailed) this._dispatchGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax);
      return;
    }

    if (canUseOpfsCache) {
      this.studyStore.setInstanceFrameInFlight(selected, requestFrameIndex, true);
      const cachedFrame = await DV.opfsCache.get(
        selected.studyInstanceUID,
        selected.seriesInstanceUID,
        selected.sopInstanceUID,
        requestFrameIndex
      );
      if (this.destroyed) return;
      if (cachedFrame) {
        if (!(cachedFrame.dataBytes instanceof Uint8Array) || cachedFrame.dataBytes.length === 0) {
          this.studyStore.setInstanceFrameInFlight(selected, requestFrameIndex, false);
          throw new Error("Cached frame payload is missing binary data");
        }
        this.studyStore.markInstanceFrameCached(selected, requestFrameIndex);
        const imageSrc = URL.createObjectURL(new Blob([cachedFrame.dataBytes], { type: cachedFrame.mimeType }));
        this.studyStore.seriesImageCache[cacheKey] = {
          origin: "opfs",
          imageSrc,
          mimeType: cachedFrame.mimeType,
          windowCenter: cachedFrame.windowCenter,
          windowWidth: cachedFrame.windowWidth,
          passthrough: cachedFrame.passthrough,
        };
        if (this._lateLossyPictureUnwanted(selected, requestFrameIndex)) return;
        this.setViewerImageSource(imageSrc, cachedFrame.mimeType, { lossySourceSyntax, passthrough: cachedFrame.passthrough, paintSource: "opfs" });
        this.applyPresentationStateVisualsForCurrentImage(selected);
        this.currentWindowCenter = cachedFrame.windowCenter;
        this.currentWindowWidth = cachedFrame.windowWidth;
        finishRenderUi();
        if (gpuUpgradeEligible && !storedImageFailed) this._dispatchGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax);
        return;
      }
    }

    const viewport = this.getViewportSize();

    const renderPayload = {
      studyInstanceUID: selected.studyInstanceUID,
      seriesInstanceUID: selected.seriesInstanceUID,
      sopInstanceUID: selected.sopInstanceUID,
      frameIndex: this.selectedFrameIndex,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      format: "jpeg",
    };

    if (hasWindowOverride) {
      renderPayload.windowCenter = effectiveWindowCenter;
      renderPayload.windowWidth = effectiveWindowWidth;
    }

    Object.assign(renderPayload, vcWithoutPlanes(this.source));

    this.studyStore.setInstanceFrameInFlight(selected, requestFrameIndex, true);

    // Interactive: the server's work scheduler runs it ahead of prefetch and texture builds. A pane
    // only ever needs its newest frame, so a previous one still waiting in the server's queue is
    // cancelled - scrolling quickly then costs one render per settled position, not one per tick.
    renderPayload.priority = "interactive";
    const renderKey = `${selected.sopInstanceUID}:${requestFrameIndex}`;
    if (this._queuedRender && this._queuedRender.key !== renderKey) {
      this.source.cancel([this._queuedRender.requestId]);
    }
    let response;
    try {
      const pendingRender = this.source.wsRequest("studies.render", renderPayload);
      this._queuedRender = { key: renderKey, requestId: pendingRender.requestId };
      response = await pendingRender;
    } catch (error) {
      this.studyStore.setInstanceFrameInFlight(selected, requestFrameIndex, false);
      // Superseded by a newer frame in this pane (see above) - not a failure, nothing to show.
      if (error && error.code === "CANCELLED") return;
      this.studyStore.markInstanceFrameFailed(selected, requestFrameIndex);
      throw error;
    } finally {
      if (this._queuedRender && this._queuedRender.key === renderKey) this._queuedRender = null;
    }

    if (!(response.dataBytes instanceof Uint8Array) || response.dataBytes.length === 0) {
      this.studyStore.markInstanceFrameFailed(selected, requestFrameIndex);
      throw new Error("Render response did not include binary frame data");
    }
    const imageSrc = URL.createObjectURL(new Blob([response.dataBytes], { type: response.mimeType }));

    this.studyStore.markInstanceFrameCached(selected, requestFrameIndex);
    this.studyStore.seriesImageCache[cacheKey] = {
      imageSrc: imageSrc,
      mimeType: response.mimeType,
      windowCenter: response.windowCenter || null,
      windowWidth: response.windowWidth || null,
      passthrough: response.passthrough,
    };

    // Persist without holding up the paint - the frame is already in the memory cache above.
    if (canUseOpfsCache && !this.studyStore.closed) {
      DV.opfsCache.set(
        selected.studyInstanceUID,
        selected.seriesInstanceUID,
        selected.sopInstanceUID,
        requestFrameIndex,
        response
      ).catch((error) => console.warn("[viewer] OPFS frame cache write failed", error));
    }

    if (this._lateLossyPictureUnwanted(selected, requestFrameIndex, shownKey)) return;

    // The window of the picture shown, set only once it is: a late answer must not leave MPR's next window drag
    // starting from these 2D values.
    this.currentWindowCenter = response.windowCenter || null;
    this.currentWindowWidth = response.windowWidth || null;
    this.setViewerImageSource(imageSrc, response.mimeType, { lossySourceSyntax, passthrough: response.passthrough, paintSource: "server" });
    this.applyPresentationStateVisualsForCurrentImage(selected);
    finishRenderUi();
    if (gpuUpgradeEligible && !storedImageFailed) this._dispatchGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax);
  }

  // Consumes _freshSeriesSelection (see clearViewport's own doc and this field's own comment in
  // the constructor) - the very first successful server-side render of a newly-opened series
  // fires its background GPU upgrade IMMEDIATELY, not on the usual settle timer, since there's
  // no rapid-scroll gesture to damp yet and a whole-series volume/stack upgrade is valuable
  // regardless of which image within it happened to be the first one shown. Every subsequent
  // render in the SAME series (scrolling, W/L drags) goes back through the normal debounced
  // path. Called from each of the three server-side landing points in renderCurrentSeriesImage.
  _dispatchGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax) {
    if (this._freshSeriesSelection) {
      this._freshSeriesSelection = false;
      this._performGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax).catch((error) => {
        if (!this.isCurrentImageSelection(selected.seriesInstanceUID, selected.sopInstanceUID, requestFrameIndex)) return;
        console.warn("[viewer] immediate GPU upgrade failed, staying on server-side render", error);
      });
      return;
    }
    this._scheduleGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax);
  }

  // Debounced trigger for the background GPU upgrade (see GPU_UPGRADE_SETTLE_MS) - called from
  // _dispatchGpuUpgrade for every render after a series' first. Clears any upgrade still pending
  // for a PREVIOUS selection before scheduling this one, so a rapid continuous scroll never fires
  // more than the ONE upgrade attempt for whatever the user actually settles on - every
  // intermediate slice flown past during the scroll itself never triggers anything beyond the
  // already-fast server render above.
  _scheduleGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax) {
    if (this._gpuUpgradeTimer) {
      this.win.clearTimeout(this._gpuUpgradeTimer);
      this._gpuUpgradeTimer = null;
    }
    this._gpuUpgradeTimer = this.win.setTimeout(() => {
      this._gpuUpgradeTimer = null;
      this._performGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax).catch((error) => {
        if (!this.isCurrentImageSelection(selected.seriesInstanceUID, selected.sopInstanceUID, requestFrameIndex)) return;
        console.warn("[viewer] background GPU upgrade failed, staying on server-side render", error);
      });
    }, GPU_UPGRADE_SETTLE_MS);
  }

  // Fires once the settle timer above elapses without being superseded. Decides the tier (real
  // MPR-eligible volume > frame-stack for a multiframe instance or non-MPR-eligible multi-image
  // series > today's existing single-frame texture, in that priority order - see the frame-stack
  // plan's own "Eligibility/priority" section) and applies it silently, the same "landed, no
  // visible interruption" contract MPR's own activate()/_loadGpuVolume upgrade has.
  // isCurrentImageSelection is re-checked before touching anything and again after every async
  // step, so a selection that changed while this was in flight is discarded, not applied.
  //
  // cacheOnly (default false): when true, never falls back to a network fetch - each tier
  // returns immediately on a local-cache miss instead. Used by renderCurrentSeriesImage's own
  // early "is the lossless asset already available locally" attempt (see
  // renderCurrentSeriesImage's cache-only early-render block (the `gpuUpgradeEligible && this._freshSeriesSelection` check)) so a series/instance already warmed by the background
  // lossless-prefetch queue (or a previous visit this session) renders straight to lossless,
  // with no visible lossy-then-lossless flash - never blocking on a network round trip to find
  // out. Returns a boolean ONLY meaningful when cacheOnly is true (true = drew from cache, false
  // = nothing local to draw, caller should fall through to the lossy path); ignored by every
  // other (silent, network-fetch-eligible) caller of this method.
  // The stored image drawn directly (a `textureFirst` source: the local viewer). The first render of a series
  // starts its shared texture (volume, or the instance's / series' frame stack) in the background, as the upgrade
  // from a lossy render does; that draws the image current when it lands, and every later image is drawn from it by the
  // resident fast paths above. Until then each image is drawn from its own texture, decoded from the local file - the
  // same pixels, lossless where the file is - so nothing waits for the whole series. The pane keeps what it shows
  // (the placeholder, or the previous image) until the texture is drawn.
  // -> true: drawn; null: superseded (a newer selection's render draws); false: the texture failed (render instead).
  // An image drawn from what the pane's renderer holds, with nothing to fetch or to wait for: from the series' volume, from
  // its layer of the stack, or from its own texture. Each draws at the pane's size and says whether it did. The window
  // (`windowCenter`, `windowWidth`) is the texture's own where none is given.
  _drawFromVolume(selected, seriesInfo, { windowCenter, windowWidth, lossySourceSyntax }) {
    if (!this.mprController.isResidentVolumeFor(seriesInfo)) return false;
    const applied = this.mprController.drawInstanceAsPlaneFromVolume(seriesInfo, selected.sopInstanceUID, windowCenter, windowWidth);
    if (!applied) return false;
    this._showDrawn(selected, applied, applied, lossySourceSyntax);
    return true;
  }

  _drawFromStack(selected, layer, { windowCenter, windowWidth, lossySourceSyntax }) {
    const renderer = this.mprController.gpuRenderer;
    const defaults = renderer.stackLayerDefaults(layer);
    const drawWindow = {
      windowCenter: windowCenter != null ? windowCenter : defaults.windowCenter,
      windowWidth: windowWidth != null ? windowWidth : defaults.windowWidth,
    };
    renderer.resize();
    renderer.drawStackFrame({ layer, zoom: this._gpuFrameFitZoom(renderer, renderer.stackMeta), centred: true, ...drawWindow });
    this._showDrawn(selected, drawWindow, renderer.stackMeta, lossySourceSyntax);
  }

  _drawFromFrameTexture(selected, frameIndex, { windowCenter, windowWidth, lossySourceSyntax }) {
    const renderer = this.mprController.gpuRenderer;
    if (this._gpuFrameTextureKey !== this._frameKey(selected, frameIndex) || !renderer || !renderer.frameTexture) return false;
    const { frameMeta } = renderer;
    const drawWindow = {
      windowCenter: windowCenter != null ? windowCenter : frameMeta.defaultWindowCenter,
      windowWidth: windowWidth != null ? windowWidth : frameMeta.defaultWindowWidth,
    };
    renderer.resize();
    renderer.drawFrame({ zoom: this._gpuFrameFitZoom(renderer, frameMeta), centred: true, ...drawWindow });
    this._showDrawn(selected, drawWindow, frameMeta, lossySourceSyntax);
    return true;
  }

  // What one of these drew is what the pane shows now.
  _showDrawn(selected, { windowCenter, windowWidth }, { lossless, downsampled }, lossySourceSyntax) {
    this.showGpuCanvas();
    this.applyViewerImageState();
    this.applyPresentationStateVisualsForCurrentImage(selected);
    this.currentWindowCenter = windowCenter != null ? windowCenter : null;
    this.currentWindowWidth = windowWidth != null ? windowWidth : null;
    this.updateQualityHud(DV.classifyDisplayQuality({ mode: "client", lossless, downsampled, sourceIsLossy: !!lossySourceSyntax }));
  }

  async _renderStoredImage(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax) {
    const stillCurrent = () => this.isCurrentImageSelection(selected.seriesInstanceUID, selected.sopInstanceUID, requestFrameIndex);
    if (this._freshSeriesSelection) {
      this._freshSeriesSelection = false;
      this._startSeriesTexture(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax);
    }
    try {
      const drawn = await this._renderCurrentSeriesImageViaGpu({
        selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, finishRenderUi: () => {}, lossySourceSyntax,
      });
      // false only when the selection moved on, or the pane went into MPR or 3D, meanwhile: a load that lost the frame
      // slot while its image was still the wanted one loaded again, or threw.
      return drawn ? true : null;
    } catch (error) {
      if (this.destroyed || (error && error.rendererDisposed)) throw error;
      if (!stillCurrent()) return null;
      console.warn("[viewer] the stored image's texture did not load, rendering it instead", error);
      return false;
    }
  }

  _startSeriesTexture(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax) {
    if (!this._hasSeriesTexture(selected)) return;
    this._seriesTextureAskedFor = this._seriesTextureKey(selected);
    this._performGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax).catch((error) => {
      if (!this.destroyed && this.isCurrentSeriesSelection(selected.seriesInstanceUID)) {
        console.warn("[viewer] the series texture did not load, drawing each image from its own", error);
      }
    });
  }

  _seriesTextureKey(selected) {
    return this._paneStackKey(DV.getFrameCountForInstance(selected) > 1 ? "instance" : "series", selected, this._resolveGpuTierSeriesInfo(selected) || this.selectedSeries);
  }

  // Whether all that a texture for more than one image is made of is here: the instance's own frames, or the whole series.
  _seriesTextureArrived(selected, seriesInfo) {
    if (DV.getFrameCountForInstance(selected) > 1) return this.studyStore.imageArrived(selected);
    return !seriesInfo || this.studyStore.seriesArrived(selected.studyInstanceUID, seriesInfo);
  }

  // Whether _performGpuUpgrade would load one texture for more than this image (a volume or a frame stack).
  _hasSeriesTexture(selected) {
    const seriesInfo = this._resolveGpuTierSeriesInfo(selected);
    if (!seriesInfo || !this._seriesTextureArrived(selected, seriesInfo)) return false;
    if (DV.MprController.drawsImagesFromVolume(seriesInfo)) return true;
    if (DV.getFrameCountForInstance(selected) > 1) return true;
    return DV.getSeriesImageInstances(seriesInfo).length > 1 && seriesInfo.stackEligible !== false;
  }

  // Resolves the REAL home series `selected` belongs to - identical to `this.selectedSeries` for
  // a normal series selection (literally the same reference, since _selectSeriesIndex sets
  // this.selectedSeries = studyEntry.seriesList[index]), but for a Key
  // Object Selection reference-list pseudo-series (renderFirstSeriesKos - a
  // synthetic wrapper substituting its own `instances` with resolved cross-reference images,
  // `isKosReference`) `this.selectedSeries.seriesInstanceUID` is
  // the KOS SOP's OWN series - never any referenced image's actual home series, and the
  // wrapper's `instances` can even span multiple different real series. GPU-tier eligibility and
  // cache-key decisions need the REAL series identity: using the wrapper's own (fake, for this
  // purpose) identity computes a cache key nothing was ever cached under, guaranteeing a miss -
  // and a full lossy-then-lossless reload - even when the real series' volume/stack texture is
  // already cached from ordinary browsing of the exact same images.
  // By SOP as well as UID: with a split series (splitIntoVirtualSeries) several entries share a
  // UID, and the one actually holding the image is the one whose stack/eligibility applies.
  _resolveGpuTierSeriesInfo(selected) {
    if (!selected || !this.studyEntry) return null;
    const seriesList = this.studyEntry.seriesList || [];
    const index = DV.findSeriesIndexForInstance(seriesList, selected.seriesInstanceUID, selected.sopInstanceUID);
    return index >= 0 ? seriesList[index] : null;
  }

  // Volume tier of _performGpuUpgrade (an MPR-eligible series): the series' shared resident volume,
  // drawn as the current instance's plane. Server errors (incl. VOLUME_UNSUPPORTED) propagate to
  // the caller, which falls back to the frame-stack tier.
  async _performVolumeUpgrade(seriesInfo, effectiveWindowCenter, effectiveWindowWidth, cacheOnly) {
    // Same resident-volume mechanism (and server-side cache) MPR's own activate() uses -
    // opening a series here first and later entering real MPR (or vice versa) never double-
    // builds. gpuCaps must be set before _loadGpuVolume can fetch - normally seeded by
    // activate(), which never ran for this pane if the user hasn't entered MPR this session.
    this.mprController.gpuCaps = DV.probeGpuTextureCapabilities();
    const volumeMeta = await this.mprController._loadGpuVolume(seriesInfo, {
      // Series-scoped, not image/frame-scoped: every image in an MPR-eligible series shares
      // the SAME resident volume, so scrolling to a different image within it (while this
      // fetch/upload is in flight) must not abandon the upgrade - see
      // isCurrentSeriesSelection's own doc for what an over-narrow check here used to cost
      // (both the draw AND the OPFS caching of an already-fetched, still-useful volume).
      isStillRelevant: () => this.isCurrentSeriesSelection(seriesInfo.seriesInstanceUID),
      // Draws whatever instance/window is CURRENT at the moment the upload actually lands, not
      // whatever was selected when the upgrade was first scheduled - the user may well have
      // scrolled further (within the same settle-debounced attempt) or adjusted W/L while this
      // was in flight.
      draw: () => {
        // The pane went into MPR or 3D while this was in flight: the volume is theirs now and they draw it (a
        // 2D slice drawn here landed over the first 3D frame).
        if (this.mprController.active) return;
        const currentSelected = this.getSelectedImageInstance();
        if (!currentSelected) return;
        // The window asked for, else the volume's, as every later slice is drawn: that of the last draw may be one image's
        // own range.
        const asked = this.askedWindow(currentSelected) || {};
        const applied = this.mprController.drawInstanceAsPlaneFromVolume(seriesInfo, currentSelected.sopInstanceUID, asked.center, asked.width);
        if (!applied) return;
        this.showGpuCanvas();
        this.applyViewerImageState();
        this.applyPresentationStateVisualsForCurrentImage(currentSelected);
        this.currentWindowCenter = applied.windowCenter;
        this.currentWindowWidth = applied.windowWidth;
        // Badge already updated by _applyGpuVolumeTexture itself (checks the whole series for
        // a lossy source transfer syntax, same as MPR) - no need to duplicate here.
      },
      cacheOnly,
    });
    return !!volumeMeta;
  }

  async _performGpuUpgrade(selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax, { cacheOnly = false } = {}) {
    if (!this.isCurrentImageSelection(selected.seriesInstanceUID, selected.sopInstanceUID, requestFrameIndex)) return false;
    const seriesInfo = this._resolveGpuTierSeriesInfo(selected);
    const whole = this._seriesTextureArrived(selected, seriesInfo);

    // Volume tier. A VOLUME_UNSUPPORTED rejection (slice geometry the metadata check didn't catch)
    // marks the series non-volumetric and falls through to the frame-stack tier below in the same
    // attempt, instead of leaving the pane lossy.
    let volumeRejected = false;
    if (whole && seriesInfo && DV.MprController.drawsImagesFromVolume(seriesInfo)) {
      try {
        const isDrawn = await this._performVolumeUpgrade(seriesInfo, effectiveWindowCenter, effectiveWindowWidth, cacheOnly);
        // A volume whose layers aren't the images: they are drawn from the tiers below.
        if (DV.MprController.drawsImagesFromVolume(seriesInfo)) return isDrawn;
      } catch (error) {
        if (!error || error.code !== "VOLUME_UNSUPPORTED") throw error;
        this.studyStore.markVolumeUnsupported(this.studyEntry, seriesInfo, (this.studyEntry.seriesList || []).indexOf(seriesInfo));
        volumeRejected = true;
      }
    }
    // The MPR button's availability just changed (isSeriesEligible is now false for this series).
    if (volumeRejected && this.isActivePane) this.paintToolbar();

    // Frame-stack tier: not MPR-eligible, but still worth uploading once as a texture array
    // instead of paying a fetch+decode+upload per slice/frame. A multiframe instance's OWN
    // frames (cine/tomosynthesis) take priority over the series-wide stack when both apply -
    // that's the axis the user is actually scrubbing when frameCount > 1 (see
    // _performFrameStackUpgrade's own doc for why "instance" vs "series" produce different
    // stacks and layer orderings).
    const frameCount = DV.getFrameCountForInstance(selected);
    if (frameCount > 1 && whole) {
      // Same permanent-failure handling as the "series" kind just below (GPU_VOLUME_TOO_LARGE instead of that kind's own
      // FRAME_DIMENSION_MISMATCH, since a single instance's own frames are always geometrically
      // uniform): losslessUnavailableKeys (shared with the background lossless-prefetch queue,
      // see study-store.js's _enqueuePerFrameLosslessFallbackForInstance) records it once, so
      // every later attempt for this instance skips straight to the single-frame tier below
      // instead of re-paying a network round trip guaranteed to fail the same way again.
      const instanceStackCacheKey = this._gpuStackCacheKey("instance", selected, seriesInfo);
      // Over the server's stack limit by its metadata: recorded unavailable without asking.
      if (this.studyEntry) this.studyStore.markInstanceStackUnavailableIfOversized(this.studyEntry, selected);
      if (!this.studyStore.losslessUnavailableKeys.has(instanceStackCacheKey)) {
        try {
          const stackHandled = await this._performFrameStackUpgrade({
            kind: "instance", selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax, cacheOnly,
          });
          // Same "cacheOnly miss isn't a hard miss" reasoning as the "series" kind below - a
          // cacheOnly MISS here only means the STACK isn't in OPFS yet, not that THIS frame's own
          // individual texture isn't either (e.g. already landed via the per-frame fallback below
          // while the stack itself was still being confirmed unavailable) - worth falling through
          // to check rather than reporting a hard miss and sending the caller to the lossy path.
          if (stackHandled || !cacheOnly) return stackHandled;
        } catch (error) {
          if (!error || error.code !== "GPU_VOLUME_TOO_LARGE") throw error;
          this.studyStore.losslessUnavailableKeys.add(instanceStackCacheKey);
          // Falls through to the single-frame tier below (per-frame, since requestFrameIndex
          // already identifies which frame of this instance is current) instead of staying stuck
          // on the server-side JPEG path for every frame of this instance forever.
        }
      }
    }
    const seriesImages = seriesInfo ? DV.getSeriesImageInstances(seriesInfo) : [];
    // Over this workstation's limit by metadata, which may have dropped since the series was built
    // (a GPU out-of-memory): stackEligible = false without asking.
    if (seriesInfo && this.studyEntry && this.studyStore.markSeriesStackUnavailableIfOversized(this.studyEntry, seriesInfo)) {
      this.studyStore.markSeriesStackUnavailable(this.studyEntry, seriesInfo, (this.studyEntry.seriesList || []).indexOf(seriesInfo));
    }
    // stackEligible === false: the series can never be one texture array (study-store.js's
    // isFrameStackEligible, or an earlier permanent server refusal) - straight to single frames.
    if (whole && seriesInfo && seriesImages.length > 1 && seriesInfo.stackEligible !== false) {
      // A multi-image series (unlike a real MPR volume's slices) isn't guaranteed geometrically
      // consistent - two DX/CR exposures with different collimation/crop in one series is common
      // and legitimately has mismatched Rows/Columns, which a shared texture array can never
      // cover. That's permanent, not
      // transient - losslessUnavailableKeys (shared with the background lossless-prefetch queue,
      // see study-store.js) records it the first time any pane/queue discovers it, so every
      // later attempt (this pane on the next image, another pane, the next settle tick) skips
      // straight to the single-frame tier below instead of re-paying a network round trip that's
      // going to fail the exact same way again.
      const stackCacheKey = this._gpuStackCacheKey("series", selected, seriesInfo);
      if (!this.studyStore.losslessUnavailableKeys.has(stackCacheKey)) {
        try {
          const stackHandled = await this._performFrameStackUpgrade({
            kind: "series", selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax, cacheOnly,
          });
          // A network attempt (cacheOnly false) that didn't throw either succeeded (true) or hit
          // one of _performFrameStackUpgrade's own rare "selection moved on" bails (false) - both
          // are its final word, same as before this fallback existed. A cacheOnly MISS (false) is
          // different: it only means the STACK isn't in OPFS yet, not that THIS image's own
          // single-frame texture isn't either (e.g. queued individually by
          // _enqueuePerImageLosslessFallback while the stack itself is still being confirmed
          // unavailable) - worth falling through to check, rather than reporting a hard miss and
          // sending the caller to the lossy path over data that might already be sitting locally.
          if (stackHandled || !cacheOnly) return stackHandled;
        } catch (error) {
          // GPU_VOLUME_TOO_LARGE too: a tomosynthesis series of 70-100 full-field slices
          // is over the server's stack ceiling for good, the same as the instance branch above.
          if (!error || !(DV.STACK_UNSUPPORTED_CODES.has(error.code) || error.code === "GPU_VOLUME_TOO_LARGE")) throw error;
          this.studyStore.losslessUnavailableKeys.add(stackCacheKey);
          // stackEligible = false (later renders skip this branch) and the background queue
          // fetches every image's own texture, nearest this one first.
          this.studyStore.markSeriesStackUnavailable(this.studyEntry, seriesInfo, (this.studyEntry.seriesList || []).indexOf(seriesInfo));
          // Falls through to the single-frame tier below instead of staying stuck server-side.
        }
      }
    }

    // Non-volumetric, non-stackable (a genuinely single image, OR a stack-eligible series whose
    // shared texture permanently failed above): today's existing single-frame texture path, just
    // triggered after settle instead of upfront. finishRenderUi is deliberately a no-op - this is
    // a silent quality upgrade, not a new render event (re-recording timing here would misreport
    // a fast server paint as having taken as long as the background upgrade did) - the cacheOnly
    // caller supplies its own finishRenderUi instead (see renderCurrentSeriesImage's cache-only
    // early-render block (the `gpuUpgradeEligible && this._freshSeriesSelection` check)).
    return this._renderCurrentSeriesImageViaGpu({
      selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth,
      finishRenderUi: () => {},
      lossySourceSyntax,
      cacheOnly,
    });
  }

  // If a frame-stack matching the CURRENT selection is already uploaded (this._stackTextureKey),
  // returns which texture-array layer to draw for it - `null` means "no matching stack resident,
  // fall through to memory/OPFS/server-render." Two distinct stack shapes, matching
  // _performFrameStackUpgrade's own "instance" vs "series" kinds: a multiframe instance's stack
  // is keyed and laid out by its OWN frame index; a series-wide stack is keyed by series and laid
  // out by the same display order getSeriesImageInstances always returns (matching study-store.js's
  // instanceOrderValue sort, which is also what the source was told to pack in: the
  // request lists the images in this order, so it isn't derived again on the other side).
  // A stack becomes current before its layers are uploaded: a layer counts as resident
  // only once the renderer has it (isStackLayerUploaded). _resolveStackLayer is the same mapping
  // without that check, for a caller that waits for the layer (whenStackLayerUploaded).
  _resolveStackLayerIfResident(selected, requestFrameIndex, seriesInfo) {
    const layer = this._resolveStackLayer(selected, requestFrameIndex, seriesInfo);
    if (layer == null) return null;
    const renderer = this.mprController && this.mprController.gpuRenderer;
    return renderer && renderer.isStackLayerUploaded(layer) ? layer : null;
  }

  // What _gpuFrameTextureKey and _stackTextureKey say the renderer holds: the frame, the instance or the series, and the
  // version of its content where it has one (study-store.js contentMark). Taken before a load, so a late one is not the new.
  _frameKey(selected, frameIndex) {
    return `${selected.sopInstanceUID}:${frameIndex}${this._contentMark(selected)}`;
  }

  _paneStackKey(kind, selected, seriesInfo) {
    if (kind === "instance") return `instance:${selected.sopInstanceUID}${this._contentMark(selected)}`;
    if (typeof DV.contentHasVersions !== "function" || !DV.contentHasVersions()) return `series:${seriesInfo.id}`;
    return `series:${DV.getSeriesStackCacheKey(selected.studyInstanceUID, seriesInfo)}`;
  }

  _contentMark(selected) {
    return typeof DV.contentMark === "function" ? DV.contentMark(selected.studyInstanceUID, selected.seriesInstanceUID, selected.sopInstanceUID) : "";
  }

  // The version of what the pane shows, for what is computed from its pixels (measurements.js); "" where there are none.
  shownContentMark() {
    if (typeof DV.contentHasVersions !== "function" || !DV.contentHasVersions()) return "";
    if (this.mprController.active) return String(this.mprController._residentVolumeSeriesUid || "");
    const selected = this.getSelectedImageInstance();
    return selected ? this._contentMark(selected) : "";
  }

  _resolveStackLayer(selected, requestFrameIndex, seriesInfo) {
    if (!this._stackTextureKey) return null;
    const frameCount = DV.getFrameCountForInstance(selected);
    if (frameCount > 1) {
      return this._stackTextureKey === this._paneStackKey("instance", selected) ? requestFrameIndex : null;
    }
    if (seriesInfo && this._stackTextureKey === this._paneStackKey("series", selected, seriesInfo)) {
      const images = DV.getSeriesImageInstances(seriesInfo);
      const layer = images.findIndex((image) => image.sopInstanceUID === selected.sopInstanceUID);
      return layer >= 0 ? layer : null;
    }
    return null;
  }

  // Client-side OPFS cache key for a frame stack - same opfsVolumeCache instance the volume/
  // single-frame tiers already use (see _gpuFrameCacheKey/mpr-controller.js's own
  // _gpuVolumeCacheKey), a distinct string shape ("/stack" suffix) so there's no collision risk.
  _gpuStackCacheKey(kind, selected, seriesInfo) {
    if (kind === "instance") {
      return DV.getGpuStackCacheKey("instance", selected.studyInstanceUID, selected.seriesInstanceUID, selected.sopInstanceUID);
    }
    return DV.getSeriesStackCacheKey(selected.studyInstanceUID, seriesInfo);
  }

  // -> { meta, dataBytes } or, for an uncompressed entry, { meta, file }: the renderer reads its layers by byte
  // range, the one on screen first, instead of this reading the whole 300-800 MB stack before anything shows. A gzip
  // entry (written before stacks were stored decoded) is read whole and decoded as before.
  async _getCachedGpuStackTexture(cacheKey, kind, selected, seriesInfo) {
    if (typeof DV.opfsVolumeCache === "undefined") return null;
    try {
      if (DV.opfsVolumeCache.getEntryFile && typeof DV.gpuStackTextureRangeReadable === "function") {
        const entry = await DV.opfsVolumeCache.getEntryFile(cacheKey);
        if (!entry) return null;
        if (DV.gpuStackTextureRangeReadable(entry.meta, entry.file.size)) return { meta: entry.meta, file: entry.file };
        return { meta: entry.meta, dataBytes: new Uint8Array(await entry.file.arrayBuffer()) };
      }
      return DV.opfsVolumeCache.getEntry ? await DV.opfsVolumeCache.getEntry(cacheKey) : null;
    } catch (error) {
      return null;
    }
  }

  // Passed as dedupedGpuFetch's own cacheFn (see study-store.js's doc on why the cache write
  // lives INSIDE that deduped unit, not as a separate fire-and-forget step here).
  _cacheGpuStackTexture(cacheKey, response) {
    if (typeof DV.opfsVolumeCache === "undefined" || !DV.opfsVolumeCache.setEntry) return Promise.resolve();
    return DV.opfsVolumeCache.setEntry(cacheKey, response.dataBytes, response.texture);
  }

  // Overwrites the cached entry's COMPRESSED bytes with its DECODED form once uploadStackTexture's
  // onDecoded callback confirms real decode work happened - see mpr-controller.js's
  // _cacheDecodedGpuVolumeTexture for the full reasoning (same fix, same cost, applied to the
  // frame-stack tier). Fire-and-forget; a failure just means the next revisit decodes from the
  // original compressed bytes again.
  // Deferred to an idle main thread (_whenMainThreadIdle); the renderer calls this only
  // once the stack's upload is complete.
  _cacheDecodedGpuStackTexture(cacheKey, originalMeta, samples, effectiveIntercept) {
    if (typeof DV.opfsVolumeCache === "undefined" || !DV.opfsVolumeCache.setEntry) return;
    const decodedMeta = { ...originalMeta, compression: "none", sampleFormat: "uint16", rescaleIntercept: effectiveIntercept };
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    this._whenMainThreadIdle(() => {
      if (this.destroyed) return;
      DV.opfsVolumeCache.setEntry(cacheKey, bytes, decodedMeta, { overwrite: true }).catch((error) => {
        console.warn("[viewport] failed to cache decoded stack texture", error);
      });
    });
  }

  // Starts a stack upload into this pane's renderer (chunked, resident layer by layer, see
  // GpuVolumeRenderer.uploadStackTexture), the layer on screen first. Resolves true as soon as the
  // stack is current (no layer in yet: _stackTextureKey is set then, and each layer counts once
  // uploaded), false when it was cancelled before that. The rest of the upload runs on; its end
  // marks the stack built and purges the lossy frames it supersedes, as a finished upload always did.
  // A slab stack (source.slabs) uploads the same way; one held as a window never finishes (it
  // follows the pane until it leaves the stack), so it is never marked built and keeps its lossy frames.
  _startPaneStackUpload(renderer, kind, selected, seriesInfo, stackKey, cacheKey, source, stillRelevant) {
    this._stackTextureKey = null;
    return new Promise((resolve, reject) => {
      let resident = false;
      renderer.uploadStackTextureAuto(source.meta, source.slabs || source.file || source.dataBytes, {
        // Shared with the window's other panes once complete (a slab stack held as a window never completes).
        textureKey: cacheKey,
        firstLayer: this._currentStackLayer(kind, seriesInfo),
        isStillRelevant: stillRelevant,
        onDecoded: (samples, effectiveIntercept) => this._cacheDecodedGpuStackTexture(cacheKey, source.meta, samples, effectiveIntercept),
        onResident: () => {
          resident = true;
          this._stackTextureKey = stackKey;
          resolve(true);
        },
      }).then(() => {
        if (this._stackTextureKey !== stackKey) return;
        this.updateVideoNote(); // every frame is decoded now, so all the damage is known
        // "instance": already 1:1 with one cell, mark it directly. "series": every image shares
        // ONE texture array - the series-level stack cell reflects that once, not per-image (see
        // stackState's own doc in study-store.js).
        if (kind === "instance") {
          this.studyStore.markInstanceLosslessCached(selected);
          DV.purgeLossyFramesForInstance(selected);
        } else {
          this.studyStore.setSeriesStackBuilt(seriesInfo, null);
          DV.purgeLossyFramesForSeries(seriesInfo);
        }
      }, (error) => {
        // The renderer dropped the stack: nothing of it is resident any more.
        if (resident && this._stackTextureKey === stackKey) this._stackTextureKey = null;
        // The cached file could not be read part way (evicted or rewritten under the ranged reads): drop the
        // entry, so the next render fetches the stack again instead of failing on the same file.
        if (error && error.cacheReadFailed && typeof DV.opfsVolumeCache !== "undefined" && DV.opfsVolumeCache.deleteEntry) {
          DV.opfsVolumeCache.deleteEntry(cacheKey).catch(() => {});
        }
        // The GPU ran out of memory: later stacks this size go per-image without trying.
        // Before the stack was current the caller's GPU_VOLUME_TOO_LARGE fallback takes it from
        // the rejection; after, this marks it the same way for the next render.
        if (error && error.gpuOutOfMemory) {
          DV.lowerGpuMaxStackBytes(error.stackBytes);
          // A slab stack is planned again with the lower limit (a smaller window), unless its window was one slab.
          const replannable = source.slabs && source.slabs.slots && source.slabs.slots > source.slabs.slabFrames;
          if (resident && !replannable) this._markStackUnavailableAfterOutOfMemory(kind, selected, seriesInfo);
        }
        // A slab refused for good or one that doesn't fit the stack: per frame / per image from now on.
        if (resident && source.slabs && error && typeof DV.SLAB_STACK_PERMANENT_CODES !== "undefined" && (DV.SLAB_STACK_PERMANENT_CODES.has(error.code) || DV.STACK_UNSUPPORTED_CODES.has(error.code))) {
          this._markSlabStackUnavailable(kind, selected, seriesInfo);
        }
        const quiet = !!(error && (error.uploadCancelled || error.rendererDisposed));
        if (!resident) {
          if (error && error.uploadCancelled) resolve(false);
          else reject(error);
        } else if (!quiet) {
          console.warn("[viewer] frame-stack upload failed part way, staying on the other tiers", error);
        }
      });
    });
  }

  // A slab stack for the pane's renderer: its first slab - the one of the layer on screen -
  // fetched (or read from the browser cache) first, the rest asked for by the renderer's slab reader
  // as the upload needs them. -> {meta (that slab's texture meta, depth the whole stack's), slabs},
  // or null with cacheOnly when that slab isn't cached. A slab refused for good is the same
  // GPU_VOLUME_TOO_LARGE the whole stack's refusal was, so the callers' per-frame / per-image
  // fallback takes over.
  async _openSlabStackSource(kind, selected, seriesInfo, plan, cacheOnly) {
    const instanceInfo = kind === "instance" ? selected : null;
    const fetchSlab = (index, options) => this.studyStore.fetchStackSlab(this.studyEntry, kind, instanceInfo, seriesInfo, plan, index, options);
    const firstIndex = Math.min(plan.slabCount - 1, Math.floor(this._currentStackLayer(kind, seriesInfo) / plan.slabFrames));
    let first;
    try {
      first = await fetchSlab(firstIndex, { cacheOnly });
    } catch (error) {
      if (!error || !(DV.SLAB_STACK_PERMANENT_CODES.has(error.code) || DV.STACK_UNSUPPORTED_CODES.has(error.code))) throw error;
      this._markSlabStackUnavailable(kind, selected, seriesInfo);
      const refused = new Error(`frame stack slab refused: ${error.message}`);
      refused.code = "GPU_VOLUME_TOO_LARGE";
      refused.cause = error;
      throw refused;
    }
    if (!first) return null;
    let primed = { index: firstIndex, response: first };
    const readsAhead = () => kind === "instance" && (this._isLocalVideo(selected) || (!!this.playbackTimer && this._cinePlaysByClock(selected)));
    const slabs = {
      isSlabStackSource: true,
      depth: plan.totalFrames,
      slabFrames: plan.slabFrames,
      slots: plan.residency === "window" ? plan.slots : null,
      // A video's slabs take long to decode, and several workers do it at once: more of them are asked for ahead.
      // So do a cine's while it plays by the clock: its frames are decoded slab by slab ahead of the playhead. Asked at each
      // step (the slab reader reads these), so a stack opened by scrolling reads more ahead once Play is pressed.
      get maxInFlight() {
        return readsAhead() ? 4 : undefined;
      },
      get maxHeld() {
        return readsAhead() ? 5 : undefined;
      },
      fetchSlab: (index) => {
        if (primed && primed.index === index) {
          const response = primed.response;
          primed = null;
          return Promise.resolve(response);
        }
        return fetchSlab(index).catch((error) => this._slabFrameByFrame(kind, selected, seriesInfo, plan, index, error));
      },
    };
    return { meta: { ...first.texture, depth: plan.totalFrames, frameStart: DV.stackSlabRange(plan, firstIndex).start }, slabs };
  }

  // A slab that failed as a whole (not refused for good, not cancelled): its frames asked for one by one, so that only a frame
  // that fails again is black (the others' shape) and the stack stays. When none comes, or their numbers can't share one
  // slab (another sample format or rescale), the slab's own error stands and the renderer drops the stack as before.
  // A failure that isn't about a frame (vcNotAboutAFrame: storage or data not there yet, no workers, the source closed, a
  // server error or a timeout) stands as it is: each of the slab's frames would fail the same way, once per pass.
  async _slabFrameByFrame(kind, selected, seriesInfo, plan, index, error) {
    const permanent = DV.SLAB_STACK_PERMANENT_CODES.has(error && error.code) || DV.STACK_UNSUPPORTED_CODES.has(error && error.code);
    if (!error || permanent || error.code === "CANCELLED" || error.uploadCancelled || error.rendererDisposed || !this.studyEntry) throw error;
    if (vcNotAboutAFrame(error)) throw error;
    const range = DV.stackSlabRange(plan, index);
    const single = { ...plan, slabFrames: 1, slabCount: plan.totalFrames };
    const instanceInfo = kind === "instance" ? selected : null;
    const frames = await Promise.allSettled(Array.from({ length: range.count }, (_, i) => this.studyStore.fetchStackSlab(this.studyEntry, kind, instanceInfo, seriesInfo, single, range.start + i)));
    const good = frames.filter((f) => f.status === "fulfilled" && f.value && f.value.texture && f.value.dataBytes).map((f) => f.value);
    const first = good[0];
    if (!first) throw error;
    const same = (r) => r.texture.sampleFormat === first.texture.sampleFormat && r.dataBytes.length === first.dataBytes.length
      && r.texture.rescaleSlope === first.texture.rescaleSlope && r.texture.rescaleIntercept === first.texture.rescaleIntercept
      && (!r.texture.compression || r.texture.compression === "none");
    if (!good.every(same)) throw error;
    const layerBytes = first.dataBytes.length;
    const dataBytes = new Uint8Array(layerBytes * range.count);
    const perLayer = ["layerWindowCenters", "layerWindowWidths", "layerWindowFromRange", "layerInvert"];
    const texture = { ...first.texture, depth: range.count, frameStart: range.start, incomplete: good.length < range.count || good.some((r) => r.texture.incomplete) || undefined };
    for (const key of perLayer) if (Array.isArray(first.texture[key])) texture[key] = [];
    frames.forEach((f, i) => {
      const r = f.status === "fulfilled" && f.value && good.includes(f.value) ? f.value : null;
      if (r) dataBytes.set(r.dataBytes, i * layerBytes);
      else if (first.texture.sampleFormat === "rgba8") for (let p = i * layerBytes + 3; p < (i + 1) * layerBytes; p += 4) dataBytes[p] = 255;
      for (const key of perLayer) if (texture[key]) texture[key].push((r || first).texture[key][0]);
      if (r && r.texture.lossless === false) texture.lossless = false;
    });
    console.warn(`[viewer] frame stack slab ${range.start}+${range.count} failed whole; its frames came one by one (${range.count - good.length} black)`, error);
    return { texture, dataBytes, frameStart: range.start };
  }

  _markSlabStackUnavailable(kind, selected, seriesInfo) {
    if (!this.studyEntry) return;
    const seriesIndex = (this.studyEntry.seriesList || []).indexOf(seriesInfo);
    const imageIndex = seriesInfo ? DV.getSeriesImageInstances(seriesInfo).findIndex((image) => image.sopInstanceUID === selected.sopInstanceUID) : 0;
    this.studyStore._markSlabStackUnavailable(this.studyEntry, kind, kind === "instance" ? selected : null, seriesInfo, seriesIndex, Math.max(0, imageIndex));
  }

  // What _performGpuUpgrade's GPU_VOLUME_TOO_LARGE branches do, for a stack that ran out of GPU
  // memory part way through its upload: never this stack again, its images / frames per
  // texture (queued, nearest first).
  _markStackUnavailableAfterOutOfMemory(kind, selected, seriesInfo) {
    if (!this.studyEntry) return;
    if (kind === "instance") {
      this.studyStore.losslessUnavailableKeys.add(this._gpuStackCacheKey("instance", selected, seriesInfo));
      const seriesIndex = (this.studyEntry.seriesList || []).indexOf(seriesInfo);
      const imageIndex = seriesInfo ? DV.getSeriesImageInstances(seriesInfo).findIndex((image) => image.sopInstanceUID === selected.sopInstanceUID) : 0;
      this.studyStore._enqueuePerFrameLosslessFallbackForInstance(this.studyEntry, seriesInfo, seriesIndex, Math.max(0, imageIndex), selected);
    } else if (seriesInfo) {
      this.studyStore.markSeriesStackUnavailable(this.studyEntry, seriesInfo, (this.studyEntry.seriesList || []).indexOf(seriesInfo));
    }
  }

  // The stack layer the pane shows now: the frame for an instance stack, the image's display-order
  // index for a series stack (the order the stack was packed in, see _resolveStackLayerIfResident).
  _currentStackLayer(kind, seriesInfo) {
    if (kind === "instance") return this.selectedFrameIndex || 0;
    const current = this.getSelectedImageInstance();
    if (!current || !seriesInfo) return 0;
    const layer = DV.getSeriesImageInstances(seriesInfo).findIndex((image) => image.sopInstanceUID === current.sopInstanceUID);
    return layer >= 0 ? layer : 0;
  }

  // Runs a decoded-texture OPFS write-back once the main thread is idle: writing a
  // several-hundred-MB stack in the same flow as its upload was part of the stall at the lossy ->
  // lossless swap. The timeout keeps a busy pane from postponing it forever.
  _whenMainThreadIdle(fn) {
    const win = this.win || window;
    if (typeof win.requestIdleCallback === "function") win.requestIdleCallback(() => fn(), { timeout: 5000 });
    else win.setTimeout(fn, 500);
  }

  // studies.imageStackTexture's two payload shapes: `sopInstanceUID` alone for a multiframe instance's own
  // frames, `sopInstanceUIDs` (plural, an ordered array) for a non-MPR-eligible multi-image series - the
  // server infers which case from which field is present, so this is the one place that decision is made
  // client-side.
  _fetchGpuStackTexture(kind, selected, seriesInfo) {
    if (kind === "instance") {
      return this.source.wsRequest("studies.imageStackTexture", {
        studyInstanceUID: selected.studyInstanceUID,
        sopInstanceUID: selected.sopInstanceUID,
        maxStackBytes: DV.gpuMaxStackBytes(),
      });
    }
    const images = DV.getSeriesImageInstances(seriesInfo);
    return this.source.wsRequest("studies.imageStackTexture", {
      studyInstanceUID: selected.studyInstanceUID,
      seriesInstanceUID: seriesInfo.seriesInstanceUID,
      sopInstanceUIDs: images.map((image) => image.sopInstanceUID),
      // This workstation's limit (study-store.js's gpuMaxStackBytes).
      maxStackBytes: DV.gpuMaxStackBytes(),
    });
  }

  /**
   * Frame-stack tier of the background GPU upgrade (see _performGpuUpgrade) - covers a
   * non-MPR-eligible multi-image series or a multiframe instance's own frames, packed once as a
   * texture array (see gpu-volume-renderer.js's uploadStackTexture/drawStackFrame). `kind` is
   * "instance" (stack = this ONE instance's frames, keyed/laid out by frame index - the cine/
   * tomosynthesis case) or "series" (stack = every image in the series, in display order).
   * Mirrors _renderCurrentSeriesImageViaGpu's own cache-then-fetch shape. On rejection (most
   * notably GPU_VOLUME_TOO_LARGE - the stack exceeded the size limit) this simply throws, same as any
   * other background-upgrade failure - the caller (_scheduleGpuUpgrade's own .catch, or startMultiframePlayback's own
   * trigger below) already treats that as "silently stay on today's proven server-side path,"
   * never a user-visible error.
   */
  // Returns true once it actually draws, false whenever it bails for any reason (stale
  // selection, or - with cacheOnly - no local cache hit to draw from). Callers that only care
  // about the silent-upgrade side effect (the usual settle/immediate triggers) can ignore the
  // return value; renderCurrentSeriesImage's own early cache-only attempt (the
  // `gpuUpgradeEligible && this._freshSeriesSelection` block, right after the "already uploaded
  // to this pane" fast paths) uses it to decide whether to fall through to the lossy path.
  async _performFrameStackUpgrade({ kind, selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, lossySourceSyntax, cacheOnly }) {
    // Real home series, not the wrapper - see _resolveGpuTierSeriesInfo's own doc (same reasoning
    // as _performGpuUpgrade's identical fix, needed independently here since this method reads
    // its own seriesInfo rather than receiving _performGpuUpgrade's).
    const seriesInfo = this._resolveGpuTierSeriesInfo(selected);
    // By id: each part of a split series is its own stack (see splitIntoVirtualSeries).
    const stackKey = this._paneStackKey(kind, selected, seriesInfo);
    const renderer = this.mprController.ensureGpuRenderer();
    let stackMeta = renderer.stackMeta;

    // Scoped to what the fetched stack actually COVERS (the whole series for "series", the
    // whole instance's frames for "instance"), not the one specific image/frame that happened
    // to trigger it - see isCurrentSeriesSelection/isCurrentImageInstanceSelection's own doc. A
    // narrower per-frame check here would wrongly abandon (and fail to even cache) an
    // already-fetched stack just because the user scrolled within the SAME still-relevant
    // series/instance while it was in flight.
    const stillRelevant = () => this._paneStackKey(kind, selected, seriesInfo) === stackKey && (kind === "instance"
      ? this.isCurrentImageInstanceSelection(selected.seriesInstanceUID, selected.sopInstanceUID)
      : this.isCurrentSeriesSelection(seriesInfo.seriesInstanceUID) && this._isActiveImageInSeriesEntry(seriesInfo));

    if (this._stackTextureKey !== stackKey) {
      // _stackTextureKey alone only reflects "already landed" - without this, a second trigger
      // for the SAME stackKey (e.g. a stray settle re-fire, or the immediate cine trigger racing
      // a settle-triggered one) arriving while an earlier fetch/upload for it is still in flight
      // would see the same "not yet landed" state and kick off its own redundant fetch. Doubly
      // wasteful here specifically, since a frame stack's payload can be large (see the plan's
      // own size-ceiling discussion) - confirmed via E2E testing to happen in practice, not just
      // theoretical (a large multi-image stack's fetch legitimately took over a settle-window's
      // worth of time to land). A cacheOnly caller arriving while a REAL upgrade is already in
      // flight for the same key just reports "not available yet" (false) rather than waiting.
      if (this._stackUpgradeInFlightKey === stackKey) return false;
      // Held from the OPFS check until the stack is current (then _stackTextureKey covers it): the
      // upload no longer finishes in one go, and a second trigger for the same stack must
      // not start a second upload that cancels this one.
      this._stackUpgradeInFlightKey = stackKey;
      try {
        const cacheKey = this._gpuStackCacheKey(kind, selected, seriesInfo);
        // A stack another pane of this window finished uploading: current at once, every layer in, no read.
        if (renderer.adoptSharedStack(cacheKey)) {
          this._stackTextureKey = stackKey;
        } else {
          const cached = await this._getCachedGpuStackTexture(cacheKey, kind, selected, seriesInfo);
          if (!stillRelevant()) return false;
          let source = cached ? { meta: cached.meta, dataBytes: cached.dataBytes, file: cached.file } : null;
          // Asked for in slabs (StudyStore.frameStackSlabPlan) unless the whole stack is cached already.
          const slabPlan = !source && this.studyEntry ? this.studyStore.frameStackSlabPlan(this.studyEntry, kind, kind === "instance" ? selected : null, seriesInfo) : null;
          if (slabPlan) {
            source = await this._openSlabStackSource(kind, selected, seriesInfo, slabPlan, cacheOnly);
            if (!source || !stillRelevant()) return false;
          }
          if (!source) {
            // cacheOnly: never a network fetch, a miss is simply "not available locally".
            if (cacheOnly) return false;
            // Deduped against StudyStore's own background lossless-prefetch queue possibly
            // fetching this SAME stack concurrently - see study-store.js's dedupedGpuFetch for
            // why the cache write is passed in here rather than called separately afterward.
            const fullResponse = await this.studyStore.dedupedGpuFetch(
              cacheKey,
              // Decoded before it is cached and uploaded (study-store.js decodeGpuStackTextureResponse).
              () => this._fetchGpuStackTexture(kind, selected, seriesInfo).then((response) => (typeof DV.decodeGpuStackTextureResponse === "function" ? DV.decodeGpuStackTextureResponse(response) : response)),
              (response) => this._cacheGpuStackTexture(cacheKey, response),
            );
            if (!stillRelevant()) return false;
            source = { meta: fullResponse.texture, dataBytes: fullResponse.dataBytes };
          }
          try {
            if (!(await this._startPaneStackUpload(renderer, kind, selected, seriesInfo, stackKey, cacheKey, source, stillRelevant))) return false;
          } catch (error) {
            // A slab window the GPU couldn't allocate: the page's limit is lower now, so the next
            // attempt plans a smaller window - unless it was already down to one slab.
            if (source.slabs && error && error.gpuOutOfMemory && source.slabs.slots && source.slabs.slots > source.slabs.slabFrames) return false;
            throw error;
          }
        }
      } finally {
        if (this._stackUpgradeInFlightKey === stackKey) this._stackUpgradeInFlightKey = null;
      }
    }

    // Draws whatever instance/frame/window is CURRENT, not whatever was selected when this upgrade
    // was first scheduled - the user may well have scrolled further (within the same
    // still-relevant series/instance) or adjusted W/L while this was in flight (same discipline
    // mpr-controller.js's own volume-tier draw callback uses). A stack still uploading is
    // waited on for that one layer, which goes up next: the first paint of a cached stack follows
    // its displayed layer, not the whole stack.
    let currentSelected = this.getSelectedImageInstance();
    if (!currentSelected || !stillRelevant()) return false;
    const pendingLayer = this._resolveStackLayer(currentSelected, this.selectedFrameIndex, seriesInfo);
    if (pendingLayer == null || !(await renderer.whenStackLayerUploaded(pendingLayer))) return false;
    currentSelected = this.getSelectedImageInstance();
    if (!currentSelected || !stillRelevant() || this._stackTextureKey !== stackKey) return false;
    // Moved on to a layer not uploaded yet: that render waits for its own layer.
    const layer = this._resolveStackLayerIfResident(currentSelected, this.selectedFrameIndex, seriesInfo);
    if (layer == null) return false;
    stackMeta = renderer.stackMeta;

    // The window asked for now, else the layer's own: that of the last draw may be another frame's.
    const asked = this.askedWindow(currentSelected);
    const layerDefaults = renderer.stackLayerDefaults(layer);
    const windowCenter = asked ? asked.center : layerDefaults.windowCenter;
    const windowWidth = asked ? asked.width : layerDefaults.windowWidth;
    renderer.resize();
    renderer.drawStackFrame({ layer, zoom: this._gpuFrameFitZoom(renderer, stackMeta), centred: true, windowCenter, windowWidth });
    this.showGpuCanvas();
    this.applyViewerImageState();
    this.applyPresentationStateVisualsForCurrentImage(currentSelected);
    this.currentWindowCenter = windowCenter != null ? windowCenter : null;
    this.currentWindowWidth = windowWidth != null ? windowWidth : null;
    this.updateQualityHud(DV.classifyDisplayQuality({
      mode: "client",
      lossless: stackMeta.lossless,
      downsampled: stackMeta.downsampled,
      sourceIsLossy: !!lossySourceSyntax,
    }));
    return true;
  }

  // Pure network fetch, no side effects - see mpr-controller.js's _fetchGpuVolumeTexture for why
  // this stays separate from applying the result (lets a caller check staleness in between).
  // Client-side OPFS cache key for a frame's full-resolution GPU texture - a separate
  // IndexedDB/OPFS instance (opfsVolumeCache, src/viewer/lib/cache-manager.js) from the existing frame-JPEG
  // cache (opfsCache) used by the server-side render path above, so this string format
  // resembling getFrameCacheKey's is not a collision risk. Caches only the full-resolution pass,
  // same reasoning as mpr-controller.js's _gpuVolumeCacheKey.
  _gpuFrameCacheKey(selected, requestFrameIndex) {
    return DV.getGpuFrameCacheKey(selected.studyInstanceUID, selected.seriesInstanceUID, selected.sopInstanceUID, requestFrameIndex);
  }

  async _getCachedGpuFrameTexture(cacheKey, selected, requestFrameIndex) {
    if (typeof DV.opfsVolumeCache !== "undefined" && DV.opfsVolumeCache.getEntry) {
      try {
        return await DV.opfsVolumeCache.getEntry(cacheKey);
      } catch (error) {
        return null;
      }
    }
    return null;
  }

  // Passed as dedupedGpuFetch's own cacheFn (see study-store.js's doc on why the cache write
  // lives INSIDE that deduped unit, not as a separate fire-and-forget step here).
  _cacheGpuFrameTexture(cacheKey, response) {
    if (typeof DV.opfsVolumeCache === "undefined" || !DV.opfsVolumeCache.setEntry) return Promise.resolve();
    return DV.opfsVolumeCache.setEntry(cacheKey, response.dataBytes, response.texture);
  }

  // Same decoded-form overwrite as _cacheDecodedGpuStackTexture, for the single-frame tier - see
  // mpr-controller.js's _cacheDecodedGpuVolumeTexture for the full reasoning.
  _cacheDecodedGpuFrameTexture(cacheKey, originalMeta, samples, effectiveIntercept) {
    if (typeof DV.opfsVolumeCache === "undefined" || !DV.opfsVolumeCache.setEntry) return;
    const decodedMeta = { ...originalMeta, compression: "none", sampleFormat: "uint16", rescaleIntercept: effectiveIntercept };
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    // Idle too: a tomosynthesis series on the per-image tier decodes one ~9 MB slice per scroll step.
    this._whenMainThreadIdle(() => {
      if (this.destroyed) return;
      DV.opfsVolumeCache.setEntry(cacheKey, bytes, decodedMeta, { overwrite: true }).catch((error) => {
        console.warn("[viewport] failed to cache decoded frame texture", error);
      });
    });
  }

  _fetchGpuFrameTexture(selected, requestFrameIndex, targetMaxDim) {
    const payload = {
      studyInstanceUID: selected.studyInstanceUID,
      seriesInstanceUID: selected.seriesInstanceUID,
      sopInstanceUID: selected.sopInstanceUID,
      frameIndex: requestFrameIndex,
      ...(targetMaxDim != null ? { targetMaxDim } : {}),
    };
    return this.source.wsRequest("studies.imageTexture", payload);
  }

  // Puts one frame's texture into the renderer's frame slot: another pane's, the browser's cached one, or the source's
  // (not with `cacheOnly`). -> the renderer's meta of it, which the caller compares with the slot's once it resumes;
  // null: not wanted any more, the slot keeps what it has; undefined: `cacheOnly` and not in a cache.
  async _loadGpuFrameTexture(renderer, selected, requestFrameIndex, { isWanted, cacheOnly }) {
    const cacheKey = this._gpuFrameCacheKey(selected, requestFrameIndex);
    const upload = (meta, dataBytes) => {
      this._gpuFrameTextureKey = null; // an upload can replace the slot and then fail
      return renderer.uploadFrameTextureAuto(meta, dataBytes, {
        textureKey: cacheKey,
        isWanted,
        onDecoded: (samples, effectiveIntercept) => this._cacheDecodedGpuFrameTexture(cacheKey, meta, samples, effectiveIntercept),
      });
    };
    // The same frame in another pane of this window: taken as it is, no read, decode or upload.
    const adopted = await renderer.adoptSharedTexture("frame", cacheKey, { isWanted });
    if (adopted) return adopted;
    const cached = await this._getCachedGpuFrameTexture(cacheKey, selected, requestFrameIndex);
    if (!isWanted()) return null;
    if (cached) return upload(cached.meta, cached.dataBytes);
    if (cacheOnly) return undefined;
    // Deduped against StudyStore's own background lossless-prefetch queue possibly
    // fetching this SAME frame concurrently - see study-store.js's dedupedGpuFetch for why
    // the cache write is passed in here rather than called separately afterward.
    const response = await this.studyStore.dedupedGpuFetch(
      cacheKey,
      () => this._fetchGpuFrameTexture(selected, requestFrameIndex),
      (fetched) => this._cacheGpuFrameTexture(cacheKey, fetched),
    );
    if (!isWanted()) return null;
    return upload(response.texture, response.dataBytes);
  }

  // GPU counterpart to the studies.render branch above - fetches a lossless texture instead of a
  // lossy JPEG, but ONLY when `_gpuFrameTextureKey` doesn't already match this exact instance/
  // frame. That single check is what makes a window/level drag on an already-displayed image
  // free (updateWindowLevel routes back through renderCurrentSeriesImage on every drag step,
  // exactly like the server-side path always has) - it redraws the resident texture with new
  // shader uniforms instead of re-fetching, the same win MPR's window/level dragging already
  // gets from _redrawOrRequest. Called either as a blocking ?render=client load, or as the
  // "landed" state of the settle-triggered background upgrade (see _performGpuUpgrade) - either
  // way this is the single-frame tier's own final step, analogous to mpr-controller.js's
  // _applyGpuVolumeTexture for the volume tier.
  // Returns true once it actually draws, false whenever it bails for any reason (stale
  // selection, MPR or 3D, or - with cacheOnly - no local cache hit); throws when the texture fails,
  // or lost the slot every time while its frame was still the wanted one - see _performFrameStackUpgrade's own
  // doc on why the return value exists (renderCurrentSeriesImage's own early cache-only attempt,
  // renderCurrentSeriesImage's cache-only early-render block (the `gpuUpgradeEligible && this._freshSeriesSelection` check), uses it to decide whether to fall through to the lossy path).
  async _renderCurrentSeriesImageViaGpu({ selected, requestFrameIndex, effectiveWindowCenter, effectiveWindowWidth, finishRenderUi, lossySourceSyntax, cacheOnly }) {
    // The selection moved on, or the pane went into MPR or 3D while this loaded: the renderer is theirs now, and a 2D
    // slice drawn here would land over their view.
    const frameKey = this._frameKey(selected, requestFrameIndex);
    const stale = () => this.destroyed || this.mprController.active || this._frameKey(selected, requestFrameIndex) !== frameKey ||
      !this.isCurrentImageSelection(selected.seriesInstanceUID, selected.sopInstanceUID, requestFrameIndex);
    // Gone while the caller waited: no new renderer for it, and nothing to fall back to.
    if (this.destroyed) return true;
    const renderer = this.mprController.ensureGpuRenderer();

    if (this._gpuFrameTextureKey !== frameKey) {
      // _gpuFrameTextureKey names the frame the renderer's frame slot holds and must never disagree with it, on any
      // return. A load that isn't wanted any more never takes the slot (isWanted), so the frame there stays with its
      // key. A load can still lose the slot, between the renderer filling it and this code resuming, to another load
      // wanted at that moment; what the slot itself holds tells. Another load of this same picture (a window drag
      // starts several) is no loss: it is drawn from the slot. If another picture is there and this frame is the
      // wanted one all the same, it loads again, GPU_FRAME_LOAD_ATTEMPTS times at most.
      for (let attempt = 1, held = false; !held; attempt += 1) {
        if (attempt > GPU_FRAME_LOAD_ATTEMPTS) {
          if (cacheOnly) return false;
          throw new Error("The image's texture was replaced by another one each time it loaded");
        }
        const loaded = await this._loadGpuFrameTexture(renderer, selected, requestFrameIndex, { isWanted: () => !stale(), cacheOnly });
        if (loaded) {
          held = gpuSlotHoldsFrame(renderer.frameMeta, loaded);
          this._gpuFrameTextureKey = held ? frameKey : null;
        }
        // One more check after the upload, same as after every other async step, so a selection that moved on DURING it
        // doesn't get this (now stale) frame drawn into it.
        if (stale() || loaded === undefined) return false;
      }
      // markInstanceFrameLosslessCached (not markInstanceLosslessCached directly) - this tier
      // fetches one frame at a time, so for a multiframe instance reached via the per-frame
      // fallback (see _performGpuUpgrade's "instance" branch, on a GPU_VOLUME_TOO_LARGE stack
      // rejection) this frame alone landing doesn't mean every frame is covered yet; see that
      // method's own doc. A genuinely single-frame instance keeps the same one-shot behavior.
      this.studyStore.markInstanceFrameLosslessCached(selected, requestFrameIndex);
    }
    // The slot holds this frame: nothing has waited since that was checked.
    const frameMeta = renderer.frameMeta;

    if (stale()) return false;
    // The window asked for at the moment this actually lands, not when the upgrade was scheduled (the reader may have
    // adjusted it), else the frame's own. Never that of the last draw: it may be another frame's.
    const asked = this.askedWindow(selected);
    let windowCenter = asked ? asked.center : frameMeta.defaultWindowCenter;
    let windowWidth = asked ? asked.width : frameMeta.defaultWindowWidth;
    let shownMeta = frameMeta;
    // The series' volume landed meanwhile: the slice is drawn from it, in its window, as its neighbours are.
    const seriesInfo = this._resolveGpuTierSeriesInfo(selected);
    const fromVolume = this.mprController.isResidentVolumeFor(seriesInfo)
      ? this.mprController.drawInstanceAsPlaneFromVolume(seriesInfo, selected.sopInstanceUID, asked && asked.center, asked && asked.width)
      : null;
    if (fromVolume) {
      ({ windowCenter, windowWidth } = fromVolume);
      shownMeta = fromVolume;
    } else {
      renderer.resize();
      renderer.drawFrame({ zoom: this._gpuFrameFitZoom(renderer, frameMeta), centred: true, windowCenter, windowWidth });
    }
    // Draw first, reveal after - see ViewportController.getGpuCanvasElement's own doc for why
    // this order (not ensureGpuRenderer showing the canvas up front) is what avoids a visible
    // blip of stale/blank content on this swap.
    // Gone meanwhile: nothing to show, and nothing for the caller to fall back to.
    if (this.destroyed || !this.showGpuCanvas()) return true;
    this.applyViewerImageState();
    // Missing here until now: every other completion path (memory-cache hit, OPFS-cache hit,
    // fresh studies.render) calls this so a GSPS presentation state's crop and burned-in
    // annotations actually show up. It draws into .viewer-pr-annotations (an SVG overlay that
    // applyViewerImageState already keeps transform-synced with EITHER the <img> or this GPU
    // canvas - see its own comment) and can adjust viewerImageState's zoom/pan for crop, so it
    // works unchanged against the GPU path; it just needed to actually be called here.
    this.applyPresentationStateVisualsForCurrentImage(selected);

    this.currentWindowCenter = windowCenter != null ? windowCenter : null;
    this.currentWindowWidth = windowWidth != null ? windowWidth : null;
    // The texture pipeline has no overlay compositing (see vcHasOverlayPlane's own guard at the
    // call site) - always "no overlay" here, never stale data from a previous JPEG render.
    this.updateQualityHud(DV.classifyDisplayQuality({
      mode: "client",
      lossless: shownMeta.lossless,
      downsampled: shownMeta.downsampled,
      sourceIsLossy: !!lossySourceSyntax,
    }));
    finishRenderUi();
    return true;
  }

  // Fixed fit-to-viewport scale for the GPU frame shader itself (drawFrame's own `zoom` uniform)
  // - pan/zoom/rotate/flip beyond this baseline are plain CSS on the canvas element (see
  // applyViewerImageState), not re-issued shader draws, so this only ever needs recomputing here,
  // not on every interaction.
  _gpuFrameFitZoom(renderer, frameMeta) {
    if (!(frameMeta.width > 0) || !(frameMeta.height > 0)) return 1;
    return Math.min(renderer.canvas.width / frameMeta.width, renderer.canvas.height / frameMeta.height);
  }

  // An encapsulated PDF is drawn by the viewer (src/viewer/pdf-document.js, pdf.js) into .viewer-pdf, a scrolling box
  // in the pane: double-click (maximize/restore), the right-click menu and the wheel stay the pane's, which the
  // browser's PDF viewer in an iframe never allowed. Resolves once the pages are laid out; a failure is shown in the box.
  async _showPdfDocument(bytes) {
    const box = this.$root.find(".viewer-pdf");
    if (!this._pdfView) {
      this._pdfView = new DVPdfDocument.PdfView({
        container: box[0], doc: this.doc, win: this.win,
        // A wheel that the host's config gives something to do still scrolls the pages: they have no other scroll.
        wheelZooms: () => this.viewerToolMode === "zoom" && !(DV.viewerConfig && DV.viewerConfig.wheel()),
        onZoom: () => this.updateViewerToolControls(),
        onPage: () => this._pdfPageChanged(),
      });
    }
    box.removeClass("viewer-pdf-failed").show();
    const request = this._pdfRequest;
    try {
      await this._pdfView.open(bytes);
      if (this._pdfRequest === request) this.updateToolSettingsVisibility();
      if (this.onPainted) this.onPainted();
    } catch (error) {
      if (this._pdfRequest !== request) return; // closed while it opened: the pane shows something else
      box.addClass("viewer-pdf-failed").text(error && error.message ? t("This PDF can't be shown: {reason}", { reason: error.message }) : t("This PDF can't be shown."));
      throw error;
    }
  }

  _hidePdfDocument() {
    this._pdfRequest = null;
    if (this._isPdfShown()) {
      this.$root.find(".hud-zoom").text("");
      this.$root.find(".viewport-hud-bottom-right").removeClass("has-content");
      this.$root.find(".btn-reset-view").hide();
    }
    if (this._pdfView) this._pdfView.close();
    this.$root.find(".viewer-pdf").hide();
  }

  // Hiding the box closes the view, so one with pages is on the pane.
  _isPdfShown() {
    return !!this._pdfView && this._pdfView.pageCount() > 0;
  }

  async renderFirstSeriesPdf() {
    const seriesInfo = this._originalSeriesInfo();
    if (!seriesInfo) return;
    const pdfInstances = DV.getSeriesPdfInstances(seriesInfo);
    if (pdfInstances.length === 0) {
      return;
    }
    const pdfIndex = Math.min(Math.max(this.activeContainerInstanceIndex, 0), pdfInstances.length - 1);
    this.activeContainerInstanceIndex = pdfIndex;
    const selected = pdfInstances[pdfIndex];
    if (this._documentNotHere("pdf", seriesInfo, pdfInstances, pdfIndex)) return;
    // Another render (an image, an SR, the next PDF) hides the PDF box and clears this: a late answer for this PDF
    // must not cover what the pane shows by then.
    const request = {};
    this._pdfRequest = request;
    let cachedPdf = null;
    if (typeof DV.opfsCache !== 'undefined' && DV.opfsCache.get) {
      this.studyStore.setInstanceFrameInFlight(selected, DV.StudyStore.PDF_CACHE_FRAME_INDEX, true);
      cachedPdf = await DV.opfsCache.get(
        selected.studyInstanceUID,
        selected.seriesInstanceUID,
        selected.sopInstanceUID,
        DV.StudyStore.PDF_CACHE_FRAME_INDEX
      );
    }
    let response = null;
    if (cachedPdf && cachedPdf.dataBytes instanceof Uint8Array && cachedPdf.dataBytes.length > 0) {
      this.studyStore.markInstanceFrameCached(selected, DV.StudyStore.PDF_CACHE_FRAME_INDEX);
      response = {
        dataBytes: cachedPdf.dataBytes,
        mimeType: cachedPdf.mimeType || "application/pdf"
      };
    } else {
      try {
        response = await this.source.wsRequest("studies.pdf", {
          studyInstanceUID: selected.studyInstanceUID,
          seriesInstanceUID: selected.seriesInstanceUID,
          sopInstanceUID: selected.sopInstanceUID,
        });
      } catch (error) {
        this.studyStore.markInstanceFrameFailed(selected, DV.StudyStore.PDF_CACHE_FRAME_INDEX);
        // Not what the pane shows any more, or the pane says itself what became of it.
        if (this._pdfRequest !== request || (this._document && this._sayDocument())) return;
        throw error;
      }
      if (!this.studyStore.closed && typeof DV.opfsCache !== 'undefined' && DV.opfsCache.set) {
        await DV.opfsCache.set(
          selected.studyInstanceUID,
          selected.seriesInstanceUID,
          selected.sopInstanceUID,
          DV.StudyStore.PDF_CACHE_FRAME_INDEX,
          response
        );
      }
      this.studyStore.markInstanceFrameCached(selected, DV.StudyStore.PDF_CACHE_FRAME_INDEX);
    }

    const bytes = response.dataBytes;
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      this.studyStore.markInstanceFrameFailed(selected, DV.StudyStore.PDF_CACHE_FRAME_INDEX);
      throw new Error("PDF payload is missing binary data");
    }
    if (this._pdfRequest !== request) return;
    this.$root.find(".viewer-image").hide();
    this.$root.find(".viewer-sr").hide().empty();
    this.$root.find(".viewer-placeholder").hide();
    const pdfSeriesLabel = DV.getSeriesDisplayLabel(seriesInfo);
    // Its pages are added once they are known (_pdfPageChanged).
    const pdfSubtitle = pdfInstances.length > 1 ? `PDF ${pdfIndex + 1}/${pdfInstances.length}` : "PDF";
    this._setHud(pdfSeriesLabel, pdfSubtitle);
    this.stopMultiframePlayback();
    this.showMetadataOnlyToolbar();
    if (this.isActivePane) $("#viewer-tool-settings").removeClass("visible");
    await this._showPdfDocument(bytes);
  }

  // --- DICOM Structured Report (SR) rendering ---
  // SR content arrives inline in the study metadata (ContentSequence tree), so no server
  // round-trip is needed to display it.

  findSeriesAndImageIndexForSop(sopInstanceUID) {
    const target = String(sopInstanceUID || "").trim();
    if (!target) return null;
    const seriesList = this.studyEntry ? this.studyEntry.seriesList : [];
    for (let seriesIndex = 0; seriesIndex < seriesList.length; seriesIndex++) {
      const images = DV.getSeriesImageInstances(seriesList[seriesIndex]);
      const imageIndex = images.findIndex((inst) => String(inst.sopInstanceUID || "").trim() === target);
      if (imageIndex >= 0) {
        return { seriesIndex, imageIndex };
      }
    }
    return null;
  }

  resolveImageInstanceForSop(sopInstanceUID) {
    const location = this.findSeriesAndImageIndexForSop(sopInstanceUID);
    if (!location) return null;
    const images = DV.getSeriesImageInstances(this.studyEntry.seriesList[location.seriesIndex]);
    return images[location.imageIndex] || null;
  }

  navigateToSopInstance(sopInstanceUID) {
    const location = this.findSeriesAndImageIndexForSop(sopInstanceUID);
    if (!location) {
      this.setStatusText(t("Referenced image was not found in this study."));
      return;
    }
    const selecting = this._selectSeriesIndex(location.seriesIndex, { byReader: true });
    this.holdImage();
    selecting
      .then(() => {
        this.selectedSeriesImageIndex = location.imageIndex;
        this.selectedFrameIndex = 0;
        this.applyDefaultFrameRateForSelection();
        return this.renderCurrentSeriesImage();
      })
      .catch((error) => {
        console.error(error);
        this.setStatusText(error.message || t("Failed to open referenced image"));
      });
  }

  async renderFirstSeriesSr() {
    const seriesInfo = this._originalSeriesInfo();
    if (!seriesInfo) return;
    const srInstances = DV.getSeriesSrInstances(seriesInfo);
    if (srInstances.length === 0) {
      return;
    }
    const srIndex = Math.min(Math.max(this.activeContainerInstanceIndex, 0), srInstances.length - 1);
    this.activeContainerInstanceIndex = srIndex;
    const selected = srInstances[srIndex];
    if (this._documentNotHere("sr", seriesInfo, srInstances, srIndex)) return;

    this.stopMultiframePlayback();
    this.$root.find(".viewer-image").hide();
    this._hidePdfDocument();
    this.$root.find(".viewer-placeholder").hide();

    const instanceMetadata = DV.findInstanceMetadataInStudy(this.studyEntry.metadata, seriesInfo.seriesInstanceUID, selected.sopInstanceUID);
    if (!instanceMetadata) {
      this.$root.find(".viewer-sr").hide().empty();
      this.$root.find(".viewer-placeholder").text(t("Structured Report content unavailable.")).show();
    } else {
      this.$root.find(".viewer-sr").html(vcRenderSrDocument(instanceMetadata)).show();
      if (this.onPainted) this.onPainted();
    }

    const label = DV.getSeriesDisplayLabel(seriesInfo);
    const subtitleParts = [t("Structured Report")];
    if (srInstances.length > 1) {
      subtitleParts.push(t("Instance {index}/{count}", { index: srIndex + 1, count: srInstances.length }));
    }
    this._setHud(label, subtitleParts.join(" · "));
    if (this.isActivePane) $("#viewer-tool-settings").removeClass("visible");
    if (this.viewerToolMode === "browse" && srInstances.length > 1) {
      this.setViewerToolMode("scroll");
    } else {
      this.showMetadataOnlyToolbar();
    }
  }

  // --- Presentation State (GSPS/PR) resolution + rendering ---
  // A PR object has no pixel data of its own; it's a set of instructions (window/level,
  // displayed-area crop, graphic annotations) to apply on top of image(s) it references
  // elsewhere in the study. It is on or off in a pane (showPresentationState, hidePresentationState) over the whole series
  // that its images are of: those that it doesn't name are shown plain between them. Choosing its own entry of the series
  // list turns it on.

  clearPresentationStateAnnotations() {
    const svg = this.$root.find(".viewer-pr-annotations")[0];
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    $(svg).hide();
  }

  // Draws one PR's per-image annotations (already resolved by study-store.js's buildPresentationStatePlan)
  // into .viewer-pr-annotations. The SVG's viewBox is set to the image's own pixel dimensions
  // with preserveAspectRatio="xMidYMid meet", mirroring .viewer-image's object-fit:contain, so
  // DICOM pixel coordinates map onto the rendered image with no manual scaling math.
  renderPresentationStateAnnotations(annotations, columns, rows) {
    const svg = this.$root.find(".viewer-pr-annotations")[0];
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    if (!annotations || annotations.length === 0 || !(columns > 0) || !(rows > 0)) {
      $(svg).hide();
      return;
    }

    svg.setAttribute("viewBox", `0 0 ${columns} ${rows}`);
    const fontSize = Math.max(10, columns * 0.022);

    annotations.forEach((annotation) => {
      if (annotation.type === "text") {
        const justification = String(annotation.justification || "LEFT").toUpperCase();
        const x = justification === "CENTER"
          ? (annotation.x0 + annotation.x1) / 2
          : justification === "RIGHT" ? annotation.x1 : annotation.x0;
        const anchor = justification === "CENTER" ? "middle" : justification === "RIGHT" ? "end" : "start";
        const text = this.doc.createElementNS(VC_SVG_NS, "text");
        text.setAttribute("x", x);
        text.setAttribute("y", annotation.y1);
        text.setAttribute("text-anchor", anchor);
        text.setAttribute("font-size", fontSize);
        text.setAttribute("fill", annotation.color);
        text.setAttribute("class", "pr-annotation-text");
        text.textContent = annotation.text;
        svg.appendChild(text);
      } else if (annotation.type === "polyline" && annotation.points.length >= 2) {
        const poly = this.doc.createElementNS(VC_SVG_NS, "polyline");
        poly.setAttribute("points", annotation.points.map((p) => `${p[0]},${p[1]}`).join(" "));
        poly.setAttribute("stroke", annotation.color);
        poly.setAttribute("class", "pr-annotation-line");
        svg.appendChild(poly);
      }
    });

    $(svg).show();
  }

  // The annotations of the presentation state in the pane on this image, but for those that the viewer saved and has read
  // back: these are drawn as measurements, with what they read now (measurements.js visibleRecords).
  _statedAnnotations(sop) {
    const planned = this.activePresentationStatePlan && this.activePresentationStatePlan.perImage.get(sop);
    const saves = window.DVMeasurementSave;
    const isHere = (of) => !!of && !!saves && saves.isReadBack(of);
    const all = planned ? planned.annotations : [];
    return { drawn: all.filter((a) => !isHere(a.of)), here: all.filter((a) => isHere(a.of)).flatMap((a) => a.of) };
  }

  // Whether `record` is one that this pane's presentation state leaves to the measurements.
  isRecordOfPresentationState(record) {
    return this._statedAnnotations(record.sopUid).here.some(({ root }) => root === window.DVMeasurementSave.rootOf(record.id));
  }

  _drawStatedAnnotations(sop, columns, rows) {
    this.renderPresentationStateAnnotations(this._statedAnnotations(sop).drawn, columns, rows);
  }

  /**
   * What there is to say of the presentation state that is on, for the list of the pane's objects (study-objects.js): { lines, isPartial }. Where a
   * measurement of the viewer's own is among its marks, its value is the one that was saved. isPartial: not all of the state can be seen.
   */
  presentationStateNotes() {
    const plan = this.activePresentationStatePlan;
    if (!plan) return { lines: [], isPartial: false };
    const selected = this.getSelectedImageInstance();
    const isAsSaved = !!selected && this._statedAnnotations(selected.sopInstanceUID).drawn.some((a) => a.of);
    const missing = (plan.colours && plan.colours.missing) || "";
    return {
      lines: [
        ...this._presentationStateLines(),
        ...(isAsSaved ? [t("Values as saved. The measurement list has the values of now.")] : []),
        ...(missing ? [missing] : []),
      ],
      isPartial: plan.unshown.length > 0 || !!missing,
    };
  }

  // What was saved has been read back since the pane was drawn.
  redrawPresentationStateAnnotations() {
    const selected = this.activePresentationStatePlan && this.getSelectedImageInstance();
    const metadata = selected && this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    if (metadata) this._drawStatedAnnotations(selected.sopInstanceUID, Number(metadata.Columns), Number(metadata.Rows));
  }

  // Called after every render of the current image to draw that image's Presentation State
  // annotations, if any, and apply its displayed-area crop as the new zoom/pan baseline - once
  // per PR activation, and again whenever scrolling reaches an image whose own crop differs (a
  // presentation group of per-image GSPS can give every image its own displayed area; an image
  // sharing the previous crop keeps the reader's zoom/pan).
  // Every render landing (server JPEG, cache hits, each GPU tier) passes through here, so this is also where a
  // pane's display rule is applied to the image now shown: after the crop, which wins over align/size.
  applyPresentationStateVisualsForCurrentImage(selectedInstance) {
    this._applyPresentationStateVisuals(selectedInstance);
    this._applyDisplayRule();
  }

  _applyPresentationStateVisuals(selectedInstance) {
    if (!this.activePresentationStatePlan || !selectedInstance) {
      this.pendingPresentationStateCropApply = false;
      this.appliedPresentationStateCropKey = null;
      this.clearPresentationStateAnnotations();
      return;
    }

    const planEntry = this.activePresentationStatePlan.perImage.get(selectedInstance.sopInstanceUID);
    const instanceMetadata = this.findInstanceMetadataBySop(selectedInstance.seriesInstanceUID, selectedInstance.sopInstanceUID);
    const columns = instanceMetadata ? Number(instanceMetadata.Columns) : NaN;
    const rows = instanceMetadata ? Number(instanceMetadata.Rows) : NaN;

    this._drawStatedAnnotations(selectedInstance.sopInstanceUID, columns, rows);

    const crop = planEntry && planEntry.crop;
    const cropKey = crop ? `${crop.left},${crop.top},${crop.right},${crop.bottom}` : null;
    if (!crop && this.appliedPresentationStateCropKey) this._leaveCrop();
    if (this.pendingPresentationStateCropApply || (cropKey && cropKey !== this.appliedPresentationStateCropKey)) {
      this.pendingPresentationStateCropApply = false;
      if (crop) {
        this.appliedPresentationStateCropKey = cropKey;
        const box = this.getViewportSize();
        const cropTransform = vcComputeCropZoomPan(crop, columns, rows, box.width, box.height);
        if (cropTransform) {
          this.viewerImageState.zoom = cropTransform.zoom;
          this.viewerImageState.panX = cropTransform.panX;
          this.viewerImageState.panY = cropTransform.panY;
          this._cropJustApplied = true;
          this.applyViewerImageState();
        }
      }
    }
  }

  // The displayed area is another image's, or of a state that is off: the whole image again.
  _leaveCrop() {
    this.appliedPresentationStateCropKey = null;
    Object.assign(this.viewerImageState, { zoom: 1, panX: 0, panY: 0 });
    this._displayImageKey = null; // a protocol's rule places it anew
    this.applyViewerImageState();
  }

  // --- Key Object Selection (KOS) rendering ---
  // A KOS document doesn't have pixel data of its own — it's a pointer to one or more images
  // elsewhere in the study (plus optional descriptive text). So instead of a dedicated content
  // view like SR gets, we resolve its references to real image instances and swap them in as
  // the "series" being browsed, reusing the normal image viewport/toolbar/navigation.

  async renderFirstSeriesKos() {
    const kosSeriesInfo = this._originalSeriesInfo();
    if (!kosSeriesInfo) return;
    const kosInstances = DV.getSeriesKosInstances(kosSeriesInfo);
    if (kosInstances.length === 0) return;

    const kosIndex = Math.min(Math.max(this.activeContainerInstanceIndex, 0), kosInstances.length - 1);
    this.activeContainerInstanceIndex = kosIndex;
    const selected = kosInstances[kosIndex];
    if (this._documentNotHere("kos", kosSeriesInfo, kosInstances, kosIndex)) return;
    const instanceSuffix = kosInstances.length > 1 ? ` ${kosIndex + 1}/${kosInstances.length}` : "";

    const kosMetadata = DV.findInstanceMetadataInStudy(this.studyEntry.metadata, kosSeriesInfo.seriesInstanceUID, selected.sopInstanceUID);

    const referencedRefs = [];
    if (kosMetadata) {
      DV.collectSrImageReferences(kosMetadata.ContentSequence, referencedRefs);
    }
    const seenKeys = new Set();
    const resolvedImages = [];
    // A reference to any instance of a slide (a level, its OVERVIEW or LABEL) is the slide: shown in the slide viewport,
    // never one base-level tile as a 1x1 image (and never the LABEL).
    const slides = [];
    referencedRefs.forEach((ref) => {
      const slideSeries = DV.findSlideSeriesForSop(this.studyEntry, ref.sopInstanceUID);
      if (slideSeries) {
        if (!slides.includes(slideSeries)) slides.push(slideSeries);
        return;
      }
      const image = this.resolveImageInstanceForSop(ref.sopInstanceUID);
      if (!image) return;
      const key = `${image.sopInstanceUID}:f${ref.frameIndex}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      resolvedImages.push({ ...image, initialFrameIndex: ref.frameIndex });
    });

    const captionItems = [];
    if (kosMetadata) {
      vcCollectSrTextItems(kosMetadata.ContentSequence, captionItems);
    }
    const title = kosMetadata ? vcGetSrConceptLabel(kosMetadata) : null;
    // Its words are in the list of the pane's objects, not over the image.
    this.keyImageNotes = [...(title ? [title] : []), ...captionItems.map(({ label, value }) => (label ? `${label}: ${value}` : value))];

    this.stopMultiframePlayback();
    this._hidePdfDocument();
    this.$root.find(".viewer-sr").hide().empty();
    // Another KOS document of the series after one that showed a slide: that slide is closed first.
    if (this.slideViewport && this.slideViewport.active) {
      if (this.slideHud) {
        this.slideHud.destroy();
        this.slideHud = null;
      }
      this.slideViewport.close();
    }

    // Only slides: the (first) slide opens in this pane's slide viewport, the KOS series still selected.
    if (resolvedImages.length === 0 && slides.length > 0) {
      this.selectedSeries = { ...slides[0], kosSlideOf: kosSeriesInfo.seriesInstanceUID };
      this.selectedSeriesImageIndex = 0;
      this.selectedFrameIndex = 0;
      if (slides.length > 1) this.setStatusText(t("This key object selection references {count} slides: the first is shown, the others open from their own series.", { count: slides.length }));
      try {
        await this._openSlide();
      } catch (error) {
        if (this._loadAbandoned(error) || (error && error.code === "CANCELLED")) return;
        console.warn("[viewer] slide open failed", error);
        this.showLoadFailure(t("This slide could not be shown: {reason}", { reason: (error && error.message) || error }));
      }
      return;
    }
    if (slides.length > 0) this.setStatusText(t("This key object selection also references a slide: it opens from its own series."));

    if (resolvedImages.length === 0) {
      this.$root.find(".viewer-image").hide();
      this.$root.find(".viewer-placeholder")
        .text(t("Key Object Selection references image(s) not available in this study."))
        .show();
      const label = DV.getSeriesDisplayLabel(kosSeriesInfo);
      this._setHud(label, `${t("Key Object Selection")}${instanceSuffix}`);
      if (this.isActivePane) $("#viewer-tool-settings").removeClass("visible");
      this.showMetadataOnlyToolbar();
      return;
    }

    this.selectedSeries = {
      ...kosSeriesInfo,
      instances: resolvedImages,
      isKosReference: true,
    };
    this.selectedSeriesImageIndex = 0;
    this.selectedFrameIndex = Math.max(0, resolvedImages[0].initialFrameIndex || 0);
    this.applyDefaultFrameRateForSelection();
    await this.renderCurrentSeriesImage();
  }

  // The pane of a series of presentation states of which none can be shown over its images (_openStateOf): why. `sops`: the objects of the one that
  // was shown before (it can't be told from a header that isn't here).
  async renderFirstSeriesPr(sops = null) {
    const prSeriesInfo = this._originalSeriesInfo();
    if (!prSeriesInfo) return;
    const group = sops || DV.getSeriesPrInstances(prSeriesInfo).map((inst) => inst.sopInstanceUID);
    if (this._documentNotHere("pr", prSeriesInfo, [null], 0, group)) return;
    this._sayPresentationStateNotShown(DV.getSeriesDisplayLabel(prSeriesInfo), DV.whyNoPresentationState(prSeriesInfo, this.studyEntry));
  }

  // Whether the object is one that may speak now (_documentHere, of a presentation state). A source whose studies don't change says nothing.
  _isStateHere(sop) {
    if (!this.source || typeof this.source.instanceState !== "function") return true;
    const state = this.source.instanceState(this.studyEntry.studyInstanceUID, sop);
    return !!state && state.state !== "failed" && state.state !== "removed" && state.headed !== false;
  }

  // Where the images of a presentation state are: { seriesIndex, imageIndex }, in the pane's own series and at its own image if they are among them.
  // null: in none that can be shown with it.
  _homeOfState(plan) {
    const { seriesList } = this.studyEntry;
    const firstIn = (series) => (series.slide ? -1 : DV.getSeriesImageInstances(series).findIndex((inst) => plan.referencedSopSet.has(inst.sopInstanceUID)));
    const own = seriesList.indexOf(this.selectedSeries);
    if (own >= 0 && firstIn(this.selectedSeries) >= 0) {
      const now = this.getSelectedImageInstance();
      const isOfState = !!now && plan.referencedSopSet.has(now.sopInstanceUID);
      return { seriesIndex: own, imageIndex: isOfState ? this.selectedSeriesImageIndex : firstIn(this.selectedSeries), frameIndex: isOfState ? this.selectedFrameIndex : 0 };
    }
    const seriesIndex = seriesList.findIndex((series) => firstIn(series) >= 0);
    return seriesIndex < 0 ? null : { seriesIndex, imageIndex: firstIn(seriesList[seriesIndex]), frameIndex: 0 };
  }

  // The series at `index` is one of presentation states: its first, or that of `sops`, is on from here. -> its home (_homeOfState), or null: none can be shown.
  _openStateOf(index, sops = null, given = null) {
    const series = this.studyEntry.seriesList[index];
    if (!series || !series.representative || series.representative.kind !== "pr") return null;
    const states = DV.getDisplayablePresentationStateInstances(series, this.studyEntry);
    const objectsOf = (state) => state.prMetadataList.map((pr) => String(pr.SOPInstanceUID || "").trim());
    const state = sops ? states.find((one) => objectsOf(one).some((sop) => sops.includes(sop))) : states[0];
    if (!state || !objectsOf(state).some((sop) => this._isStateHere(sop))) return null;
    const { seriesList } = this.studyEntry;
    const isOfGiven = !!given && DV.getSeriesImageInstances(seriesList[given.seriesIndex]).some((inst) => state.plan.referencedSopSet.has(inst.sopInstanceUID));
    const home = isOfGiven ? { frameIndex: 0, ...given } : this._homeOfState(state.plan);
    if (home) this._setPresentationState(state);
    return home;
  }

  /**
   * Turns a presentation state on, over the series that its images are of: the pane's own where that is one, at its own image if the state is of it.
   * Instead of another one that is on. `stays`: at its own image in any case. -> whether it is on
   */
  async showPresentationState(sop, { stays = false } = {}) {
    if (!this.studyEntry || this.destroyed) return false;
    const at = this._locatePresentationState(sop);
    if (!at) return false;
    const { seriesList } = this.studyEntry;
    const [state] = DV.getDisplayablePresentationStateInstances(seriesList[at.index], this.studyEntry).slice(at.displayableIndex);
    const home = this._homeOfState(state.plan);
    if (!home) return false;
    const isPlain = !this._document && !(this.mprController && this.mprController.active) && !(this.tileMode && this.tileMode.active) && this.isImageSelectionActive();
    if (!isPlain || seriesList[home.seriesIndex] !== this.selectedSeries) {
      if (this.tileMode && this.tileMode.active) this.setTileGrid("1x1");
      if (this.mprController && this.mprController.active) this.exitMpr();
      await this._selectSeriesIndex(at.index, { state: sop });
      return this.selectedPresentationStateSopUid === state.sopInstanceUID;
    }
    this.stopMultiframePlayback();
    if (this._fusion) this._fusion.onBaseSeriesChanged(); // another state's colours, or the reader's
    this._clearActivePresentationStateInternal();
    this._setPresentationState(state);
    // The state's own window, not the one that the reader had.
    this.autoWindowLevelActive = false;
    this.seriesWindowLevelOverride = null;
    this.seriesWindowLevelOverrideSeriesUid = null;
    if (this.time) this.time.releaseWindow();
    this.windowLevelPresetActiveIndex = VC_WINDOW_LEVEL_DEFAULT_INDEX;
    this.updateWindowLevelPresetToolbar();
    if (!stays && home.imageIndex !== this.selectedSeriesImageIndex) {
      this.selectedSeriesImageIndex = home.imageIndex;
      this.selectedFrameIndex = home.frameIndex;
      this.applyDefaultFrameRateForSelection();
    }
    this.onSelectionChanged();
    this.paintToolbar();
    await this._drawWithState();
    return true;
  }

  /** Turns it off: the pane stays at its image. -> whether one was on */
  async hidePresentationState() {
    this._stateHeld = null;
    if (!this.activePresentationStatePlan) return false;
    this._dropPresentationState();
    this.onSelectionChanged();
    if (this.isImageSelectionActive() && !(this.mprController && this.mprController.active)) await this.renderCurrentSeriesImage();
    return true;
  }

  _dropPresentationState() {
    const { colours } = this.activePresentationStatePlan || {};
    this._clearActivePresentationStateInternal();
    if (colours && this._fusion) this._fusion.onBaseSeriesChanged();
  }

  async _drawWithState() {
    const plan = this.activePresentationStatePlan;
    await this.renderCurrentSeriesImage();
    if (plan && plan.colours && this.activePresentationStatePlan === plan) await this._showStateColours(plan.colours);
  }

  // The object of the state that is on was replaced, failed or has gone: nothing of it is on the screen from now on. It comes on again with its object
  // (_followPresentationState), unless the reader went on to another series.
  _holdPresentationState() {
    const sops = this.activePresentationStateSops;
    this._dropPresentationState();
    this._stateHeld = { sops };
  }

  // The study changed. -> whether what is drawn is another by it
  _followPresentationState() {
    if (!this.studyEntry) return false;
    const isShown = (sop) => this._isStateHere(sop) && !!this._locatePresentationState(sop);
    if (this.activePresentationStatePlan) {
      const still = this.activePresentationStateSops.find(isShown);
      if (still) return this._followStateHeader(still);
      this._holdPresentationState();
      const states = typeof this.source.instanceState === "function" ? this._stateHeld.sops.map((sop) => this.source.instanceState(this.studyEntry.studyInstanceUID, sop)) : [];
      const state = states.find((one) => one && one.state === "failed") || states.find(Boolean);
      if (state) this.setStatusText(DV.missingText(vcDocumentWhich("pr", 0, 1), state));
      return true;
    }
    const sop = this._stateHeld && this._stateHeld.sops.find(isShown);
    if (!sop) return false;
    this._stateHeld = null;
    this.showPresentationState(sop, { stays: true }).catch((error) => console.warn("[viewer] a presentation state could not be shown again", error));
    return true;
  }

  // The state that is on has another header by now: it is shown by that one, at the image that the pane is at. -> whether it has
  _followStateHeader(sop) {
    const { metadata, seriesList } = this.studyEntry;
    if (metadata === this._stateMetadata) return false;
    this._stateMetadata = metadata;
    const at = this._locatePresentationState(sop);
    const state = DV.getDisplayablePresentationStateInstances(seriesList[at.index], this.studyEntry)[at.displayableIndex];
    if (JSON.stringify(state.prMetadataList) === this._stateHeaders) return false;
    this._dropPresentationState();
    this._setPresentationState(state);
    this.onSelectionChanged();
    if (state.plan.colours) this._showStateColours(state.plan.colours);
    return true;
  }

  // In the pane's place for the picture: why this presentation state has none (DV.whyNoPresentationState).
  _sayPresentationStateNotShown(label, why) {
    this.stopMultiframePlayback();
    this._hidePdfDocument();
    this.$root.find(".viewer-image, .viewer-sr").hide();
    const text = {
      away: () => t("Presentation State references image(s) not available in this study."),
      states: () => t("This presentation state refers only to other presentation states, not to images."),
      none: () => t("This presentation state doesn't say which images it is for."),
    }[why]();
    this.$root.find(".viewer-placeholder").text(text).show();
    this._setHud(label, t("Presentation State"));
    if (this.isActivePane) $("#viewer-tool-settings").removeClass("visible");
    this.showMetadataOnlyToolbar();
    if (this.onPainted) this.onPainted();
  }

  // What the presentation state in the pane does where no mark says that one is there, and what of it isn't drawn.
  _presentationStateLines() {
    const { hasMarks, hasWindow, hasArea, unshown } = DV.describePresentationStatePlan(this.activePresentationStatePlan);
    const { colours } = this.activePresentationStatePlan;
    const lines = [];
    if (!hasMarks && !colours && !unshown.includes("marks")) {
      if (hasWindow && hasArea) lines.push(t("Window and displayed area, no marks"));
      else if (hasWindow) lines.push(unshown.length ? t("Window settings, no marks") : t("Window settings only, no marks"));
      else if (hasArea) lines.push(t("Displayed area, no marks"));
      else if (!unshown.length) lines.push(t("Changes nothing: no window settings, no marks"));
    }
    const words = { marks: () => t("some of its marks"), turned: () => t("rotation or flip"), shutter: () => t("shutter"), inverted: () => t("inverted greys") };
    if (unshown.length) lines.push(t("Not shown here: {parts}", { parts: unshown.map((part) => words[part]()).join(", ") }));
    return lines;
  }

  // The colours of the presentation state that is on, once its images are shown. What keeps them from being shown is in its notes.
  async _showStateColours(colours) {
    const plan = this.activePresentationStatePlan;
    const isStill = () => !this.destroyed && !!plan && this.activePresentationStatePlan === plan && plan.colours === colours && !!this.selectedSeries;
    if (!isStill()) return;
    let why;
    try {
      why = await DV.colourStates.show(this, colours, isStill, plan.referencedSopSet);
    } catch (error) {
      console.warn("[viewer] the colours of a presentation state could not be shown", error);
      why = (error && error.message) || t("failed to load");
    }
    if (!isStill()) return;
    colours.missing = why ? t("Shown without its colours: {reason}", { reason: why }) : "";
    if (DV.studyObjects) DV.studyObjects.changed();
  }

  renderFirstSeriesMetadataOnly() {
    const seriesInfo = this._originalSeriesInfo();
    if (!seriesInfo) return;
    const otherInstances = DV.getSeriesOtherInstances(seriesInfo);
    if (otherInstances.length === 0) {
      return;
    }
    const otherIndex = Math.min(Math.max(this.activeContainerInstanceIndex, 0), otherInstances.length - 1);
    this.activeContainerInstanceIndex = otherIndex;
    if (this._documentNotHere("other", seriesInfo, otherInstances, otherIndex)) return;

    this.stopMultiframePlayback();
    this.$root.find(".viewer-image").hide();
    this._hidePdfDocument();
    this.$root.find(".viewer-sr").hide().empty();
    this.$root.find(".viewer-placeholder")
      .text((DV.segmentations && DV.segmentations.reasonOf(seriesInfo)) || (DV.parametricMaps && DV.parametricMaps.reasonOf(seriesInfo)) || t("Metadata-only DICOM instance selected. Use Metadata to inspect details."))
      .show();

    const label = DV.getSeriesDisplayLabel(seriesInfo);
    const subtitleParts = [t("Metadata-only instance")];
    if (otherInstances.length > 1) {
      subtitleParts.push(t("Instance {index}/{count}", { index: otherIndex + 1, count: otherInstances.length }));
    }
    this._setHud(label, subtitleParts.join(" · "));
    if (this.isActivePane) $("#viewer-tool-settings").removeClass("visible");
    if (this.viewerToolMode === "browse" && otherInstances.length > 1) {
      this.setViewerToolMode("scroll");
    } else {
      this.showMetadataOnlyToolbar();
    }
    if (this.onPainted) this.onPainted();
  }

  // The series' ORIGINAL (as StudyStore built it) seriesList entry - unlike this.selectedSeries,
  // never substituted with resolved referenced images (see renderFirstSeriesKos/Pr) or otherwise
  // mutated. The stable source of "how many PDF/SR/KOS/PR/other instances does this series
  // actually have" that container-instance navigation and each renderFirstSeriesX needs, so
  // re-rendering after a step sees the real series, not whatever a previous step substituted in.
  _originalSeriesInfo() {
    if (!this.studyEntry || this.seriesIndex < 0) return null;
    return this.studyEntry.seriesList[this.seriesIndex] || null;
  }

  // Which "container" kind (pdf/sr/kos/pr/other) the current series pages through at the
  // Instance level, and its full instance list - matches the exact priority _selectSeriesIndex's
  // own dispatch uses, so this always agrees with what's actually on screen. null for a plain
  // image series (getSeriesImageInstances/navigateSeriesImages already covers Instance for
  // those) or one with nothing to page between at this level.
  _containerInstanceKindAndList() {
    const seriesInfo = this._originalSeriesInfo();
    if (!seriesInfo || DV.getSeriesImageInstances(seriesInfo).length > 0) return null;
    const pdfInstances = DV.getSeriesPdfInstances(seriesInfo);
    if (pdfInstances.length > 0) return { kind: "pdf", instances: pdfInstances };
    const srInstances = DV.getSeriesSrInstances(seriesInfo);
    if (srInstances.length > 0) return { kind: "sr", instances: srInstances };
    const kosInstances = DV.getSeriesKosInstances(seriesInfo);
    if (kosInstances.length > 0) return { kind: "kos", instances: kosInstances };
    // One entry per presentation group that actually resolves to something (see
    // getDisplayablePresentationStateInstances' own doc) - not raw getSeriesPrInstances - so
    // "N/M" and prev/next count groups (a session of per-image GSPS is one stack) and never
    // try to land on a non-displayable "meta" PR.
    // Deliberately computed last (real work: a full plan build per candidate), only once pdf/sr/
    // kos have already ruled themselves out - matches _selectSeriesIndex's own dispatch priority.
    const prInstances = DV.getDisplayablePresentationStateInstances(seriesInfo, this.studyEntry);
    if (prInstances.length > 0) return { kind: "pr", instances: prInstances };
    const otherInstances = DV.getSeriesOtherInstances(seriesInfo);
    if (otherInstances.length > 0) return { kind: "other", instances: otherInstances };
    return null;
  }

  // delta's sign also picks which end of the newly-selected image's frame range to land on -
  // continuing a downward scroll that just ran out of frames in the previous (multiframe)
  // instance should land on frame 0 of the next one, and continuing an upward scroll should
  // land on the LAST frame of the previous one, so drag/wheel scroll flows continuously across
  // an instance boundary instead of visibly snapping back to frame 1. Single-frame instances
  // (frameCount 1) land on frame 0 either way, matching prior behavior. Returns whether it
  // actually moved, so stepImageSelection can fall through to navigateContainerInstances once
  // this (and navigateSelectedImageFrames) are both exhausted.
  navigateSeriesImages(delta) {
    if (!this.selectedSeries) return false;
    // Tile mode: a row (cols images) per step.
    if (this.tileMode && this.tileMode.active) return this.tileMode.stepRows(Math.sign(delta));
    if (this.time && this.time.steps && !this._shownWasRemoved) return this.time.step(Math.sign(delta));
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    if (images.length <= 1 && !this._shownWasRemoved) return false;
    // The image after a removed one has its index.
    const newIndex = this.selectedSeriesImageIndex + delta - (this._shownWasRemoved && delta > 0 ? 1 : 0);
    if (newIndex < 0 || newIndex >= images.length) return false;
    this.stopMultiframePlayback();
    this.selectedSeriesImageIndex = newIndex;
    this.selectedFrameIndex = delta < 0 ? Math.max(0, DV.getFrameCountForInstance(images[newIndex]) - 1) : 0;
    this.applyDefaultFrameRateForSelection();
    this.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Image navigation failed"));
    });
    this.paintToolbar();
    return true;
  }

  // Returns false (not just at frameCount<=1, but also at either end of the frame range) so a
  // caller stepping through a series - see stepImageSelection() - can fall through to
  // navigateSeriesImages() and keep moving into the next/previous instance, instead of scroll
  // input getting swallowed and stuck at the boundary once a series has multiple multiframe
  // instances.
  navigateSelectedImageFrames(delta) {
    if (this._slideOwnsPane()) return false; // a slide's frames are its tiles: nothing to step through
    if (this.isPdfSelected()) return this.navigatePdfPages(delta);
    if (this.time && this.time.steps && !this._shownWasRemoved) return this.time.stepSlice(Math.sign(delta));
    const frameCount = this.getSelectedImageFrameCount();
    if (frameCount <= 1) return false;
    // A grid of frames: the first tile moves, and stops at the last full page (setFirst says whether it moved).
    if (this._tileGridLists("frames")) {
      if (!this.tileMode.setFirst(this.tileMode.first + delta)) return false;
      this.paintToolbar();
      return true;
    }
    const newIndex = this.selectedFrameIndex + delta;
    if (newIndex < 0 || newIndex >= frameCount) return false;
    this.selectedFrameIndex = newIndex;
    this.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Frame navigation failed"));
    });
    this.paintToolbar();
    return true;
  }

  // Steps between whole "container" instances (separate PDF/SR/KOS DICOM objects, or PR
  // presentation groups, within the current series) - the level above a frame or a KOS/PR's own
  // resolved referenced image. For PR specifically has to rebuild the whole (merged) application
  // plan (window/crop/annotations) for whichever group it lands on, same as the initial
  // activation. info.instances is already getDisplayablePresentationStateInstances' list (see
  // _containerInstanceKindAndList), so any in-bounds index here is guaranteed to actually
  // resolve - no more skip-scanning needed, and no more risk of a "can't get there from here" dead end (a non-displayable PR used to be
  // able to occupy a real slot in the sequence: reachable by landing ON it via the initial skip-
  // forward activation, but not reachable by stepping BACK to it, since a backward scan starting
  // there had nowhere further back to skip to). Returns whether it actually moved.
  navigateContainerInstances(delta) {
    const info = this._containerInstanceKindAndList();
    const removed = !!this._document && this._document.removed;
    if (!info || (info.instances.length <= 1 && !removed)) return false;
    // The document after a removed one has its index.
    const at = this.activeContainerInstanceIndex - (removed && delta > 0 ? 1 : 0);

    if (info.kind === "pr") {
      const newIndex = at + delta;
      if (newIndex < 0 || newIndex >= info.instances.length) return false;
      this._selectSeriesIndex(this.seriesIndex, { state: info.instances[newIndex].sopInstanceUID });
      return true;
    }

    const newIndex = at + delta;
    if (newIndex < 0 || newIndex >= info.instances.length) return false;
    this.activeContainerInstanceIndex = newIndex;
    this.stopMultiframePlayback();
    this._renderContainer(info.kind).catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Instance navigation failed"));
    });
    this.paintToolbar();
    return true;
  }

  // Draws the active container instance of the kind (_containerInstanceKindAndList).
  async _renderContainer(kind, sops = null) {
    const drawn = { pdf: () => this.renderFirstSeriesPdf(), sr: () => this.renderFirstSeriesSr(), kos: () => this.renderFirstSeriesKos(), pr: () => this.renderFirstSeriesPr(sops) }[kind];
    const done = drawn ? drawn() : this.renderFirstSeriesMetadataOnly();
    // What it is made of now: what comes while it is drawn isn't in it.
    this._documentShown = this._documentKey();
    await done;
  }

  // Toolbar/shortcut "next/previous Instance": jumps directly to the next/previous instance,
  // skipping the rest of the current one's frames/referenced-images - unlike scroll
  // (stepImageSelection), which treats frame+referenced-image+instance as one continuous
  // sequence. For a plain image series this is the next real image; for a KOS/PR series - even
  // while its resolved images are what's actually on screen, hence the explicit
  // isKosReference check rather than just isImageSelectionActive()
  // - it's the next KOS/PR document, not the next referenced image within the current one; for
  // everything else (PDF/SR/other) it's the same navigateContainerInstances used by scroll.
  navigateInstance(delta) {
    if (!this.selectedSeries || this._slideOwnsPane()) return;
    if (this.mprController.active && this.time && this.time.scan) return void this.time.step(Math.sign(delta));
    const isReferencePseudoSeries = this.selectedSeries.isKosReference;
    if (this.isImageSelectionActive() && !isReferencePseudoSeries) {
      const isTime = !!this.time && this.time.steps;
      if (this.navigateSeriesImages(delta) && !isTime) this._notifyLinkInteraction("scroll");
      return;
    }
    this.navigateContainerInstances(delta);
  }

  // The next series with images in `direction` (+1, -1), or -1: what has none of its own is opened from its list. Of a study without any image, the
  // next series.
  _nextSeriesIndex(direction, from = this.seriesIndex) {
    if (!this.studyEntry || from < 0) return -1;
    const { seriesList } = this.studyEntry;
    const hasImages = (series) => !!series.slide || DV.getSeriesImageInstances(series).length > 0;
    const any = !seriesList.some(hasImages);
    for (let i = from + direction; i >= 0 && i < seriesList.length; i += direction) if (any || hasImages(seriesList[i])) return i;
    return -1;
  }

  // Toolbar/shortcut "next/previous Series": switches this pane to the next/previous series with images in
  // the current study's seriesList order (the same order the series panel accordion shows) - a
  // deliberate, explicit action. Scroll/Instance stepping never does it; only the wheel at the end of a projection
  // series or a one-image series goes on to another series (wheel-series.js, through _selectSeriesIndex).
  navigateSeries(delta) {
    let newIndex = this.seriesIndex;
    for (let step = 0; step < Math.abs(delta); step++) newIndex = this._nextSeriesIndex(Math.sign(delta), newIndex);
    if (newIndex < 0 || newIndex === this.seriesIndex) return;
    this._selectSeriesIndex(newIndex, { byReader: true, keepsState: true }).catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Series navigation failed"));
    });
  }

  // Single-step frame/referenced-image/container-instance navigation, shared by wheel scroll and
  // click-drag scroll (see _wireEvents) so both gestures move through exactly the same sequence
  // one step at a time. direction is +1 (forward/down) or -1 (backward/up). Does NOT cross a
  // series boundary itself: the wheel handler does that, for the series wheel-series.js allows, after this returns
  // false; navigateSeries is the explicit action. Returns whether the step was actually handled, so callers can decide
  // whether to preventDefault/consume the gesture.
  // First or last image of the series (the frames of a single multi-frame image), from the HUD image menu and
  // Home/End. Links like a scroll. -> whether it moved.
  goToImageEdge(edge) {
    if (this._isPdfShown()) return this._pdfView.goToPage(edge === "last" ? this._pdfView.pageCount() - 1 : 0);
    if (!this.isImageSelectionActive() || this._slideOwnsPane() || (this.mprController && this.mprController.active)) return false;
    if (this.time && this.time.steps) {
      if (!this.time.edge(edge === "last")) return false;
      this._notifyLinkInteraction("scroll");
      return true;
    }
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    const last = edge === "last";
    const imageIndex = last ? images.length - 1 : 0;
    const frameIndex = last ? Math.max(0, DV.getFrameCountForInstance(images[imageIndex]) - 1) : 0;
    if (imageIndex === this.selectedSeriesImageIndex && frameIndex === (this.selectedFrameIndex || 0)) return false;
    this.stopMultiframePlayback();
    this.selectedSeriesImageIndex = imageIndex;
    this.selectedFrameIndex = frameIndex;
    this.applyDefaultFrameRateForSelection();
    this.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Image navigation failed"));
    });
    this.paintToolbar();
    this._notifyLinkInteraction("scroll");
    return true;
  }

  stepImageSelection(direction) {
    if (!this.selectedSeries || this._slideOwnsPane()) return false;
    // Tile mode: the wheel and a scroll drag move a row (cols images or frames) per step.
    if (this.tileMode && this.tileMode.active) {
      if (!this.tileMode.stepRows(direction)) return false;
      this._notifyLinkInteraction("scroll");
      return true;
    }
    // A PDF's pages, then the series' next document (below).
    if (this.navigatePdfPages(direction)) return true;
    // A scan over time: through the slices at this time point; of one slice, through its time points.
    if (this.time && this.time.steps && !this._shownWasRemoved) {
      if (this.time.scan.slices === 1) return this.time.step(direction);
      if (!this.time.stepSlice(direction)) return false;
      this._notifyLinkInteraction("scroll");
      return true;
    }
    if (this.isImageSelectionActive()) {
      if (this.navigateSelectedImageFrames(direction)) {
        // A stack of frames (an enhanced tomosynthesis) links like a stack of images.
        if (DV.getSeriesImageInstances(this.selectedSeries).length === 1) this._notifyLinkInteraction("scroll");
        return true;
      }
      if (this.navigateSeriesImages(direction)) {
        this._notifyLinkInteraction("scroll");
        return true;
      }
      // Frame + referenced-image navigation within the current container instance are both
      // exhausted - for a KOS/PR series with more than one document, carry the scroll through
      // into the next/previous one rather than dead-ending at its edge (this session's design
      // decision: "wheel carries through"). A plain image series has no container instances to
      // page into (_containerInstanceKindAndList returns null for those), so this is a no-op
      // there, same as always.
      if (this.navigateContainerInstances(direction)) {
        this._notifyLinkInteraction("scroll");
        return true;
      }
      return false;
    }
    return this.navigateContainerInstances(direction);
  }

  // Internal series-selection dispatch (by index into this.studyEntry.seriesList). Used both by
  // the public loadStudySeries() and by internal navigation (Presentation State activation,
  // SR/KOS image-reference jumps).
  // `atEnd`: the series opens on its last image and that image's last frame (the wheel going back across a series).
  // `byReader`: the reader chose it (claimForReader).
  // `document`: the `_document` that is opened again, else the series' first.
  // `state`: of a series of presentation states, the one to turn on; `home`: { seriesIndex, imageIndex } to show it at, if it is of that series. `keepsState`: the one that is on stays on where it is of this series too.
  async _selectSeriesIndex(index, { atEnd = false, byReader = false, document = null, state = null, home: given = null, keepsState = false } = {}) {
    const seriesList = this.studyEntry ? this.studyEntry.seriesList : [];
    if (index < 0 || index >= seriesList.length) return Promise.resolve();
    // A pane of a window that just closed (its surface is removed on the next poll): nothing can show there.
    if (this._paneWindowGone()) return Promise.resolve();
    if (byReader) this.claimForReader();

    const isStillOn = keepsState && !!this.activePresentationStatePlan
      && DV.getSeriesImageInstances(seriesList[index]).some((inst) => this.activePresentationStatePlan.referencedSopSet.has(inst.sopInstanceUID));
    this._stateHeld = null;
    this._givenWindowOf = null;
    if (!isStillOn) this._dropPresentationState();
    // A presentation state is shown over the series of its images.
    const home = this._openStateOf(index, state ? [state] : document && document.sops, given);
    if (home) {
      index = home.seriesIndex;
      document = null;
    }

    this._clearLoadFailure();
    this._slideWithoutLevels = null;
    this._seriesSelectionCount = (this._seriesSelectionCount || 0) + 1;
    this.seriesIndex = index;
    if (this._fusion && this.selectedSeries !== seriesList[index]) this._fusion.onBaseSeriesChanged();
    this.selectedSeries = seriesList[index];
    this.selectedSeriesImageIndex = 0;
    this.selectedFrameIndex = 0;
    if (home) {
      this.selectedSeriesImageIndex = home.imageIndex;
      this.selectedFrameIndex = home.frameIndex;
    } else if (atEnd) {
      const images = DV.getSeriesImageInstances(this.selectedSeries);
      if (images.length) {
        this.selectedSeriesImageIndex = images.length - 1;
        this.selectedFrameIndex = DV.getFrameCountForInstance(images[images.length - 1]) - 1;
      }
    }
    const sops = document ? document.sops : null;
    const containers = sops ? this._containerInstanceKindAndList() : null;
    const again = containers ? containers.instances.findIndex((inst) => sops.includes(inst.sopInstanceUID)) : -1;
    this.activeContainerInstanceIndex = Math.max(0, again);
    this._document = null;
    this._documentShown = "";
    this.applyDefaultFrameRateForSelection();
    // A hanging protocol's rule only for the series it was set for (setDisplayRule just before this load); any
    // other series change is the reader's and shows the series plain.
    const pendingRule = this._pendingDisplayRule;
    this._pendingDisplayRule = undefined;
    this._setDisplayRuleNow(pendingRule === undefined ? null : pendingRule);

    this.clearViewport({ resetImageCache: false });
    // The view was reset: the displayed area of a state that stayed on is applied anew.
    if (isStillOn) Object.assign(this, { pendingPresentationStateCropApply: true, appliedPresentationStateCropKey: null });
    if (this.isImageSelectionActive()) {
      this.setViewerToolMode(this.getDefaultToolMode());
    }

    if (home || atEnd || document || this.selectedSeries.slide) this._endOpening();
    else this._watchOpening();

    const imageCount = DV.getSeriesImageInstances(this.selectedSeries).length;
    const pdfCount = DV.getSeriesPdfInstances(this.selectedSeries).length;
    const srCount = DV.getSeriesSrInstances(this.selectedSeries).length;
    const kosCount = DV.getSeriesKosInstances(this.selectedSeries).length;
    const prCount = DV.getSeriesPrInstances(this.selectedSeries).length;
    let renderPromise = Promise.resolve();
    if (this.selectedSeries.slide && !this.selectedSeries.slide.levels.length) this._slideWithoutLevels = { isComing: false };
    if (this.selectedSeries.slide && this.selectedSeries.slide.levels.length) {
      renderPromise = this._openSlide().catch((error) => {
        if (this._loadAbandoned(error) || (error && error.code === "CANCELLED")) return;
        console.warn("[viewer] slide open failed", error);
        this.showLoadFailure(t("This slide could not be shown: {reason}", { reason: (error && error.message) || error }), (error && error.message) || t("Slide load failed"));
      });
    } else if (imageCount > 0) {
      renderPromise = (this.activePresentationStatePlan ? this._drawWithState() : this.renderCurrentSeriesImage()).catch((error) => {
        if (this._loadAbandoned(error)) return; // its window closed, or the page is being left: nothing to report there
        // A local file the viewer can't show is said in the pane and the status bar: not a fault of the page.
        if (error && error.localLoadFailure) console.warn("[viewer]", error.message, error.cause && error.cause.message);
        else console.error(error);
        this.setStatusText(error.message || t("Render failed"));
      });
    } else if (pdfCount > 0) {
      renderPromise = this._renderContainer("pdf").catch((error) => {
        if (this._loadAbandoned(error)) return; // its window closed, or the page is being left: nothing to report there
        console.error(error);
        this.setStatusText(error.message || t("PDF load failed"));
      });
    } else if (srCount > 0) {
      renderPromise = this._renderContainer("sr").catch((error) => {
        if (this._loadAbandoned(error)) return; // its window closed, or the page is being left: nothing to report there
        console.error(error);
        this.setStatusText(error.message || t("Structured Report load failed"));
      });
    } else if (kosCount > 0) {
      renderPromise = this._renderContainer("kos").catch((error) => {
        if (this._loadAbandoned(error)) return; // its window closed, or the page is being left: nothing to report there
        console.error(error);
        this.setStatusText(error.message || t("Key Object Selection load failed"));
      });
    } else if (prCount > 0) {
      renderPromise = this._renderContainer("pr", state ? [state] : sops).catch((error) => {
        if (this._loadAbandoned(error)) return; // its window closed, or the page is being left: nothing to report there
        console.error(error);
        this.setStatusText(error.message || t("Presentation State load failed"));
      });
    } else if (this.selectedSeries.slide && !this.selectedSeries.slide.levels.length && DV.getSeriesOtherInstances(this.selectedSeries).length === 0) {
      // (A LABEL/OVERVIEW series with other, non-image instances shows the metadata-only message below instead.)
      // Only a LABEL and/or OVERVIEW: nothing to open, and the label is never shown. clearViewport above already
      // stopped playback and hid the PDF, SR and image panes; only the message is set here.
      if (this._slideIsComing(this.selectedSeries)) {
        this._slideWithoutLevels.isComing = true;
        this._blankPicture();
        this._saySlideIsComing();
      } else {
        this.$root.find(".viewer-image").hide();
        this.$root.find(".viewer-placeholder").text(t("No slide image in this series")).show();
      }
    } else {
      renderPromise = this._renderContainer("other");
    }

    this.onSelectionChanged();
    this.paintToolbar();
    return renderPromise;
  }

  // Whether more of the slide is still to come: files of it, or (while the study's list isn't complete) instances that
  // nothing is known of yet. Never for a source that doesn't say what has arrived.
  _slideIsComing(series) {
    if (!this.source || typeof this.source.studyState !== "function" || !this.studyEntry) return false;
    const study = this.source.studyState(this.studyEntry.studyInstanceUID);
    if (!study) return false;
    const of = study.series.get(series.seriesInstanceUID);
    return study.listing !== "complete" || (!!of && of.arriving > of.renewing);
  }

  _saySlideIsComing() {
    this._sayNotHere(t("Images of this slide are still arriving"), "arriving");
  }

  // The slide opens once all of it is here: until then its pane is blank and says so. Not at once: one that is read by
  // ranges opens from its headers. -> what ends that, whether the slide opened or not.
  _waitForSlide(series) {
    if (!this._slideIsComing(series)) return () => {};
    const selection = this._seriesSelectionCount;
    this._blankPicture();
    const isOver = () => this.destroyed || this.selectedSeries !== series || this._seriesSelectionCount !== selection;
    const timer = this.win.setTimeout(() => isOver() || this._saySlideIsComing(), SLIDE_WAIT_SAID_MS);
    return () => {
      this.win.clearTimeout(timer);
      if (isOver()) return;
      this._hideNotHere();
      this._nothingShown(false);
    };
  }

  // Opens the selected slide series in this pane's whole slide viewport (src/viewer/slide-viewport.js). A source without
  // the "wsi" capability says so in the pane.
  async _openSlide() {
    const series = this.selectedSeries;
    this._closeTileMode(); // a slide is never tiled
    this._updateHudReadouts(null); // the previous image's zoom readout goes (a slide has none)
    if (!DV.dvSourceCan(this.source, "wsi")) {
      this.showLoadFailure(t("This source can't show whole slide images"));
      return;
    }
    // The tray first, so the slide is fitted to the room the tray leaves it.
    this._updateSlideTray();
    if (!this.slideViewport) {
      const canvas = this.$root.find(".viewer-tile-canvas")[0];
      this.slideViewport = new DVSlideViewport.SlideViewport({
        controller: this,
        area: this.$root.find(".viewport-area")[0],
        canvas,
        source: this.source,
        cache: DVSlideViewport.sharedCache(this.doc),
        layer: this._paneTileLayer(),
      });
    }
    const endWait = this._waitForSlide(series);
    let opened = false;
    try {
      opened = await this.slideViewport.open(series);
    } finally {
      endWait();
    }
    if (!opened || this.selectedSeries !== series || this.destroyed) return;
    this.$root.find(".viewer-placeholder").hide();
    // The W/L presets are the slide's (Default, Auto and its base level's own windows), not the previous series'; its
    // readout and the W/L menu follow the slide's window.
    const base = DV.getSeriesImageInstances(series)[0];
    if (base) this._refreshWindowLevelPresets(base);
    if (this._slideWindowUnsubscribe) this._slideWindowUnsubscribe();
    let shownZoom = null;
    this._slideWindowUnsubscribe = this.slideViewport.onChange((sv) => {
      if (this.onPainted) this.onPainted();
      if (DV.viewerExtensions) DV.viewerExtensions.viewMayHaveChanged(this);
      this._syncDataMissing();
      this._syncSlideWindow();
      this.updateResetViewButton();
      // The zoom panel's 50% / 1x / 200% marks follow the slide's camera.
      if (sv.nativeMultiple === shownZoom) return;
      shownZoom = sv.nativeMultiple;
      if (this.isActivePane) this.updateViewerToolControls();
    });
    if (this.slideHud) this.slideHud.destroy();
    this.slideHud = new DVSlideHud.SlideHud({
      root: this.$root[0], slideViewport: this.slideViewport, source: this.source,
      studyUid: this.studyEntry && this.studyEntry.studyInstanceUID, seriesUid: series.seriesInstanceUID,
      isLossy: (sop) => DV.isLossyImage(this.findInstanceMetadataBySop(series.seriesInstanceUID, sop)),
      countState: () => {
        const overlay = this.measureOverlay;
        const state = overlay && typeof overlay.countState === "function" ? overlay.countState() : null;
        return state && { ...state, active: this.viewerToolMode === "measure-count" };
      },
      trayLine: () => this.slideTrayLine(),
    });
    // The next slide of the tray is loaded ahead (once this one is drawn), so "next" shows it at once.
    const tray = this.slideTrayState();
    this.slideViewport.setAhead(tray && typeof DVSlideTrayModel !== "undefined" ? DVSlideTrayModel.aheadOf(tray.slides, this.seriesIndex) : []);
    this._updateSlideTray();
    // No image line: a slide has no stack to move through, and its level line is the overlay's (slide-hud.js).
    this._setHud(DV.getSeriesDisplayLabel(series), "");
    // A tool a slide can't use (scroll, crosshair, W/L on a colour slide, ...) becomes Pan (ViewportKinds.toolFallback),
    // also in a pane that is not active: its first drag pans.
    this._applyToolFallback();
    this.paintToolbar();
  }

  // ---- Slide tray (src/viewer/slide-tray.js, slide-tray-model.js; docs/viewer.md "Whole slide images") ----

  // The slides of the study when this pane shows one of them (its own series, not a key object selection's slide) and
  // the study has 2+: { slides: [{ seriesIndex, series, text, title, current }], position } (tray order: the study's
  // series order), else null.
  slideTrayState() {
    const entry = this.studyEntry;
    if (!entry || typeof DVSlideTrayModel === "undefined" || !this.selectedSeries) return null;
    if (entry.seriesList[this.seriesIndex] !== this.selectedSeries) return null;
    const slides = DVSlideTrayModel.traySlides(entry.seriesList);
    const position = DVSlideTrayModel.positionOf(slides, this.seriesIndex);
    if (slides.length < 2 || position < 0) return null;
    return {
      position,
      slides: slides.map((x, i) => ({ ...x, ...this._slideLabelOf(x.series, i + 1), current: i === position })),
    };
  }

  // What a slide is called: its base level's specimen and stain (DVSlideTrayModel.slideLabel). Kept per series record
  // and metadata object (a metadata reload is a new one).
  _slideLabelOf(series, number) {
    const base = series.slide.levels[0];
    const metadata = base ? this.findInstanceMetadataBySop(series.seriesInstanceUID, base.sopInstanceUID) : null;
    if (!this._slideLabels) this._slideLabels = new WeakMap();
    const known = this._slideLabels.get(series);
    if (known && known.metadata === metadata && known.number === number) return known.label;
    const label = DVSlideTrayModel.slideLabel(metadata, { seriesDescription: series.seriesDescription || "", number });
    this._slideLabels.set(series, { metadata, number, label });
    return label;
  }

  // The slide line of the slide overlay ("Slide 2/5 · H&E"; a click opens the slide menu), or null without a tray. The
  // overlay asks on every draw: this is what _updateSlideTray worked out last.
  slideTrayLine() {
    return this._slideTrayLine || null;
  }

  _trayLineOf(tray) {
    if (!tray) return null;
    const slide = tray.slides[tray.position];
    const text = t("Slide {index}/{count} · {name}", { index: tray.position + 1, count: tray.slides.length, name: slide.text });
    return { text, title: `${slide.title}\n${t("Slides of this study: previous, next, one of them, the slide tray (click)")}` };
  }

  // The slide `delta` on in the tray (no wrap). -> whether there is one (it opens).
  stepSlide(delta) {
    const tray = this.slideTrayState();
    if (!tray) return false;
    const target = DVSlideTrayModel.stepSlide(tray.slides, this.seriesIndex, delta);
    return target == null ? false : this.openSlideSeries(target);
  }

  // Opens the slide of series `seriesIndex` of the study in this pane (the tray, its menu). -> whether it is one.
  openSlideSeries(seriesIndex) {
    const tray = this.slideTrayState();
    const index = Number(seriesIndex);
    if (!tray || !tray.slides.some((x) => x.seriesIndex === index)) return false;
    if (index === this.seriesIndex) return true;
    this._selectSeriesIndex(index, { byReader: true }).catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Series navigation failed"));
    });
    return true;
  }

  setSlideTrayShown(on) {
    this.slideTrayShown = !!on;
    this._updateSlideTray();
  }

  toggleSlideTray() {
    this.setSlideTrayShown(!this.slideTrayShown);
  }

  // The tray strip, the overlay's slide line and the toolbar's slide buttons follow the pane; without a tray nothing is
  // loaded ahead.
  _updateSlideTray() {
    const tray = this.slideTrayState();
    this._slideTrayLine = this._trayLineOf(tray);
    if (!tray && this.slideViewport) this.slideViewport.setAhead([]);
    if (!this.slideTray && tray && typeof DVSlideTray !== "undefined" && this.$root.find(".slide-tray").length) {
      this.slideTray = new DVSlideTray.SlideTray({
        root: this.$root[0],
        onPick: (seriesIndex) => this.openSlideSeries(seriesIndex),
        onHide: () => this.setSlideTrayShown(false),
      });
    }
    if (this.slideTray) {
      const study = this.studyEntry ? this.studyEntry.studyInstanceUID : null;
      if (this._slideTrayStudy !== study) {
        this._slideTrayStudy = study;
        this.slideTray.reset();
      }
      if (tray && this.slideTrayShown) {
        this.slideTray.show(tray.slides.map((x) => ({ seriesIndex: x.seriesIndex, text: x.text, title: x.title, current: x.current })), {
          picture: (seriesIndex) => this._slideTrayPicture(seriesIndex),
        });
      } else this.slideTray.hide();
    }
    if (this.slideHud) this.slideHud.update();
    this._paintSlideToolbar();
  }

  // A tray item's picture: the series' thumbnail as the series panel has it (the slide's THUMBNAIL or smallest level,
  // never the LABEL or OVERVIEW), or null.
  _slideTrayPicture(seriesIndex) {
    const entry = this.studyEntry;
    const series = entry && entry.seriesList[seriesIndex];
    if (!series || !this.studyStore || typeof this.studyStore.loadThumbnail !== "function") return Promise.resolve(null);
    return this.studyStore.loadThumbnail(entry, series).then((result) => (result && result.imageSrc) || null, () => null);
  }

  // The slide's window (monochrome) is the pane's current window: its W/L readout, the W/L menu and the toolbar's sliders.
  _syncSlideWindow() {
    const slide = this._openSlideViewport();
    const w = slide ? slide.window : null;
    const center = w ? w.center : null;
    const width = w ? w.width : null;
    if (center === this.currentWindowCenter && width === this.currentWindowWidth) return;
    this.currentWindowCenter = center;
    this.currentWindowWidth = width;
    this._updateHudReadouts(this.getNativeZoomInfo());
    if (this.isActivePane) this.updateViewerToolControls();
  }

  // ---- Tile mode (src/viewer/tile-mode.js, docs/viewer.md "Tile mode") ----
  // A grid of consecutive images (or frames of a multi-frame image) in this pane. selectedSeriesImageIndex /
  // selectedFrameIndex stay the FIRST tile's, so scroll and position linking, the HUD and prefetch work as in 1x1; the
  // shared viewerImageState (zoom, pan, rotation, flips, invert) and the window apply to every cell.

  // "1x1" turns tile mode off; "1x2", "2x2", "3x3", "4x4" turn it on. Refused (false, nothing changes) for an unknown
  // grid and, for a grid, on a slide, MPR, 3D, fusion or a pane without an image (tileGridAvailable).
  setTileGrid(name) {
    if (typeof DVTileGrid === "undefined" || !Object.prototype.hasOwnProperty.call(DVTileGrid.GRIDS, name)) return false;
    if (name === "1x1") {
      if (this._closeTileMode()) this._afterTileModeChange();
      return true;
    }
    if (!this.tileGridAvailable()) return false;
    if (!this.tileMode) {
      this.tileMode = new DVTileMode.TileMode({
        controller: this,
        area: this.$root.find(".viewport-area")[0],
        canvas: this.$root.find(".viewer-tile-canvas")[0],
        layer: null, // the pane's, given below (making it can fail without WebGL2)
        cache: DVSlideViewport.sharedCache(this.doc),
      });
    }
    if (name === this.tileMode.grid) return true;
    this.stopMultiframePlayback();
    try {
      if (!this.tileMode._layer) this.tileMode._layer = this._paneTileLayer();
      this.tileMode.setGrid(name);
    } catch (error) {
      console.warn("[viewer] tile mode could not start", error);
      this.tileMode.close();
      this.setStatusText(t("Tile mode needs WebGL2, which is not available here"));
      return false;
    }
    // The 1x1 view's canvas, image and overlays hide while the tiles show (viewer.css .tile-mode-on).
    this.$root.addClass("tile-mode-on");
    this._afterTileModeChange();
    return true;
  }

  // The pane's one GpuTileLayer on its .viewer-tile-canvas, shared by the slide viewport and tile mode (one per canvas: with
  // a context per pane, ?gpuShared=0, two layers would share and count one context and either's dispose would lose it).
  // The pane disposes it (destroy) and tells both users when the context is lost or back.
  _paneTileLayer() {
    if (this._tileLayer && !this._tileLayer.disposed) return this._tileLayer;
    const layer = new DVTileLayer.GpuTileLayer(this.$root.find(".viewer-tile-canvas")[0]);
    layer.onContextLost = () => {
      if (this.slideViewport) this.slideViewport._onLayerContextLost();
      if (this.tileMode) this.tileMode._onLayerContextLost();
    };
    layer.onContextRestored = () => {
      if (this.slideViewport) this.slideViewport._onLayerContextRestored();
      if (this.tileMode) this.tileMode._onLayerContextRestored();
    };
    this._tileLayer = layer;
    return layer;
  }

  // Whether a tile grid can be shown here: an image series in 2D, not a slide, MPR, 3D or fusion.
  tileGridAvailable() {
    if (typeof DVTileMode === "undefined" || !this.isImageSelectionActive()) return false;
    if ((this.slideViewport && this.slideViewport.active) || (this.selectedSeries && this.selectedSeries.slide)) return false;
    if (this.mprController && (this.mprController.active || this.mprController.buildingVolume)) return false;
    return !(this._fusion && this._fusion.active);
  }

  // Turns tile mode off without redrawing. -> whether it was on.
  _closeTileMode() {
    if (!this.tileMode || !this.tileMode.active) return false;
    this.tileMode.close();
    this.$root.removeClass("tile-mode-on");
    return true;
  }

  // Tile mode went on, off or changed its grid: the pane, its toolbar (the "tiles" kind) and its overlays.
  _afterTileModeChange() {
    if (DV.viewerExtensions) DV.viewerExtensions.viewMayHaveChanged(this);
    this.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Render failed"));
    });
    this.paintToolbar();
    this._renderMeasurements();
  }

  // Page Up / Page Down in tile mode: a page (rows rows). -> whether it moved.
  stepTilePage(direction) {
    if (!this.tileMode || !this.tileMode.active) return false;
    const rows = DVTileGrid.GRIDS[this.tileMode.grid][0];
    if (!this.tileMode.stepRows((direction < 0 ? -1 : 1) * rows)) return false;
    this._notifyLinkInteraction("scroll");
    return true;
  }

  // TileMode's hooks: the first tile moved to `position` ({ imageIndex, frameIndex }) ...
  _showTilePosition(position) {
    this.stopMultiframePlayback();
    this.selectedSeriesImageIndex = position.imageIndex;
    this.selectedFrameIndex = position.frameIndex;
    this.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.setStatusText(error.message || t("Image navigation failed"));
    });
    this.updateNavToolbar();
  }

  // ... how a cell is fetched: { render: true } for an image the 1x1 view keeps on studies.render (the same predicate as
  // its GPU eligibility: no GPU texture tier, a burned-in overlay plane, or a colour image the source sends as it is),
  // windowed (rendered at the grid's window) unless it is colour; else { render: false } (studies.imageTexture) ...
  _tileSource(instance) {
    const metadata = this.findInstanceMetadataBySop(instance.seriesInstanceUID, instance.sopInstanceUID);
    const render = !DV.resolveGpuRenderMode() || vcHasOverlayPlane(metadata, this.source) || vcColorPassthroughEligible(metadata, this.source);
    return { render, windowed: render && !vcIsColorImage(metadata) };
  }

  // ... and after a draw, the window shown (the reader's, else the first cell's own) is the HUD's and a W/L drag's start.
  _onTileModeDrawn({ firstWindow, isEmpty }) {
    if (this.segmentationLayer) this.segmentationLayer.render();
    if (this.onPainted) this.onPainted();
    this._syncDataMissing(); // what is wrong with a tile is known once it is decoded
    if (this.$root.hasClass("nothing-shown") !== isEmpty) {
      this._nothingShown(isEmpty);
      this._updateTileQuality();
    }
    const w = (this.tileMode && this.tileMode.window) || firstWindow;
    const center = w ? w.center : null;
    const width = w ? w.width : null;
    if (center === this.currentWindowCenter && width === this.currentWindowWidth) return;
    this.currentWindowCenter = center;
    this.currentWindowWidth = width;
    this._updateHudReadouts();
  }

  // renderCurrentSeriesImage in tile mode: the selection clamped to a full last page, the window (the given one, else the
  // reader's for this series, else each image's own), the cells drawn, and the image line's range.
  _renderTileMode(overrideWindowCenter, overrideWindowWidth) {
    if (!this.selectedSeries) return;
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    if (!images.length) return;
    const tiles = this.tileMode;
    const positions = tiles.positions;
    const first = tiles.first;
    const at = positions.at(first);
    if (at) {
      this.selectedSeriesImageIndex = at.imageIndex;
      this.selectedFrameIndex = at.frameIndex;
    }
    const selected = this.getSelectedImageInstance();
    if (!selected) return;
    this._hideNotHere(); // said of the 1x1 view's image: a tile whose image isn't here is an empty one
    this.shownSopInstanceUID = selected.sopInstanceUID;
    if (DV.studyArrival) DV.studyArrival.viewChanged();
    this._refreshWindowLevelPresets(selected);
    if (this.studyEntry && this.isActivePane) {
      this.studyStore.slidePrefetchWindow(this.studyEntry.studyInstanceUID, this.seriesIndex, this.selectedSeriesImageIndex, this.selectedFrameIndex);
    }
    let center = overrideWindowCenter;
    let width = overrideWindowWidth;
    if (center == null && width == null && this.seriesWindowLevelOverride && this.seriesWindowLevelOverrideSeriesUid === selected.seriesInstanceUID) {
      center = this.seriesWindowLevelOverride.center;
      width = this.seriesWindowLevelOverride.width;
    }
    tiles.window = center != null && width != null ? { center, width } : null;
    tiles.render();

    const frames = DVTileGrid.isFrames(this.selectedSeries, selected);
    const range = DVTileGrid.rangeLabel(first, positions.length, DVTileGrid.GRIDS[tiles.grid], frames ? "Frames" : "Images");
    const kind = this.getSeriesSubtitleKindLabel() || t("Series {number}", { number: this.selectedSeries.seriesNumber || this.seriesIndex + 1 });
    this._setHud(DV.getSeriesDisplayLabel(this.selectedSeries), `${kind} · ${range}`);
    this._updateTileQuality();
    this._updateOrientationHud();
    this.updateNavToolbar();
    // Each cell's measurements, on the images the cells show now.
    this._renderMeasurements();
  }

  // What kind of picture the tiles are; none while none of them has an image.
  _updateTileQuality() {
    const tiles = this.tileMode;
    const selected = this.getSelectedImageInstance();
    if (!selected || this.$root.hasClass("nothing-shown")) {
      this.updateQualityHud(null);
      return;
    }
    const images = DV.getSeriesImageInstances(this.selectedSeries);
    const metadata = this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
    // A cell drawn from the source's windowed JPEG render (an overlay plane, a colour passthrough, no GPU) is 8-bit, as
    // in the 1x1 view; full-resolution textures are the stored values. The W/L drag stays the tiles' own (mode client).
    const [gridRows, gridCols] = DVTileGrid.GRIDS[tiles.grid] || [1, 1];
    let rendered = false;
    for (let i = 0; i < gridRows * gridCols && !rendered; i++) {
      const p = tiles.cellPosition(i);
      if (p && images[p.imageIndex] && this._tileSource(images[p.imageIndex]).render) rendered = true;
    }
    const quality = DV.classifyDisplayQuality({
      mode: rendered ? "server" : "client", lossless: true, downsampled: false, sourceIsLossy: !!DV.lossySourceSyntax(metadata),
    });
    this.updateQualityHud({ ...quality, mode: "client" });
  }

  // A double-click on tile `cellIndex`: back to 1x1 at that cell's image or frame; linked panes follow it as a scroll.
  // -> whether it did.
  showTileCell(cellIndex) {
    if (!this.tileMode || !this.tileMode.active) return false;
    const position = this.tileMode.cellPosition(cellIndex);
    if (!position) return false;
    this.selectedSeriesImageIndex = position.imageIndex;
    this.selectedFrameIndex = position.frameIndex;
    if (!this.setTileGrid("1x1")) return false;
    this._notifyLinkInteraction("scroll");
    return true;
  }

  // A reference to tile `cellIndex`'s image or frame, as getActiveReference makes one for the 1x1 view (key images: K
  // on a tile marks the tile's image). null outside tile mode or for an empty cell. Its view keeps the window, rotation,
  // flips and invert but no zoom or pan (those are relative to a tile): it reopens fitted in 1x1.
  getTileCellReference(cellIndex, { layout } = {}) {
    if (!this.tileMode || !this.tileMode.active || !this.studyEntry) return null;
    const position = this.tileMode.cellPosition(cellIndex);
    const inst = position && DV.getSeriesImageInstances(this.selectedSeries)[position.imageIndex];
    if (!inst) return null;
    const home = this._seriesEntryForInstance(inst);
    return DVViewState.buildReference({
      studyUid: this.studyEntry.studyInstanceUID, seriesUid: inst.seriesInstanceUID, sopUid: inst.sopInstanceUID, sopClass: inst.sopClassUID,
      frameIndex: position.frameIndex, frameCount: DV.getFrameCountForInstance(inst),
      seriesNumber: home ? home.seriesNumber : this.selectedSeries.seriesNumber, instanceNumber: inst.InstanceNumber, view: this._tileCellView(layout),
    });
  }

  _tileCellView(layout) {
    const view = this.getViewState({ layout });
    if (view) {
      view.zoom = 1;
      view.pan = [0, 0];
      // The grid's shared window when it has one; else each tile draws with its own default, so none (not the first
      // tile's, which the pane's readout shows): the image reopens with its own.
      const w = this.tileMode && this.tileMode.window;
      view.window = w ? { center: w.center, width: w.width } : null;
    }
    return view;
  }

  // The state that is on goes, without a redraw: callers decide about that.
  _clearActivePresentationStateInternal() {
    if (!this.selectedPresentationStateSopUid && !this.activePresentationStatePlan) return;
    this.activePresentationStateWarmedSeriesIds.forEach((seriesId) => {
      this.studyStore.refreshCacheStateForWindowLevelChange(seriesId, null, null);
    });
    this.activePresentationStateWarmedSeriesIds = [];
    this.selectedPresentationStateSopUid = null;
    this.activePresentationStatePlan = null;
    this.activePresentationStateSops = [];
    this.pendingPresentationStateCropApply = false;
    this.clearPresentationStateAnnotations();
    if (this.appliedPresentationStateCropKey) this._leaveCrop();
  }

  // `state`, one of getDisplayablePresentationStateInstances, is on from here: its plan (window, crop and annotations of each image), and the caches of
  // its series at its window. Drawn by who calls.
  _setPresentationState(state) {
    const { plan } = state;
    this.selectedPresentationStateSopUid = state.sopInstanceUID;
    this.activePresentationStatePlan = plan;
    this.activePresentationStateSops = state.prMetadataList.map((pr) => String(pr.SOPInstanceUID || "").trim());
    this._stateMetadata = this.studyEntry.metadata;
    this._stateHeaders = JSON.stringify(state.prMetadataList);
    this.pendingPresentationStateCropApply = true;
    this.appliedPresentationStateCropKey = null;
    this.activePresentationStateWarmedSeriesIds = state.contributingSeriesIds;
    state.contributingSeriesIds.forEach((seriesId) => {
      this.studyStore.refreshCacheStateForWindowLevelChange(seriesId, plan.seriesWindowCenter, plan.seriesWindowWidth);
      this.studyStore.prefetchSeriesForWindowLevelChange(this.studyEntry, seriesId, plan.seriesWindowCenter, plan.seriesWindowWidth);
    });
  }

  // The pane has another size, and the frame that shows it isn't painted yet. The canvases have the pane's size by CSS: what
  // was drawn for the old one would be stretched to the new shape. So what the pane holds is drawn again now, and only what
  // must be asked for waits until the size has settled (scheduleViewportRender).
  // `settled`: false while the size goes on changing, where 3D is drawn as while it is turned.
  _drawAtNewSize({ settled }) {
    if (this.destroyed || !this.selectedSeries) return;
    const slide = this._openSlideViewport();
    if (slide) {
      slide.drawNow();
      return;
    }
    if (this._slideOwnsPane()) return;
    if (this.tileMode && this.tileMode.active) {
      this.tileMode.drawNow();
      return;
    }
    if (this.mprController.active) {
      this.mprController.drawAtNewSize({ settled });
      return;
    }
    // The transforms have a transition for the reader's steps. Here the view belongs to the size.
    this.$root.addClass("pane-resized");
    try {
      this._drawShownImage();
      if (this.onResized) this.onResized();
      this.$root.find(".viewer-image, .viewer-pr-annotations, .viewport-crosshair-overlay").each((_, el) => void this.win.getComputedStyle(el).transform);
    } finally {
      this.$root.removeClass("pane-resized");
    }
  }

  _drawShownImage() {
    const selected = this.isImageSelectionActive() ? this.getSelectedImageInstance() : null;
    const frameIndex = this.selectedFrameIndex;
    if (!selected || this._drawnKey !== this._frameKey(selected, frameIndex)) return;
    // An <img> keeps its shape by itself.
    if (!this.getGpuCanvasElement().getClientRects().length) {
      this._applyDisplayRule();
      return;
    }
    const shown = {
      windowCenter: this.currentWindowCenter,
      windowWidth: this.currentWindowWidth,
      lossySourceSyntax: DV.lossySourceSyntax(this.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID)),
    };
    const seriesInfo = this._resolveGpuTierSeriesInfo(selected);
    if (this._drawFromVolume(selected, seriesInfo, shown)) return;
    const renderer = this.mprController.gpuRenderer;
    const layer = renderer && renderer.stackTexture ? this._resolveStackLayerIfResident(selected, frameIndex, seriesInfo) : null;
    if (layer != null) this._drawFromStack(selected, layer, shown);
    else this._drawFromFrameTexture(selected, frameIndex, shown);
  }

  scheduleViewportRender() {
    if (!this.selectedSeries || DV.getSeriesImageInstances(this.selectedSeries).length === 0) return;
    if (this._resizeTimer) this.win.clearTimeout(this._resizeTimer);
    this._resizeTimer = this.win.setTimeout(() => {
      this._resizeTimer = null;
      // MPR's own reformatted plane isn't tracked by the 2D render pipeline at all - routing a
      // resize (e.g. the settings-panel chevron opening/closing, which changes #viewport-grid's
      // own height) through the plain renderCurrentSeriesImage() below would silently overwrite
      // the current MPR view with a normal 2D render of the selected instance instead.
      if (this.mprController && this.mprController.active) {
        this.mprController.handleResize();
        return;
      }
      this.renderCurrentSeriesImage().catch((error) => {
        console.error(error);
        this.setStatusText(error.message || t("Render failed"));
      });
    }, 150);
  }

  // The tool mode a drag with `button` has by the host's config (1 middle, 2 right), where this pane can use it.
  _mouseButtonMode(button) {
    const mode = DV.viewerConfig ? DV.viewerConfig.mouseMode(button) : null;
    return mode && this._canUseMode(mode) ? mode : null;
  }

  // The right button has a tool: its menu (open()) waits for the release, and a drag has none. The browser asks for the
  // menu at the press or at the release, as its system does. -> whether the menu is taken care of.
  deferMenu(open) {
    const press = this._buttonPress;
    if (!press) return false;
    if (!press.released) press.menu = open;
    else if (!press.moved) open();
    if (press.released) this._buttonPress = null;
    return true;
  }

  // ---- Per-pane DOM event wiring, scoped to this.$root. Shared toolbar buttons/sliders are
  // wired once, globally, by ViewportGrid - not here. ----

  _wireEvents() {
    const root = this.$root;
    const ns = this._eventNamespace;

    root.on(`mousedown${ns}`, () => this.onActivate(this.index));

    root.find(".viewer-sr").on("click", "a.sr-image-link", (event) => {
      event.preventDefault();
      this.navigateToSopInstance($(event.currentTarget).attr("data-sop-instance-uid"));
    });

    root.find(".btn-reset-view").on("click", (event) => {
      event.stopPropagation();
      this.resetView();
    });

    const viewportArea = root.find(".viewport-area");

    viewportArea.on("wheel", (event) => {
      if (!this.selectedSeries) return;
      if (this.segmentTool && this.segmentTool.onWheel(event.originalEvent || event)) return void event.preventDefault();
      if (this.slideViewport && this.slideViewport.active) return; // the slide viewport's own listener zooms
      // Over a PDF the wheel scrolls its pages (the box's own scrolling) or zooms them (pdf-document.js); ←/→ and the
      // steppers go to the next PDF.
      if (event.target && event.target.closest && event.target.closest(".viewer-pdf")) return;
      const deltaY = event.originalEvent && event.originalEvent.deltaY ? event.originalEvent.deltaY : 0;
      if (!deltaY) return; // a horizontal swipe or Shift+wheel: no vertical movement, nothing steps, rotates or zooms
      // The host's config may give the wheel one thing to do whatever the tool is.
      const wheel = DV.viewerConfig ? DV.viewerConfig.wheel() : null;
      const zooms = wheel ? wheel === "zoom" : this.viewerToolMode === "zoom";
      if (this.mprController.active) {
        // MPR claims wheel for its own depth-scroll only while "Rotate" (the default sub-mode)
        // is selected - Zoom falls through to the same zoomViewerImage() 2D already uses (it
        // operates on viewerImageState/the displayed <img>, agnostic to what's showing), and any
        // other sub-mode (Pan, Window) simply leaves wheel unclaimed rather than doing something
        // unrelated like navigating series images, which doesn't make sense for a reformatted
        // plane.
        if (this._isVolumeRendering()) {
          // 3D: the wheel zooms the camera in Rotate and Zoom.
          if (wheel === "zoom" || this.viewerToolMode === "mpr-rotate" || this.viewerToolMode === "zoom") {
            event.preventDefault();
            this.mprController.handleWheel(deltaY);
          }
          return;
        }
        if (wheel ? wheel === "scroll" : this.viewerToolMode === "mpr-rotate" || this.isMeasureToolMode() || String(this.viewerToolMode).startsWith("segment-")) {
          event.preventDefault();
          this.mprController.handleWheel(deltaY);
          this._notifyLinkInteraction("mpr-scroll");
        } else if (zooms) {
          event.preventDefault();
          this.zoomViewerImage(deltaY > 0 ? -0.05 : 0.05);
        }
        return;
      }
      if (zooms) {
        event.preventDefault();
        this.zoomViewerImage(deltaY > 0 ? -0.05 : 0.05);
        return;
      }
      // At the end of a projection series (or one image) the wheel goes on to the next series (wheel-series.js).
      if (DV.wsHandleWheel(this, deltaY > 0 ? 1 : -1)) {
        event.preventDefault();
      }
    });

    viewportArea.on("mousedown", (event) => {
      // Only the left button uses a tool: the right one opens the pane's menu, the middle one is the browser's, but for
      // a tool the host's config gives them. The pane still becomes active for any button (root mousedown above).
      const given = this._mouseButtonMode(event.button);
      if (event.button !== 0 && !given) return;
      this._buttonPress = event.button === 2 ? { x: event.clientX, y: event.clientY, moved: false, released: false, menu: null } : null;
      const mode = given || this.viewerToolMode;
      // A slide takes its own drags (slide-viewport.js); a measuring tool is the overlay's and one that draws segments its own, as on any image.
      if (this.slideViewport && this.slideViewport.active && (given || !(this.isMeasureToolMode() || String(mode).startsWith("segment-")))) return;
      // A PDF's pages take Zoom and Pan, and no other tool: a drag there must not step through the series' documents.
      if (event.target && event.target.closest && event.target.closest(".viewer-pdf")) {
        if ((mode !== "zoom" && mode !== "pan") || !this._isPdfShown() || !this._pdfView.pointIn(event)) return;
        const from = DV.ownPoint(event, this.doc);
        this.dragState = { mode: `pdf-${mode}`, startX: from.x, startY: from.y, at: { clientX: event.clientX, clientY: event.clientY } };
        event.preventDefault();
        return;
      }
      // A measuring tool takes the press: draw, select, move or edit (src/viewer/measurements.js).
      if (this.measureOverlay && this.measureOverlay.onMouseDown(event.originalEvent || event)) return;
      // So does one that draws segments (src/viewer/segmentation-tools.js).
      if (this.segmentTool && !given && this.segmentTool.onMouseDown(event.originalEvent || event)) return;
      const at = DV.ownPoint(event, this.doc); // a drag's moves are in the viewer's own px
      // Crosshair (movable): the press places the shared crosshair point
      // and renavigates every comparable linked pane to it; dragging moves it (mousemove below,
      // one update per animation frame).
      if (mode === "crosshair") {
        if (!this.isCrosshairToolAvailable()) return;
        const point = DV.plgScreenPointToPatient(this, event.clientX, event.clientY);
        if (point) this._notifyLinkInteraction("crosshair-click", { point });
        this.dragState = { mode: "crosshair", startX: at.x, startY: at.y, pending: null };
        event.preventDefault();
        return;
      }
      if (this.mprController.active) {
        if (mode === "mpr-rotate") {
          this.dragState = { mode: "mpr", startX: at.x, startY: at.y };
          event.preventDefault();
          return;
        }
        // 3D: Pan and Zoom move the camera (the CSS pan/zoom of a plane would stretch the rendered pixels).
        if (this._isVolumeRendering() && (mode === "pan" || mode === "zoom")) {
          this.dragState = { mode: mode === "pan" ? "vr-pan" : "vr-zoom", startX: at.x, startY: at.y };
          event.preventDefault();
          return;
        }
        // Zoom/Pan/Window fall through to the exact same drag handling 2D uses below (they're
        // display-source-agnostic); any other sub-mode leaves drag unclaimed.
        if (!["zoom", "pan", "window"].includes(mode)) return;
      } else if (mode === "scroll") {
        if (!this.isScrollToolAvailable()) return;
        this.dragState = { mode: "scroll", startX: at.x, startY: at.y, accumulatedY: 0 };
        event.preventDefault();
        return;
      } else if (!this.isImageSelectionActive() || mode === "browse") {
        return;
      }
      // A fused overlay's window: its W/L layer selected, or Shift with the base selected.
      if (mode === "window" && this._fusion && this._fusion.beginWindowDrag(event)) {
        this.dragState = { mode: "fusion-window", startX: at.x, startY: at.y };
        event.preventDefault();
        return;
      }
      this.dragState = {
        mode,
        startX: at.x,
        startY: at.y,
        zoom: this.viewerImageState.zoom,
        panX: this.viewerImageState.panX,
        panY: this.viewerImageState.panY,
        windowCenter: this.currentWindowCenter,
        windowWidth: this.currentWindowWidth,
        windowLevelScale: mode === "window"
          ? { bounds: this.getWindowLevelBounds(), unitsPerPixel: Math.max(1, (this.currentWindowWidth || 0) / 400) }
          : null,
      };
      event.preventDefault();
    });

    // On the pane's own window (not the global one): a drag's moves and its release outside the
    // pane are only delivered to the window the drag started in.
    $(this.win).on(`mousemove${ns}`, (event) => {
      const press = this._buttonPress;
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > MENU_PRESS_PX) press.moved = true;
      if (!this.dragState) return;
      // Self-heals a mouseup swallowed by an iframe (e.g. releasing over a PDF pane) or one
      // that happened outside the window - without this, dragState never clears and every
      // subsequent mousemove anywhere on the page keeps re-rendering the image.
      if (event.buttons === 0) {
        this.dragState = null;
        return;
      }
      const at = DV.ownPoint(event, this.doc);
      const deltaX = at.x - this.dragState.startX;
      const deltaY = at.y - this.dragState.startY;

      if (this.dragState.mode === "crosshair") {
        // rAF-throttled: each move renavigates and redraws every linked pane.
        const drag = this.dragState;
        drag.pending = { clientX: event.clientX, clientY: event.clientY };
        if (drag.rafPending) return;
        drag.rafPending = true;
        this.win.requestAnimationFrame(() => {
          drag.rafPending = false;
          if (this.dragState !== drag || !drag.pending) return;
          const point = DV.plgScreenPointToPatient(this, drag.pending.clientX, drag.pending.clientY);
          drag.pending = null;
          if (point) this._notifyLinkInteraction("crosshair-click", { point });
        });
      } else if (this.dragState.mode === "mpr") {
        // Unlike pan/zoom/window (which recompute from a fixed drag-start snapshot each move),
        // MPR rotation is applied incrementally - handleDragMove() rotates the CURRENT plane
        // basis by this move's own delta, so startX/startY must track the last move, not the
        // drag's origin.
        this.dragState.startX = at.x;
        this.dragState.startY = at.y;
        this.mprController.handleDragMove(deltaX, deltaY);
      } else if (this.dragState.mode === "vr-pan" || this.dragState.mode === "vr-zoom") {
        // Incremental, like MPR rotation.
        this.dragState.startX = at.x;
        this.dragState.startY = at.y;
        if (this.dragState.mode === "vr-pan") this.mprController.panVolume(deltaX, deltaY);
        else this.mprController.zoomVolumeBy(Math.exp(-deltaY / 200));
      } else if (this.dragState.mode === "pdf-pan" || this.dragState.mode === "pdf-zoom") {
        this.dragState.startX = at.x;
        this.dragState.startY = at.y;
        if (!this._isPdfShown()) return;
        if (this.dragState.mode === "pdf-pan") this._pdfView.panBy(deltaX, deltaY);
        else this._pdfView.zoomBy(Math.exp(deltaY / 200), this.dragState.at);
      } else if (this.dragState.mode === "scroll") {
        // Same incremental-since-last-move tracking as MPR rotation above (not a fixed-origin
        // recompute like pan/zoom/window), so a drag that overshoots a step boundary carries its
        // leftover pixels into the next move rather than losing them.
        this.dragState.startX = at.x;
        this.dragState.startY = at.y;
        this.dragState.accumulatedY += deltaY;
        while (Math.abs(this.dragState.accumulatedY) >= SCROLL_DRAG_PIXELS_PER_STEP) {
          const direction = this.dragState.accumulatedY > 0 ? 1 : -1;
          if (!this.stepImageSelection(direction)) {
            this.dragState.accumulatedY = 0;
            break;
          }
          this.dragState.accumulatedY -= direction * SCROLL_DRAG_PIXELS_PER_STEP;
        }
      } else if (this.dragState.mode === "pan") {
        this.noteReaderView();
        this.viewerImageState.panX = this.dragState.panX + deltaX;
        this.viewerImageState.panY = this.dragState.panY + deltaY;
        this.applyViewerImageState();
        this._notifyLinkInteraction("zoompan");
      } else if (this.dragState.mode === "fusion-window") {
        if (this._fusion) this._fusion.windowDrag(deltaX, deltaY);
      } else if (this.dragState.mode === "window" && this.dragState.windowCenter != null && this.dragState.windowWidth != null) {
        // 1 unit/pixel at a typical CT soft-tissue width (WW 400) and finer, scaling up for wider
        // windows - otherwise a 16-bit DX at WW ~56000 needs a ~50000px drag to visibly change.
        const { bounds, unitsPerPixel } = this.dragState.windowLevelScale;
        const newWindowWidth = Math.max(1, Math.min(bounds.widthMax, this.dragState.windowWidth + deltaX * unitsPerPixel));
        const newWindowCenter = Math.max(bounds.centerMin, Math.min(bounds.centerMax, this.dragState.windowCenter - deltaY * unitsPerPixel));
        this.updateWindowLevel(newWindowCenter, newWindowWidth);
      } else if (this.dragState.mode === "zoom") {
        this.noteReaderView();
        this.viewerImageState.zoom = Math.max(this.zoomBounds.min, Math.min(this.zoomBounds.max, this.dragState.zoom + deltaY / 400));
        this.applyViewerImageState();
        this._notifyLinkInteraction("zoompan");
      }
    });

    $(this.win).on(`mouseup${ns}`, (event) => {
      // A right press that was no drag opens the menu it was also for (deferMenu).
      const press = this._buttonPress;
      if (press) {
        press.released = true;
        // Released elsewhere, the menu isn't asked for here: the next one that is has nothing to do with this press.
        if (press.menu || !viewportArea[0].contains(event.target)) {
          this._buttonPress = null;
          if (press.menu && !press.moved) press.menu();
        }
      }
      // A crosshair drag's last move may still wait for its animation frame: place it now.
      const drag = this.dragState;
      this.dragState = null;
      // 3D: the full-quality frame right on release.
      if (drag && this._isVolumeRendering()) this.mprController.settleVolume();
      if (drag && drag.mode === "crosshair" && drag.pending) {
        const point = DV.plgScreenPointToPatient(this, drag.pending.clientX, drag.pending.clientY);
        if (point) this._notifyLinkInteraction("crosshair-click", { point });
      }
    });

    // ---- Pixel/voxel value probe (hover shows HU, at the cursor) ----
    // Deliberately separate from the drag-tracking mousemove above: bound on viewportArea (not
    // $(window)), and a passive readout rather than a tool - it runs for every tool mode, skipping
    // only while an actual drag is in progress (see below). rAF-throttled because each update does
    // a GPU readback (gpu-volume-renderer.js's readFrameValue/readStackValue/readVolumeValue,
    // a pipeline sync point) and mousemove can fire far more often than the display refreshes.
    let pendingProbePoint = null;
    viewportArea.on("mousemove", (event) => {
      // Not "no tool claims hover" - a drag already means a GPU redraw is in flight every move
      // (pan/zoom/W-L/MPR-rotate), and stacking a readback stall on top of that would just add
      // jank to the drag itself, for a readout the user isn't looking at while dragging anyway.
      if (this.dragState) return;
      pendingProbePoint = { clientX: event.clientX, clientY: event.clientY };
      if (this._probeRafPending) return;
      this._probeRafPending = true;
      this.win.requestAnimationFrame(() => {
        this._probeRafPending = false;
        if (pendingProbePoint) this._updatePixelProbe(pendingProbePoint.clientX, pendingProbePoint.clientY);
      });
    });
    viewportArea.on("mouseleave", () => {
      pendingProbePoint = null;
      this._hidePixelProbe();
    });

    // Fingers (src/viewer/touch-input.js): one is the tool, as the left button; two zoom and pan (touchPinch below).
    if (DV.TouchInput) this._touchInput = new DV.TouchInput(this);
  }

  // ---- Touch (src/viewer/touch-input.js) ----

  // A one-finger drag that is not the mouse's on what is pressed (`target`), or null: "mpr-depth" in an MPR plane
  // with Rotate (the drag scrolls through the planes, as the wheel does; the orientation cube still rotates), "slide-pan"
  // on a slide with a tool that does nothing there.
  touchDragKind(target) {
    if (target && target.closest && target.closest(".viewport-orientation-cube")) return null;
    if (this.isMeasureToolMode()) return null;
    const mode = this.viewerToolMode;
    const slide = this.slideViewport && this.slideViewport.active ? this.slideViewport : null;
    if (slide) return mode === "pan" || mode === "zoom" || (mode === "window" && slide.monochrome) ? null : "slide-pan";
    if (this.mprController.active && !this._isVolumeRendering() && mode === "mpr-rotate") return "mpr-depth";
    return null;
  }

  // The px of a finger's drag for one step through the planes, as a Scroll drag's through the images.
  get touchScrollStepPx() {
    return SCROLL_DRAG_PIXELS_PER_STEP;
  }

  // One plane on (direction 1) or back (-1), as one notch of the wheel.
  touchDepthStep(direction) {
    if (!this.mprController.active) return;
    this.mprController.handleWheel(direction);
    this._notifyLinkInteraction("mpr-scroll");
  }

  // Two fingers moved from `from` to `to` ({mid: {x, y} of the window, dist: px apart}): the view zooms by to.dist /
  // from.dist about the fingers' middle and follows it, so that what was under the middle stays under it.
  touchPinch(from, to) {
    const ratio = from.dist > 0 && to.dist > 0 ? to.dist / from.dist : 1;
    const a = { clientX: from.mid.x, clientY: from.mid.y };
    const b = { clientX: to.mid.x, clientY: to.mid.y };
    const slide = this.slideViewport && this.slideViewport.active ? this.slideViewport : null;
    if (slide) {
      slide.touchPinch(a, b, ratio);
      return;
    }
    const p = DV.ownPoint(a, this.doc);
    const q = DV.ownPoint(b, this.doc);
    const isVolume = this._isVolumeRendering();
    if (!isVolume && !this.isImageSelectionActive() && !this.mprController.active) return;
    const node = this.$root.find(".viewport-area")[0];
    const rect = node ? DV.ownRect(node) : null;
    if (!rect || !(rect.width > 0)) return;
    const centre = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    if (isVolume) {
      this.mprController.panVolume(q.x - p.x, q.y - p.y);
      if (ratio !== 1) this.mprController.zoomVolumeBy(ratio, { x: q.x - centre.x, y: q.y - centre.y });
      return;
    }
    // Images as tiles: each zooms about its own cell's centre.
    const tiles = this.tileMode && this.tileMode.active ? this.tileMode : null;
    const cell = tiles ? tiles.cellRects()[tiles.cellAtClient(a.clientX, a.clientY)] : null;
    if (cell) {
      centre.x = rect.left + cell.x + cell.w / 2;
      centre.y = rect.top + cell.y + cell.h / 2;
    }
    const st = this.viewerImageState;
    const zoom = Math.max(this.zoomBounds.min, Math.min(this.zoomBounds.max, st.zoom * ratio));
    // The point under the middle, from the image's centre at zoom 1: the same before and after.
    const ux = (p.x - centre.x - st.panX) / st.zoom;
    const uy = (p.y - centre.y - st.panY) / st.zoom;
    this.noteReaderView();
    st.zoom = zoom;
    st.panX = q.x - centre.x - zoom * ux;
    st.panY = q.y - centre.y - zoom * uy;
    this.applyViewerImageState();
    this._notifyLinkInteraction("zoompan");
  }

  // The fingers are up: a 3D view is drawn at full quality now.
  touchPinchEnd() {
    if (this._isVolumeRendering()) this.mprController.settleVolume();
  }
}

// Copies the full JSON currently shown in the instance-metadata modal (populated by
// ViewportController.showSelectedInstanceMetadata) to the clipboard, with brief button-label
// feedback rather than a toast since the modal is already the user's focus.
function copyInstanceMetadataJson() {
  const text = $("#instance-metadata-json").text();
  const $btn = $("#btn-copy-instance-metadata");
  const flash = (icon, label) => {
    const original = $btn.html();
    $btn.html(`<span class="glyphicon glyphicon-${icon}"></span> ${DV.escapeHtml(label)}`);
    setTimeout(() => $btn.html(original), 1200);
  };

  const onCopied = () => flash("ok", t("Copied"));
  const onFailed = () => flash("remove", t("Copy failed"));

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(onCopied, onFailed);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  DV.layerOf().appendChild(textarea);
  textarea.select();
  try {
    document.execCommand("copy") ? onCopied() : onFailed();
  } catch (error) {
    onFailed();
  }
  textarea.remove();
}

// What the metadata dialog shows: {entry, seriesInfo, instance}, or null.
let vcMetadataShown = null;

function vcWriteMetadataDialog(instance, seriesInfo, none = t("No selected instance metadata available.")) {
  if (!instance) {
    $("#instance-metadata-title").text(t("Selected Instance Metadata"));
    $("#instance-metadata-json").text(none);
    return;
  }
  const seriesLabel = seriesInfo ? DV.getSeriesDisplayLabel(seriesInfo) : t("Series");
  const shown = { ...instance };
  delete shown.filePath;
  $("#instance-metadata-title").text(`${seriesLabel} · ${String(instance.SOPInstanceUID || "").trim()}`.trim());
  $("#instance-metadata-json").text(JSON.stringify(shown, null, 2));
}

// The viewer closes: the dialog's text was its study's.
function closeMetadataDialog() {
  vcMetadataShown = null;
  vcWriteMetadataDialog(null);
}

if (DV.studyViews) {
  const panesOf = (grid, studyUid) => grid.controllers.filter((c) => c.studyEntry && c.studyEntry.studyInstanceUID === studyUid);
  DV.studyViews.register({
    name: "the panes",
    shows: [
      ".viewer-image", ".viewer-gpu-canvas", ".viewer-tile-canvas", ".tile-labels", ".viewer-pdf", ".viewer-sr", ".slide-hud", ".slide-tray",
      ".viewer-pr-annotations", ".viewport-crosshair-overlay", ".viewer-measurements", ".viewport-probe-value", ".viewport-orientation-cube", ".viewport-hud",
    ],
    replaced: ({ grid, studyUid, sops }) => DV.eachPane(panesOf(grid, studyUid), "objects were replaced", (pane) => pane.followReplaced(sops)),
    reread: ({ grid, studyUid, sops, metadata }) => DV.eachPane(panesOf(grid, studyUid), "the study changed", (pane) => pane.arrivalChanged(metadata ? null : sops)),
  });
  DV.studyViews.register({
    name: "the metadata dialog",
    shows: ["#instance-metadata-modal"],
    reread: ({ studyUid, metadata }) => {
      if (!vcMetadataShown || !metadata || vcMetadataShown.entry.studyInstanceUID !== studyUid) return;
      const { entry, seriesInfo, instance } = vcMetadataShown;
      const now = DV.findInstanceMetadataInStudy(entry.metadata, instance.SeriesInstanceUID, instance.SOPInstanceUID);
      vcWriteMetadataDialog(now, seriesInfo, t("The instance was removed from the study."));
      if (!now) vcMetadataShown = null;
    },
  });
}

// What other files use.
Object.assign(DV, { closeMetadataDialog, vcRenderSrDocument, vcHasOverlayPlane, vcWithoutPlanes, vcNotAboutAFrame, vcIsColorImage, vcColorPassthroughEligible, vcOnPlayback, VC_WINDOW_LEVEL_DEFAULT_INDEX,
  VC_WINDOW_LEVEL_AUTO_INDEX, vcOrientationLabelForVector, ViewportController, copyInstanceMetadataJson });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
