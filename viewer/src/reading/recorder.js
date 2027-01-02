// Makes the steps of a reading protocol from what the reader does (docs/viewer.md "Reading protocols"): how the panes are laid out is
// what "Save current layout as my protocol" makes of it (src/viewer/hanging-save.js), and where they are is said by marks: an
// outlined structure, what the reader pointed at with the crosshair, or the middle of the scan. Nothing of the patient is kept: no UID,
// no date, no value that was measured, no text that was written.
//
//   createRecorder({ DV, grid, hanging, screen, study, onChange }) -> { start(), newStep(title) -> step, steps(), marks(), stop() }
//     start() is a Promise: the outlined structures are looked for first
import { distance } from "./marks.js";

const NEAR_MM = 15; // this near to a mark, it is the mark that the pane is at
const SWEEP_MM = 40; // and this far is a scroll through the scan
const JUMP_MM = 30; // in one go: put there, not scrolled
const WATCH_MS = 200;
const TARGET = "target";

const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
/** "GTV_c10" -> "gtv": what the structure is called at every time point, and in the next patient. */
export const plainName = (name) => String(name || "").toLowerCase().replace(/[^a-z]+/g, " ").trim().split(" ").filter((word) => word.length > 1).slice(0, 3).join("-");
export const patternOf = (plain) => plain.split("-").join("[^a-z]*");

/** The mark that a place in a direction is at: { mark, offsetMm?, centered? }. axis: 0 to 2, null where the pane has no direction. */
export function placeAt(point, axis, marks) {
  const list = Object.entries(marks).filter(([, mark]) => mark.at);
  const off = (mark) => (axis === null ? distance(point, mark.at) : Math.abs(point[axis] - mark.at[axis]));
  const aside = (mark) => Math.hypot(...[0, 1, 2].filter((a) => a !== axis).map((a) => point[a] - mark.at[a]));
  const centered = (mark) => (axis !== null && aside(mark) <= NEAR_MM ? { centered: true } : {});
  const near = list.filter(([id, mark]) => id !== "middle" && off(mark) <= NEAR_MM).sort(([, a], [, b]) => off(a) - off(b) || aside(a) - aside(b))[0];
  if (near) return { mark: near[0], ...centered(near[1]) };
  const middle = marks.middle;
  if (!middle || !middle.at || axis === null) return null;
  // Towards the head, the front and the left, as the player has it.
  const mm = Math.round((point[axis] - middle.at[axis]) * (axis === 1 ? -1 : 1));
  return { mark: "middle", ...(mm ? { offsetMm: mm } : {}), ...centered(middle) };
}

// patient: what the patient is called, of which nothing may stay in the name of a structure.
export function createRecorder({ DV, grid, hanging, screen, study, patient = "", onChange = () => {} }) {
  const theirs = new Set(String(patient).toLowerCase().split(/[^a-z]+/).filter((word) => word.length > 1));
  const nameOf = (name) => plainName(String(name || "").toLowerCase().split(/[^a-z]+/).filter((word) => !theirs.has(word)).join(" "));
  let isStopped = false;
  const steps = [];
  const marks = {}; // id -> { at, structure?, else, label }
  let seen = null;
  let timer = null;
  let off = null;
  const panes = () => grid.surfaceControllers(DV.ViewportGrid.MAIN_SURFACE);
  const records = () => (DV.studyStore.getMeasurementStore() ? DV.studyStore.getMeasurementStore().list({ studyUid: study }) : []);

  // Which way the pane looks, and the point that it is at.
  function placeOf(controller) {
    const basis = controller.isImageSelectionActive() ? DV.plgResolvePaneBasis(controller) : null;
    if (!basis) return null;
    return { point: DV.plgPatientPointFromPixel(basis, basis.width / 2, basis.height / 2), axis: axisOf(basis.normal), isPlane: basis.mode === "mpr" };
  }
  const axisOf = (normal) => normal.reduce((best, v, i) => (Math.abs(v) > Math.abs(normal[best]) ? i : best), 0);

  const begin = () => {
    seen = { layout: grid.layout, along: new Map(), played: new Set(), before: new Set(panes().filter((c) => c.playbackTimer)), drawn: new Set(records().map((r) => r.id)), keys: keyCount() };
  };
  const keyCount = () => (DV.KeyImages && DV.KeyImages.isActive() ? DV.KeyImages.items().length : 0);

  function watch() {
    if (grid.layout !== seen.layout) Object.assign(seen, { layout: grid.layout, along: new Map(), played: new Set() });
    for (const controller of panes()) {
      if (!controller.playbackTimer) seen.before.delete(controller);
      else if (!seen.before.has(controller)) seen.played.add(controller);
      const place = placeOf(controller);
      if (!place) continue;
      const now = place.point[place.axis];
      const was = seen.along.get(controller);
      if (!was || was.axis !== place.axis || Math.abs(now - was.to) > JUMP_MM) seen.along.set(controller, { axis: place.axis, from: now, to: now, low: now, high: now, moves: 0 });
      else {
        if (now !== was.to) was.moves += 1;
        Object.assign(was, { to: now, low: Math.min(was.low, now), high: Math.max(was.high, now) });
      }
    }
    // What the reader points at with the crosshair is what the read is about.
    const [last] = grid.paneLink.crosshairs.slice(-1);
    if (last && !Object.entries(marks).some(([id, mark]) => id !== "middle" && mark.at && distance(mark.at, last.point) <= NEAR_MM)) {
      marks[TARGET] = { label: TARGET, else: "ask", at: [...last.point] };
      onChange();
    }
  }

  async function start() {
    const names = new Set();
    const store = DV.segmentations;
    for (const record of store ? store.records(study) : []) {
      await store.describe(record);
      for (const segment of (record.state === "ready" && record.model && record.model.segments) || []) if (nameOf(segment.name)) names.add(nameOf(segment.name));
      if (isStopped) return;
    }
    // Of a study with a great many outlines those that the reader looked at are marks; each is looked for once.
    for (const name of [...names].slice(0, 30)) {
      const structure = `^${patternOf(name)}`;
      const found = await screen.find({ structure });
      if (isStopped) return;
      if (found) marks[`structure-${Object.keys(marks).length + 1}`] = { label: name.replace(/-/g, " "), structure, else: "ask", at: found.at, farthest: found.farthest, along: found.along };
    }
    const middle = screen.middle();
    if (middle) marks.middle = { else: "middle", at: middle };
    begin();
    timer = setInterval(watch, WATCH_MS);
    const measurements = DV.studyStore.getMeasurementStore();
    off = measurements ? measurements.onAny(() => onChange()) : null;
  }

  function timeOf(controller, near) {
    const scan = controller.time && controller.time.scan;
    const at = scan && controller.time.place(scan);
    if (!at) return {};
    if (seen.played.has(controller)) return { time: 0 };
    const mark = near && marks[near.mark];
    if (at.t && mark && mark.farthest === at.t) return { time: "farthest" };
    const { percent } = scan.points[at.t];
    return { time: percent != null ? percent : Math.round((at.t * 100) / scan.points.length) };
  }

  function outlinesNow() {
    const store = DV.segmentations;
    const all = store ? store.records(study).filter((record) => record.model) : [];
    if (!all.length) return null;
    const shown = all.filter((record) => record.visible && record.model.segments.some((segment) => segment.visible));
    const over = Object.values(marks).some((mark) => mark.along);
    return !shown.length ? "none" : over && shown.length > 1 ? "all-times" : "mark";
  }

  function newStep(title) {
    watch();
    const { hangingSave } = DV;
    const given = hanging.screenForSave({ asShown: true });
    if (!given.panes.length) return null;
    const draft = hangingSave.draftOf(given);
    const { layout, link, panes: hung, studies } = hangingSave.protocolOf(draft, { name: title });
    const usesRules = draft.roles.paired; // which earlier study it is
    const shown = panes();
    const places = shown.map((controller) => {
      const place = placeOf(controller);
      const went = seen.along.get(controller);
      const isSweep = went && went.moves > 5 && went.high - went.low > SWEEP_MM;
      if (place && isSweep) place.point = place.point.map((v, a) => (a === place.axis ? went.from : v));
      const at = place && controller.studyEntry && controller.studyEntry.studyInstanceUID === study ? placeAt(place.point, place.axis, marks) : null;
      if (at && !place.isPlane) delete at.centered; // a stack has no other middle
      const zoom = Math.round(controller.viewerImageState.zoom * 100) / 100;
      const out = { ...(at ? { at } : {}), ...(zoom !== 1 ? { zoom } : {}), ...timeOf(controller, at) };
      return { out: Object.keys(out).length ? out : null, sweep: isSweep && at ? went : null };
    });
    const sweep = places.findIndex((one) => one.sweep);
    const base = `step-${steps.length + 1}`;
    const step = {
      id: base,
      title: title || `${steps.length + 1}`,
      hang: { layout, ...(link ? { link } : {}), ...(usesRules ? { studies } : {}), panes: hung.filter((pane) => !pane.screen).map(({ screen: _, ...pane }) => pane) },
      panes: places.map((one) => one.out),
    };
    if (sweep >= 0) {
      const { axis, from, to } = places[sweep].sweep;
      const mark = marks.middle && marks.middle.at ? "middle" : Object.keys(marks)[0];
      const mm = (v) => Math.round((v - marks[mark].at[axis]) * (axis === 1 ? -1 : 1));
      step.scroll = { pane: sweep, mark, mm: [mm(from), mm(to)] };
    }
    if (seen.played.size) step.play = shown.flatMap((controller, pane) => (seen.played.has(controller) ? [{ pane, ...(controller.playbackFps ? { fps: controller.playbackFps } : {}) }] : []));
    const drawn = records().filter((record) => !seen.drawn.has(record.id));
    if (drawn.length) {
      const { type } = drawn[drawn.length - 1];
      const pane = shown.findIndex((controller) => String(controller.viewerToolMode) === `measure-${type}`);
      step.ask = { measure: type, ...(pane >= 0 ? { pane } : {}) };
    }
    if (keyCount() > seen.keys) step.keyImage = true;
    const outlines = outlinesNow();
    if (outlines) step.outlines = outlines;
    const needs = [];
    if (step.play || places.some(({ out }) => out && out.time)) needs.push("time");
    if (hung.some((pane) => pane.study && pane.study !== "current")) needs.push("prior");
    if (step.outlines === "all-times") needs.push("outlines");
    if (needs.length) step.needs = needs;
    steps.push(step);
    begin();
    onChange();
    return step;
  }

  return {
    start,
    newStep,
    steps: () => structuredClone(steps),
    /** As the file has them: only those that a step is about, without a place. */
    marks() {
      const used = new Set(steps.flatMap((step) => [...(step.panes || []).map((pane) => pane && pane.at && pane.at.mark), step.scroll && step.scroll.mark]).filter(Boolean));
      return Object.fromEntries([...used].map((id) => [id, Object.fromEntries(["label", "structure", "else"].filter((key) => marks[id][key]).map((key) => [key, marks[id][key]]))]));
    },
    stop() {
      isStopped = true;
      clearInterval(timer);
      if (off) off();
      timer = off = null;
    },
  };
}

/** What a recorded read is a file of. match: what the study is, by its modality and body part. */
export function protocolFrom({ id, name, match, steps, marks }) {
  return { type: "dcmnorm-reading-protocol", version: 1, id, name, match, review: { status: "draft" }, marks, steps };
}
export const idOf = (name) => String(name).normalize("NFD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "reading";
