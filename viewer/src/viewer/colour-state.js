/**
 * Colour presentation states in a pane: a Pseudo-Color Softcopy Presentation State (a series through a colour map, PS3.3 A.33.3) and
 * a Blending one (a series in colour over another one in gray, A.33.4), shown with fusion.js, and the pane's own colours saved as one
 * (src/core/objects/colour-state.js writes them).
 *
 * Reading: DV.colourStates
 *   isOne(pr)          whether it is one of the two
 *   underneath(pr)     the header with what it says of the images that it is shown on in the places where the other presentation
 *                      states have it: a Blending one has that in an item of its Blending Sequence. Any other header as it is.
 *   addTo(plan, pr, find)   what buildPresentationStatePlan doesn't read. A presentation state is a whole pipeline: one that has no
 *                      Modality LUT for images that do has its windows in stored values. They are put into the images' own values,
 *                      which the viewer's windows are in, and the colours are kept as plan.colours.
 *   show(controller, colours, isStill)   -> what keeps them from being shown, "" when nothing does
 * The state's colour map is one of the viewer's own where it says so or where its table is that; any other is read from the object
 * (studies.palette) and kept as the colour map "ps:<sop>".
 *
 * Saving:
 *   refusal(controller)   why the pane's colours can't be saved, or null
 *   save(controller)      -> Promise<boolean>
 * Of a series whose images aren't drawn from its volume (several at one position, uneven slices, a tilt) the colours show on MPR planes
 * only: the pane's line says so, and they are there when the reader chooses MPR. A pane without a volume (no WebGL2, too few slices) can't draw either: the images are shown with the state's window
 * and the caption says what is missing.
 */
(function (DV) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
const PrivateTags = typeof DVPrivateTags !== "undefined" ? DVPrivateTags : require("./private-tags.js");

const PSEUDO_COLOR = "1.2.840.10008.5.1.4.1.1.11.3";
const BLENDING = "1.2.840.10008.5.1.4.1.1.11.4";

const listOf = (v) => (Array.isArray(v) ? v : []);
const textOf = (v) => String(Array.isArray(v) ? v[0] ?? "" : v ?? "").trim();
const numberOf = (v) => {
  const text = textOf(v).split("\\")[0].trim();
  return text !== "" && Number.isFinite(Number(text)) ? Number(text) : null;
};
const classOf = (pr) => textOf(pr && pr.SOPClassUID);
const isOne = (pr) => classOf(pr) === PSEUDO_COLOR || classOf(pr) === BLENDING;
const sideOf = (pr, position) => listOf(pr.BlendingSequence).find((item) => textOf(item.BlendingPosition).toUpperCase() === position);

function underneath(pr) {
  if (classOf(pr) !== BLENDING) return pr;
  const { ReferencedSeriesSequence, SoftcopyVOILUTSequence, RescaleSlope, RescaleIntercept } = sideOf(pr, "UNDERLYING") || {};
  return { ...pr, ReferencedSeriesSequence, SoftcopyVOILUTSequence, RescaleSlope, RescaleIntercept };
}

// ---- windows ----

// A window as {low, width}, from its lower edge to its upper one (LINEAR_EXACT), and as the center and width that the viewer's
// linear formula (C.11.2.1.2) draws the same with. That one has none narrower than 1.
const exactOf = (center, width, isExact = false) => (isExact ? { low: center - width / 2, width } : width >= 2 ? { low: center - width / 2, width: width - 1 } : { low: center - 1, width: 1 });
const linearOf = ({ low, width }) => (width >= 1 ? { center: low + (width + 1) / 2, width: width + 1 } : { center: low + width / 2, width });

// Rounded to what a window's decimal string has kept of it.
const short = (v) => Number(v.toPrecision(9));

const refsOf = (item) => listOf(item.ReferencedImageSequence).map((ref) => ({ sop: textOf(ref.ReferencedSOPInstanceUID), frame: numberOf(ref.ReferencedFrameNumber) || 1 }));
const imagesOf = (side) => listOf(side && side.ReferencedSeriesSequence).flatMap((series) => refsOf(series).map(({ sop }) => ({ series: textOf(series.SeriesInstanceUID), sop })));

// The rescale of one frame of an image, {slope, intercept}, or null.
function rescaleOf(header, frame) {
  const read = (from) => {
    const [slope, intercept] = [numberOf(from && from.RescaleSlope), numberOf(from && from.RescaleIntercept)];
    return slope && intercept !== null ? { slope, intercept } : null;
  };
  const group = (from) => read(listOf((from || {}).PixelValueTransformationSequence)[0]);
  return read(header) || group(listOf(header && header.PerFrameFunctionalGroupsSequence)[frame - 1]) || group(listOf(header && header.SharedFunctionalGroupsSequence)[0]);
}

/** The window of each image of `side`: Map sop -> {low, width} in the image's own values. find(series, sop) -> its header, or null. */
function windowsOf(side, find) {
  const out = new Map();
  const images = imagesOf(side);
  const hasRescale = numberOf(side.RescaleSlope) !== null;
  for (const item of listOf(side.SoftcopyVOILUTSequence)) {
    const [center, width] = [numberOf(item.WindowCenter), numberOf(item.WindowWidth)];
    if (center === null || !(width > 0)) continue;
    const exact = textOf(item.VOILUTFunction).toUpperCase() === "LINEAR_EXACT" ? { low: center - width / 2, width } : exactOf(center, width);
    const only = new Map(refsOf(item).map((ref) => [ref.sop, ref.frame]).reverse());
    for (const { series, sop } of images) {
      if (out.has(sop) || (only.size && !only.has(sop))) continue;
      const rescale = hasRescale ? null : rescaleOf(find(series, sop), only.get(sop) || 1);
      if (!rescale) {
        out.set(sop, exact);
        continue;
      }
      const ends = [exact.low, exact.low + exact.width].map((v) => v * rescale.slope + rescale.intercept);
      out.set(sop, { low: short(Math.min(...ends)), width: short(Math.abs(ends[1] - ends[0])) });
    }
  }
  // Images of one window that each had it in stored values differ in the last digits only: one window, not a flicker.
  const [one] = out.values();
  const isSame = (w) => Math.abs(w.low - one.low) <= one.width * 1e-4 && Math.abs(w.width - one.width) <= one.width * 1e-4;
  if (one && [...out.values()].every(isSame)) for (const sop of out.keys()) out.set(sop, one);
  return out;
}

function addTo(plan, pr, find) {
  if (!isOne(pr)) return plan;
  const base = underneath(pr);
  const windows = windowsOf(base, find);
  for (const [sop, window] of windows) {
    const { center, width } = linearOf(window);
    const image = plan.perImage.get(sop);
    if (image) Object.assign(image, { windowCenter: center, windowWidth: width });
  }
  const [first] = windows.values();
  if (first) [plan.seriesWindowCenter, plan.seriesWindowWidth] = [linearOf(first).center, linearOf(first).width];
  let ours = null;
  try {
    ours = JSON.parse(PrivateTags.privateText(pr, PrivateTags.ELEMENT_RECORDS));
  } catch {
    // another program's
  }
  plan.colours = { sop: textOf(pr.SOPInstanceUID), pr, colormap: textOf(ours && ours.colormap), transparentBelow: !!(ours && ours.transparentBelow), over: null };
  if (classOf(pr) === BLENDING) {
    const over = sideOf(pr, "SUPERIMPOSED") || {};
    const images = imagesOf(over);
    const opacity = numberOf(pr.RelativeOpacity) ?? numberOf(over.RelativeOpacity);
    plan.colours.over = { side: over, study: textOf(over.StudyInstanceUID), images, opacity: opacity === null ? 1 : Math.max(0, Math.min(1, opacity)) };
  }
  return plan;
}

// ---- colour maps ----

// The viewer's own colour map with this table, or null.
function ownColormap(rgba) {
  const isIt = ({ id }) => DV.cmBuildLookupTable(id).every((v, i) => Math.abs(v - rgba[i]) <= 1);
  const own = DV.CM_COLORMAPS.find(isIt);
  return own ? own.id : null;
}

async function colormapOf(controller, { sop, pr, colormap }) {
  if (DV.CM_COLORMAPS.some((c) => c.id === colormap)) return colormap;
  const id = `ps:${sop}`;
  if (DV.cmFindColormap(id)) return id;
  const { source } = controller;
  if (typeof source.can === "function" && !source.can("palettes")) return null;
  const { rgba } = await source.wsRequest("studies.palette", { studyInstanceUID: controller.studyEntry.studyInstanceUID, seriesInstanceUID: textOf(pr.SeriesInstanceUID), sopInstanceUID: sop });
  if (!rgba) return null;
  const own = ownColormap(rgba);
  if (own) return own;
  DV.cmAddColormap(id, rgba);
  return id;
}

// ---- showing ----

// The series of the overlay, in the pane's study or another one that the reader has here: {entry, series}, or null.
async function overlayOf(controller, { study, images }) {
  const grid = DV.viewportGrid;
  const isHere = !study || study === controller.studyEntry.studyInstanceUID || (grid && grid.seriesPanel && grid.seriesPanel.panels.has(study));
  if (!isHere || !images.length) return null;
  const entry = !study || study === controller.studyEntry.studyInstanceUID ? controller.studyEntry : await DV.studyStore.getOrLoadStudy(study);
  const series = ((entry && entry.seriesList) || []).find((s) => (s.instances || []).some((i) => i.sopInstanceUID === images[0].sop));
  return series ? { entry, series } : null;
}

// On `images` alone, a Set of SOP Instance UIDs: the others of the series stay plain.
async function show(controller, colours, isStill, images) {
  const { PaneFusion } = DV;
  const { over } = colours;
  const why = PaneFusion.unavailableReason(controller, { overlay: !!over, stack: true });
  if (why) return why;
  const colormap = await colormapOf(controller, colours);
  if (!isStill()) return "";
  if (!colormap) return t("its colours can't be read here");
  const layers = PaneFusion.for(controller);
  if (!over) {
    layers.setBaseColormap(colormap, { images });
    return "";
  }
  const found = await overlayOf(controller, over);
  if (!isStill()) return "";
  if (!found) return t("the series in colour isn't in the studies that are open");
  const { entry, series } = found;
  const refusal = PaneFusion.overlayRefusal(controller, entry, series);
  if (refusal) return refusal;
  // The state may name a registration: those of both studies are read, whether the panes are linked or not.
  const registration = controller.paneLink && controller.paneLink.registration;
  if (registration) registration.readStudies([controller.studyEntry.studyInstanceUID, entry.studyInstanceUID]);
  if (!layers.transformOf(entry, series)) return t("the two series aren't registered");
  const find = (of, sop) => DV.findInstanceMetadataInStudy(entry.metadata, of, sop);
  const [window] = windowsOf(over.side, find).values();
  await layers.startOverlay(entry, series, { colormap, opacity: over.opacity, window, transparentBelow: colours.transparentBelow, stack: true, images });
  return "";
}

// ---- saving ----

const saver = () => (typeof DVStudySave !== "undefined" && DVStudySave.isActive() && DVStudySave.can("gsps") ? DVStudySave : null); // eslint-disable-line no-undef

function refusal(controller) {
  const layers = controller && controller._fusion;
  if (!layers || !layers.active) return t("Nothing is in colour here");
  if (controller.studyEntry.studyInstanceUID !== DV.getStudyUid()) return t("Only the colours of the open study can be saved");
  const ov = layers.overlay;
  if (!ov) return null;
  if (ov.state !== "ready" || !ov.window || ov.hidden || layers.waitsFor()) return t("The overlay isn't shown");
  const transform = layers.transformOf(ov.studyEntry, ov.seriesInfo);
  if (!transform) return t("not registered");
  if (transform.unconfirmed || transform.provisional) return t("The registration isn't confirmed");
  if (transform.reason === "scanner") return t("Scanner coordinates aren't a registration that can be saved");
  if (transform.objects.some((o) => !o)) return t("Save the registration to the study first");
  return null;
}

const sideFor = (entry, seriesInfo, window) => ({
  study: entry.studyInstanceUID,
  series: seriesInfo.instances.find((i) => i.kind === "image").seriesInstanceUID,
  images: DV.getSeriesImageInstances(seriesInfo).map((image) => {
    const header = DV.findInstanceMetadataInStudy(entry.metadata, image.seriesInstanceUID, image.sopInstanceUID) || {};
    return { sop: image.sopInstanceUID, sopClass: textOf(header.SOPClassUID), header };
  }),
  window,
});

async function save(controller) {
  const why = refusal(controller);
  const to = saver();
  if (why || !to) {
    controller.setStatusText(t("Not saved: {why}", { why: why || t("nothing can be saved here") }));
    return false;
  }
  const layers = controller._fusion;
  const { center, width, isExact } = layers.baseWindow() || {};
  const base = sideFor(controller.studyEntry, controller.selectedSeries, width > 0 ? exactOf(Number(center), Number(width), isExact) : null);
  const ov = layers.overlay;
  const colormap = ov ? ov.colormap : layers.baseColormap;
  return to.storeColours({
    base, colormap, lut: DV.cmBuildLookupTable(colormap),
    label: (DV.cmFindColormap(colormap) || {}).label,
    overlay: ov && { ...sideFor(ov.studyEntry, ov.seriesInfo, { ...ov.window }), opacity: ov.opacity, transparentBelow: ov.transparentBelow },
    registrations: ov ? layers.transformOf(ov.studyEntry, ov.seriesInfo).objects : [],
  });
}

/** The menu's entry for the pane, or null where nothing can be saved: {id, label, disabled}. */
function menuItem(controller) {
  const layers = controller && controller._fusion;
  if (!layers || !layers.active || !saver()) return null;
  const label = layers.overlay ? t("Save fusion to study") : t("Save colours to study");
  const why = refusal(controller);
  return { id: "save-colours", label: why ? `${label} (${why})` : label, disabled: !!why };
}

DV.colourStates = { isOne, underneath, addTo, show, refusal, save, menuItem };
if (typeof module !== "undefined" && module.exports) module.exports = { ...DV.colourStates, windowsOf, exactOf, linearOf, ownColormap };
})((globalThis.DV = globalThis.DV || {}));
