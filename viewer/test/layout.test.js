const test = require("node:test");
const assert = require("node:assert/strict");

const ViewportKinds = require("../src/viewer/viewport-kinds.js");
const DV = (globalThis.DV = globalThis.DV || {});
const { LayoutState } = require("../src/viewer/layout-state.js");
const { SessionEvents } = require("../src/viewer/session-events.js");

// session.layout (docs/viewer-host-contract.md section 8) over a grid, a hanging and windows of the test's own; in the
// page it is test/ui/layout.spec.js.

const GRIDS = { "1x1": 1, "1x2": 2, "1x3": 3, "1x4": 4, "2x2": 4, "2x4": 8, "3x3": 9, "4x4": 16, "2x3": 6, "3x2": 6, "3x4": 12 };
Object.assign(DV, {
  ViewportKinds,
  ViewportGrid: { MAIN_SURFACE: "main", PANE_COUNT_BY_LAYOUT: GRIDS },
  BUILTIN_PROTOCOLS: [{ id: "builtin:one", name: "One" }],
  getFrameCountForInstance: (inst) => inst.frames || 1,
  findSeriesIndexForInstance: (list, uid) => list.findIndex((s) => s.seriesInstanceUID === uid),
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const study = (uid) => ({
  studyInstanceUID: uid,
  seriesList: [1, 2].map((n) => ({
    seriesInstanceUID: `${uid}.${n}`,
    instances: [1, 2].map((i) => ({ seriesInstanceUID: `${uid}.${n}`, sopInstanceUID: `${uid}.${n}.${i}`, frames: n === 2 ? 5 : 1 })),
  })),
});

class Pane {
  constructor() {
    this.empty();
    this.mprController = { active: false, currentView: null };
  }
  empty() {
    Object.assign(this, { studyEntry: null, selectedSeries: null, seriesIndex: -1, image: 0, selectedFrameIndex: 0 });
    Object.assign(this, { reservedMessage: null, loadFailed: false, pictureShown: false });
  }
  get isReserved() {
    return this.reservedMessage != null;
  }
  showReserved(message) {
    this.empty();
    this.reservedMessage = message;
  }
  holdImage() {}
  clearReserved() {
    this.reservedMessage = null;
  }
  showInstead() {
    this.empty();
    this.loadFailed = true;
  }
  getSelectedImageInstance() {
    return this.selectedSeries && this.selectedSeries.instances[this.image];
  }
  shownDocument() {
    return null;
  }
  isImageSelectionActive() {
    return !!this.selectedSeries;
  }
  exitMpr() {
    this.mprController.active = false;
  }
  async setMprView(view) {
    this.mprController = { active: true, currentView: view };
  }
  async applyViewState({ sop, frame }) {
    this.image = this.selectedSeries.instances.findIndex((i) => i.sopInstanceUID === sop);
    this.selectedFrameIndex = frame - 1;
    return true;
  }
}

// One page with a window beside it, on screens "p" and "2".
function made({ refuse = [] } = {}) {
  const studies = { 1: study("1"), 9: study("9") };
  const surfaces = new Map();
  const grid = {
    surfaces,
    active: null,
    get controllers() {
      return [...surfaces.values()].flatMap((s) => s.controllers);
    },
    get activeController() {
      return this.active;
    },
    setActiveIndex(i) {
      this.active = this.controllers[i];
    },
    surfaceControllers: (id) => surfaces.get(id).controllers.slice(),
    setLayout(layout) {
      this.setSurfaceLayout("main", layout);
    },
    setSurfaceLayout(id, layout) {
      const s = surfaces.get(id);
      s.layout = layout;
      while (s.controllers.length < GRIDS[layout]) s.controllers.push(new Pane());
      s.controllers.length = GRIDS[layout];
      layoutState.changed();
    },
    async activateSeriesInPane(i, uid, index) {
      const pane = this.controllers[i];
      if (refuse.includes(uid)) throw new Error("Not shown: this may be a different patient");
      pane.empty();
      pane.userAssigned = true;
      pane.studyEntry = studies[uid];
      pane.selectedSeries = studies[uid].seriesList[index];
      pane.seriesIndex = index;
      layoutState.changed();
      await wait(5);
      pane.pictureShown = true;
      layoutState.changed();
    },
  };
  const hanging = {
    entry: studies[1],
    protocol: { id: "builtin:ct", name: "CT" },
    released: 0,
    generation: 0,
    release() {
      this.released += 1;
      this.generation += 1;
      this.protocol = null;
    },
  };
  const heard = [];
  const layoutState = new LayoutState({
    grid,
    hanging,
    surfaces: { primary: { id: "p" }, filled: () => [{ screen: { id: "2" }, id: "surface-1" }] },
    studyStore: { getOrLoadStudy: async (uid) => studies[uid] || Promise.reject(new Error("no such study")) },
    onChange: (state) => heard.push(state),
  });
  for (const id of ["main", "surface-1"]) {
    surfaces.set(id, { layout: null, controllers: [] });
    grid.setSurfaceLayout(id, "1x1");
  }
  grid.active = surfaces.get("main").controllers[0];
  return { layoutState, grid, hanging, heard };
}

test("the smallest grid that holds what was asked", () => {
  const grid = (rows, cols) => LayoutState.gridFor(rows, cols, Object.keys(GRIDS));
  assert.deepEqual(
    [[1, 1], [1, 2], [2, 1], [1, 5], [2, 3], [3, 1], [3, 3], [3, 4], [4, 1], [4, 4], [5, 5], [0, 0]].map(([r, c]) => grid(r, c)),
    ["1x1", "1x2", "2x2", "4x4", "2x3", "3x2", "3x3", "3x4", "4x4", "4x4", "4x4", "1x1"],
  );
});

test("a pane as data", () => {
  const pane = new Pane();
  const of = (changes) => LayoutState.paneState(Object.assign(pane, changes));
  assert.deepEqual(of({}), { view: "stack", state: "empty" });
  assert.deepEqual(of({ reservedMessage: "Looking for prior..." }), { view: "stack", state: "waiting" });
  // Kept dark, saying nothing, for a series that its protocol names and that is still to come (hanging-controller.js).
  assert.deepEqual(of({ reservedMessage: "", waitsForSeries: true }), { view: "stack", state: "waiting" });
  assert.deepEqual(of({ waitsForSeries: false }), { view: "stack", state: "empty" });
  assert.deepEqual(of({ reservedMessage: null, loadFailed: true }), { view: "stack", state: "failed" });
  const entry = study("1");
  const shown = { study: "1", series: "1.1", sop: "1.1.2", view: "stack" };
  assert.deepEqual(of({ studyEntry: entry, selectedSeries: entry.seriesList[0], image: 1, loadFailed: false }), { ...shown, state: "waiting" });
  assert.deepEqual(of({ pictureShown: true }), { ...shown, state: "ready" });
  assert.deepEqual(of({ loadFailed: true }), { ...shown, state: "failed" });
  // A file of several frames says which, from 0; a plane is of the whole series.
  assert.deepEqual(of({ loadFailed: false, selectedSeries: entry.seriesList[1], selectedFrameIndex: 3 }), {
    study: "1", series: "1.2", sop: "1.2.2", frame: 3, view: "stack", state: "ready",
  });
  assert.deepEqual(of({ mprController: { active: true, currentView: "oblique" } }), { study: "1", series: "1.2", view: "oblique", state: "ready" });
});

test("no screens before the study is laid out, then those that show it", () => {
  const { layoutState } = made();
  assert.deepEqual(layoutState.get(), { screens: [], active: { screenId: "p", pane: 0 } });
  layoutState.open();
  const empty = { rows: 1, cols: 1, panes: [{ view: "stack", state: "empty" }] };
  assert.deepEqual(layoutState.get(), {
    screens: [{ screenId: "p", ...empty }, { screenId: "2", ...empty }],
    active: { screenId: "p", pane: 0 },
    protocol: { id: "builtin:ct", name: "CT" },
  });
  layoutState.close();
});

test("set() waits for the study, lays out what is named, and says what it did", async () => {
  const { layoutState, hanging, grid } = made({ refuse: ["9"] });
  const { warn } = console;
  console.warn = () => {};
  const asked = layoutState.set({
    screens: [
      { screenId: "2", rows: 2, cols: 1, panes: [{ series: "1.2", sop: "1.2.2", frame: 4 }, { study: "1", series: "1.1", view: "coronal" }] },
      { screenId: "nobody's", rows: 3, cols: 3, panes: [] },
    ],
    active: { screenId: "2", pane: 2 },
  });
  await wait(20);
  assert.equal(hanging.released, 0);
  layoutState.open();
  const applied = await asked;
  assert.equal(hanging.released, 1);
  assert.equal(applied.protocol, undefined);
  assert.deepEqual(applied.active, { screenId: "2", pane: 2 });
  assert.deepEqual(applied.screens.map((s) => [s.screenId, s.rows, s.cols]), [["p", 1, 1], ["2", 2, 2]]);
  await wait(30);
  // Two rows of one, in a grid of two by two: the second is below the first.
  assert.deepEqual(layoutState.get().screens[1].panes, [
    { study: "1", series: "1.2", sop: "1.2.2", frame: 4, view: "stack", state: "ready" },
    { view: "stack", state: "empty" },
    { study: "1", series: "1.1", view: "coronal", state: "ready" },
    { view: "stack", state: "empty" },
  ]);
  // Another patient, a series that isn't there, a study that isn't.
  const refused = await layoutState.set({
    screens: [{ screenId: "p", rows: 1, cols: 3, panes: [{ study: "9", series: "9.1" }, { study: "1", series: "1.7" }, { study: "5", series: "5.1" }] }],
  });
  assert.deepEqual(refused.screens[0].panes, Array(3).fill({ view: "stack", state: "failed" }));
  assert.equal(grid.controllers.length, 7);
  await assert.rejects(layoutState.set({}), TypeError);
  layoutState.close();
  console.warn = warn;
});

test("one event for changes that come together, none when nothing is different", async () => {
  const { layoutState, grid, heard } = made();
  grid.setLayout("1x2");
  await wait(150);
  assert.equal(heard.length, 0, "nothing is laid out yet");
  layoutState.open();
  grid.setLayout("2x2");
  grid.setLayout("1x2");
  await wait(150);
  assert.equal(heard.length, 1);
  assert.deepEqual(heard[0], layoutState.get());
  layoutState.changed();
  await wait(150);
  assert.equal(heard.length, 1);
  grid.setActiveIndex(1);
  layoutState.changed();
  await wait(150);
  assert.deepEqual(heard[1].active, { screenId: "p", pane: 1 });
  grid.setLayout("2x2");
  layoutState.close();
  await wait(150);
  assert.equal(heard.length, 2, "nothing after close()");
});

test("what waits is told when the viewer closes or the study can't be opened", async () => {
  const closing = made().layoutState;
  const waits = closing.set({ screens: [] });
  closing.close();
  await assert.rejects(waits, { name: "AbortError" });
  await assert.rejects(closing.applyProtocol("builtin:one"), { name: "AbortError" });
  assert.deepEqual(closing.get().screens, []);
  const failing = made().layoutState;
  const asked = failing.set({ screens: [] });
  failing.fail(new Error("no such study"));
  await assert.rejects(asked, /no such study/);
});

test("session.on: every listener hears it, until it is taken off or the session is closed", async () => {
  const events = new SessionEvents();
  const told = () => new Promise((resolve) => setTimeout(resolve, 20)); // each listener runs by itself
  const heard = [];
  const { error, warn } = console;
  const said = [];
  console.error = (...args) => said.push(args.join(" "));
  console.warn = console.error;
  events.on("layout-changed", () => {
    throw new Error("a listener's own");
  });
  const off = events.on("layout-changed", (x) => heard.push(x));
  events.emit("layout-changed", 1);
  await told();
  off();
  events.emit("layout-changed", 2);
  await told();
  events.on("no-such-thing", () => {});
  assert.throws(() => events.on("layout-changed", null), TypeError);
  events.on("layout-changed", (x) => heard.push(x));
  events.close();
  events.emit("layout-changed", 3);
  await told();
  Object.assign(console, { error, warn });
  assert.deepEqual(heard, [1]);
  assert.equal(said.filter((s) => /a listener's own/.test(s)).length, 2);
  assert.ok(said.some((s) => /no-such-thing/.test(s)));
});
