/**
 * Pane fusion and colour maps - one PaneFusion per ViewportController (`controller._fusion`, made on first use).
 *
 * Two independent layers on a pane's GPU plane (gpu-fusion.js draws them, through GpuVolumeRenderer.drawPlane's
 * `fusion` params, which MprController adds to every plane it draws - MPR planes and the 2D slices of a resident
 * volume alike):
 *  - the base colour: the pane's own series through a colour map (PET alone, a parametric / perfusion map);
 *  - the overlay: another volumetric series (PT / NM / MR / CT) of the same patient resampled on the pane's plane
 *    through registration's fusionTransform, with its own colour map, opacity and window.
 *
 * Rules:
 *  - GPU tier only (as 3D): the server-rendered tier never has the voxels. The menu says so instead of offering it.
 *  - The overlay needs the window's shared WebGL2 context: its volume is a second GpuVolumeRenderer of the pane
 *    in that context, keyed in the shared texture registry like any volume (a PET already in another pane costs nothing).
 *  - Never an assumed identity across frames of reference: a pair registration cannot relate is refused with what to do.
 *    The transform is read again on every draw, so adjusting the registration moves the overlay at once, and losing it
 *    hides the overlay with a message. Nor over an unconfirmed one (a capture-on-link nobody aligned, a rigid
 *    preview): the overlay waits, hidden, with how to align; a registry change redraws, so it appears once confirmed.
 *  - Drop rules (fsnSeriesGeometry / fsnPlaneRefusal): both series need IOP + IPP on every image in one
 *    orientation, a FrameOfReferenceUID, PixelSpacing, SliceThickness and evenly spaced slices, and the same plane (an
 *    oblique one within 30 degrees). The drop zone says it while the thumbnail is dragged; the menu greys such a series.
 *  - Client GPU budget: base + overlay must fit this workstation's limit (study-store.js gpuMaxStackBytes, the one GPU
 *    memory limit the viewer has). A PET that would not fit is fetched downsampled (dcmnorm scales all three axes) and
 *    kept out of OPFS and the shared registry under its full-resolution key; one that would need < 32 voxels per axis is refused.
 *
 * UI: no panel over the image. A HUD line under the registration line ("Fused: PT · 60% · Hot iron · SUVbw 0–5 ·
 * ...", `.hud-fusion`, fsnHudLine; its tooltip holds the registration and every message) and a slim colour bar at the
 * right edge both open the fusion menu (ViewportContextMenu only: "fusion", PaneFusion.layerMenuState): colour map,
 * opacity, which layer W/L drags, reset window, hide/show, remove. H hides/shows, [ ] and the wheel over either step the
 * opacity. Messages also go to the status bar once per change (_announce).
 *
 * SUV: a PET layer with what suv.js needs is windowed and labelled in SUVbw (window 0-5 by default), else in Bq/ml (or
 * its raw units) with the reason in the colour bar's tooltip.
 *
 * Pure helpers (fsn*) are exported for node tests; PaneFusion needs the viewer's globals.
 */
(function (DV) {
// The viewer's i18n.js; a test that runs this file by itself has none: English.
const { t } = typeof DVI18n !== "undefined" ? DVI18n
  : typeof require === "function" ? require("./i18n.js") : { t: (s, p) => (p ? s.replace(/\{(\w+)\}/g, (a, k) => (k in p ? String(p[k]) : a)) : s) };

const FSN_OVERLAY_MODALITIES = new Set(["PT", "NM", "MR", "CT"]);
const FSN_MIN_OVERLAY_DIM = 32;
const FSN_DEFAULT_OPACITY = { PT: 0.6, NM: 0.6, MR: 0.5, CT: 0.5 };
const FSN_DEFAULT_SUV_WINDOW = { low: 0, high: 5 };

function fsnModality(value) {
  return String(value || "").trim().toUpperCase();
}

// Bytes a volume of `dims` takes on the GPU (R16F, 2 bytes a voxel).
function fsnVolumeBytes(dims) {
  if (!dims) return 0;
  return Math.max(0, dims[0] || 0) * Math.max(0, dims[1] || 0) * Math.max(0, dims[2] || 0) * 2;
}

/**
 * The targetMaxDim to fetch an overlay with so base + overlay fit `budgetBytes`:
 * -> null (full resolution fits, or the texture is shared already), a number (downsample to it), or 0 (refuse).
 * `maxDim` caps it at the device's 3D texture size, like the base volume's own request.
 */
function fsnOverlayTargetMaxDim({ baseBytes = 0, overlayDims, budgetBytes, maxDim = 2048, shared = false }) {
  const largest = Math.max(...(overlayDims || [0]));
  if (shared || !(largest > 0)) return largest > maxDim ? maxDim : null;
  const overlayBytes = fsnVolumeBytes(overlayDims);
  const room = budgetBytes - baseBytes;
  if (overlayBytes <= room) return largest > maxDim ? maxDim : null;
  if (room <= 0) return 0;
  const factor = Math.cbrt(room / overlayBytes);
  const target = Math.floor(largest * factor);
  if (target < FSN_MIN_OVERLAY_DIM) return 0;
  return Math.min(target, maxDim);
}

// The overlay window a layer starts with, physical units {low, width}: SUV 0-5 for a PET with SUV, a PET without from 0
// to its auto window's top (or its DICOM window), anything else its DICOM window, else its auto window.
function fsnDefaultOverlayWindow({ modality, suvFactor = null, meta = null, auto = null }) {
  const m = fsnModality(modality);
  if (m === "PT" && suvFactor > 0) {
    return { low: FSN_DEFAULT_SUV_WINDOW.low / suvFactor, width: (FSN_DEFAULT_SUV_WINDOW.high - FSN_DEFAULT_SUV_WINDOW.low) / suvFactor };
  }
  let dicom = meta && meta.defaultWindowWidth > 0 ? { center: meta.defaultWindowCenter, width: meta.defaultWindowWidth } : null;
  // The range of the values as a linear window (texture_export.rs window_from_stats): the overlay's is exact, from their
  // minimum to their maximum.
  if (dicom && meta.defaultWindowFromRange && dicom.width > 1) dicom = { center: dicom.center - 0.5, width: dicom.width - 1 };
  const source = dicom || (auto && auto.width > 0 ? auto : null);
  if (!source) return { low: 0, width: 1000 };
  if (m === "PT" || m === "NM") {
    const top = source.center + source.width / 2;
    return { low: 0, width: Math.max(top, 1e-6) };
  }
  return { low: source.center - source.width / 2, width: source.width };
}

// A window drag (pixels from the drag's start) on {low, width}: right widens, up raises the level, like base W/L.
function fsnDragWindow(start, deltaX, deltaY) {
  const unitsPerPixel = Math.max(start.width / 300, 1e-6);
  const width = Math.max(unitsPerPixel, start.width + deltaX * unitsPerPixel);
  const center = start.low + start.width / 2 - deltaY * unitsPerPixel;
  return { low: center - width / 2, width };
}

function fsnRound(value, digits) {
  if (!Number.isFinite(value)) return "";
  const f = Math.pow(10, digits);
  return String(Math.round(value * f) / f);
}

// A physical value in the unit that the pane's own readout has (suv.js pixelUnit); one without a unit is a plain number.
function fsnFormatValue(physical, { factor = 1, unit = "", digits = 0 } = {}) {
  if (!Number.isFinite(physical)) return "";
  const value = physical * factor;
  if (unit === "SUVbw") return `SUVbw ${value.toFixed(digits)}`;
  if (unit) return `${digits ? value.toFixed(digits) : Math.round(value)} ${unit}`;
  return `${Math.abs(value) < 10 ? fsnRound(value, 2) : Math.round(value)}`;
}

// The colour bar's unit label and the scale its edges are shown in.
const fsnDisplayScale = ({ factor = 1, unit = "", digits = 0 } = {}) => ({ unit, factor, digits: digits ? 1 : 0 });

function fsnScaleLabel(value, scale) {
  const v = value * scale.factor;
  return scale.digits > 0 ? v.toFixed(scale.digits) : String(Math.round(v));
}

// A window as the reader reads it, compact: "SUVbw 0–5", "HU -160–240", "Bq/ml 0–12000", "window 12–800".
function fsnWindowText(low, high, scale) {
  if (!Number.isFinite(low) || !Number.isFinite(high) || !scale) return "";
  const trim = (text) => text.replace(/\.0+$/, "");
  const lo = trim(fsnScaleLabel(low, scale));
  const hi = trim(fsnScaleLabel(high, scale));
  return scale.unit ? `${scale.unit} ${lo}–${hi}` : t("window {low}–{high}", { low: lo, high: hi });
}

// The pane's fusion line in the HUD (under the registration line): `{ key, rest, title, tone }` or null (no
// layers). `key` is what must survive truncation ("Fused: PT · 60%", or the state that hides the overlay: "not aligned",
// "rigid preview", "registration lost", "hidden", "loading…", "failed"), `rest` the details that may be cut. `tone`:
// "" (drawn), "warn" (the overlay is not drawn because of the registration or an error), "muted" (hidden on purpose /
// not in 3D), "info" (loading). The title (tooltip) holds every message the old panel showed.
// state: { overlay: { modality, label, colormapLabel, opacity, hidden, state, transform, windowText, adjustOverlay,
//          baseModality, message, notice } | null, base: { colormapLabel, windowText } | null, threeD, planesOnly:
//          fsnNeedsPlane, waits: what it waits for (PaneFusion.waitsFor), or "" }
// `plain`: the host's config hides the fusion tool: what the line says, without how to change it.
function fsnHudLine({ overlay = null, base = null, threeD = false, planesOnly = false, waits = "", plain = false } = {}) {
  const join = (parts) => parts.filter(Boolean).join(" · ");
  const keys = plain ? "" : t("Click: colour map, opacity, window, hide, remove · H hide/show · [ ] or the wheel here: opacity");
  // Not a word of a fused image over one that isn't: without its overlay it would read as no uptake.
  if (overlay && waits) {
    const title = [t("{modality} · {label} is not drawn until the series is complete.", { modality: overlay.modality, label: overlay.label }), keys].filter(Boolean).join("\n");
    return { key: waits, rest: "", title, tone: "warn" };
  }
  if (overlay) {
    const ov = overlay;
    const pct = `${Math.round((Number(ov.opacity) || 0) * 100)}%`;
    let state = ""; // what hides the overlay, if anything
    let tone = "";
    if (threeD) { state = "3d"; tone = "muted"; }
    else if (planesOnly) { state = "planes"; tone = "muted"; }
    else if (ov.state === "error") { state = "failed"; tone = "warn"; }
    else if (ov.state !== "ready") { state = "loading"; tone = "info"; }
    else if (!ov.transform) { state = "lost"; tone = "warn"; }
    else if (ov.transform.unconfirmed) { state = ov.transform.unconfirmedKind === "preview" ? "preview" : "unaligned"; tone = "warn"; }
    else if (ov.hidden) { state = "hidden"; tone = "muted"; }
    const stateText = fsnHudStateText(state);
    const key = join([t("Fused: {modality}", { modality: ov.modality }), stateText || pct]);
    const rest = join([stateText ? pct : "", ov.colormapLabel, ov.windowText, ov.adjustOverlay ? t("W/L: {modality}", { modality: ov.modality }) : "", ov.label]);
    const adjusts = ov.adjustOverlay ? ov.modality : ov.baseModality;
    const title = [
      join([t("{modality} · {label} over this pane's series", { modality: ov.modality, label: ov.label }), fsnTransformLabel(ov.transform)]),
      join([t("Opacity {percent}", { percent: pct }), ov.colormapLabel, ov.windowText]),
      adjusts ? t("Window/Level drag adjusts {layer} (Shift+drag: the other layer)", { layer: adjusts }) : t("Window/Level drag adjusts the base (Shift+drag: the other layer)"),
      threeD ? t("Fusion shows on planes and the stack, not in 3D") : "",
      ov.hidden && state !== "hidden" ? (plain ? t("Overlay hidden") : t("Overlay hidden (H shows it)")) : "",
      ov.message, ov.notice, keys,
    ].filter(Boolean).join("\n");
    return { key, rest, title, tone };
  }
  if (base) {
    const key = t("Colour: {colormap}", { colormap: base.colormapLabel });
    return { key, rest: planesOnly ? fsnHudStateText("planes") : base.windowText || "", title: [join([t("Colour map {colormap}", { colormap: base.colormapLabel }), base.windowText]), plain ? "" : t("Click: colour map, remove colour")].filter(Boolean).join("\n"), tone: "" };
  }
  return null;
}

// What the fusion line says of a state that hides the overlay ("" for none).
function fsnHudStateText(state) {
  switch (state) {
    case "3d": return t("not in 3D");
    case "planes": return t("only on planes");
    case "failed": return t("failed");
    case "loading": return t("loading…");
    case "lost": return t("registration lost");
    case "preview": return t("rigid preview");
    case "unaligned": return t("not aligned");
    case "hidden": return t("hidden");
    default: return "";
  }
}

// The pane shows the stack of a series whose images aren't drawn from its volume (MprController.drawsImagesFromVolume), which
// the layers are drawn over: they show on its planes only.
function fsnNeedsPlane(controller) {
  const { mprController: mpr, selectedSeries: series } = controller;
  return !(mpr && mpr.active) && DV.MprController.isSeriesEligible(series) && !DV.MprController.drawsImagesFromVolume(series);
}

// The host's config hides the tool (src/config/apply.js): what is fused is still said.
const fsnToolOff = () => !!DV.viewerConfig && DV.viewerConfig.toolOff("fusion");

// Opacity after a step of `delta` (0.1 = 10 points), kept on the 5% grid and in 0-100%.
function fsnStepOpacity(opacity, delta) {
  const next = Math.round(((Number(opacity) || 0) + delta) * 20) / 20;
  return Math.max(0, Math.min(1, next));
}

const FSN_OPACITY_PRESETS = Object.freeze([0.25, 0.4, 0.6, 0.8, 1]);

// What the fusion line's tooltip / the menu says about the transform: same frame / registered (source) / scanner coordinates.
function fsnTransformLabel(transform) {
  if (!transform) return t("not registered");
  if (transform.unconfirmed) return transform.unconfirmedKind === "preview" ? t("rigid preview, not accepted") : t("not aligned");
  if (transform.reason === "frame-of-reference" || transform.reason === "same-series") return t("same frame of reference");
  if (transform.reason === "scanner") return t("scanner coordinates");
  const source = (transform.sources || [])[0];
  if (source) return transform.provisional ? t("registered ({source}), preview", { source }) : t("registered ({source})", { source });
  return transform.provisional ? t("registered, preview") : t("registered");
}

// What the fusion line's tooltip and the status bar say while the transform is unconfirmed - the overlay is hidden until the reader confirms it;
// the registration HUD's wording. -> "" for a transform fusion can draw over.
function fsnUnconfirmedMessage(transform) {
  if (!transform || !transform.unconfirmed) return "";
  if (transform.unconfirmedKind === "preview") {
    return t("Rigid registration not accepted yet: overlay hidden. Enter accepts it (poor: Registration > Accept anyway), Esc rejects it.");
  }
  return t("Not aligned yet: overlay hidden. With Link on and both series on screen, click the prior's \"Not aligned\" line > Align by scrolling: scroll it to the same anatomy as the current study, then Enter (already the same anatomy: Re-sync here).");
}

// The menu's note for a candidate: "" (fusable), "not aligned", "not registered".
function fsnCandidateNote(transform) {
  if (!transform) return t("not registered");
  return transform.unconfirmed ? t("not aligned") : "";
}

// -> null (eligible) or the reason an overlay cannot be this series. With `geometry` (fsnSeriesGeometry of the series)
// its geometry rules too, and with `baseGeometry` as well the plane rule. A base whose own geometry fails is the
// pane's reason (PaneFusion.unavailableReason), not this series'.
function fsnOverlayRefusal(seriesInfo, baseSeries, { geometry = null, baseGeometry = null } = {}) {
  if (!seriesInfo) return t("no series");
  if (baseSeries && seriesInfo.seriesInstanceUID === baseSeries.seriesInstanceUID) return t("the pane's own series");
  const m = fsnModality(seriesInfo.modality);
  if (!FSN_OVERLAY_MODALITIES.has(m)) return m ? t("{modality} is not a volume", { modality: m }) : t("this modality is not a volume");
  if (seriesInfo.parallelStack === false || seriesInfo.enhancedVolume === false) return t("no consistent slice geometry");
  if (geometry && geometry.reason) return geometry.reason;
  if (geometry && baseGeometry && !baseGeometry.reason && !geometry.pending && !baseGeometry.pending) return fsnPlaneRefusal(baseGeometry, geometry);
  return null;
}

// ---- Drop rules: what both series of a fusion need, from their DICOM ----

// Helpers of other viewer scripts, looked up when called: fusion.js loads before hanging-protocol.js; in Node
// (test/fusion.test.js) they come from their own files.
const FSN_SHARED_FILES = { hpPlaneFromOrientation: "./hanging-protocol.js", plgFrameGeometry: "./pane-link-geometry.js", plgFrameCount: "./pane-link-geometry.js" };
function fsnShared(name) {
  const fn = globalThis.DV ? globalThis.DV[name] : undefined;
  if (typeof fn === "function") return fn;
  if (typeof module !== "undefined" && module.exports && typeof require === "function") return require(FSN_SHARED_FILES[name])[name];
  return null;
}

const FSN_MAX_OBLIQUE_DEGREES = 30; // hanging-protocol.js's plane tolerance (HP_COS_30_DEGREES)
const FSN_GAP_TOLERANCE_MM = 0.1;
const FSN_GAP_TOLERANCE_RATIO = 0.1;
const FSN_DUPLICATE_MM = 0.01;

function fsnUnitNormal(iop) {
  const n = [iop[1] * iop[5] - iop[2] * iop[4], iop[2] * iop[3] - iop[0] * iop[5], iop[0] * iop[4] - iop[1] * iop[3]];
  const length = Math.hypot(n[0], n[1], n[2]);
  return length > 0 ? n.map((v) => v / length) : null;
}

// -> null when the slice positions along `normal` are evenly spaced, else the reason. Every gap within
// max(0.1 mm, 10%) of the median gap, no two slices at one position.
function fsnSpacingRefusal(positions) {
  const sorted = positions.slice().sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i] - sorted[i - 1]);
  if (!gaps.length) return t("no consistent slice geometry");
  if (gaps.some((g) => g < FSN_DUPLICATE_MM)) return t("slices not evenly spaced (two at one position)");
  const median = gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
  const tolerance = Math.max(FSN_GAP_TOLERANCE_MM, median * FSN_GAP_TOLERANCE_RATIO);
  return gaps.some((g) => Math.abs(g - median) > tolerance) ? t("slices not evenly spaced") : null;
}

/**
 * The geometry a series needs to take part in a fusion, as the base or the overlay:
 * -> { reason, plane, normal, frameOfReferenceUID } with reason null (fusable) or why not, the reader's terms. `pending`
 * (no reason) when the metadata of an image is not there yet (not cached by fsnCachedGeometry).
 * Rules: IOP + IPP on every image (frame of an enhanced multi-frame), one orientation; FrameOfReferenceUID; PixelSpacing;
 * SliceThickness (or SpacingBetweenSlices); evenly spaced slices along the normal. `findMetadata(seriesUid, sopUid)`.
 */
function fsnSeriesGeometry(seriesInfo, findMetadata) {
  const images = ((seriesInfo && seriesInfo.instances) || []).filter((inst) => inst.kind === "image");
  const frameGeometry = fsnShared("plgFrameGeometry");
  const frameCount = fsnShared("plgFrameCount");
  const fail = (reason) => ({ reason, plane: null, normal: null, frameOfReferenceUID: "" });
  if (!images.length || typeof findMetadata !== "function") return fail(t("no consistent slice geometry"));
  const records = images.map((image) => findMetadata(image.seriesInstanceUID, image.sopInstanceUID));
  if (records.some((r) => !r)) return { ...fail(null), pending: true };
  // An enhanced multi-frame volume: its frames are the slices (plgFrameGeometry reads the functional groups).
  const frames = images.length === 1 && frameCount(records[0]) > 1
    ? Array.from({ length: frameCount(records[0]) }, (_, f) => frameGeometry(records[0], f))
    : records.map((r) => frameGeometry(r, 0));
  if (frames.length < 2) return fail(t("no consistent slice geometry"));
  const iop = frames[0].iop;
  for (const g of frames) {
    if (g.iop.length < 6 || g.ipp.length < 3) return fail(t("no consistent slice geometry"));
    if (g.iop.slice(0, 6).some((v, k) => Math.abs(v - iop[k]) > 0.01)) return fail(t("no consistent slice geometry"));
  }
  const normal = fsnUnitNormal(iop);
  if (!normal) return fail(t("no consistent slice geometry"));
  const frameOfReferenceUID = String(records[0].FrameOfReferenceUID || "").trim();
  if (!frameOfReferenceUID) return fail(t("no FrameOfReferenceUID"));
  if (frames.some((g) => g.spacing.length < 2 || !(g.spacing[0] > 0) || !(g.spacing[1] > 0))) return fail(t("no PixelSpacing"));
  if (frames.some((g) => !(g.thicknessMm > 0))) return fail(t("no SliceThickness"));
  const spacing = fsnSpacingRefusal(frames.map((g) => g.ipp[0] * normal[0] + g.ipp[1] * normal[1] + g.ipp[2] * normal[2]));
  if (spacing) return fail(spacing);
  const planeOf = fsnShared("hpPlaneFromOrientation");
  return { reason: null, plane: planeOf ? planeOf(iop.slice(0, 6)) : null, normal, frameOfReferenceUID };
}

// fsnSeriesGeometry once per series (dragenter fires often): kept on the seriesInfo, not enumerable. Not kept while
// an image's metadata is missing.
function fsnCachedGeometry(seriesInfo, findMetadata) {
  if (!seriesInfo) return fsnSeriesGeometry(null, findMetadata);
  if (seriesInfo._fusionGeometry) return seriesInfo._fusionGeometry;
  const geometry = fsnSeriesGeometry(seriesInfo, findMetadata);
  if (!geometry.pending) Object.defineProperty(seriesInfo, "_fusionGeometry", { value: geometry, enumerable: false, configurable: true, writable: true });
  return geometry;
}

// Same acquisition plane: -> null, or why not ("sagittal series on an axial pane"). Two named planes must match;
// with an oblique one the slice normals must be within 30 degrees.
function fsnPlaneRefusal(baseGeometry, overlayGeometry) {
  const b = baseGeometry || {};
  const o = overlayGeometry || {};
  if (b.plane && o.plane) {
    if (b.plane === o.plane) return null;
    return fsnPlaneOnPane(o.plane, b.plane);
  }
  if (!b.normal || !o.normal) return t("oblique, different orientation");
  const cos = Math.abs(b.normal[0] * o.normal[0] + b.normal[1] * o.normal[1] + b.normal[2] * o.normal[2]);
  return cos >= Math.cos((FSN_MAX_OBLIQUE_DEGREES * Math.PI) / 180) - 1e-9 ? null : t("oblique, different orientation");
}

// "sagittal series on an axial pane": the plane names of hpPlaneFromOrientation.
function fsnPlaneOnPane(plane, panePlane) {
  const name = fsnPlaneName(plane);
  switch (panePlane) {
    case "axial": return t("{plane} series on an axial pane", { plane: name });
    case "coronal": return t("{plane} series on a coronal pane", { plane: name });
    case "sagittal": return t("{plane} series on a sagittal pane", { plane: name });
    default: return `${name} series on a ${panePlane} pane`;
  }
}

function fsnPlaneName(plane) {
  switch (plane) {
    case "axial": return t("axial");
    case "coronal": return t("coronal");
    case "sagittal": return t("sagittal");
    default: return plane;
  }
}

// The menus' entry that saves the pane's colours as a presentation state, where they can be (colour-state.js).
function fsnSaveItems(controller) {
  const item = DV.colourStates && DV.colourStates.menuItem(controller);
  return item ? [{ separator: true }, item] : [];
}

// ---- PaneFusion (browser) ----

class PaneFusion {
  static for(controller) {
    if (!controller._fusion) controller._fusion = new PaneFusion(controller);
    return controller._fusion;
  }

  // -> null when this pane can take a colour map / an overlay, else why not. `overlay` also needs the shared context.
  // `geometry: false` leaves out the base's drop rules; `stack: true` takes them also where they show on the planes only.
  static unavailableReason(controller, { overlay = false, geometry = true, stack = false } = {}) {
    if (!controller || !controller.selectedSeries) return t("No series in this pane");
    if (!(typeof DV.resolveGpuRenderMode === "function" && DV.resolveGpuRenderMode())) return t("Fusion and colour maps need GPU rendering (WebGL2), which this browser or device does not offer");
    const find = (series, sop) => controller.findInstanceMetadataBySop(series, sop);
    if (!DV.MprController.isMprAvailable(controller.selectedSeries, find)) return t("Fusion and colour maps need a volume (a CT, MR or PET slice stack)");
    if (controller.mprController && controller.mprController.isVolumeRendering && controller.mprController.isVolumeRendering()) return t("Not in 3D: switch the pane to a plane or the stack");
    if (overlay && !(typeof DV.gpuSharedContextEnabled === "function" && DV.gpuSharedContextEnabled())) return t("Fusion needs the shared GPU context (?gpuShared=0 is set)");
    if (!stack && fsnNeedsPlane(controller)) return t("Fusion and colour maps of this series are shown on planes: choose MPR first");
    // The drop rules for the pane's own series: an overlay needs the base's geometry too (a colour map does not).
    if (overlay && geometry) {
      const reason = PaneFusion._baseGeometryReason(controller);
      if (reason) return t("This series can't take a fusion: {reason}", { reason });
    }
    return null;
  }

  // The drop rules' reason for the pane's own series, or null.
  static _baseGeometryReason(controller) {
    return fsnCachedGeometry(controller.selectedSeries, (s, p) => controller.findInstanceMetadataBySop(s, p)).reason || null;
  }

  // -> null, or why `seriesInfo` (of `entry`) cannot be fused over this pane's series: fsnOverlayRefusal with both
  // series' geometry. The pane's own reason (unavailableReason) is the caller's.
  static overlayRefusal(controller, entry, seriesInfo) {
    try {
      if (entry && controller && controller.checkStudy) controller.checkStudy(entry);
    } catch {
      return t("not provably the same patient");
    }
    const base = controller && controller.selectedSeries;
    const baseGeometry = base ? fsnCachedGeometry(base, (s, p) => controller.findInstanceMetadataBySop(s, p)) : null;
    const geometry = seriesInfo && entry ? fsnCachedGeometry(seriesInfo, (s, p) => DV.findInstanceMetadataInStudy(entry.metadata, s, p)) : null;
    return fsnOverlayRefusal(seriesInfo, base, { geometry, baseGeometry });
  }

  // What a dragged thumbnail would do on this pane's drop zone, while the drag is on: -> null (fuses, or not known
  // yet: its study is not loaded), or the reason it can't ("not registered" included; an unconfirmed transform is fine).
  static dropRefusal(grid, controller, drag) {
    const why = PaneFusion.unavailableReason(controller, { overlay: true, geometry: false });
    if (why) return why;
    const baseReason = PaneFusion._baseGeometryReason(controller);
    if (baseReason) return t("this pane's series: {reason}", { reason: baseReason });
    const store = grid && grid.studyStore;
    const entry = drag && store && typeof store.getEntry === "function" ? store.getEntry(drag.studyUid) : null;
    if (!entry || entry.loaded === false || !entry.seriesList) return null;
    const seriesInfo = entry.seriesList[drag.seriesIndex];
    if (!seriesInfo) return null;
    const refusal = PaneFusion.overlayRefusal(controller, entry, seriesInfo);
    if (refusal) return refusal;
    if (!DV.MprController.isMprAvailable(seriesInfo, (s, p) => DV.findInstanceMetadataInStudy(entry.metadata, s, p))) return t("not a volume");
    return PaneFusion.for(controller)._transformFor(entry, seriesInfo) ? null : t("not registered");
  }

  // Overlay candidates for `controller`: the volumes of every study on screen (the pane's study first) with their
  // transform, and `refusal` (the menu disables them) when the drop rules refuse them (geometry, plane).
  // -> [{ studyEntry, seriesIndex, seriesInfo, label, transform, refusal }]
  static candidates(grid, controller) {
    const studies = [];
    const add = (entry) => { if (entry && entry.loaded !== false && entry.seriesList && !studies.includes(entry)) studies.push(entry); };
    add(controller.studyEntry);
    for (const c of (grid && grid.controllers) || []) add(c.studyEntry);
    const out = [];
    const fusion = PaneFusion.for(controller);
    for (const entry of studies) {
      entry.seriesList.forEach((seriesInfo, seriesIndex) => {
        // Not a volume / the pane's own series: not listed. One the drop rules refuse: listed, disabled, with why.
        if (fsnOverlayRefusal(seriesInfo, controller.selectedSeries)) return;
        if (!DV.MprController.isMprAvailable(seriesInfo, (s, p) => DV.findInstanceMetadataInStudy(entry.metadata, s, p))) return;
        const refusal = PaneFusion.overlayRefusal(controller, entry, seriesInfo);
        const transform = fusion._transformFor(entry, seriesInfo);
        const prior = entry !== controller.studyEntry ? fusion._studyDateLabel(entry) : "";
        out.push({
          studyEntry: entry, seriesIndex, seriesInfo, transform, refusal,
          label: `${fsnModality(seriesInfo.modality)} · ${DV.getSeriesDisplayLabel(seriesInfo)}${prior ? ` (${prior})` : ""}`,
        });
      });
    }
    return out;
  }

  constructor(controller) {
    this.controller = controller;
    this.baseColormap = null; // colormaps.js id, or null (grayscale)
    this.overlay = null;
    this.images = null; // Set of SOP Instance UIDs: the layers are a presentation state's, for these images only. null: for all
    this.adjust = "base"; // which layer a W/L drag adjusts (Shift: the other one)
    this._bar = null; // the colour bar (a button: it opens the fusion menu)
    this._loadToken = 0;
    this._lastBar = "";
    this._lastHud = "";
    this._announced = "";
  }

  get active() {
    return !!(this.overlay || this.baseColormap);
  }

  // Whether the layers are for what the pane shows: a plane is of all images of its series.
  isOfShown() {
    if (!this.images) return true;
    const { controller: c, images } = this;
    if (c.mprController && c.mprController.active) return DV.getSeriesImageInstances(c.selectedSeries).every((inst) => images.has(inst.sopInstanceUID));
    const selected = c.getSelectedImageInstance();
    return !!selected && images.has(selected.sopInstanceUID);
  }

  // The layers as a kept view has them (src/extensions/saved-view.js `fusion`), or null: none, or none drawn, as in 3D.
  kept() {
    const { mprController: mpr } = this.controller;
    if (!this.active || (mpr && mpr.active && mpr.isVolumeRendering())) return null;
    const ov = this.overlay && this.overlay.state !== "error" ? this.overlay : null;
    if (!ov && !this.baseColormap) return null;
    const image = ov && DV.getSeriesImageInstances(ov.seriesInfo)[0];
    const overlay = ov && {
      study: ov.studyEntry.studyInstanceUID, series: ov.seriesInfo.seriesInstanceUID, sop: (image && image.sopInstanceUID) || null,
      colormap: ov.colormap, opacity: ov.opacity, window: ov.window && { low: ov.window.low, width: ov.window.width }, hidden: ov.hidden,
    };
    return { base: this.baseColormap, overlay };
  }

  // Whether the overlay is drawn where it belongs (or would be, hidden): its series is registered to the pane's, and confirmed.
  isAligned() {
    const ov = this.overlay;
    const transform = ov && ov.state === "ready" ? this._transformFor(ov.studyEntry, ov.seriesInfo) : null;
    return !!transform && !transform.unconfirmed;
  }

  // ---- layers ----

  // images: of a presentation state, the ones it is for.
  setBaseColormap(id, { images = null } = {}) {
    // Fusion and colour maps are never tiled: tile mode goes off first.
    if (id && typeof this.controller.setTileGrid === "function") this.controller.setTileGrid("1x1");
    this.images = images;
    this.baseColormap = id && DV.cmFindColormap(id) ? id : null;
    this._baseLut = this.baseColormap ? DV.cmBuildLookupTable(this.baseColormap) : null;
    this._sync();
    this.redraw();
  }

  // The reader's own choice of an overlay, or of none: no protocol hangs the pane again (ViewportController
  // claimForReader). A refused overlay changes nothing, so it claims nothing.
  fuseForReader(studyEntry, seriesInfo) {
    const started = this.startOverlay(studyEntry, seriesInfo); // sets this.overlay before it waits for the volume
    if (this.overlay && this.overlay.seriesInfo === seriesInfo) this.controller.claimForReader();
    return started;
  }

  removeForReader() {
    this.controller.claimForReader();
    return this.removeOverlay();
  }

  // look: { colormap, opacity, window, hidden, transparentBelow } of an overlay that was kept (kept()) or saved (colour-state.js); each left out: the modality's own.
  // images: as setBaseColormap's.
  // stack: true starts it also over a stack that shows it on its planes only.
  async startOverlay(studyEntry, seriesInfo, look = {}) {
    const c = this.controller;
    const why = PaneFusion.unavailableReason(c, { overlay: true, stack: look.stack });
    if (why) return this._refuse(why);
    const refusal = PaneFusion.overlayRefusal(c, studyEntry, seriesInfo);
    if (refusal) return this._refuse(t("Cannot fuse {series}: {reason}", { series: DV.getSeriesDisplayLabel(seriesInfo), reason: refusal }));
    const transform = this._transformFor(studyEntry, seriesInfo);
    if (!transform) {
      return this._refuse(t("{series} is in another frame of reference and not registered to this series. Turn on Link with both series on screen to register it (pane menu > Registration), then fuse.", { series: DV.getSeriesDisplayLabel(seriesInfo) }));
    }
    if (typeof c.setTileGrid === "function") c.setTileGrid("1x1"); // fusion is never tiled
    this.removeOverlay({ quiet: true });
    this.images = look.images || null;
    // Unconfirmed: the overlay loads but stays hidden until the reader aligns the pair; say how now.
    const unconfirmed = fsnUnconfirmedMessage(transform);
    if (unconfirmed) this._refuse(`${DV.getSeriesDisplayLabel(seriesInfo)}: ${unconfirmed}`);
    this._watchRegistry();
    const modality = fsnModality(seriesInfo.modality);
    const metadata = this._firstMetadata(studyEntry, seriesInfo);
    const suv = modality === "PT" ? DV.suvBodyWeightFactor(metadata) : { factor: null, reason: t("not PET") };
    const colormap = look.colormap && DV.cmFindColormap(look.colormap) ? look.colormap : DV.cmDefaultColormap(modality);
    this.overlay = {
      studyEntry, seriesInfo, modality, label: DV.getSeriesDisplayLabel(seriesInfo),
      suv, // for the window it starts with; what its values are is read from the header of now
      colormap, lut: DV.cmBuildLookupTable(colormap), opacity: look.opacity ?? (FSN_DEFAULT_OPACITY[modality] || 0.5),
      transparentBelow: look.transparentBelow ?? DV.cmTransparentBelowDefault(modality), window: look.window ? { ...look.window } : null,
      transform, renderer: null, state: "loading", message: "", downsampled: false, hidden: !!look.hidden,
    };
    // Said by the toast above already: the status bar / toast for a message is once per change (_announce).
    this._announced = unconfirmed;
    if (DV.studyArrival) DV.studyArrival.viewChanged();
    this.adjust = "overlay";
    this._sync();
    const token = ++this._loadToken;
    try {
      await this._loadOverlayVolume(this.overlay, token);
    } catch (error) {
      if (token !== this._loadToken || !this.overlay) return false;
      const message = error && error.code === "VOLUME_UNSUPPORTED" ? t("this series has no volume") : (error && error.message) || t("failed to load");
      this.overlay.state = "error";
      this.overlay.message = t("Cannot fuse: {reason}", { reason: message });
      this._sync();
      return false;
    }
    if (token !== this._loadToken || !this.overlay) return false;
    await this._ensureBaseVolume();
    this.redraw();
    return true;
  }

  // quiet: the caller syncs the HUD and redraws itself (starting another overlay, stop, destroy).
  removeOverlay({ quiet = false } = {}) {
    this._loadToken++;
    const ov = this.overlay;
    this.overlay = null;
    if (ov && DV.studyArrival) DV.studyArrival.viewChanged();
    this._unwatchRegistry();
    if (ov && ov.renderer) {
      try { ov.renderer.dispose(); } catch (_) { /* gone with its context */ }
    }
    if (this.adjust === "overlay") this.adjust = "base";
    if (!quiet) {
      this._sync();
      this.redraw();
    }
  }

  stop({ redraw = true } = {}) {
    this.removeOverlay({ quiet: true });
    this.baseColormap = null;
    this.images = null;
    this._baseLut = null;
    const renderer = this.controller.mprController && this.controller.mprController.gpuRenderer;
    if (renderer && renderer.releaseFusionResources) renderer.releaseFusionResources();
    this._sync();
    if (redraw) this.redraw();
  }

  destroy() {
    this.removeOverlay({ quiet: true });
    if (this._bar) this._bar.remove();
    this._bar = null;
  }

  // A study changed while it is open (study-views.js): an overlay made of what its series was is taken away, with its labels,
  // and the pane is drawn without it.
  onContentChanged(studyUid) {
    const ov = this.overlay;
    if (!ov || !ov.volumeKey || ov.studyEntry.studyInstanceUID !== studyUid) return;
    if (DV.getSeriesVolumeCacheKey(studyUid, ov.seriesInfo) === ov.volumeKey) return;
    this.removeOverlay();
    this._toast(t("The fused series has changed: fuse it again"));
  }

  // The pane's own series may be whole now, or not any more: the line says it, and a whole one is drawn with the overlay.
  onBaseArrived() {
    if (!this.active) return;
    this._sync();
    if (!this.overlay || this.overlay.state !== "ready" || this.waitsFor()) return;
    this._ensureBaseVolume().then(() => this.overlay && this.redraw());
  }

  // Of a series that is still arriving, or has an image that failed: what the overlay waits for, since nothing is fused
  // over single images. "" when it doesn't.
  waitsFor() {
    const { source, studyEntry, selectedSeries } = this.controller;
    if (!this.overlay || !source || typeof source.studyState !== "function" || !studyEntry || !selectedSeries) return "";
    // modality: the overlay's ("" for the pane's own series).
    const missing = (entry, series, modality) => {
      const study = source.studyState(entry.studyInstanceUID);
      const state = study && study.series.get(series.seriesInstanceUID);
      if (!state || state.done) return "";
      const count = DV.arrivalText("Series", state).counted; // "6 of 7 images, 1 failed"
      return modality ? t("Fusion waits for the {modality} series: {count}", { modality, count }) : t("Fusion waits for the series: {count}", { count });
    };
    return missing(studyEntry, selectedSeries, "")
      || (this.overlay.state === "loading" ? missing(this.overlay.studyEntry, this.overlay.seriesInfo, this.overlay.modality) : "");
  }

  // The pane's series changed (thumbnail, drop, Shift+arrow, a reserved pane): the layers were for the old one.
  onBaseSeriesChanged() {
    if (this.active) this.stop({ redraw: false }); // the new series draws itself
  }

  setOverlayColormap(id) {
    if (!this.overlay || !DV.cmFindColormap(id)) return;
    this.overlay.colormap = id;
    this.overlay.lut = DV.cmBuildLookupTable(id);
    this._sync();
    this.redraw();
  }

  setOpacity(value) {
    if (!this.overlay) return;
    this.overlay.opacity = Math.max(0, Math.min(1, Number(value)));
    this._sync();
    this.redraw();
  }

  setOverlayWindow(window) {
    if (!this.overlay || !window || !(window.width > 0)) return;
    this.overlay.window = { low: window.low, width: window.width };
    this._sync();
    this.redraw();
  }

  resetOverlayWindow() {
    const ov = this.overlay;
    if (!ov || !ov.renderer || !ov.renderer.volumeMeta) return;
    let auto = null;
    try { auto = ov.renderer.computeAutoWindow({ kind: "volume" }); } catch (_) { auto = null; }
    this.setOverlayWindow(fsnDefaultOverlayWindow({ modality: ov.modality, suvFactor: ov.suv.factor, meta: ov.renderer.volumeMeta, auto }));
  }

  setAdjustLayer(layer) {
    this.adjust = layer === "overlay" && this.overlay ? "overlay" : "base";
    this._sync();
  }

  // Hide / show the overlay without removing it (H, the fusion menu): it stays loaded with its settings.
  toggleHidden(hidden) {
    if (!this.overlay) return;
    this.overlay.hidden = hidden == null ? !this.overlay.hidden : !!hidden;
    this._sync();
    this.redraw();
  }

  // Opacity a step up or down ([ ], the wheel over the fusion line or colour bar); shows a hidden overlay again.
  stepOpacity(delta) {
    if (!this.overlay) return;
    this.overlay.hidden = false;
    this.setOpacity(fsnStepOpacity(this.overlay.opacity, delta));
  }

  // ---- W/L drag (ViewportController's mousedown with the Window tool) ----

  beginWindowDrag(event) {
    const ov = this.overlay;
    if (!ov || ov.hidden || ov.state !== "ready" || !ov.window || !this.isOfShown()) return false; // hidden: the drag is the base's
    const overlayLayer = (this.adjust === "overlay") !== !!(event && event.shiftKey);
    if (!overlayLayer) return false;
    this._dragStart = { ...ov.window };
    return true;
  }

  windowDrag(deltaX, deltaY) {
    if (!this._dragStart || !this.overlay) return;
    this.setOverlayWindow(fsnDragWindow(this._dragStart, deltaX, deltaY));
  }

  // ---- drawing ----

  // GpuVolumeRenderer.drawPlane's `fusion` params for the pane's next plane, or null (draw it plain).
  drawParams() {
    if (!this.active) return null;
    if (!this.isOfShown()) {
      this._scheduleHud();
      return null;
    }
    const ov = this.overlay;
    let overlay = null;
    if (ov && ov.state === "ready" && ov.renderer && ov.window) {
      const transform = this._transformFor(ov.studyEntry, ov.seriesInfo);
      // The fusion line's state and tooltip follow the transform too (an adjustment kept with Enter goes from
      // "registered (manual), preview" to "registered (manual)" with no message change).
      const regLabel = fsnTransformLabel(transform);
      if (ov.regLabel !== regLabel) { ov.regLabel = regLabel; this._scheduleHud(); }
      ov.transform = transform; // null = lost: the line says so
      if (!transform) {
        if (!ov.lost) {
          ov.lost = true;
          ov.message = t("Registration lost: overlay hidden");
          this._scheduleHud();
        }
      } else if (transform.unconfirmed) {
        ov.lost = false;
        // Never over a pair nobody confirmed (a capture-on-link can be centimetres off).
        const note = fsnUnconfirmedMessage(transform);
        if (ov.message !== note) { ov.message = note; this._scheduleHud(); }
      } else {
        // A confirmed capture (Re-sync, Enter in Align) is a translation between the two slice centres: no rotation.
        ov.lost = false;
        const note = (transform.sources || []).includes("captured") ? t("Aligned at slice centres, no rotation: check it (Registration > Adjust)") : "";
        if (ov.message !== note) { ov.message = note; this._scheduleHud(); }
        if (!ov.hidden) overlay = {
          renderer: ov.renderer, matrix: transform.inverse, lut: ov.lut, lutKey: ov.colormap,
          windowLow: ov.window.low, windowWidth: ov.window.width, opacity: ov.opacity, transparentBelow: ov.transparentBelow,
        };
      }
    }
    this._scheduleHud();
    return { base: { lut: this._baseLut || null, lutKey: this.baseColormap }, overlay };
  }

  // Draws the pane again with the current layers, without any network: the MPR plane, or the 2D slice the resident
  // volume last drew.
  redraw() {
    const c = this.controller;
    const mpr = c.mprController;
    if (!mpr || !mpr.gpuRenderer || c.destroyed || c.waitsForImage) return;
    if (c.objectIcons) c.objectIcons.render(); // those of the overlay come and go with it
    if (mpr.active) {
      if (!mpr.gpuMode) mpr.drawAgainWhileFilling();
      else if (!mpr.isVolumeRendering() && this._baseIsCurrent()) mpr._drawGpuPlane();
      return;
    }
    const last = mpr.gpuRenderer._lastDraw;
    if (last && last.method === "drawPlane" && mpr.gpuRenderer.volumeTexture && this._baseIsCurrent()) {
      mpr.gpuRenderer.drawPlane({ ...last.params, fusion: this.drawParams() });
      c.showGpuCanvas();
    } else if (this.active && mpr.isResidentVolumeFor(c.selectedSeries)) {
      c.renderCurrentSeriesImage().catch(() => {});
    }
  }

  // Whether the volume on the GPU is of what the series is now (a source whose studies change).
  _baseIsCurrent() {
    const c = this.controller;
    if (!c.source || typeof c.source.studyState !== "function") return true;
    if (c.mprController.active) return c.mprController._holdsSelectedVolume();
    const selected = c.getSelectedImageInstance();
    return !!selected && c.mprController.isResidentVolumeFor(c._resolveGpuTierSeriesInfo(selected) || c.selectedSeries);
  }

  // The base series as a volume on this pane's GPU (a 2D pane still on per-image textures or the server): its plain-2D
  // volume upgrade, the one renderCurrentSeriesImage would do, so the slices come from the volume the layers need.
  async _ensureBaseVolume() {
    const c = this.controller;
    const mpr = c.mprController;
    if (mpr.active || mpr.isResidentVolumeFor(c.selectedSeries) || typeof c._performVolumeUpgrade !== "function") return;
    if (!DV.MprController.drawsImagesFromVolume(c.selectedSeries)) return;
    try {
      await c._performVolumeUpgrade(c.selectedSeries, c.currentWindowCenter, c.currentWindowWidth, false);
    } catch (error) {
      console.warn("[fusion] the base volume did not load", error);
    }
  }

  async _loadOverlayVolume(ov, token) {
    const c = this.controller;
    const caps = DV.probeGpuTextureCapabilities();
    const study = ov.studyEntry.studyInstanceUID;
    const series = ov.seriesInfo.seriesInstanceUID;
    const key = DV.getSeriesVolumeCacheKey(study, ov.seriesInfo);
    ov.volumeKey = key;
    const canvas = c.getGpuCanvasElement();
    // Only the window's shared context can hold a second renderer for this canvas: without it (it failed to start) a
    // second renderer would take the pane's own context, and disposing it would lose the pane's.
    if (!(typeof DV.GpuSharedContext !== "undefined" && DV.GpuSharedContext.forCanvas(canvas))) throw new Error("fusion needs the shared GPU context");
    const renderer = new DV.GpuVolumeRenderer(canvas);
    ov.renderer = renderer;
    renderer.onContextLost = () => {
      if (this.overlay !== ov) return;
      ov.state = "loading";
      ov.message = t("GPU context lost: reloading…");
      this._sync();
    };
    renderer.onContextRestored = () => {
      if (this.overlay !== ov) return;
      this._loadOverlayVolume(ov, this._loadToken).then(() => this.redraw()).catch((error) => console.warn("[fusion] overlay reload failed", error));
    };
    const stale = () => token !== this._loadToken || this.overlay !== ov || c.destroyed;
    let meta = await renderer.adoptSharedTexture("volume", key);
    if (stale()) return null;
    if (!meta) {
      const baseMeta = c.mprController.gpuRenderer && c.mprController.gpuRenderer.volumeMeta;
      const baseBytes = baseMeta ? fsnVolumeBytes([baseMeta.width, baseMeta.height, baseMeta.depth]) : this._estimateBytes(c.studyEntry, c.selectedSeries);
      const target = fsnOverlayTargetMaxDim({
        baseBytes, overlayDims: this._estimateDims(ov.studyEntry, ov.seriesInfo),
        budgetBytes: typeof DV.gpuMaxStackBytes === "function" ? DV.gpuMaxStackBytes() : 768 * 1024 * 1024, maxDim: caps.max3DTextureSize || 2048,
      });
      if (target === 0) throw new Error("the two volumes do not fit this workstation's GPU memory");
      const fetch = (targetMaxDim) => c.source.wsRequest("studies.mprVolumeTexture", {
        studyInstanceUID: study, seriesInstanceUID: series,
        clientCapabilities: { webgl2: caps.webgl2, maxTextureSize: caps.maxTextureSize, max3DTextureSize: caps.max3DTextureSize },
        targetMaxDim,
        ...DV.volumeSlicesPayload(ov.seriesInfo.volumeSlices),
      });
      const downsampled = target != null && target < (caps.max3DTextureSize || 2048);
      if (!downsampled) {
        const cached = typeof DV.opfsVolumeCache !== "undefined" && DV.opfsVolumeCache.getEntry ? await DV.opfsVolumeCache.getEntry(key).catch(() => null) : null;
        if (stale()) return null;
        const response = cached
          ? { texture: cached.meta, dataBytes: cached.dataBytes }
          : await c.studyStore.dedupedGpuFetch(key, () => fetch(caps.max3DTextureSize), (r) => c.mprController._cacheGpuVolumeTexture(key, r));
        if (stale()) return null;
        meta = await renderer.uploadVolumeTexture(response.texture, response.dataBytes, {
          textureKey: key,
          onDecoded: (samples, intercept) => c.mprController._cacheDecodedGpuVolumeTexture(key, response.texture, samples, intercept),
        });
      } else {
        // Downsampled for this workstation: neither cached nor shared under the full-resolution key.
        const response = await fetch(target);
        if (stale()) return null;
        meta = await renderer.uploadVolumeTexture(response.texture, response.dataBytes, {});
        ov.downsampled = true;
      }
    }
    if (stale()) return null;
    if (!ov.window) {
      let auto = null;
      if (!(meta.defaultWindowWidth > 0) || ov.modality === "PT") {
        try { auto = renderer.computeAutoWindow({ kind: "volume" }); } catch (_) { auto = null; }
      }
      ov.window = fsnDefaultOverlayWindow({ modality: ov.modality, suvFactor: ov.suv.factor, meta, auto });
    }
    ov.state = "ready";
    ov.message = "";
    ov.lost = false; // a registration that is still lost is said again, at the next draw
    ov.notice = ov.downsampled ? t("Overlay downsampled to fit GPU memory") : "";
    console.log(`[fusion] overlay ${meta.width}x${meta.height}x${meta.depth} (${(fsnVolumeBytes([meta.width, meta.height, meta.depth]) / 1048576).toFixed(1)} MB) on the GPU`);
    this._sync();
    return meta;
  }

  _estimateDims(entry, seriesInfo) {
    const md = this._firstMetadata(entry, seriesInfo) || {};
    const count = DV.getSeriesImageInstances(seriesInfo).length;
    const frames = count === 1 ? Number(md.NumberOfFrames) || 1 : count;
    return [Number(md.Columns) || 0, Number(md.Rows) || 0, frames];
  }

  _estimateBytes(entry, seriesInfo) {
    return entry && seriesInfo ? fsnVolumeBytes(this._estimateDims(entry, seriesInfo)) : 0;
  }

  _firstMetadata(entry, seriesInfo) {
    const image = DV.getSeriesImageInstances(seriesInfo)[0];
    return image ? DV.findInstanceMetadataInStudy(entry.metadata, image.seriesInstanceUID, image.sopInstanceUID) : null;
  }

  // registration's fusionTransform for this pane and an overlay series (which need not be on screen): a stand-in
  // controller with just what plgPaneLinkDescriptor reads. Without registration (Link never loaded) only one frame.
  _transformFor(entry, seriesInfo) {
    const c = this.controller;
    const image = DV.getSeriesImageInstances(seriesInfo)[0];
    if (!image || !c.selectedSeries) return null;
    const stand = {
      selectedSeries: seriesInfo, studyEntry: entry,
      getSelectedImageInstance: () => image,
      findInstanceMetadataBySop: (s, p) => DV.findInstanceMetadataInStudy(entry.metadata, s, p),
    };
    const registration = c.paneLink && c.paneLink.registration;
    if (registration && typeof registration.fusionTransform === "function") return registration.fusionTransform(c, stand);
    const relation = DV.plgPanesComparable(DV.plgPaneLinkDescriptor(stand), DV.plgPaneLinkDescriptor(c), null);
    return relation.mode === "position" && relation.matrix ? { matrix: relation.matrix, inverse: DV.frInvert(relation.matrix), reason: relation.reason, sources: [], provisional: false, unconfirmed: false, unconfirmedKind: null } : null;
  }

  // The same, with `objects`: for each step on the way the DICOM REG in the study that it is from, or null ([]: one frame).
  transformOf(entry, seriesInfo) {
    const transform = this._transformFor(entry, seriesInfo);
    return transform && { objects: [], ...transform };
  }

  // The window that the base is drawn with: {center, width, isExact: not by the linear formula (gpuWindowWidth)}, or null.
  baseWindow() {
    const c = this.controller;
    const mpr = c.mprController;
    const inPlane = mpr && mpr.active && mpr.windowCenter != null && mpr.windowWidth != null;
    const center = inPlane ? mpr.windowCenter : c.currentWindowCenter;
    const width = inPlane ? mpr.windowWidth : c.currentWindowWidth;
    if (center == null || !(width > 0)) return null;
    const meta = mpr && mpr.gpuRenderer && mpr.gpuRenderer.volumeMeta;
    return { center, width, isExact: width < 1 && !!(meta && meta.defaultWindowFromRange) };
  }

  // The registration can change under an overlay (the reader aligns an unconfirmed pair, accepts a rigid preview,
  // a stored record or DICOM REG arrives): draw again, once a frame, so the overlay appears / follows without re-fusing.
  _watchRegistry() {
    this._unwatchRegistry();
    const registry = this.controller.paneLink && this.controller.paneLink.registry;
    if (!registry || typeof registry.onChange !== "function") return;
    this._registryOff = registry.onChange(() => {
      if (this._redrawPending || !this.overlay) return;
      this._redrawPending = true;
      const run = () => { this._redrawPending = false; if (this.overlay) this.redraw(); };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
      else Promise.resolve().then(run);
    });
  }

  _unwatchRegistry() {
    if (this._registryOff) this._registryOff();
    this._registryOff = null;
  }

  _studyDateLabel(entry) {
    const md = entry.metadata || {};
    const d = String(md.StudyDate || "");
    return /^\d{8}$/.test(d) ? DVDateFormat.format(d) : t("other study");
  }

  _refuse(message) {
    this.controller.setStatusText(message);
    this._toast(message);
    return false;
  }

  // ---- probe ----

  // The overlay's value under the cursor (" · PT SUVbw 3.21"), or "".
  probeSuffix(clientX, clientY) {
    const ov = this.overlay;
    if (!ov || ov.hidden || ov.state !== "ready" || !ov.renderer || !ov.renderer.volumeMeta || !ov.transform || ov.transform.unconfirmed || this.waitsFor() || !this.isOfShown()) return "";
    const point = DV.plgScreenPointToPatient(this.controller, clientX, clientY);
    if (!point) return "";
    const meta = ov.renderer.volumeMeta;
    const voxel = DV.pxpVoxelAt(meta, DV.frApplyPoint(ov.transform.inverse, point));
    const raw = voxel && ov.renderer.readVolumeValue(voxel.x, voxel.y, voxel.z);
    if (raw == null) return "";
    const text = fsnFormatValue(raw * meta.rescaleSlope + meta.effectiveIntercept, DV.pixelUnit(this._firstMetadata(ov.studyEntry, ov.seriesInfo), ov.modality));
    return text ? ` · ${ov.modality} ${text}` : "";
  }

  // ---- menu (ViewportContextMenu) ----

  static menuState(grid, controller) {
    const why = PaneFusion.unavailableReason(controller);
    if (why) return { items: [{ id: "unavailable", label: why, disabled: true }] };
    const fusion = PaneFusion.for(controller);
    const items = [];
    const overlayWhy = PaneFusion.unavailableReason(controller, { overlay: true });
    if (overlayWhy) items.push({ id: "unavailable", label: overlayWhy, disabled: true });
    else {
      const candidates = PaneFusion.candidates(grid, controller);
      fusion._menuCandidates = candidates;
      candidates.forEach((cand, i) => {
        const current = fusion.overlay && fusion.overlay.seriesInfo === cand.seriesInfo;
        const note = cand.refusal || fsnCandidateNote(cand.transform);
        items.push({ id: `fuse:${i}`, label: note ? t("Fuse {series} ({note})", { series: cand.label, note }) : t("Fuse {series}", { series: cand.label }), checkable: true, checked: !!current, disabled: !!cand.refusal });
      });
      if (!candidates.length) items.push({ id: "none", label: t("No other volume on screen to fuse"), disabled: true });
    }
    items.push({ separator: true });
    items.push({ id: "colour", label: fusion.baseColormap ? t("Colour this series: on") : t("Colour this series"), checkable: true, checked: !!fusion.baseColormap });
    if (fusion.overlay) items.push({ id: "remove", label: t("Remove fusion") });
    return { items: [...items, ...fsnSaveItems(controller)] };
  }

  // The fusion line's (and colour bar's) own menu (ViewportContextMenu only: "fusion"): the layer's controls the
  // old floating panel had. -> { items } in menuState's shape, `items` on an entry = a submenu; null without layers.
  static layerMenuState(controller) {
    const fusion = controller && controller._fusion;
    if (!fusion || !fusion.active) return null;
    const ov = fusion.overlay;
    const current = ov ? ov.colormap : fusion.baseColormap;
    const maps = DV.CM_COLORMAPS.map((map) => ({ id: `cmap:${map.id}`, label: map.label, checkable: true, checked: map.id === current }));
    const mapLabel = (DV.cmFindColormap(current) || {}).label || current;
    if (!ov) {
      return { items: [
        { id: "colourmap", label: t("Colour map: {colormap}", { colormap: mapLabel }), items: maps },
        { separator: true },
        { id: "colour", label: t("Remove colour") },
        ...fsnSaveItems(controller),
      ] };
    }
    const pct = Math.round(ov.opacity * 100);
    const opacities = FSN_OPACITY_PRESETS.map((v) => ({ id: `opacity:${Math.round(v * 100)}`, label: `${Math.round(v * 100)}%`, checkable: true, checked: Math.abs(v - ov.opacity) < 0.001 }));
    const ready = ov.state === "ready";
    const baseModality = fsnModality(controller.selectedSeries && controller.selectedSeries.modality) || t("Base");
    return { items: [
      { id: "about", label: `${ov.modality} · ${ov.label}: ${fsnTransformLabel(ov.transform)}`, disabled: true },
      { separator: true },
      { id: "colourmap", label: t("Colour map: {colormap}", { colormap: mapLabel }), items: maps },
      { id: "opacity", label: t("Opacity: {percent}%", { percent: pct }), items: [
        ...opacities,
        { separator: true },
        { id: "opacity+", label: t("More opaque (+10%)"), key: "]", disabled: pct >= 100 },
        { id: "opacity-", label: t("Less opaque (-10%)"), key: "[", disabled: pct <= 0 },
      ] },
      { separator: true },
      { id: "adjust:base", label: t("W/L drag adjusts {layer}", { layer: baseModality }), checkable: true, checked: fusion.adjust !== "overlay" },
      { id: "adjust:overlay", label: t("W/L drag adjusts {layer}", { layer: ov.modality }), checkable: true, checked: fusion.adjust === "overlay" },
      { id: "reset-window", label: t("Reset {modality} window", { modality: ov.modality }), disabled: !ready },
      { separator: true },
      { id: "toggle-hidden", label: ov.hidden ? t("Show overlay") : t("Hide overlay"), key: "H" },
      { id: "remove", label: t("Remove fusion") },
      ...fsnSaveItems(controller),
    ] };
  }

  // H and [ ] on the active pane (ViewportGrid's shortcuts): -> true when handled (the pane has an overlay).
  static handleKey(controller, event) {
    const fusion = controller && controller._fusion;
    if (!fusion || !fusion.overlay || !event || event.ctrlKey || event.metaKey || event.altKey) return false;
    const key = event.key;
    if ((key === "h" || key === "H") && !event.shiftKey) { fusion.toggleHidden(); return true; }
    if (key === "]") { fusion.stepOpacity(0.1); return true; }
    if (key === "[") { fusion.stepOpacity(-0.1); return true; }
    return false;
  }

  static perform(id, grid, controller) {
    const fusion = PaneFusion.for(controller);
    if (id.startsWith("cmap:")) {
      const map = id.slice(5);
      return fusion.overlay ? fusion.setOverlayColormap(map) : fusion.setBaseColormap(map);
    }
    if (id.startsWith("opacity:")) {
      if (fusion.overlay) fusion.overlay.hidden = false;
      return fusion.setOpacity(Number(id.slice(8)) / 100);
    }
    if (id === "opacity+") return fusion.stepOpacity(0.1);
    if (id === "opacity-") return fusion.stepOpacity(-0.1);
    if (id.startsWith("adjust:")) return fusion.setAdjustLayer(id.slice(7));
    if (id === "reset-window") return fusion.resetOverlayWindow();
    if (id === "toggle-hidden") return fusion.toggleHidden();
    if (id === "remove") return fusion.removeForReader();
    if (id === "save-colours") return DV.colourStates.save(controller);
    if (id === "colour") {
      if (fusion.baseColormap) return fusion.setBaseColormap(null);
      return fusion.setBaseColormap(fsnModality(controller.selectedSeries && controller.selectedSeries.modality) === "PT" ? "hot-iron" : "jet");
    }
    if (id.startsWith("fuse:")) {
      const cand = (fusion._menuCandidates || [])[Number(id.slice(5))];
      if (!cand) return null;
      if (fusion.overlay && fusion.overlay.seriesInfo === cand.seriesInfo) return fusion.removeForReader();
      return fusion.fuseForReader(cand.studyEntry, cand.seriesInfo);
    }
    return null;
  }

  // ---- drop zone: a thumbnail dropped on the lower part of a pane fuses instead of replacing ----
  // While the drag is on, the zone already says whether the dragged series can fuse here (series-panel.js's
  // currentThumbnailDrag, as dragenter cannot read the drag's data): refused, it reads "Can't fuse: <why>", takes no
  // drop (no preventDefault: the browser shows no-drop) and a drop on it anyway does nothing (not the grid's replace).

  static attachDropZone(grid, controller) {
    const area = controller.$root.find(".viewport-area")[0];
    if (!area) return;
    const doc = area.ownerDocument;
    const zone = doc.createElement("div");
    zone.className = "fusion-drop-zone";
    zone.textContent = t("Drop here to fuse over this series");
    zone.setAttribute("aria-hidden", "true");
    area.appendChild(zone);
    let depth = 0;
    let refused = null;
    const hide = () => { depth = 0; refused = null; zone.classList.remove("visible", "over", "refused"); };
    const show = () => {
      const drag = typeof DV.currentThumbnailDrag === "function" ? DV.currentThumbnailDrag() : null;
      refused = PaneFusion.dropRefusal(grid, controller, drag);
      zone.classList.toggle("refused", !!refused);
      zone.textContent = refused ? t("Can't fuse: {reason}", { reason: refused }) : t("Drop here to fuse over this series");
      zone.classList.add("visible");
    };
    area.addEventListener("dragenter", (event) => {
      const types = event.dataTransfer && Array.from(event.dataTransfer.types || []);
      if (!types || !types.includes("application/json")) return;
      // The pane itself can't fuse (server tier, 3D, no volume): no zone, the whole pane replaces as before.
      if (!depth && !fsnToolOff() && !PaneFusion.unavailableReason(controller, { overlay: true, geometry: false })) show();
      depth++;
    });
    area.addEventListener("dragleave", () => { depth = Math.max(0, depth - 1); if (!depth) hide(); });
    area.addEventListener("drop", hide);
    zone.addEventListener("dragover", (event) => {
      if (refused) {
        // No preventDefault, and not the grid's dragover either (it would allow the drop): the no-drop cursor.
        event.stopPropagation();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
        return;
      }
      event.preventDefault();
      zone.classList.add("over");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("over"));
    zone.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation(); // not the grid's drop: that replaces the pane's series
      const wasRefused = refused;
      hide();
      if (wasRefused) return;
      let payload = null;
      try { payload = JSON.parse(event.dataTransfer.getData("application/json")); } catch (_) { return; }
      if (!payload || !payload.studyUid || !Number.isInteger(payload.seriesIndex)) return;
      const index = grid.controllers.indexOf(controller);
      if (index >= 0) grid.setActiveIndex(index);
      Promise.resolve(grid.studyStore.getOrLoadStudy(payload.studyUid)).then((entry) => {
        const seriesInfo = entry && entry.seriesList && entry.seriesList[payload.seriesIndex];
        if (seriesInfo && !controller.destroyed) return PaneFusion.for(controller).fuseForReader(entry, seriesInfo);
        return null;
      }).catch((error) => {
        console.error(error);
        controller.setStatusText(error.message || t("Failed to fuse"));
      });
    });
  }

  // ---- HUD line + colour bar (in the pane, its own document) ----

  _scheduleHud() {
    if (this._hudPending) return;
    this._hudPending = true;
    Promise.resolve().then(() => { this._hudPending = false; this._sync(); });
  }

  _area() {
    return this.controller.$root && this.controller.$root.find(".viewport-area")[0];
  }

  _el(tag, className, text) {
    const node = this._area().ownerDocument.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  _toast(message) {
    const area = this._area();
    if (!area) return;
    let toast = area.querySelector(".fusion-toast");
    if (!toast) {
      toast = this._el("div", "fusion-toast");
      toast.setAttribute("role", "alert");
      area.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => toast.classList.remove("visible"), 7000);
  }

  // The wheel over the fusion line or the colour bar steps the overlay's opacity (5% a notch) instead of scrolling the
  // pane: both are small targets at the pane's edge, so a scroll meant for the image rarely starts there.
  _wireWheel(node) {
    if (!node || node._fsnWheel) return;
    node._fsnWheel = true;
    node.addEventListener("wheel", (event) => {
      if (!this.overlay || fsnToolOff()) return; // a colour-only pane: the wheel scrolls as anywhere else
      event.preventDefault();
      event.stopPropagation();
      if (event.deltaY) this.stepOpacity(event.deltaY < 0 ? 0.05 : -0.05);
    }, { passive: false });
  }

  // The pane's fusion line (`.hud-fusion`, in the top-left HUD under the registration line; the template has it).
  _hudButton() {
    const root = this.controller.$root && this.controller.$root[0];
    const node = root && root.querySelector(".hud-fusion");
    this._wireWheel(node);
    return node;
  }

  _windowText(low, high, scale) {
    return fsnWindowText(low, high, scale);
  }

  // The base layer's window as the colour bar shows it: { low, high, scale, reason } or null.
  _baseScale() {
    const c = this.controller;
    const window = this.baseWindow();
    if (!window) return null;
    const { center, width } = window;
    const md = c.getSelectedInstanceMetadata ? c.getSelectedInstanceMetadata() : null;
    const modality = c.selectedSeries && c.selectedSeries.modality;
    const suv = fsnModality(modality) === "PT" ? DV.suvBodyWeightFactor(md) : { factor: null };
    return {
      low: center - width / 2, high: center + width / 2,
      scale: fsnDisplayScale(DV.pixelUnit(md, modality)),
      reason: fsnModality(modality) === "PT" && !(suv.factor > 0) ? t("No SUV: {reason}", { reason: suv.reason }) : "",
    };
  }

  _overlayScale() {
    const ov = this.overlay;
    if (!ov || !ov.window) return null;
    const md = this._firstMetadata(ov.studyEntry, ov.seriesInfo);
    const suv = ov.modality === "PT" ? DV.suvBodyWeightFactor(md) : { factor: null };
    return {
      low: ov.window.low, high: ov.window.low + ov.window.width,
      scale: fsnDisplayScale(DV.pixelUnit(md, ov.modality)),
      reason: ov.modality === "PT" && !(suv.factor > 0) ? t("No SUV: {reason}", { reason: suv.reason }) : "",
    };
  }

  // The line's model (fsnHudLine) for this pane now.
  hudState() {
    if (!this.active) return null;
    const c = this.controller;
    const ov = this.overlay;
    const threeD = !!(c.mprController && c.mprController.isVolumeRendering && c.mprController.isVolumeRendering());
    if (ov) {
      const s = this._overlayScale();
      return fsnHudLine({
        threeD, planesOnly: fsnNeedsPlane(c), waits: this.waitsFor(),
        plain: fsnToolOff(),
        overlay: {
          modality: ov.modality, label: ov.label, colormapLabel: (DV.cmFindColormap(ov.colormap) || {}).label || ov.colormap,
          opacity: ov.opacity, hidden: ov.hidden, state: ov.state, transform: ov.transform,
          windowText: s ? this._windowText(s.low, s.high, s.scale) : "", adjustOverlay: this.adjust === "overlay",
          baseModality: fsnModality(c.selectedSeries && c.selectedSeries.modality),
          message: [ov.message, s && s.reason].filter(Boolean).join(" · "), notice: ov.notice || "",
        },
      });
    }
    const s = this._baseScale();
    return fsnHudLine({ threeD, planesOnly: fsnNeedsPlane(c), plain: fsnToolOff(), base: { colormapLabel: (DV.cmFindColormap(this.baseColormap) || {}).label || this.baseColormap, windowText: s ? this._windowText(s.low, s.high, s.scale) : "" } });
  }

  // A message the old panel's status showed goes to the status bar once per change; a lost registration also toasts.
  _announce() {
    const ov = this.overlay;
    const text = ov ? [ov.message, ov.notice].filter(Boolean).join(" · ") : "";
    if (text === this._announced) return;
    this._announced = text;
    if (!text) return;
    this.controller.setStatusText(text);
    if (ov.lost) this._toast(text);
  }

  configChanged() {
    if (this.active) this._sync();
  }

  _sync() {
    if (this.controller.onOverlayChanged) this.controller.onOverlayChanged();
    const area = this._area();
    if (!area) return;
    const hud = this._hudButton();
    if (!this.active || !this.isOfShown()) {
      if (hud) {
        hud.classList.add("hidden");
        hud.removeAttribute("data-tone");
        hud.title = "";
      }
      if (this._bar) this._bar.remove();
      this._bar = null;
      this._lastBar = "";
      this._lastHud = "";
      this._announced = "";
      return;
    }
    const line = this.hudState();
    if (hud && line) {
      const key = [line.key, line.rest, line.title, line.tone].join("|");
      if (key !== this._lastHud) {
        this._lastHud = key;
        let k = hud.querySelector(".hud-fusion-key");
        let r = hud.querySelector(".hud-fusion-rest");
        if (!k) { k = this._el("span", "hud-fusion-key"); hud.appendChild(k); }
        if (!r) { r = this._el("span", "hud-fusion-rest"); hud.appendChild(r); }
        k.textContent = line.key;
        r.textContent = line.rest ? ` · ${line.rest}` : "";
        hud.title = line.title;
        const said = `${line.key}${line.rest ? ` · ${line.rest}` : ""}`;
        hud.setAttribute("aria-label", fsnToolOff() ? said : t("{line}. Fusion menu", { line: said }));
        hud.setAttribute("data-tone", line.tone || "");
      }
      hud.classList.remove("hidden");
    }
    this._announce();
    if (!this._bar) this._buildBar(area);
    this._renderBar();
  }

  // The colour bar: slim, at the right edge, a button that opens the same menu as the line (the grid's HUD menus).
  _buildBar(area) {
    const bar = this._el("button", "fusion-colorbar");
    bar.type = "button";
    bar.setAttribute("data-hud-menu", "fusion");
    bar.append(this._el("span", "fusion-colorbar-high"), this._el("span", "fusion-colorbar-ramp"), this._el("span", "fusion-colorbar-low"), this._el("span", "fusion-colorbar-unit"));
    this._wireWheel(bar);
    area.appendChild(bar);
    this._bar = bar;
  }

  // The colour bar: the overlay's scale (its window, in SUVbw / Bq/ml / HU), else the base's colour over its window.
  _renderBar() {
    const bar = this._bar;
    if (!bar || !this.active) return;
    const ov = this.overlay;
    const s = ov ? this._overlayScale() : this._baseScale();
    if (!s || this.waitsFor()) { bar.hidden = true; return; }
    const colormap = ov ? ov.colormap : this.baseColormap;
    const dim = !!(ov && (ov.hidden || ov.state !== "ready" || !ov.transform || ov.transform.unconfirmed));
    const plain = fsnToolOff();
    const key = [colormap, s.low, s.high, s.scale.unit, s.reason, dim, plain].join("|");
    bar.hidden = false;
    if (key === this._lastBar) return;
    this._lastBar = key;
    bar.classList.toggle("dim", dim);
    bar.querySelector(".fusion-colorbar-ramp").style.background = DV.cmCssGradient(colormap);
    bar.querySelector(".fusion-colorbar-high").textContent = fsnScaleLabel(s.high, s.scale);
    bar.querySelector(".fusion-colorbar-low").textContent = fsnScaleLabel(s.low, s.scale);
    bar.querySelector(".fusion-colorbar-unit").textContent = s.scale.unit;
    const range = t("{low} to {high}", { low: fsnScaleLabel(s.low, s.scale), high: fsnScaleLabel(s.high, s.scale) });
    const scale = s.reason || (s.scale.unit ? `${s.scale.unit} ${range}` : range);
    if (DV.viewerConfig) DV.viewerConfig.paintLine(bar, plain);
    bar.title = plain ? scale : `${scale}\n${t("Click: colour map, opacity, window, hide, remove")}`;
    bar.setAttribute("aria-label", plain ? t("Colour scale {scale}", { scale }) : t("Colour scale {scale}. Fusion menu", { scale }));
  }
}

if (DV.studyViews) {
  const each = (grid, fn) => DV.eachPane(grid.controllers, "fusion after a change of a study", (c) => c._fusion && fn(c._fusion, c));
  DV.studyViews.register({
    name: "fusion",
    shows: [".hud-fusion", ".fusion-colorbar"],
    replaced: ({ grid, studyUid }) => each(grid, (fusion) => {
      fusion.onContentChanged(studyUid);
      fusion._sync();
    }),
    reread: ({ grid, studyUid }) => each(grid, (fusion, c) => {
      fusion.onContentChanged(studyUid); // an image joined it
      if (c.studyEntry && c.studyEntry.studyInstanceUID === studyUid) fusion.onBaseArrived();
      else fusion._sync();
    }),
  });
}

// viewport-context-menu.js (a UMD module) looks it up on the window: a class declaration is not a window property.
if (typeof window !== "undefined") DV.PaneFusion = PaneFusion;

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    FSN_MIN_OVERLAY_DIM, FSN_OPACITY_PRESETS, fsnVolumeBytes, fsnOverlayTargetMaxDim, fsnDefaultOverlayWindow, fsnDragWindow, fsnFormatValue,
    fsnDisplayScale, fsnScaleLabel, fsnWindowText, fsnHudLine, fsnStepOpacity, fsnTransformLabel, fsnUnconfirmedMessage, fsnCandidateNote,
    fsnOverlayRefusal, fsnSeriesGeometry, fsnCachedGeometry, fsnPlaneRefusal, fsnSpacingRefusal, PaneFusion,
  };
}

// What other files use.
Object.assign(DV, { PaneFusion, fsnDragWindow });
})((globalThis.DV = globalThis.DV || {}));
