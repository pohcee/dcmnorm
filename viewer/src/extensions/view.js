// What an extension asks the viewer (docs/viewer-host-contract.md section 9.3, ctx.session.view, annotations and
// keyImages), over the viewer's scripts. Plain values only: nothing of the viewer itself is handed out.
//
//   createView({ DV, placeOf, live }) -> { state, open, capture, annotations, annotationContent, keyImages, images, render, tool } and, for the
//   annotations an extension has itself (own-annotations.js), { annotate, change, remove, use, release }
//     live     () -> whether the session it was made for is still there: after it, whatever is open then is not its own
//     placeOf  (controller) -> the place it shows ({ study, series, sop, frame }), or null
//
//     state    (pane) and capture(pane): the active pane, or the one that is named by its number or by the place it shows
//     open     (reference, signal, onMissing): onMissing(parts) is told, before open() answers, which parts of
//              reference.view (saved-view.js) couldn't be restored, if any
//
// open() shows studies the reader can open here, no others: a reference that names another patient's finds nothing.
import { createAnnotations, createContent } from "./annotation-values.js";
import { createParametricMaps } from "./parametric-maps.js";
import { createSegmentations } from "./segmentations.js";
import { createObjects } from "./objects.js";
import { createOwnAnnotations } from "./own-annotations.js";
import { createPictures } from "./pictures.js";
import { cutToSlide } from "./slide-region.js";
import { inOrder, lacking, lackingSlide, missesVolume, placeName, readView, saveView, volumesOf } from "./saved-view.js";

const isCount = (value) => Number.isInteger(value) && value >= 1;
const isWindow = (w) => !!w && Number.isFinite(w.center) && Number.isFinite(w.width) && w.width > 0;

/**
 * What the pane of `controller` shows: the instance and its frame (1-based) when there is one image,
 * null for both in a plane, a volume or a grid of tiles.
 */
// Of an entry of the series list that is a set of its series: which one, { set: { index, count, label, sop } }.
export function setOf(series) {
  const of = series.virtual && series.virtual.set;
  return of ? { set: { index: of.index, count: of.count, label: series.virtual.label, sop: series.volumeSlices[0].sop } } : {};
}

export function placeIn(DV, controller) {
  const series = controller && !controller.destroyed && controller.studyEntry && controller.selectedSeries;
  if (!series) return null;
  const study = controller.studyEntry.studyInstanceUID;
  const at = { study, series: series.seriesInstanceUID, sop: null, frame: null, ...setOf(series) };
  if (series.slide) {
    const base = controller.slideBaseInstance() || controller.getSelectedImageInstance();
    return { ...at, sop: (base && base.sopInstanceUID) || null };
  }
  const image = controller.isImageSelectionActive() ? controller.getSelectedImageInstance() : null;
  if (image) {
    // A key object's images are of the series they were made in.
    const place = { ...at, series: image.seriesInstanceUID || at.series };
    const { mprController: mpr, tileMode: tiles } = controller;
    if ((mpr && mpr.active) || (tiles && tiles.active)) return place;
    const many = DV.getFrameCountForInstance(image) > 1;
    return { ...place, sop: image.sopInstanceUID, frame: many ? controller.selectedFrameIndex + 1 : null };
  }
  const documents = controller._containerInstanceKindAndList();
  // One that was removed from the study: its place in the list is another's now.
  const isRemoved = !!controller._document && controller._document.removed;
  const list = (!isRemoved && documents && documents.instances) || [];
  const one = list[Math.max(0, Math.min(controller.activeContainerInstanceIndex || 0, list.length - 1))];
  return { ...at, sop: (one && one.sopInstanceUID) || null };
}

const textOf = (value) => String(Array.isArray(value) ? (value[0] ?? "") : (value ?? "")).trim();

export function createView({ DV, placeOf, live }) {
  const gridOf = () => (live() ? DV.viewportGrid : null);
  const allowed = (name) => DV.viewerConfig.allowed(name);

  // How the pane shows it (saved-view.js). Of a plane, a volume or tiles the image is the one under it, which also says
  // which part of a series that the viewer has split.
  function viewOf(controller, place) {
    const tiles = controller.tileMode && controller.tileMode.active ? controller.tileMode.grid : null;
    const under = place.sop || !controller.isImageSelectionActive() ? null : controller.getSelectedImageInstance();
    const many = !!under && DV.getFrameCountForInstance(under) > 1;
    const slides = controller.slideViewport;
    const header = DV.findInstanceMetadataInStudy(controller.studyEntry.metadata, place.series, place.sop || (under && under.sopInstanceUID));
    return saveView({
      ...place,
      ...(under ? { sop: under.sopInstanceUID, frame: many ? controller.selectedFrameIndex + 1 : null } : {}),
      view: tiles ? controller._tileCellView() : controller.getViewState(),
      slide: slides && slides.active ? slides.getSlideView() : null,
      tiles,
      fusion: controller._fusion ? controller._fusion.kept() : null,
      frameOfReference: header ? textOf(header.FrameOfReferenceUID) : null,
      segmentations: storedSegmentations(place.study).filter(({ record }) => record.visible).map(({ sop }) => sop),
      hasSegmentations: storedSegmentations(place.study).length > 0,
    });
  }

  // The segmentations of a study that are objects in it, also those that the reader has just saved: [{ record, sop }].
  function storedSegmentations(study) {
    const { segmentations: store } = DV;
    if (!store) return [];
    const saved = new Map([...store.mine].map(([sop, id]) => [id, sop]));
    return store.records(study).map((record) => ({ record, sop: record.sop || saved.get(record.id) })).filter(({ sop }) => sop);
  }

  // Those of the kept view are on, the study's others off. What isn't in the study and saved stays as it is.
  async function showSegmentations(study, { segmentations: wanted }, lacks) {
    if (!wanted) return;
    const all = storedSegmentations(study);
    for (const { record, sop } of all) DV.segmentations.setVisible({ segmentation: record.id }, wanted.includes(sop));
    // Whether one can be shown is known once its header is read. One that is still arriving is not waited for.
    const { source } = DV.segmentations;
    const isArriving = (sop) => typeof source.instanceState === "function" && (source.instanceState(study, sop) || {}).state === "arriving";
    await Promise.all(all.filter(({ sop }) => wanted.includes(sop) && !isArriving(sop)).map(({ record }) => DV.segmentations.describe(record)));
    const isShown = (uid) => all.some(({ record, sop }) => sop === uid && record.state !== "failed" && record.state !== "unshown");
    if (!wanted.every(isShown)) lacks.add("segmentations");
  }

  // Whether the kept plane, or the volume that the kept camera looked at, can't be seen in `series` of `entry` as it is now:
  // it is in another frame of reference, where the place means nothing, or the volume is elsewhere.
  function isGone(controller, entry, series, { view: { mpr, zoom }, frameOfReference }) {
    if (!mpr || !mpr.basis) return false;
    const images = DV.getSeriesImageInstances(series);
    const headerOf = (uid, sop) => DV.findInstanceMetadataInStudy(entry.metadata, uid, sop);
    const stated = new Set(images.map((i) => headerOf(i.seriesInstanceUID, i.sopInstanceUID)).map((h) => textOf(h && h.FrameOfReferenceUID)));
    // (Of the study that is opened, which the pane may not have yet.)
    const volume = controller.mprController.checkGeometry.call({ controller: { findInstanceMetadataBySop: headerOf } }, series);
    if (!volume) return false; // no volume: the image is shown
    if (stated.size !== 1 || !stated.has(frameOfReference || "")) return true;
    if (!volume.extentHalfVectors) return false;
    const { rowDir, colDir } = volume;
    const depth = DV.mprNormalize(DV.mprCross(rowDir, colDir));
    const thick = Number(textOf(headerOf(images[0].seriesInstanceUID, images[0].sopInstanceUID).SliceThickness)) || 0;
    const halves = [...volume.extentHalfVectors, DV.mprScale(depth, Math.max(thick, 1) / 2)]; // to the outer slices' faces
    const { width, height } = controller.getViewportSize();
    const reach = (direction) => 2 * halves.reduce((sum, half) => sum + Math.abs(DV.mprDot(half, direction)), 0);
    const fit = Math.max(reach(DV.mprNormalize(mpr.basis[0])) / width, reach(DV.mprNormalize(mpr.basis[1])) / height);
    const perPixel = mpr.plane === "3d" ? (mpr.vr && mpr.vr.spacingMm) || fit : fit / Math.min(1, zoom);
    return missesVolume(mpr, { center: volume.centerOriginHint, halves }, [width * perPixel, height * perPixel]);
  }

  // The pane that `pane` names: its number, or a place that it has to show still. Without one the active pane.
  function paneOf(grid, pane) {
    const place = pane && typeof pane === "object" ? pane : null;
    const index = Number((place ? place.pane : pane) ?? grid.activeIndex);
    const controller = index === grid.activeIndex ? grid.activeController : grid.controllers[index];
    const isThere = () => !place || shows(controller, place);
    return { index, controller, isThere };
  }

  function state(pane) {
    const grid = gridOf();
    if (!grid) return null;
    const { index, controller, isThere } = paneOf(grid, pane);
    if (pane != null && (!controller || !isThere())) return null;
    const place = controller && placeOf(controller);
    const [center, width] = controller ? [controller.currentWindowCenter, controller.currentWindowWidth] : [null, null];
    const window = { center: Number(center), width: Number(width) };
    const seen = place && center != null && width != null && isWindow(window) && controller.isImageSelectionActive();
    return {
      study: DV.getStudyUid() || null,
      series: null,
      sop: null,
      frame: null,
      ...place,
      pane: index,
      window: seen ? window : null,
      layout: grid.layout,
      view: place ? viewOf(controller, place) : null,
      ...(place ? regionOf(controller) : {}),
    };
  }

  // Of a slide: which part of it is in the pane, in pixels of its largest level, and the level that is drawn.
  function regionOf({ slideViewport: slides }) {
    const rect = slides && slides.active ? slides.seenRect() : null;
    const region = rect && cutToSlide(rect, slides.slide.base);
    const level = region ? slides.shownLevel : null;
    return { ...(region ? { region } : {}), ...(level ? { level } : {}) };
  }

  // The series of `entry` the reference names: its index, or -1. `wanted` has a series, an instance or neither.
  function seriesOf(entry, { series, sop, frame }) {
    const list = (entry && entry.seriesList) || [];
    if (!sop) return series ? list.findIndex((s) => s.seriesInstanceUID === series) : list.length ? 0 : -1;
    const instance = (s) => (s.instances || []).find((i) => i.sopInstanceUID === sop);
    let at = list.findIndex((s) => instance(s) && (!series || s.seriesInstanceUID === series));
    if (at < 0) at = list.findIndex((s) => instance(s) || DV.slideOwnsSop(s, sop));
    if (at >= 0 && frame && instance(list[at]) && frame > DV.getFrameCountForInstance(instance(list[at]))) return -1;
    return at;
  }

  // What a reference and the view in it name, or null when they name different things: a view is of its own image only.
  function placeOfBoth(reference, saved, lacks) {
    const place = {};
    for (const name of ["study", "series", "sop", "frame"]) {
      const [given, kept] = [reference[name], saved ? saved.place[name] : null];
      if (given != null && kept != null && given !== kept) {
        lacks.add(name === "sop" || name === "frame" ? "image" : name);
        return null;
      }
      place[name] = given ?? kept ?? undefined;
    }
    if (!saved) return place;
    // Nothing is guessed: without its study it would be looked for in the one that is open.
    for (const name of ["study", "series"]) if (!place[name]) lacks.add(name);
    return place.study && place.series ? place : null;
  }

  async function open(reference, signal, onMissing = () => {}) {
    const { study, series, sop, frame, window, measurement, view } = reference || {};
    const grid = gridOf();
    if (!grid || !grid.activeController) return false;
    const wanted = () => gridOf() === grid && !(signal && signal.aborted);
    if ([study, series, sop, measurement, reference && reference.set ? reference.set.sop : null].some((uid) => uid != null && typeof uid !== "string")) return false;
    if ((frame != null && !isCount(frame)) || (window != null && !isWindow(window))) return false;
    if (measurement && globalThis.DVMeasurementSave.studyRecords().some((r) => r.id === measurement)) {
      return !!(await globalThis.DVFindingsPanel.open(measurement, wanted));
    }
    const saved = view == null ? null : readView(view);
    const lacks = saved ? saved.lacks : new Set();
    const shown = await show(reference || {}, saved, lacks, wanted);
    if (lacks.size && wanted()) onMissing(inOrder(lacks));
    return shown;
  }

  async function show(reference, saved, lacks, wanted) {
    const grid = gridOf();
    const { window } = reference;
    // A set of a series without an image, as a plane's place has it, is named by its first image.
    const ofSet = !saved && !reference.sop && reference.set ? { sop: reference.set.sop } : null;
    const place = placeOfBoth({ ...reference, ...ofSet }, saved, lacks);
    if (!place) return false;
    const { study, series, sop, frame } = place;
    if (!study && !series && !sop) return false;
    const none = (part) => {
      if (saved) lacks.add(part);
      return false;
    };
    const uid = study || DV.getStudyUid();
    if (uid !== DV.getStudyUid() && !grid.seriesPanel.panels.has(uid)) return none("study");

    const controller = grid.activeController;
    const entry = await DV.studyStore.getOrLoadStudy(uid);
    const there = () => wanted() && !controller.destroyed && grid.activeController === controller;
    if (!there()) return false;
    let index = seriesOf(entry, place);
    // A plane is of the whole series: without the image that was under it, it is the same plane.
    const isWhole = !!saved && !!saved.view && !!saved.view.mpr;
    // Of a series of several volumes, the one of a plane is told by its image: without it, it isn't known which.
    if (isWhole && !sop && volumesOf(entry, series) > 1) return none("image");
    if (index < 0 && isWhole) index = seriesOf(entry, { series });
    if (index < 0) return none(seriesOf(entry, { series }) < 0 ? "series" : "image");
    if (saved && saved.view && isGone(controller, entry, entry.seriesList[index], saved)) return none(placeName(saved.view.mpr));
    if (!controller.studyEntry || controller.studyEntry.studyInstanceUID !== uid) {
      await grid.activateSeriesInPane(grid.activeIndex, uid, index);
      if (!there() || !controller.studyEntry || controller.studyEntry.studyInstanceUID !== uid) return false;
    }
    const at = entry.seriesList[index];
    const ref = { study: uid, series: series || at.seriesInstanceUID };
    if (sop && seriesOf(entry, place) >= 0) ref.sop = sop;
    if (ref.sop && frame) ref.frame = frame;
    const asked = window ? { window: { center: window.center, width: window.width } } : null;
    const how = saved && saved.view ? { ...saved.view, ...asked } : null;
    if (how || asked) ref.view = how || asked;
    if (saved && saved.slide) ref.slideView = saved.slide;
    // A grid of tiles has its own zoom and window.
    const untiled = controller._closeTileMode();
    const shown = await controller.applyViewState(ref, { byReader: true });
    if (untiled && !shown && gridOf() === grid && !controller.destroyed) controller._afterTileModeChange();
    if (saved && there()) sayLacking(controller, saved, shown ? how : null, lacks);
    const segmentations = shown && saved && there() ? showSegmentations(uid, saved, lacks) : null;
    if (shown && how && there()) await showFusion(controller, saved, lacks, there);
    await segmentations;
    return !!shown;
  }

  // The colours of the kept view, over the image or the plane that is shown. An overlay is of a study that the reader can open
  // here, or there is none. One whose series is still arriving comes by itself later.
  async function showFusion(controller, { view, fusion }, lacks, there) {
    if (fusion === undefined || (view.mpr && view.mpr.plane === "3d")) return;
    const { PaneFusion } = DV;
    const { base, overlay } = fusion || {};
    if (!base && !overlay) {
      if (controller._fusion && controller._fusion.active) controller._fusion.stop();
      return;
    }
    const missed = () => void lacks.add("fusion");
    const layers = PaneFusion.for(controller);
    const canColour = !PaneFusion.unavailableReason(controller);
    // Those of a presentation state are on its images only.
    const state = controller.activePresentationStatePlan;
    const images = state && state.colours ? state.referencedSopSet : null;
    layers.setBaseColormap(canColour ? base : null, { images });
    if (layers.baseColormap !== base) missed();
    if (!overlay) return void (layers.overlay && layers.removeOverlay());
    const isHere = overlay.study === DV.getStudyUid() || gridOf().seriesPanel.panels.has(overlay.study);
    const entry = isHere ? await DV.studyStore.getOrLoadStudy(overlay.study) : null;
    if (!there()) return;
    const ofSeries = ((entry && entry.seriesList) || []).filter((s) => s.seriesInstanceUID === overlay.series);
    const series = ofSeries.find((s) => (s.instances || []).some((i) => i.sopInstanceUID === overlay.sop)) || (ofSeries.length === 1 ? ofSeries[0] : null);
    if (!series) {
      if (layers.overlay) layers.removeOverlay();
      return missed();
    }
    const started = layers.startOverlay(entry, series, { ...overlay, images });
    const shown = layers.overlay;
    if (!shown || shown.seriesInfo !== series) {
      if (shown) layers.removeOverlay(); // another one, that was there before
      return missed();
    }
    if (shown.colormap !== overlay.colormap || layers.waitsFor()) missed();
    if (layers.waitsFor()) return;
    const isLoaded = await started;
    if (!there()) return;
    if (!isLoaded || layers.overlay !== shown || !layers.isAligned()) missed();
  }

  function sayLacking(controller, saved, how, lacks) {
    const slides = controller.slideViewport;
    if (saved.slide) for (const part of lackingSlide(saved.slide, slides && slides.active ? slides.getSlideView() : null)) lacks.add(part);
    if (controller.waitsForImage) lacks.add("image"); // the pane waits for it, and says so
    if (!how) return;
    const isPlane = controller.mprController && controller.mprController.active;
    // The zoom and the rest of a plane are no image's.
    if (how.mpr && !isPlane) {
      controller.viewerImageState = { ...controller.viewerImageState, zoom: 1, panX: 0, panY: 0, rotation: 0, flipH: false, flipV: false };
      controller.applyViewerImageState();
    }
    for (const part of lacking(how, controller.getViewState())) lacks.add(part);
  }

  // Whether the pane still shows what `place` names, and is not on its way to something else.
  function shows(controller, place) {
    const said = placeOf(controller);
    const next = placeIn(DV, controller);
    const same = (name) => said[name] === next[name] && (place[name] === undefined || place[name] === said[name]);
    const setIn = (at) => (at.set ? at.set.sop : null);
    return !!said && !!next && ["study", "series", "sop", "frame"].every(same) && setIn(said) === setIn(next) && (!place.set || setIn(place) === setIn(said));
  }

  async function capture(pane) {
    const grid = gridOf();
    if (!grid || !allowed("exportImage")) return null;
    const { controller, isThere } = paneOf(grid, pane);
    if (!controller || !isThere()) return null;
    // The host may replace, withdraw or correct the image while it is encoded.
    const watched = DV.watchPicture(controller);
    try {
      const picture = await controller.captureSnapshot();
      if (!picture || (await watched.outdated())) return null;
      // Meanwhile the pane may have gone on, and pictures may have been switched off.
      if (gridOf() !== grid || !allowed("exportImage") || !isThere()) return null;
      return picture.blob;
    } finally {
      watched.end();
    }
  }

  const summary = createAnnotations({ DV });
  const annotations = () => (live() ? globalThis.DVMeasurementSave.studyRecords() : []).map(summary);

  const content = createContent({ DV, summary });
  const annotationContent = (options) => content(live() ? globalThis.DVMeasurementSave.studyRecords() : [], options);

  const keyImages = () => {
    if (!live() || !allowed("keyImages")) return [];
    return DV.KeyImages.items().map(({ study, series, sop, frame }) => ({
      study,
      series,
      sop,
      ...(Number.isInteger(frame) ? { frame } : {}),
    }));
  };

  const context = { DV, live, allowed };
  return { state, open, capture, annotations, annotationContent, keyImages, ...createObjects(context), ...createSegmentations(context), ...createParametricMaps(context), ...createOwnAnnotations(context), ...createPictures(context) };
}
