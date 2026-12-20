// What an extension asks the viewer (docs/viewer-host-contract.md section 9.3, ctx.session.view, annotations and
// keyImages), over the viewer's scripts. Plain values only: nothing of the viewer itself is handed out.
//
//   createView({ DV, placeOf, live }) -> { state, open, capture, annotations, keyImages }
//     live     () -> whether the session it was made for is still there: after it, whatever is open then is not its own
//     placeOf  (controller) -> the place it shows ({ study, series, sop, frame }), or null
//
// open() shows studies the reader can open here, no others: a reference that names another patient's finds nothing.

const isCount = (value) => Number.isInteger(value) && value >= 1;
const isWindow = (w) => !!w && Number.isFinite(w.center) && Number.isFinite(w.width) && w.width > 0;

/**
 * What the pane of `controller` shows: the instance and its frame (1-based) when there is one image,
 * null for both in a plane, a volume or a grid of tiles.
 */
export function placeIn(DV, controller) {
  const series = controller && !controller.destroyed && controller.studyEntry && controller.selectedSeries;
  if (!series) return null;
  const study = controller.studyEntry.studyInstanceUID;
  const at = { study, series: series.seriesInstanceUID, sop: null, frame: null };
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
  const list = (documents && documents.instances) || [];
  const one = list[Math.max(0, Math.min(controller.activeContainerInstanceIndex || 0, list.length - 1))];
  return { ...at, sop: (one && one.sopInstanceUID) || null };
}

export function createView({ DV, placeOf, live }) {
  const gridOf = () => (live() ? DV.viewportGrid : null);
  const allowed = (name) => DV.viewerConfig.allowed(name);

  function state() {
    const grid = gridOf();
    if (!grid) return null;
    const controller = grid.activeController;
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
      pane: grid.activeIndex,
      window: seen ? window : null,
      layout: grid.layout,
    };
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

  async function open(reference, signal) {
    const { study, series, sop, frame, window, measurement } = reference || {};
    const grid = gridOf();
    if (!grid || !grid.activeController) return false;
    const wanted = () => gridOf() === grid && !(signal && signal.aborted);
    if ([study, series, sop, measurement].some((uid) => uid != null && typeof uid !== "string")) return false;
    if ((frame != null && !isCount(frame)) || (window != null && !isWindow(window))) return false;
    if (measurement && globalThis.DVMeasurementSave.studyRecords().some((r) => r.id === measurement)) {
      return !!(await globalThis.DVFindingsPanel.open(measurement, wanted));
    }
    if (!study && !series && !sop) return false;
    const uid = study || DV.getStudyUid();
    if (uid !== DV.getStudyUid() && !grid.seriesPanel.panels.has(uid)) return false;

    const controller = grid.activeController;
    const entry = await DV.studyStore.getOrLoadStudy(uid);
    const there = () => wanted() && !controller.destroyed && grid.activeController === controller;
    if (!there()) return false;
    const index = seriesOf(entry, { series, sop, frame });
    if (index < 0) return false;
    if (!controller.studyEntry || controller.studyEntry.studyInstanceUID !== uid) {
      await grid.activateSeriesInPane(grid.activeIndex, uid, index);
      if (!there() || !controller.studyEntry || controller.studyEntry.studyInstanceUID !== uid) return false;
    }
    const at = entry.seriesList[index];
    const ref = { study: uid, series: series || at.seriesInstanceUID };
    if (sop) ref.sop = sop;
    if (frame) ref.frame = frame;
    if (window) ref.view = { window: { center: window.center, width: window.width } };
    // A grid of tiles has its own zoom and window.
    const untiled = controller._closeTileMode();
    const shown = await controller.applyViewState(ref, { byReader: true });
    if (untiled && !shown && gridOf() === grid && !controller.destroyed) controller._afterTileModeChange();
    return !!shown;
  }

  // Whether the pane still shows what `place` names, and is not on its way to something else.
  function shows(controller, place) {
    const said = placeOf(controller);
    const next = placeIn(DV, controller);
    const same = (name) => said[name] === next[name] && (place[name] === undefined || place[name] === said[name]);
    return !!said && !!next && ["study", "series", "sop", "frame"].every(same);
  }

  async function capture(pane) {
    const grid = gridOf();
    if (!grid || !allowed("exportImage")) return null;
    const place = pane && typeof pane === "object" ? pane : null;
    const index = place ? place.pane : pane;
    const controller = index === undefined || index === null ? grid.activeController : grid.controllers[index];
    if (!controller || (place && !shows(controller, place))) return null;
    // The host may replace, withdraw or correct the image while it is encoded.
    const watched = DV.watchPicture(controller);
    try {
      const picture = await controller.captureSnapshot();
      if (!picture || (await watched.outdated())) return null;
      // Meanwhile the pane may have gone on, and pictures may have been switched off.
      if (gridOf() !== grid || !allowed("exportImage") || (place && !shows(controller, place))) return null;
      return picture.blob;
    } finally {
      watched.end();
    }
  }

  const annotations = () =>
    (live() ? globalThis.DVMeasurementSave.studyRecords() : []).map((r) => ({
      id: r.id,
      type: r.type,
      study: r.studyUid,
      series: r.seriesUid,
      ...(r.sopUid && r.space !== "patient" ? { sop: r.sopUid } : {}),
      ...(r.sopUid && r.space !== "patient" && r.frameCount > 1 ? { frame: r.frameIndex + 1 } : {}),
      ...(r.text ? { text: r.text } : {}),
      value: globalThis.DVMeasurements.describe(r).short,
    }));

  const keyImages = () => {
    if (!live() || !allowed("keyImages")) return [];
    return DV.KeyImages.items().map(({ study, series, sop, frame }) => ({
      study,
      series,
      sop,
      ...(Number.isInteger(frame) ? { frame } : {}),
    }));
  };

  return { state, open, capture, annotations, keyImages };
}
