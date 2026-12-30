"use strict";
// Protocols for more than two studies (the current one, the prior and the baseline; a PET/CT, slides and an MR), and overlays of
// another study than the pane's: which studies are taken, and that the real HangingController hangs each in its own panes
// whatever order they are loaded in.
const test = require("node:test");
const assert = require("node:assert/strict");
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0, trigger() {} });
const { DV } = globalThis;
globalThis.DVDateFormat ||= { format: String };
require("../src/viewer/study-views.js");
const HP = require("../src/viewer/hanging-protocol.js");
require("../src/viewer/hanging-look.js");
const { HangingController } = require("../src/viewer/hanging-controller.js");
const { ViewportGrid } = require("../src/viewer/viewport-grid.js");

const VIEWS = [["R", "CC"], ["L", "CC"], ["R", "MLO"], ["L", "MLO"]];
const mgSeries = (uid) => VIEWS.map(([laterality, viewPosition], i) => ({ modality: "MG", laterality, viewPosition, seriesDescription: `${laterality} ${viewPosition}`, seriesInstanceUID: `${uid}.${i + 1}`, instances: [{}], imageCount: 1 }));
const ctSeries = (uid, modalities = ["CT"]) => modalities.map((modality, i) => ({ modality, seriesDescription: modality, seriesInstanceUID: `${uid}.${i + 1}`, instances: new Array(50).fill({}), imageCount: 50, parallelStack: true }));
const row = (uid, date, modalities, more = {}) => ({ studyInstanceUID: uid, studyDate: date, studyTime: "", studyDescription: "", modalities, bodyParts: [], ...more });
const mg = (uid, date) => row(uid, date, ["MG"], { bodyParts: ["BREAST"] });
const BASELINE = HP.BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:mg-baseline");

const NOW = mg("3", "20260601");
const PRIOR = mg("2", "20250601");
const MIDDLE = mg("1.5", "20240601");
const FIRST = mg("1", "20200601");

const uids = (rows) => rows.map((r) => r && r.studyInstanceUID);

test("the prior is the latest and the baseline the oldest; one study is never taken for both", () => {
  assert.deepEqual(uids(HP.companionsOf(BASELINE, NOW, [FIRST, MIDDLE, PRIOR, NOW])), [null, "2", "1"]);
  assert.deepEqual(uids(HP.companionsOf(BASELINE, NOW, [PRIOR])), [null, "2", null]);
  const second = { ...BASELINE, studies: [{ modalities: ["MG"] }, { prior: "oldest" }, { prior: 2 }] };
  assert.deepEqual(uids(HP.companionsOf(second, NOW, [FIRST, MIDDLE, PRIOR])), [null, "1", "1.5"], "in whatever order the rules are");
  // The baseline open: nothing is older.
  assert.deepEqual(uids(HP.companionsOf(BASELINE, FIRST, [NOW, PRIOR])), [null, null, null]);
});

test("a protocol for three studies is picked by itself only for a patient who has all three", () => {
  const mine = { ...BASELINE, id: "personal:b", scope: "personal", auto: true };
  assert.equal(HP.selectProtocol(NOW, [mine], [PRIOR, FIRST]).id, "personal:b");
  assert.equal(HP.selectProtocol(NOW, [mine], [PRIOR]).id, "builtin:mg");
  assert.equal(HP.selectProtocol(NOW, [mine], []).id, "builtin:mg");
});

test("three kinds of studies: whichever is open the panes keep their study", () => {
  const protocol = {
    name: "x", layout: "1x3", studies: [{ modalities: ["PT"] }, { modalities: ["SM"] }, { modalities: ["MR"] }],
    panes: [{ study: "current" }, { study: "prior" }, { study: "third", fuse: { modality: "PT", study: "current" } }],
  };
  const rows = [row("7", "20260301", ["CT", "PT"]), row("8", "20260305", ["SM"]), row("9", "20260201", ["MR"]), row("9.1", "20200201", ["MR"])];
  for (const [open, roles, fused] of [["7", ["current", "prior", "third"], "current"], ["8", ["prior", "current", "third"], "prior"], ["9", ["third", "prior", "current"], "third"]]) {
    const bound = HP.bindProtocol(protocol, rows.find((r) => r.studyInstanceUID === open), rows);
    assert.deepEqual(bound.protocol.panes.map((p) => p.study), roles, open);
    assert.equal(bound.protocol.panes[2].fuse.study, fused, open);
    const of = (role) => (role === "current" ? open : bound.companions[HP.HP_ROLES.indexOf(role)].studyInstanceUID);
    assert.deepEqual(roles.map(of), ["7", "8", "9"], open);
  }
});

test("a prior of a study that isn't the open one: of the PET/CT, with the slides open", () => {
  const protocol = { name: "x", layout: "1x3", studies: [{ modalities: ["PT"] }, { prior: 1 }, { modalities: ["SM"] }], panes: [{ study: "current" }, { study: "prior", sameAsPane: 0 }, { study: "third" }] };
  const rows = [row("7", "20260301", ["CT", "PT"]), row("6", "20250301", ["CT", "PT"]), row("8", "20260305", ["SM"])];
  const bound = HP.bindProtocol(protocol, rows[2], rows);
  assert.deepEqual(bound.protocol.panes.map((p) => p.study), ["third", "prior", "current"]);
  assert.deepEqual(uids(bound.companions), [null, "6", "7"]);
  const list = (uid) => ({ studyUid: uid, seriesList: ctSeries(uid, ["CT", "PT"]) });
  const plan = HP.planHanging({ protocol: bound.protocol, current: { studyUid: "8", seriesList: [{ modality: "SM", slide: {}, seriesInstanceUID: "8.1", imageCount: 1 }] }, prior: list("6"), others: { third: list("7") } });
  assert.deepEqual(plan.map((a) => a.studyUid), ["7", "6", "8"], "the prior follows a pane of the third study");
});

test("on one window the baseline is above the prior, and the prior above the current study", () => {
  const list = (r) => ({ studyUid: r.studyInstanceUID, seriesList: mgSeries(r.studyInstanceUID) });
  const { fit, sections } = HP.planSections({ protocol: BASELINE, sectionCount: 1, current: list(NOW), prior: list(PRIOR), others: { third: list(FIRST) }, currentOnMain: true });
  assert.equal(fit.sections[0].layout, "3x4");
  assert.deepEqual(sections[0].map((a) => a.studyUid), [..."1111", ..."2222", ..."3333"]);
  assert.deepEqual(sections[0].map((a) => a.seriesIndex), [0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3]);
  const three = HP.planSections({ protocol: BASELINE, sectionCount: 3, current: list(NOW), prior: "pending", others: { third: null } });
  assert.deepEqual(three.sections.map((cells) => cells[0]).slice(1), [{ pending: true }, { empty: true, missing: true, study: "third" }]);
});

// ---- the controller ----

// rows: the patient's studies, the first one open. load(uid) says when a study is there: resolve(uid) or reject(uid, error).
function viewer({ rows, lists, protocol, named = false }) {
  const waiting = new Map();
  const entries = new Map(rows.map((r) => [r.studyInstanceUID, {
    studyInstanceUID: r.studyInstanceUID, loaded: true, seriesList: lists[r.studyInstanceUID],
    metadata: { StudyInstanceUID: r.studyInstanceUID, StudyDate: r.studyDate, StudyDescription: r.studyDescription, PatientID: "SYN-A", PatientBirthDate: "19700101", Modality: r.modalities[0], series: [] },
  }]));
  const open = rows[0].studyInstanceUID;
  const loaded = new Set([open]);
  const store = {
    getEntry: (uid) => (loaded.has(uid) ? entries.get(uid) : null),
    getOrLoadStudy: (uid) => (loaded.has(uid) ? Promise.resolve(entries.get(uid)) : new Promise((resolve, reject) => waiting.set(uid, { resolve, reject }))),
  };
  const shown = [];
  const said = [];
  const pane = (_, index) => {
    shown[index] = [];
    return {
      studyEntry: null, seriesIndex: -1, userAssigned: false, reservedMessage: null, instead: null,
      mprController: { active: false, isVolumeRendering: () => false },
      isMprAvailable: () => false, isVolumeRenderingAvailable: () => false,
      get isReserved() { return this.reservedMessage != null; },
      showReserved(message) { Object.assign(this, { studyEntry: null, seriesIndex: -1, reservedMessage: message, instead: null }); },
      showInstead(message) { Object.assign(this, { studyEntry: null, seriesIndex: -1, reservedMessage: null, instead: message }); },
      clearReserved() { this.reservedMessage = null; },
    };
  };
  const heard = new Set();
  const grid = {
    source: named ? { related() {} } : {}, studyStore: store, controllers: [], layout: null, activeController: null, surfaces: new Map(),
    paneLink: { enabled: false, resetPaneLinks() {}, registry: { onChange(run) { heard.add(run); return () => heard.delete(run); } } },
    surfaceControllers: () => grid.controllers, setSurfaceCalibration() {}, refreshStudyText() {},
    setLayout(layout) { Object.assign(grid, { layout, controllers: Array.from({ length: ViewportGrid.PANE_COUNT_BY_LAYOUT[layout] }, pane) }); },
    async activateSeriesInPane(index, studyUid, seriesIndex) {
      shown[index].push(studyUid);
      Object.assign(grid.controllers[index], { studyEntry: entries.get(studyUid), seriesIndex, reservedMessage: null, instead: null });
    },
  };
  const controller = new HangingController({ grid, studyStore: store, setStatus: (text) => said.push(text), store: { load: async () => [], list: () => [], on() {} } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return {
    controller, grid, shown, said, waiting, settle, heard,
    async open() {
      await controller.open({ entry: entries.get(open), protocols: Promise.resolve([]) });
      controller.relatedSettled(rows);
      controller.pick(protocol);
      await settle();
    },
    async come(uid) {
      loaded.add(uid);
      waiting.get(uid).resolve(entries.get(uid));
      await settle();
    },
    async refuse(uid) {
      waiting.get(uid).reject(Object.assign(new Error("not yours"), { code: "DV_ACCESS_DENIED" }));
      await settle();
    },
    async registered() {
      for (const run of [...heard]) run();
      await settle();
    },
    studies: () => grid.controllers.map((c) => (c.studyEntry ? c.studyEntry.studyInstanceUID : c.isReserved ? "waits" : c.instead ? "says" : "empty")).join(" "),
  };
}
const mgLists = (rows) => Object.fromEntries(rows.map((r) => [r.studyInstanceUID, mgSeries(r.studyInstanceUID)]));
const four = (what) => Array(4).fill(what).join(" ");

for (const order of [["2", "1"], ["1", "2"]]) {
  test(`the prior and the baseline each come to their own panes, in the order ${order}`, async () => {
    const rows = [NOW, PRIOR, MIDDLE, FIRST];
    const v = viewer({ rows, lists: mgLists(rows), protocol: BASELINE });
    await v.open();
    assert.equal(v.grid.layout, "3x4");
    assert.equal(v.studies(), [four("waits"), four("waits"), four("3")].join(" "));
    assert.deepEqual([...v.waiting.keys()].sort(), ["1", "2"], "the one in between isn't loaded");
    await v.come(order[0]);
    assert.equal(v.studies(), [four(order[0] === "1" ? "1" : "waits"), four(order[0] === "2" ? "2" : "waits"), four("3")].join(" "));
    await v.come(order[1]);
    assert.equal(v.studies(), [four("1"), four("2"), four("3")].join(" "));
    assert.ok(v.shown.every((list) => list.length === 1), "no pane showed anything else meanwhile");
    v.controller.close();
  });
}

test("a patient with one prior: the baseline's panes say that there is no other, and show nothing else", async () => {
  const rows = [NOW, PRIOR];
  const v = viewer({ rows, lists: mgLists(rows), protocol: BASELINE });
  await v.open();
  await v.come("2");
  assert.equal(v.studies(), [four("says"), four("2"), four("3")].join(" "));
  assert.equal(v.grid.controllers[0].instead, "This patient has no further prior study for this pane");
  v.controller.close();
});

test("the host refuses the prior: the next one takes its place, also where that was on screen as the baseline", async () => {
  const rows = [NOW, PRIOR, FIRST];
  const v = viewer({ rows, lists: mgLists(rows), protocol: BASELINE, named: true });
  await v.open();
  await v.come("1");
  assert.equal(v.studies(), [four("1"), four("waits"), four("3")].join(" "));
  await v.refuse("2");
  assert.equal(v.studies(), [four("says"), four("1"), four("3")].join(" "));
  assert.match(v.grid.controllers[0].instead, /no further prior study[^]*can't be shown: not yours/);
  v.controller.close();
});

test("from three studies to the usual protocol and back: the prior that both have isn't loaded again", async () => {
  const rows = [NOW, PRIOR, FIRST];
  const v = viewer({ rows, lists: mgLists(rows), protocol: BASELINE });
  await v.open();
  await v.come("2");
  await v.come("1");
  v.waiting.clear();
  v.controller.pick(HP.BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:mg"));
  await v.settle();
  assert.equal(v.studies(), [four("2"), four("3")].join(" "));
  v.controller.pick(BASELINE);
  await v.settle();
  assert.equal(v.studies(), [four("1"), four("2"), four("3")].join(" "));
  assert.equal(v.waiting.size, 0);
  v.controller.close();
});

// ---- overlays of another study ----

const PET_OVER = {
  id: "personal:f", name: "x", scope: "personal", layout: "1x2", link: false, match: {}, studies: [{ modalities: ["CT"] }],
  panes: [{ study: "current", modality: "CT", fuse: { modality: "PT", study: "prior" } }, { study: "prior", modality: "CT" }],
};
// PaneFusion with the pair registered or not (`state.isRegistered`).
function withFusion(run) {
  return async () => {
    const before = DV.PaneFusion;
    const state = { isRegistered: true, started: [], refused: [] };
    const of = new Map();
    DV.PaneFusion = {
      overlayRefusal: () => null,
      for(controller) {
        if (!of.has(controller)) {
          of.set(controller, {
            overlay: null, _transformFor: () => (state.isRegistered ? {} : null),
            async startOverlay(entry, seriesInfo) {
              if (!state.isRegistered) return void state.refused.push(entry.studyInstanceUID);
              this.overlay = { studyEntry: entry, seriesInfo };
              state.started.push(`${entry.studyInstanceUID} ${seriesInfo.modality}`);
            },
          });
        }
        return of.get(controller);
      },
    };
    const rows = [row("5", "20260601", ["CT"], { bodyParts: ["CHEST"] }), row("4", "20250601", ["CT", "PT"], { bodyParts: ["CHEST"] })];
    const v = viewer({ rows, lists: { 5: ctSeries("5"), 4: ctSeries("4", ["CT", "PT"]) }, protocol: PET_OVER });
    try {
      await run(v, state);
    } finally {
      v.controller.close();
      DV.PaneFusion = before;
    }
  };
}

test("the prior's PET over today's CT comes with the prior, on the pane that shows already", withFusion(async (v, state) => {
  await v.open();
  assert.equal(v.studies(), "5 waits");
  assert.deepEqual(state.started, []);
  await v.come("4");
  assert.equal(v.studies(), "5 4");
  assert.deepEqual(state.started, ["4 PT"]);
  assert.equal(v.shown[0].length, 1, "the pane isn't loaded again");
}));

test("two studies that aren't registered yet: with Link on the overlay waits, and comes with the registration", withFusion(async (v, state) => {
  state.isRegistered = false;
  v.grid.paneLink.enabled = true;
  await v.open();
  await v.come("4");
  assert.deepEqual([state.started, state.refused], [[], []], "nothing is said while the viewer registers them by itself");
  await v.registered();
  assert.deepEqual(state.started, []);
  state.isRegistered = true;
  await v.registered();
  assert.deepEqual(state.started, ["4 PT"]);
  assert.equal(v.heard.size, 0);
}));

test("with Link off the reader is told at once; a pane that the reader filled meanwhile gets no overlay", withFusion(async (v, state) => {
  state.isRegistered = false;
  await v.open();
  await v.come("4");
  assert.deepEqual(state.refused, ["4"]);
  v.grid.controllers[0].userAssigned = true;
  state.isRegistered = true;
  await v.registered();
  assert.deepEqual(state.started, []);
  assert.equal(v.heard.size, 0);
}));
