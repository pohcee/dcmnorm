// What the steps of a reading protocol do in the viewer: `screen` of player.js, over the viewer's scripts.
//
//   createScreen({ DV, grid, layoutState, hanging, savedStates, live }) -> screen, and
//     isElsewhere()   the reader has laid the panes out otherwise since the step was hung, or put another series in one
import { findMark } from "./marks.js";
import { marksOf } from "./player.js";

const RELATED_MS = 10000; // how long the patient's other studies are waited for
const VOLUME_MS = 60000; // and a volume for MPR
const START_MS = 5000; // and the start of its making
const LOOK_MS = 50;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
const along = (point, direction, mm) => point.map((v, i) => v + direction[i] * mm);

export function createScreen({ DV, grid, layoutState, hanging, savedStates, live }) {
  let hung = null; // how the panes were laid out by the step
  let before = null; // how the segmentations looked before the protocol ran
  const panes = () => grid.surfaceControllers(DV.ViewportGrid.MAIN_SURFACE);
  const study = () => hanging.entry.studyInstanceUID;

  async function until(test, ms) {
    for (const end = Date.now() + ms; live(); await pause(LOOK_MS)) {
      if (test()) return true;
      if (Date.now() > end) return false;
    }
    return false;
  }

  const remember = () => {
    const shown = panes();
    hung = { hungAs: layoutState.hungAs, asked: layoutState.asked, layout: grid.layout, series: shown.map((c) => placeOf(c)) };
  };
  // A time point that is a series of its own is still the same scan.
  function placeOf(controller) {
    if (!controller.selectedSeries || !controller.studyEntry) return null;
    const scan = controller.time && controller.time.scan;
    const series = scan && scan.isAcross ? scan.image(0, scan.nearest(0, 0)).series : controller.selectedSeries;
    return `${controller.studyEntry.studyInstanceUID} ${series.seriesInstanceUID} ${series.virtual && series.virtual.set ? series.virtual.set.index : ""}`;
  }

  function isElsewhere() {
    if (!hung) return false;
    if (hung.hungAs !== layoutState.hungAs || hung.asked !== layoutState.asked || hung.layout !== grid.layout) return true;
    const shown = panes();
    return shown.length !== hung.series.length || shown.some((c, i) => hung.series[i] && placeOf(c) !== hung.series[i]);
  }

  async function facts(protocol) {
    const { entry } = hanging;
    const time = entry.seriesList.some((series) => !!DV.timeScanOf && !!DV.timeScanOf(entry, series));
    let prior = false;
    if (protocol.steps.some(wantsPrior)) {
      await until(() => hanging.relatedState !== "searching", RELATED_MS);
      // Loaded ahead for all steps, not once one of them is reached.
      prior = !!live() && hanging.loadPriors();
      // There only once it was opened: it may be refused, or have no images.
      if (prior) {
        await until(() => hanging.priorAhead() !== "loading", RELATED_MS);
        prior = !!live() && hanging.priorAhead() !== "none";
      }
    }
    return { time, prior };
  }

  function look() {
    const store = DV.segmentations;
    if (!store || before) return;
    before = { style: { ...store.style }, shown: new Map() };
  }

  // Only the outlines that the step is about, as lines: filled ones over each other hide the image.
  function outlines(step, marks) {
    const store = DV.segmentations;
    if (!store || !step.outlines) return;
    look();
    const own = marksOf(step).map((id) => marks[id]);
    const found = (own.length ? own : Object.values(marks)).filter((mark) => mark && mark.from === "structure");
    const wanted = new Set(step.outlines === "none" ? [] : found.flatMap(({ segments }) => (step.outlines === "mark" ? segments.filter((one) => one.segmentation === segments[0].segmentation) : segments)).map(({ segmentation, segment }) => `${segmentation} ${segment}`));
    for (const record of store.records(study())) {
      const segments = record.model ? record.model.segments : [];
      const isWanted = ({ uid }) => wanted.has(`${record.id} ${uid}`);
      if (!before.shown.has(record.id)) before.shown.set(record.id, [record.visible, new Map(segments.map(({ uid, visible }) => [uid, visible]))]);
      for (const segment of segments) store.setVisible({ segmentation: record.id, segment: segment.uid }, isWanted(segment));
      store.setVisible({ segmentation: record.id }, segments.some(isWanted));
    }
    if (step.outlines !== "none") store.setStyle({ mode: "outline" }, { keep: false });
  }

  function outlinesBack() {
    const store = DV.segmentations;
    if (!store || !before) return;
    for (const [id, [visible, segments]] of before.shown) {
      for (const [uid, was] of segments) store.setVisible({ segmentation: id, segment: uid }, was);
      store.setVisible({ segmentation: id }, visible);
    }
    store.setStyle(before.style, { keep: false });
    before = null;
  }

  const stopCines = () => {
    for (const c of grid.controllers) if (c.playbackTimer) c.stopMultiframePlayback();
  };

  async function hang(step) {
    unpoint();
    stopCines();
    hung = null;
    await layoutState.hang({ name: step.title, emptyPanes: "keep", ...step.hang });
    if (!live()) return;
    // A plane can be put anywhere once its volume is there.
    const isStarted = new Set();
    const begin = Date.now();
    const isReady = (c, i) => {
      const view = ((step.hang.panes || [])[i] || {}).view;
      const mpr = c.mprController;
      if (!view || !mpr || c.destroyed || (mpr.active && mpr.origin && !mpr.buildingVolume)) return true;
      if (mpr.buildingVolume || mpr.active) isStarted.add(c);
      else if (isStarted.has(c)) return true; // it could not be made: the pane shows the images
      return !isStarted.has(c) && Date.now() - begin > START_MS;
    };
    await until(() => panes().every(isReady), VOLUME_MS);
    remember();
  }

  async function timeTo(controller, wanted, mark) {
    const { time } = controller;
    const scan = time && time.scan;
    const at = scan && time.place(scan);
    if (!at || time.fixed) return;
    const count = scan.points.length;
    let t = 0;
    if (wanted === "farthest") t = mark && mark.farthest != null ? mark.farthest : count >> 1;
    else {
      const away = (point, i) => Math.abs((point.percent != null ? point.percent : (i * 100) / count) - wanted);
      scan.points.forEach((point, i) => { if (away(point, i) < away(scan.points[t], t)) t = i; });
    }
    if (t !== at.t) await time.goTo(t, at.k);
  }

  // `mm` along the pane's own direction: towards the head, the front or the left, whichever way its images are in order.
  function depthOf(controller, point, mm) {
    const basis = DV.plgResolvePaneBasis(controller);
    const normal = basis && basis.normal;
    if (!normal || !mm) return point;
    const axis = normal.reduce((best, v, i) => (Math.abs(v) > Math.abs(normal[best]) ? i : best), 0);
    const direction = [0, 0, 0];
    direction[axis] = axis === 1 ? -1 : 1;
    return along(point, direction, mm);
  }

  function depthTo(controller, point, isCentered) {
    const mpr = controller.mprController;
    if (!mpr || !mpr.active) return void controller.applyLinkedScrollPosition(point);
    if (!mpr.origin || mpr.isVolumeRendering()) return;
    if (isCentered) {
      const normal = DV.mprNormalize(DV.mprCross(mpr.rowDir, mpr.colDir));
      mpr.origin = along(point, normal, dot(mpr.origin, normal) - dot(point, normal));
    }
    // Beyond the scan: as near to it as there are images.
    for (let share = 1; share > 0; share -= 0.1) {
      if (mpr.setDepthFromPatientPoint(mpr.origin.map((v, a) => v + (point[a] - v) * share)) !== false) break;
    }
  }

  async function place(step, marks, isOn = () => true) {
    const shown = panes();
    const { paneLink } = grid;
    const wasLinked = paneLink.enabled;
    paneLink.enabled = false; // each pane goes to its own place
    try {
      for (const [i, how] of (step.panes || []).entries()) {
        const controller = shown[i];
        if (!how || !controller || controller.destroyed || !controller.isImageSelectionActive()) continue;
        if (controller.studyEntry !== hanging.entry) continue; // another study's places are its own
        const mark = how.at ? marks[how.at.mark] : null;
        if (how.time !== undefined) await timeTo(controller, how.time, mark || Object.values(marks).find((one) => one && one.farthest != null));
        if (!isOn() || !live()) return;
        if (mark && mark.at) depthTo(controller, depthOf(controller, mark.at, how.at.offsetMm || 0), how.at.centered);
        if (how.zoom) controller.applyLinkedZoomPan(how.zoom, null);
      }
      if (step.scroll && shown[step.scroll.pane]) {
        const mark = marks[step.scroll.mark];
        const point = mark && mark.at ? mark.at : middle();
        if (point) depthTo(shown[step.scroll.pane], depthOf(shown[step.scroll.pane], point, step.scroll.mm[0]), false);
      }
    } finally {
      paneLink.enabled = wasLinked;
      paneLink.refreshOverlays();
    }
    outlines(step, marks);
    for (const { pane, fps } of step.play || []) {
      const controller = shown[pane];
      if (!controller) continue;
      if (fps) controller.playbackFps = fps;
      if (!controller.playbackTimer) controller.startMultiframePlayback();
    }
    hands(step);
    remember();
  }

  /** Scrolls as the step says, for `ms`, as long as isOn(). */
  async function sweep(step, marks, ms, isOn) {
    const { pane, mark: id, mm: [from, to] } = step.scroll;
    const mark = marks[id];
    const point = mark && mark.at ? mark.at : middle();
    const controller = panes()[pane];
    if (!point || !controller) return;
    for (const began = Date.now(); isOn() && live() && !controller.destroyed; await pause(LOOK_MS)) {
      const share = Math.min(1, (Date.now() - began) / ms);
      depthTo(controller, depthOf(controller, point, from + (to - from) * share), false);
      if (share === 1) return;
    }
  }

  // The tool of the step, in the pane that it is for.
  function hands(step) {
    const { ask } = step;
    const shown = panes();
    const first = ask && ask.pane !== undefined ? shown[ask.pane] : null;
    if (first) grid.setActiveIndex(grid.controllers.indexOf(first));
    const mode = ask && ask.measure ? `measure-${ask.measure}` : step.tool;
    if (!mode) return;
    for (const controller of first ? [first] : shown) use(controller, mode);
  }

  function use(controller, mode) {
    if (!controller || controller.viewerToolMode === mode || !controller.isImageSelectionActive()) return;
    const was = grid.activeIndex;
    grid.setActiveIndex(grid.controllers.indexOf(controller));
    grid.runCommand(mode.startsWith("measure-") ? mode : `tool-${mode}`);
    grid.setActiveIndex(was);
  }

  function middle() {
    for (const controller of panes()) {
      const mpr = controller.mprController;
      if (mpr && mpr.active && mpr._centerOrigin) return [...mpr._centerOrigin];
    }
    const controller = panes().find((c) => c.selectedSeries && DV.MprController.isSeriesEligible(c.selectedSeries));
    const geometry = controller && controller.mprController ? controller.mprController.checkGeometry(controller.selectedSeries) : null;
    return geometry && geometry.centerOriginHint ? [...geometry.centerOriginHint] : null;
  }

  let wasLinked = null;
  // The reader didn't point after all.
  function unpoint() {
    if (wasLinked === false && live()) grid.setLinkEnabled(false);
    wasLinked = null;
  }
  // The crosshair says a place in all three directions with one click, and the other panes go there.
  function point() {
    if (wasLinked === null) wasLinked = grid.paneLink.enabled;
    grid.paneLink.clearCrosshair();
    if (!grid.paneLink.enabled) grid.setLinkEnabled(true);
    for (const controller of panes()) use(controller, "crosshair");
  }
  function pointed() {
    const [last] = grid.paneLink.crosshairs.slice(-1);
    if (last && wasLinked === false) grid.setLinkEnabled(false);
    if (last) wasLinked = null;
    return last ? [...last.point] : null;
  }

  return {
    facts,
    find: (mark) => findMark(mark, { DV, study: study() }),
    middle,
    hang,
    place,
    sweep,
    point,
    pointed,
    keep: () => ({ state: savedStates.capture(), playing: panes().map((c) => !!c.playbackTimer) }),
    async restore({ state, playing }, step, marks, isOn = () => true) {
      if (!state) return false;
      unpoint();
      stopCines();
      hung = null;
      const shown = await savedStates.open(state);
      if (!shown || !live() || !isOn()) return false;
      outlines(step, marks);
      playing.forEach((on, i) => { if (on && panes()[i] && !panes()[i].playbackTimer) panes()[i].startMultiframePlayback(); });
      hands(step);
      remember();
      return true;
    },
    end() {
      hung = null;
      if (!live()) return;
      unpoint();
      stopCines();
      outlinesBack();
    },
    isElsewhere,
  };
}

const wantsPrior = (step) => (step.needs || []).includes("prior") || (step.hang.panes || []).some((pane) => pane && pane.study && pane.study !== "current");
