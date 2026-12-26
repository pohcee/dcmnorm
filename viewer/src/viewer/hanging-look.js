/**
 * How a pane shows its series, as a protocol keeps it, and back again: only what means the same in another patient. A window
 * in HU or SUV, a colour map, a slab, an inverted picture; and which panes it is linked with. Panes are ViewportControllers.
 *
 *   lookOf(pane)   -> { look, leftOut }: look { window?: { center, width, unit }, colormap?, slab?: { mm, projection },
 *                     invert? } or null; leftOut: codes of what isn't kept (hanging-save.js says them in words)
 *   fuseOf(pane)   -> { studyUid, series, look: { window?, colormap, opacity } } or null, of what is fused over it
 *   linkedOf(paneLink, pane) -> { group, window?: false, zoomPan?: false }: a group of null isn't linked
 *   applyLook(pane, look), overlayLook(fusion, entry, series, look) (what startOverlay takes), applyLinked(paneLink, pane, linked)
 */
(function (DV) {
const UNITS = new Set(["HU", "SUVbw"]);
const round = (value) => Math.round(value * 1000) / 1000;
const isAlike = (a, b) => !!a && !!b && Math.abs(a.center - b.center) < 0.5 && Math.abs(a.width - b.width) < 0.5;

// A window of the pixels' values in their unit, or null where the unit says nothing about another patient's.
function inUnit(window, { factor, unit }) {
  return UNITS.has(unit) ? { center: round(window.center * factor), width: round(window.width * factor), unit } : null;
}

// ... and in the values of another series, or null when its unit is another.
function ofUnit(window, { factor, unit }) {
  return window && window.unit === unit && factor > 0 && window.width > 0 ? { center: window.center / factor, width: window.width / factor } : null;
}

const headerOf = (pane) => {
  const shown = pane.getSelectedImageInstance();
  return shown ? pane.findInstanceMetadataBySop(shown.seriesInstanceUID, shown.sopInstanceUID) : null;
};

function fileWindow(header) {
  const first = (value) => Number(DV.splitDicomMultiValue(value)[0]);
  const [center, width] = header ? [first(header.WindowCenter), first(header.WindowWidth)] : [NaN, NaN];
  return Number.isFinite(center) && width > 0 ? { center, width } : null;
}

// The window that the reader sees and the picture's own header doesn't give, or null.
function changedWindow(pane, header) {
  const mpr = pane.mprController && pane.mprController.active ? pane.mprController : null;
  if (pane.autoWindowLevelActive) return null;
  if (pane.currentWindowCenter == null || !(pane.currentWindowWidth > 0)) return null;
  const shown = { center: Number(pane.currentWindowCenter), width: Number(pane.currentWindowWidth) };
  if (mpr && mpr.isVolumeRendering()) {
    const preset = DV.vrPresetWindow(mpr.vrPreset, pane.selectedSeries.modality);
    return !preset || isAlike(preset, shown) ? null : shown;
  }
  if (mpr ? !mpr.windowGiven : !pane.shownWindowIsGiven()) return null;
  return isAlike(fileWindow(header), shown) ? null : shown;
}

const modalityOf = (series) => String((series && series.modality) || "").toUpperCase();
const leftOutCode = (modality) => (modality === "MR" ? "mr-window" : modality === "PT" ? "pet-window" : "other-window");

function lookOf(pane) {
  const series = pane.selectedSeries;
  if (!series || series.slide || !pane.isImageSelectionActive()) return { look: null, leftOut: [] };
  const look = {};
  const leftOut = [];
  const header = headerOf(pane);
  const window = changedWindow(pane, header);
  if (window) {
    const kept = inUnit(window, DV.pixelUnit(header, series.modality));
    if (kept) look.window = kept;
    else leftOut.push(leftOutCode(modalityOf(series)));
  }
  const mpr = pane.mprController;
  const isVolume = mpr && mpr.active && mpr.isVolumeRendering();
  if (mpr && mpr.active && !isVolume && mpr.slabThicknessMm > 0) look.slab = { mm: round(mpr.slabThicknessMm), projection: mpr.slabProjection };
  if (!isVolume && pane._fusion && pane._fusion.baseColormap) look.colormap = pane._fusion.baseColormap;
  if (pane.isViewInverted()) look.invert = true;
  return { look: Object.keys(look).length ? look : null, leftOut };
}

function fuseOf(pane) {
  const fusion = pane._fusion;
  const kept = fusion && fusion.kept();
  if (!kept || !kept.overlay || kept.overlay.hidden) return null;
  const { studyEntry, seriesInfo } = fusion.overlay;
  const look = { colormap: kept.overlay.colormap, opacity: round(kept.overlay.opacity) };
  const leftOut = [];
  const { window } = kept.overlay;
  if (window) {
    const own = inUnit({ center: window.low + window.width / 2, width: window.width }, DV.pixelUnit(fusion._firstMetadata(studyEntry, seriesInfo), seriesInfo.modality));
    if (own) look.window = own;
    else leftOut.push(leftOutCode(modalityOf(seriesInfo)));
  }
  return { studyUid: studyEntry.studyInstanceUID, entry: studyEntry, series: seriesInfo, look, leftOut };
}

function linkedOf(paneLink, pane) {
  const out = { group: paneLink.groupOf(pane) };
  if (!paneLink.paneAspect(pane, "linkWindowLevel")) out.window = false;
  if (!paneLink.paneAspect(pane, "linkZoomPan")) out.zoomPan = false;
  return out;
}

function applyLinked(paneLink, pane, linked) {
  paneLink.setPaneGroup(pane, linked.group ?? null);
  paneLink.setPaneAspect(pane, "linkWindowLevel", linked.window !== false);
  paneLink.setPaneAspect(pane, "linkZoomPan", linked.zoomPan !== false);
}

// The pane alone: what it takes on isn't passed to the panes it is linked with, which have a look of their own.
function applyLook(pane, look) {
  const series = pane.selectedSeries;
  if (!look || !series || series.slide || !pane.isImageSelectionActive()) return;
  const mpr = pane.mprController && pane.mprController.active ? pane.mprController : null;
  const isVolume = !!mpr && mpr.isVolumeRendering();
  const wasApplying = pane._applyingLinkedUpdate;
  pane._applyingLinkedUpdate = true;
  try {
    const window = ofUnit(look.window, DV.pixelUnit(headerOf(pane), series.modality));
    if (window) pane.updateWindowLevel(window.center, window.width);
    if (look.slab && mpr && !isVolume) {
      mpr.setSlabProjection(look.slab.projection);
      mpr.setSlabThickness(look.slab.mm);
    }
    if (typeof look.colormap === "string" && !isVolume && DV.PaneFusion && !DV.PaneFusion.unavailableReason(pane)) DV.PaneFusion.for(pane).setBaseColormap(look.colormap);
    if (look.invert && !pane.isViewInverted()) pane.toggleViewerImageInvert();
  } finally {
    pane._applyingLinkedUpdate = wasApplying;
  }
}

function overlayLook(fusion, entry, series, look) {
  if (!look) return {};
  const window = ofUnit(look.window, DV.pixelUnit(fusion._firstMetadata(entry, series), series.modality));
  return {
    colormap: look.colormap, opacity: look.opacity,
    ...(window ? { window: { low: window.center - window.width / 2, width: window.width } } : {}),
  };
}

// The same for an overlay that is there already. look: overlayLook()'s.
function relookOverlay(fusion, look) {
  if (look.colormap) fusion.setOverlayColormap(look.colormap);
  if (Number.isFinite(look.opacity)) fusion.setOpacity(look.opacity);
  if (look.window) fusion.setOverlayWindow(look.window);
}

const api = { lookOf, fuseOf, linkedOf, applyLook, applyLinked, overlayLook, relookOverlay, inUnit, ofUnit };
if (typeof module !== "undefined" && module.exports) module.exports = api;
DV.hangingLook = api;
})((globalThis.DV = globalThis.DV || {}));
