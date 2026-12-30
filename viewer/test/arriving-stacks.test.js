"use strict";
// What a study of scans opens with while its images are still being listed, in any order: the real HangingController over the real
// StudyStore. The series are ranked by how many images they will have, no series is hung twice, and a pane keeps what it has.
const test = require("node:test");
const assert = require("node:assert/strict");
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0, trigger() {} });
require("../src/viewer/study-views.js");
const { StudyStore } = require("../src/viewer/study-store.js");
const { rankDiagnosticSeries, planHanging, BUILTIN_PROTOCOLS } = require("../src/viewer/hanging-protocol.js");
const { HangingController } = require("../src/viewer/hanging-controller.js");
const { ViewportGrid } = require("../src/viewer/viewport-grid.js");

let VC;
test.before(async () => { VC = await import("../src/core/viewer-core/index.js"); });

const STUDY = "1.2.70";
const MR = "1.2.840.10008.5.1.4.1.1.4";
const SC = "1.2.840.10008.5.1.4.1.1.7";
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const SERIES = [
  { n: 2, name: "PLAIN MASK", images: 6 }, { n: 3, name: "T1", images: 8 }, { n: 4, name: "DYNAMIC", images: 20 },
  { n: 5, name: "T2", images: 12 }, { n: 6, name: "COLOR MAP", images: 30, sopClass: SC },
].map((s) => ({ ...s, uid: `${STUDY}.${s.n}` }));

const row = (s, i) => ({
  StudyInstanceUID: STUDY, StudyDate: "20260601", StudyDescription: "MR BREAST", PatientID: "SYN-A", PatientBirthDate: "19700101",
  SeriesInstanceUID: s.uid, SeriesNumber: s.n, SeriesDescription: s.name, Modality: "MR", SOPInstanceUID: `${s.uid}.${i}`, SOPClassUID: s.sopClass || MR,
  InstanceNumber: i, Rows: 8, Columns: 8, PixelSpacing: "1\\1", ImageOrientationPatient: "1\\0\\0\\0\\1\\0", ImagePositionPatient: `0\\0\\${i}`, FrameOfReferenceUID: `${STUDY}.9`,
});

function shuffled(list, seed) {
  const out = list.slice();
  let x = seed * 2654435761 % 4294967296 || 1;
  for (let i = out.length - 1; i > 0; i -= 1) {
    x = (x * 1664525 + 1013904223) % 4294967296;
    const j = Math.floor((x / 4294967296) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function viewer(counts) {
  const rows = [];
  let isDone = false;
  const source = { wsReady: true, capabilities: [], can: () => false, wsRequest: async () => ({ metadata: VC.buildStudyMetadata(STUDY, rows.map((metadata) => ({ metadata }))) }) };
  const store = new StudyStore(source);
  const shown = [];
  const grid = {
    studyStore: store, controllers: [], layout: null, activeController: null, surfaces: new Map(), paneLink: { enabled: false, resetPaneLinks() {} },
    surfaceControllers: () => grid.controllers, setSurfaceCalibration() {}, refreshStudyText() {},
    setLayout(layout) {
      grid.layout = layout;
      grid.controllers = Array.from({ length: ViewportGrid.PANE_COUNT_BY_LAYOUT[layout] }, (_, i) => {
        shown[i] = [];
        return {
          $root: [{ ownerDocument: new EventTarget() }], studyEntry: null, seriesIndex: -1, selectedSeries: null, userAssigned: false, isReserved: false,
          mprController: { active: false, isVolumeRendering: () => false }, isMprAvailable: () => false,
          showReserved() { this.isReserved = true; }, clearReserved() { this.isReserved = false; },
        };
      });
    },
    async activateSeriesInPane(index, uid, seriesIndex) {
      const entry = await store.getOrLoadStudy(uid);
      const series = entry.seriesList[seriesIndex];
      shown[index].push(series.seriesDescription);
      Object.assign(grid.controllers[index], { isReserved: false, studyEntry: entry, seriesIndex, selectedSeries: series });
    },
  };
  const controller = new HangingController({
    grid, studyStore: store, store: { load: async () => [], list: () => [], on() {} },
    arriving: () => !isDone, seriesKnown: () => isDone, seriesCounts: () => (isDone ? null : counts),
  });
  const before = globalThis.document;
  globalThis.document = {
    addEventListener() {}, removeEventListener() {},
    dispatchEvent({ detail }) {
      const { seriesRemap } = detail || {};
      for (const c of grid.controllers) if (c.studyEntry && seriesRemap) c.seriesIndex = seriesRemap[c.seriesIndex] ?? -1;
      controller.remapStudySeries(STUDY, seriesRemap);
    },
  };
  return {
    shown, controller,
    async open(first) {
      rows.push(...first);
      const entry = await store.getOrLoadStudy(STUDY);
      await (await controller.open({ entry, protocols: Promise.resolve([]), related: null })).initial;
      controller.relatedSettled([]);
    },
    async give(more, done = false) {
      rows.push(...more);
      isDone = done;
      await store.reloadStudyMetadata(STUDY);
      controller.seriesArrived(store.getEntry(STUDY));
      await tick(1);
    },
    restore() { controller.close(); globalThis.document = before; },
  };
}

for (const isCounted of [true, false]) {
  for (let seed = 1; seed <= 12; seed += 1) {
    test(`images listed in any order: each pane has one series and no two the same (order ${seed}, ${isCounted ? "the counts are known" : "no counts"})`, async () => {
      const v = viewer(isCounted ? Object.fromEntries(SERIES.map((s) => [s.uid, s.images])) : null);
      try {
        const all = SERIES.map((s) => shuffled(Array.from({ length: s.images }, (_, i) => row(s, i + 1)), seed));
        await v.open(all.map(([one]) => one));
        const rest = shuffled(all.flatMap((list) => list.slice(1)), seed);
        for (let i = 0; i < rest.length; i += 9) await v.give(rest.slice(i, i + 9), i + 9 >= rest.length);
        const now = v.shown.map((list) => list.join(" then "));
        assert.equal(new Set(now).size, 4, now.join(", "));
        assert.ok(v.shown.every((list) => list.length === 1), now.join(", "));
        assert.ok(!now.includes("COLOR MAP"), "a color map saved as Secondary Capture comes after what was acquired");
        if (isCounted) assert.deepEqual(now, ["DYNAMIC", "T2", "T1", "PLAIN MASK"]);
      } finally {
        v.restore();
      }
    });
  }
}

test("stacks that are still arriving rank by how many images they will have, Secondary Capture after the rest", () => {
  const orientation = "1\\0\\0\\0\\1\\0";
  const s = (uid, imageCount, more = {}) => ({ seriesInstanceUID: uid, modality: "CT", imageCount, parallelStack: imageCount > 1, imageOrientation: orientation, sopClassUID: "1.2.840.10008.5.1.4.1.1.2", ...more });
  const list = [s("sc", 300, { sopClassUID: `${SC}.4` }), s("two", 2), s("one", 1), s("scout", 1, { imageOrientation: null }), s("report", 0, { modality: "SR" })];
  assert.deepEqual(rankDiagnosticSeries(list), [1, 2, 3, 0, 4]);
  assert.deepEqual(rankDiagnosticSeries(list, { two: 10, one: 50, scout: 90 }), [2, 1, 3, 0, 4]);
  assert.deepEqual(rankDiagnosticSeries([s("a", 5, { virtual: { part: 1 } }), s("b", 9)], { a: 50, b: 9 }), [1, 0], "a part of a series has what it has");
  const cine = (sopClassUID) => s("cine", 1, { sopClassUID, imageOrientation: null, instances: [{ numberOfFrames: 40 }] });
  assert.deepEqual(rankDiagnosticSeries([cine(`${SC}.2`), s("scout", 1, { imageOrientation: null })]), [0, 1], "one object of many frames ranks like any other");
});

test("a pane that names no series keeps the one of the last plan, also one that stands in for a prior", () => {
  const list = (...counts) => counts.map((imageCount, i) => ({ seriesInstanceUID: `s${i}`, modality: "MR", imageCount, parallelStack: true }));
  const protocol = BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:mr");
  const plan = (counts, held, prior = null) => planHanging({ protocol, current: { studyUid: "c", seriesList: list(...counts) }, prior, held });
  const indexes = (cells) => cells.map((cell) => cell.seriesIndex);
  const first = plan([3, 9, 5, 4]);
  assert.deepEqual(indexes(first), [1, 2, 3, 0]);
  assert.deepEqual(indexes(plan([30, 9, 5, 4, 99])), [4, 0, 1, 2]);
  assert.deepEqual(indexes(plan([30, 9, 5, 4, 99], first)), [1, 2, 3, 0]);
  const withPrior = plan([30, 9, 5, 4, 99], first, { studyUid: "p", seriesList: list(7) });
  assert.deepEqual([withPrior[3].study, withPrior[3].studyUid], ["prior", "p"], "the prior's own pane is the prior's once there is one");
});

test("a PET/CT opens with one stack of each, however many PETs there are and whatever came first", () => {
  const stack = (modality, imageCount, uid) => ({ modality, imageCount, seriesInstanceUID: uid, parallelStack: true, imageOrientation: "1\\0\\0\\0\\1\\0" });
  const protocol = BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:ct");
  const pets = [stack("PT", 213, "a"), stack("PT", 213, "b")];
  const plan = (seriesList, held = null, prior = null) => planHanging({ protocol, current: { studyUid: "1", seriesList }, prior, held });
  const shown = (list, answer) => answer.map((a) => (a.empty ? null : `${a.study === "prior" ? "prior " : ""}${list[a.seriesIndex].seriesInstanceUID}`));
  const all = [...pets, stack("CT", 175, "ct")];
  assert.deepEqual(shown(all, plan(all)), ["a", "ct"]);
  const first = plan(pets);
  assert.deepEqual(shown(pets, first), ["a", "b"], "no CT yet");
  assert.deepEqual(shown(all, plan(all, first)), ["a", "ct"], "it came");
  const cts = [stack("CT", 300, "thin"), stack("CT", 100, "thick"), stack("PT", 213, "pet")];
  assert.deepEqual(shown(cts, plan(cts)), ["thin", "pet"]);
  assert.deepEqual(shown(cts, plan(cts, plan(cts.slice(0, 2)))), ["thin", "pet"]);
  assert.deepEqual(shown(cts.slice(0, 2), plan(cts.slice(0, 2))), ["thin", "thick"], "a CT alone as before");
  // The prior's pane is the prior's.
  assert.equal(plan(all, null, { studyUid: "0", seriesList: [stack("PT", 100, "old")] })[1].study, "prior");
});

test("a radiotherapy dose isn't hung beside the scan, and is what opens when there is nothing else", () => {
  const dose = { modality: "RTDOSE", imageCount: 1, seriesInstanceUID: "dose" };
  const scans = [160, 80].map((imageCount) => ({ modality: "MR", imageCount, seriesInstanceUID: `mr${imageCount}`, parallelStack: true }));
  const plan = (seriesList) => planHanging({ protocol: BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:mr"), current: { studyUid: "1", seriesList }, prior: null });
  assert.deepEqual(plan([dose, ...scans]).map((a) => (a.empty ? null : a.seriesIndex)).filter((i) => i != null), [1, 2]);
  assert.equal(plan([dose])[0].seriesIndex, 0);
  const own = { ...BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:ct"), panes: [{ modality: "RTDOSE" }, {}] };
  const hung = planHanging({ protocol: own, current: { studyUid: "1", seriesList: [dose, ...scans] }, prior: null });
  assert.deepEqual([hung[0].seriesIndex, hung[1].seriesIndex], [0, 1], "a protocol that asks for it gets it");
});

test("a protocol that names a Secondary Capture gets it, however late it ranks, and with counts for none or some of the series", () => {
  const stack = (uid, imageCount, seriesDescription, sopClassUID = "1.2.840.10008.5.1.4.1.1.4") => ({ modality: "MR", imageCount, seriesInstanceUID: uid, seriesDescription, sopClassUID, parallelStack: true, imageOrientation: "1\\0\\0\\0\\1\\0" });
  const seriesList = [stack("big", 300, "t1"), stack("map", 60, "perfusion map", `${SC}.4`), stack("small", 40, "t2")];
  const protocol = { ...BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:ct"), panes: [{ descriptions: ["perfusion map"] }, {}] };
  for (const expected of [null, {}, { big: 300 }, { big: 300, map: 60, small: 40 }]) {
    const hung = planHanging({ protocol, current: { studyUid: "1", seriesList, expected }, prior: null });
    assert.deepEqual(hung.map((a) => a.seriesIndex), [1, 0], JSON.stringify(expected));
  }
});
