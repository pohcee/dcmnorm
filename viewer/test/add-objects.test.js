// source.addObjects (WasmSource) and StudyStore.reloadStudyMetadata: a saved object joins the open study at once.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0 }); // the cache ring is not on this page
const path = require("node:path");
require("../src/viewer/study-views.js"); // DV.eachPane

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, files, StudyStore;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
  files = F.makeLocalFixtures(wasm);
  StudyStore = require("../src/viewer/study-store.js").StudyStore;
});

// The node env reads bytes synchronously (the worker uses FileReaderSync): the source's `new Blob([bytes])` becomes a MemBlob.
function withMemBlobs(source) {
  const add = source.addObjects.bind(source);
  source.addObjects = async (objects) => {
    const Real = globalThis.Blob;
    globalThis.Blob = class extends F.MemBlob {
      constructor(parts) {
        super(parts[0]);
      }
    };
    try {
      return await add(objects);
    } finally {
      globalThis.Blob = Real;
    }
  };
  return source;
}

async function openAlpha() {
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm) })),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  return withMemBlobs(source);
}

// A minimal GSPS for the first CT of `studyUid`'s patient (facts from that study's CT header).
function gsps(facts, label = "FINDINGS") {
  const sop = C.randomUid();
  const series = C.randomUid();
  const ds = C.baseDataset({ facts, sopClass: C.SOP_CLASS.GSPS || "1.2.840.10008.5.1.4.1.1.11.1", sopInstanceUid: sop, seriesInstanceUid: series, series: { modality: "PR", description: "Viewer annotations", number: "999" }, instanceNumber: 1, now: new Date("2026-12-12T01:02:03Z") });
  ds["00700080"] = C.el("CS", label);
  C.privateMarker(ds, { user: "u", set: "gsps", supersedes: [], savedAt: "2026-12-12T00:00:00Z" });
  return { obj: E.encodeObject({ kind: "gsps", dataset: ds, sopInstanceUid: sop, seriesInstanceUid: series }), sop, series };
}

const factsOf = (study) => {
  const f = files.find((x) => x.study === study && x.kind === "dicom");
  return C.studyFacts(JSON.parse(wasm.readJson(f.bytes)));
};

const sopsOf = (metadata) => metadata.series.flatMap((s) => s.instances.map((i) => i.SOPInstanceUID));

test("adds a saved object", async () => {
  const source = await openAlpha();
  assert.ok(source.can("addObjects"));
  const before = await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 });
  const { obj, sop, series } = gsps(factsOf(F.STUDY_A1));
  const out = await source.addObjects([obj]);
  assert.deepEqual(out, { added: [sop], skipped: [], failed: [] });
  const after = await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 });
  const s = after.metadata.series.find((x) => x.SeriesInstanceUID === series);
  assert.ok(s, "the new series is listed");
  assert.deepEqual(s.instances.map((i) => i.SOPInstanceUID), [sop]);
  const was = sopsOf(before.metadata);
  assert.deepEqual(sopsOf(after.metadata).filter((x) => x !== sop).sort(), was.slice().sort());
  source.close();
});

test("an added object that is given up leaves the study, what was opened stays", async () => {
  const source = await openAlpha();
  const list = async () => sopsOf((await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 })).metadata).sort();
  const before = await list();
  const { obj, sop } = gsps(factsOf(F.STUDY_A1));
  await source.addObjects([obj]);
  source.dropObjects(F.STUDY_A1, [sop, before[0], "9.9.9"]);
  source.dropObjects("1.2.3", [sop]);
  assert.deepEqual(await list(), before);
  assert.deepEqual((await source.addObjects([obj])).added, [sop], "and can be added again");
  source.close();
});

test("the last object of its modality that is given up takes the modality from the study's summary", async () => {
  const source = await openAlpha();
  const modalities = () => [...source.studies().find((s) => s.studyUid === F.STUDY_A1).modalities].sort();
  const before = modalities();
  const [one, two] = [gsps(factsOf(F.STUDY_A1)), gsps(factsOf(F.STUDY_A1))];
  await source.addObjects([one.obj, two.obj]);
  assert.deepEqual(modalities(), [...before, "PR"].sort());
  source.dropObjects(F.STUDY_A1, [one.sop]);
  assert.deepEqual(modalities(), [...before, "PR"].sort(), "there is another one");
  source.dropObjects(F.STUDY_A1, [two.sop]);
  assert.deepEqual(modalities(), before);
  source.close();
});

test("no id collision with the open index", async () => {
  const source = await openAlpha();
  const texture = (sop, frameIndex = 0) => source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: sop, frameIndex });
  const sops = { ct1: `${F.STUDY_A1}.1.1`, ct2: `${F.STUDY_A1}.1.2`, mr: `${F.STUDY_A1}.2.1` };
  const read = async () => ({ ct1: await texture(sops.ct1), ct2: await texture(sops.ct2), mr1: await texture(sops.mr, 1), mr2: await texture(sops.mr, 2) });
  const before = await read();
  assert.notDeepEqual(Buffer.from(before.ct1.dataBytes), Buffer.from(before.ct2.dataBytes), "the two CTs differ");
  const { obj, sop } = gsps(factsOf(F.STUDY_A1));
  await source.addObjects([obj]);
  source._lru.clear();
  const after = await read();
  for (const key of Object.keys(before)) F.assertBytesEqual(Buffer.from(after[key].dataBytes), Buffer.from(before[key].dataBytes), `${key} still decodes its own bytes`);
  // the added instance reads its own bytes, once, through the merged index
  const meta = await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 });
  assert.ok(sopsOf(meta.metadata).includes(sop));
  const added = source._index.studies.get(F.STUDY_A1).instances.filter((i) => i.sop === sop);
  assert.equal(added.length, 1);
  assert.match(added[0].id, /^added-1-/);
  F.assertBytesEqual(Buffer.from(added[0].readable.file.bytes), Buffer.from(obj.bytes), "bytes differ");
  const ids = source._index.studies.get(F.STUDY_A1).instances.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, "instance ids are unique");
  source.close();
});

test("failed objects are reported, not folded into skipped", async () => {
  const source = await openAlpha();
  const { obj, sop } = gsps(factsOf(F.STUDY_A1));
  const broken = { ...obj, sopInstanceUid: "9.9.9", suggestedPath: "dcmnorm-viewer/x/9.9.9.dcm", bytes: obj.bytes.slice(0, obj.bytes.length - 40) };
  const junk = { ...obj, sopInstanceUid: "8.8.8", suggestedPath: "dcmnorm-viewer/x/8.8.8.dcm", bytes: new TextEncoder().encode("not dicom at all") };
  const out = await source.addObjects([obj, broken, junk]);
  assert.deepEqual(out.added, [sop]);
  assert.deepEqual(out.skipped, []);
  assert.deepEqual(out.failed.map((f) => f.sopInstanceUid).sort(), ["8.8.8", "9.9.9"]);
  assert.ok(out.failed.every((f) => typeof f.reason === "string" && f.reason));
  const again = await source.addObjects([obj]);
  assert.deepEqual(again, { added: [], skipped: [{ sopInstanceUid: sop, reason: "present" }], failed: [] });
  source.close();
});

test("re-add is a no-op", async () => {
  const source = await openAlpha();
  const { obj, sop } = gsps(factsOf(F.STUDY_A1));
  assert.deepEqual((await source.addObjects([obj])).added, [sop]);
  const count = source._index.studies.get(F.STUDY_A1).instances.length;
  assert.deepEqual((await source.addObjects([obj])).added, []);
  assert.equal(source._index.studies.get(F.STUDY_A1).instances.length, count);
  source.close();
});

test("other study skipped", async () => {
  const source = await openAlpha();
  const { obj } = gsps(factsOf(F.STUDY_B1));
  const count = source._index.studies.get(F.STUDY_A1).instances.length;
  const out = await source.addObjects([obj]);
  assert.deepEqual(out.added, []);
  assert.equal(out.skipped.length, 1);
  assert.equal(out.skipped[0].reason, "other_study");
  assert.equal(source._index.studies.get(F.STUDY_A1).instances.length, count);
  source.close();
});

// Hand-written studies.metadata: CT series (image rank 0) by SeriesNumber.
const ctSeries = (uid, number, sops) => ({
  SeriesInstanceUID: uid, SeriesNumber: number, SeriesDescription: `S${number}`, Modality: "CT",
  instances: sops.map((sop, i) => ({ SOPInstanceUID: sop, SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", Rows: 8, Columns: 8, InstanceNumber: i + 1 })),
});
const studyMeta = (...series) => ({ StudyInstanceUID: "1.2.3", Modality: "CT", series });

test("reloadStudyMetadata keeps series identity and remaps positions when a new series sorts first", async () => {
  const s2 = ctSeries("1.2.3.2", 2, ["1.2.3.2.1", "1.2.3.2.2"]);
  const s3 = ctSeries("1.2.3.3", 3, ["1.2.3.3.1"]);
  const s1 = ctSeries("1.2.3.1", 1, ["1.2.3.1.1"]); // sorts ahead of both
  let n = 0;
  const metas = [studyMeta(s2, s3), studyMeta(s1, s2, s3)];
  const source = { wsReady: true, wsRequest: async () => ({ metadata: metas[Math.min(n++, 1)] }), can: () => false };
  const events = [];
  const prev = globalThis.document;
  globalThis.document = { dispatchEvent: (e) => events.push(e) };
  try {
    const store = new StudyStore(source, {});
    const entry = await store.getOrLoadStudy("1.2.3");
    assert.deepEqual(entry.seriesList.map((s) => s.seriesInstanceUID), ["1.2.3.2", "1.2.3.3"]);
    const [viewed, other] = entry.seriesList;
    entry.selection = { seriesIndex: 1, imageIndex: 0, frameIndex: 0 };
    entry.visibleSeries = [1, 0];
    store.enqueueSingleSeriesPrefetch(entry, 1);
    store.enqueueSingleSeriesPrefetch(entry, 0);
    assert.ok(store.queue.some((t) => t.seriesIndex === 1 && t.seriesInstanceUID === "1.2.3.3"));
    const thumbBefore = store.getCacheStateForSeriesThumbnail(other);
    store.markThumbnailCached(other);

    const out = await store.reloadStudyMetadata("1.2.3");
    assert.equal(out, entry);
    assert.equal(store.getEntry("1.2.3"), entry);
    assert.deepEqual(entry.seriesList.map((s) => s.seriesInstanceUID), ["1.2.3.1", "1.2.3.2", "1.2.3.3"]);
    assert.equal(entry.seriesList[1], viewed, "the viewed series keeps its object");
    assert.equal(entry.seriesList[2], other);
    assert.equal(entry.selection.seriesIndex, 2, "the selection still names the series it did");
    assert.equal(entry.seriesList[entry.selection.seriesIndex], other);
    assert.deepEqual(entry.visibleSeries, [2, 1]);
    for (const task of store.queue) assert.equal(entry.seriesList[task.seriesIndex].seriesInstanceUID, task.seriesInstanceUID, "queued tasks follow their series");
    assert.equal(entry.seriesList.indexOf(other), 2);
    // cache progress: kept state renumbered, new series registered
    const group = store.studyCacheGroups.get("1.2.3");
    assert.deepEqual(group.seriesOrder.map((s) => s.seriesIndex), [0, 1, 2]);
    assert.equal(store.getCacheStateForSeriesThumbnail(other), thumbBefore, "unchanged series keeps its cache state");
    assert.ok(store.getCacheStateForSeriesThumbnail(entry.seriesList[0]), "the new series is registered");
    assert.ok(store.queue.some((t) => t.seriesInstanceUID === "1.2.3.1"), "the new series is queued for prefetch");
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "dv:study-metadata-changed");
    assert.equal(events[0].detail.studyInstanceUID, "1.2.3");
    assert.deepEqual(events[0].detail.seriesRemap, [1, 2]);
  } finally {
    globalThis.document = prev;
  }
});

test("reloadStudyMetadata with an added instance updates that series in place", async () => {
  const before = ctSeries("1.2.3.1", 1, ["1.2.3.1.1"]);
  const after = ctSeries("1.2.3.1", 1, ["1.2.3.1.1", "1.2.3.1.2"]);
  let n = 0;
  const source = { wsReady: true, wsRequest: async () => ({ metadata: studyMeta(n++ === 0 ? before : after) }), can: () => false };
  const prev = globalThis.document;
  globalThis.document = { dispatchEvent() {} };
  try {
    const store = new StudyStore(source, { headless: true });
    const entry = await store.getOrLoadStudy("1.2.3");
    const series = entry.seriesList[0];
    await store.reloadStudyMetadata("1.2.3");
    assert.equal(entry.seriesList[0], series);
    assert.equal(series.instances.length, 2);
  } finally {
    globalThis.document = prev;
  }
});

// A saved GSPS adds a PR series that sorts AHEAD of the CT series under the active presentation state.
test("a new PR series sorting first: panes' active presentation state and fused overlay follow their series", async () => {
  const { ViewportGrid } = require("../src/viewer/viewport-grid.js");
  const pr = (uid, number, sops) => ({
    SeriesInstanceUID: uid, SeriesNumber: number, SeriesDescription: `PR${number}`, Modality: "PR",
    instances: sops.map((sop) => ({ SOPInstanceUID: sop, SOPClassUID: "1.2.840.10008.5.1.4.1.1.11.1", InstanceNumber: 1 })),
  });
  const ct = (uid, number, sops) => ({
    SeriesInstanceUID: uid, SeriesNumber: number, SeriesDescription: `CT${number}`, Modality: "CT",
    instances: sops.map((sop) => ({ SOPInstanceUID: sop, SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", Rows: 8, Columns: 8, InstanceNumber: 1 })),
  });
  const ctA = ct("1.2.3.1", 1, ["1.2.3.1.1"]);
  const ctB = ct("1.2.3.2", 2, ["1.2.3.2.1"]);
  const old = pr("1.2.3.8", 8, ["1.2.3.8.1"]);
  const fresh = pr("1.2.3.7", 7, ["1.2.3.7.1"]); // image rank < PR rank, PR 7 < PR 8: sorts ahead of `old` only
  let n = 0;
  const metas = [studyMeta(ctA, ctB, old), studyMeta(ctA, ctB, fresh, old)];
  const source = { wsReady: true, wsRequest: async () => ({ metadata: metas[Math.min(n++, 1)] }), can: () => false };
  const events = [];
  const prev = globalThis.document;
  globalThis.document = { dispatchEvent: (e) => events.push(e) };
  try {
    const store = new StudyStore(source, { headless: true });
    const entry = await store.getOrLoadStudy("1.2.3");
    assert.deepEqual(entry.seriesList.map((s) => s.seriesInstanceUID), ["1.2.3.1", "1.2.3.2", "1.2.3.8"]);
    const [seriesA, , oldPr] = entry.seriesList;
    const overlay = { seriesInfo: entry.seriesList[1] };
    const controller = {
      studyEntry: entry, selectedSeries: seriesA, seriesIndex: 0,
      activePresentationStateSeriesIndex: 2, // the PR series now at index 2
      _fusion: { overlay },
    };
    const grid = { controllers: [controller], _recomputeStudyVisibility() {}, _updateThumbnailHighlights() {} };
    await store.reloadStudyMetadata("1.2.3");
    assert.deepEqual(entry.seriesList.map((s) => s.seriesInstanceUID), ["1.2.3.1", "1.2.3.2", "1.2.3.7", "1.2.3.8"]);
    const { seriesRemap } = events[0].detail;
    ViewportGrid.prototype.reindexStudySeries.call(grid, "1.2.3", seriesRemap);
    assert.equal(controller.activePresentationStateSeriesIndex, 3, "still the old PR series");
    assert.equal(entry.seriesList[controller.activePresentationStateSeriesIndex], oldPr);
    assert.equal(controller.seriesIndex, 0);
    assert.equal(entry.seriesList[1], overlay.seriesInfo, "the fused overlay's series is still in the list, same object");
    // a state whose series is gone is cleared
    controller.activePresentationStateSeriesIndex = 9;
    ViewportGrid.prototype.reindexStudySeries.call(grid, "1.2.3", seriesRemap);
    assert.equal(controller.activePresentationStateSeriesIndex, null);
    // without the remap it would have named the new, different PR series
    assert.equal(entry.seriesList[2].seriesInstanceUID, "1.2.3.7");
  } finally {
    globalThis.document = prev;
  }
});

test("the same SOP twice in one batch: the second is skipped as a duplicate", async () => {
  const source = await openAlpha();
  const { obj, sop } = gsps(factsOf(F.STUDY_A1));
  const out = await source.addObjects([obj, { ...obj }]);
  assert.deepEqual(out, { added: [sop], skipped: [{ sopInstanceUid: sop, reason: "duplicate" }], failed: [] });
  source.close();
});

// Re-applying a plan after a reload with a series sorting ahead keeps the right series (hanging controller, auto-fill).
test("positional holders follow their series after a reload: hanging plans of every window, auto-fill", async () => {
  const { HangingController } = require("../src/viewer/hanging-controller.js");
  const { ViewportGrid } = require("../src/viewer/viewport-grid.js");
  const ct = (uid, number) => ({
    SeriesInstanceUID: uid, SeriesNumber: number, SeriesDescription: `CT${number}`, Modality: "CT",
    instances: [{ SOPInstanceUID: `${uid}.1`, SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", Rows: 8, Columns: 8, InstanceNumber: 1 }],
  });
  const [c2, c3, c4] = [ct("1.2.3.2", 2), ct("1.2.3.3", 3), ct("1.2.3.4", 4)];
  const c1 = ct("1.2.3.1", 1); // the added series, sorting first
  let n = 0;
  const metas = [studyMeta(c2, c3, c4), studyMeta(c1, c2, c3, c4)];
  const source = { wsReady: true, wsRequest: async () => ({ metadata: metas[Math.min(n++, 1)] }), can: () => false };
  const events = [];
  const prev = globalThis.document;
  globalThis.document = { dispatchEvent: (e) => events.push(e) };
  try {
    const store = new StudyStore(source, { headless: true });
    const entry = await store.getOrLoadStudy("1.2.3");
    const uidAt = (i) => entry.seriesList[i].seriesInstanceUID;
    assert.deepEqual(entry.seriesList.map((s) => s.seriesInstanceUID), ["1.2.3.2", "1.2.3.3", "1.2.3.4"]);

    const activated = [];
    const grid = {
      controllers: [],
      activateSeriesInPane: async (paneIndex, studyUid, seriesIndex) => { activated.push({ paneIndex, studyUid, seriesIndex }); },
    };
    const hc = Object.create(HangingController.prototype);
    Object.assign(hc, {
      grid, generation: 0, _taken: new WeakMap(), entry, activeSeriesIndex: 1, priorEntry: null, priorStudy: null,
      mainPlan: [
        { studyUid: "1.2.3", study: "current", seriesIndex: 0, fuse: { seriesIndex: 2 } },
        { studyUid: "1.2.3", study: "current", seriesIndex: 1 },
        { studyUid: "other", study: "prior", seriesIndex: 1 },
      ],
      secondaryPlans: [{ layout: "1x1", assignments: [{ studyUid: "1.2.3", study: "current", seriesIndex: 2 }] }],
    });
    const pane = { studyEntry: entry, selectedSeries: entry.seriesList[1], seriesIndex: 1, destroyed: false, autoFillSeriesIndex: 2 };
    const gridForReindex = { controllers: [pane], _recomputeStudyVisibility() {}, _updateThumbnailHighlights() {} };

    await store.reloadStudyMetadata("1.2.3");
    const { seriesRemap } = events[0].detail;
    assert.deepEqual(seriesRemap, [1, 2, 3]);
    hc.remapStudySeries("1.2.3", seriesRemap);
    ViewportGrid.prototype.reindexStudySeries.call(gridForReindex, "1.2.3", seriesRemap);

    // hanging: the plan still names the same series, other studies' cells are untouched
    assert.equal(hc.activeSeriesIndex, 2);
    assert.equal(uidAt(hc.mainPlan[0].seriesIndex), "1.2.3.2");
    assert.equal(uidAt(hc.mainPlan[0].fuse.seriesIndex), "1.2.3.4");
    assert.equal(uidAt(hc.mainPlan[1].seriesIndex), "1.2.3.3");
    assert.equal(hc.mainPlan[2].seriesIndex, 1);
    assert.equal(uidAt(hc.secondaryPlans[0].assignments[0].seriesIndex), "1.2.3.4");
    // a re-apply: the pane already showing the planned series is left alone; another gets the remapped index
    const showing = { studyEntry: entry, seriesIndex: pane.seriesIndex, destroyed: false, mprController: { active: false } };
    assert.equal(uidAt(showing.seriesIndex), "1.2.3.3");
    await hc._apply(showing, hc.mainPlan[1], 0);
    assert.deepEqual(activated, [], "no reload of a series the pane shows");
    const elsewhere = { studyEntry: entry, seriesIndex: 0, destroyed: false, mprController: { active: false } };
    await hc._apply(elsewhere, hc.mainPlan[0], 0);
    assert.equal(activated.length, 1);
    assert.equal(uidAt(activated[0].seriesIndex), "1.2.3.2", "the stale index would have loaded the added series");
    // auto-fill target
    assert.equal(uidAt(pane.autoFillSeriesIndex), "1.2.3.4");
    // a vanished series: the cell is emptied, the overlay dropped
    hc.mainPlan = [{ studyUid: "1.2.3", seriesIndex: 0 }, { studyUid: "1.2.3", seriesIndex: 1, fuse: { seriesIndex: 0 } }];
    hc.remapStudySeries("1.2.3", [-1, 0, 1, 2]);
    assert.deepEqual(hc.mainPlan[0], { empty: true });
    assert.deepEqual(hc.mainPlan[1], { studyUid: "1.2.3", seriesIndex: 0 });
  } finally {
    globalThis.document = prev;
  }
});

// A slide's layout job started before an addObjects merge must not answer (or be cached) after it: the merge's new level
// shows at once, and the stale job's answer never lands in the cache.
test("a slide layout running across an addObjects merge is neither joined nor cached: the new level is described", async () => {
  const slide = F.syntheticSlide(wasm, { columns: 1024, rows: 768, tile: 256, levels: [1, 4] });
  const [base, coarse] = slide;
  let release = null;
  let held = 0;
  const gate = () => new Promise((resolve) => { release = resolve; });
  const source = W.createWasmSource({
    files: [new F.MemFile(base.bytes, base.name)],
    workers: 2, // the merge's header read runs on the other worker while the layout job waits
    createWorker: () => {
      const handler = Worker.createDecodeHandler({ ...F.memEnv(wasm) });
      return Worker.createInProcessWorker({
        async handle(op, msg) {
          if (op === "wsiLayout" && held++ === 0) await gate(); // the first layout job waits
          return handler.handle(op, msg);
        },
        dispose: () => handler.dispose(),
      });
    },
  });
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  withMemBlobs(source);
  const seriesUid = `${F.SLIDE_STUDY}.1`;
  const ask = () => source.wsRequest("studies.wsiLayout", { studyInstanceUID: F.SLIDE_STUDY, seriesInstanceUID: seriesUid });
  await source.wsRequest("studies.metadata", { studyInstanceUID: F.SLIDE_STUDY });
  const stale = ask();
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  const out = await source.addObjects([{ bytes: coarse.bytes, sopInstanceUid: coarse.sop, suggestedPath: "coarse.dcm" }]);
  assert.deepEqual(out.added, [coarse.sop]);
  const fresh = ask(); // after the merge: its own job, not the one still running
  release();
  assert.equal((await stale).layout.levels.length, 1, "the stale job answers its own caller");
  assert.equal((await fresh).layout.levels.length, 2, "a caller after the merge sees the added level");
  assert.equal((await ask()).layout.levels.length, 2, "the cache holds the post-merge layout, not the stale one");
  source.close();
});
