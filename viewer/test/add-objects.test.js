// source.addObjects (WasmSource) and StudyStore.reloadStudyMetadata: a saved object joins the open study at once.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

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
  assert.deepEqual(out.added, [sop]);
  const after = await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 });
  const s = after.metadata.series.find((x) => x.SeriesInstanceUID === series);
  assert.ok(s, "the new series is listed");
  assert.deepEqual(s.instances.map((i) => i.SOPInstanceUID), [sop]);
  const was = sopsOf(before.metadata);
  assert.deepEqual(sopsOf(after.metadata).filter((x) => x !== sop).sort(), was.slice().sort());
  source.close();
});

test("no id collision with the open index", async () => {
  const source = await openAlpha();
  const { obj, sop } = gsps(factsOf(F.STUDY_A1));
  await source.addObjects([obj]);
  const ct = files.find((f) => f.sop === `${F.STUDY_A1}.1.1`);
  const res = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: ct.sop, frameIndex: 0 });
  assert.equal(res.sopInstanceUID, ct.sop);
  assert.ok(res.dataBytes && res.dataBytes.length > 0);
  const meta = await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 });
  assert.ok(sopsOf(meta.metadata).includes(sop));
  // the CT still decodes its own bytes: a second request answers the same texture
  const again = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: ct.sop, frameIndex: 0 });
  assert.equal(again.texture.width, res.texture.width);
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
  assert.deepEqual((await source.addObjects([obj])).added, []);
  assert.equal(source._index.studies.get(F.STUDY_A1).instances.length, count);
  source.close();
});

test("reloadStudyMetadata updates the entry in place and announces it", async () => {
  const meta1 = { StudyInstanceUID: "1.2.3", series: [] };
  const meta2 = { StudyInstanceUID: "1.2.3", series: [], marker: 2 };
  let n = 0;
  const source = { wsReady: true, wsRequest: async () => ({ metadata: n++ === 0 ? meta1 : meta2 }), can: () => false };
  const events = [];
  const doc = { dispatchEvent: (e) => events.push(e) };
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    const store = new StudyStore(source, { headless: true });
    const entry = await store.getOrLoadStudy("1.2.3");
    entry.selection = { seriesIndex: 2, imageIndex: 3, frameIndex: 0 };
    const out = await store.reloadStudyMetadata("1.2.3");
    assert.equal(out, entry);
    assert.equal(store.getEntry("1.2.3"), entry);
    assert.equal(entry.metadata, meta2);
    assert.deepEqual(entry.selection, { seriesIndex: 2, imageIndex: 3, frameIndex: 0 });
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "dv:study-metadata-changed");
    assert.equal(events[0].detail.studyInstanceUID, "1.2.3");
  } finally {
    globalThis.document = prev;
  }
});
