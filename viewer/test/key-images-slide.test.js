// A slide as a key image: the draft ref keeps the view it was marked at (slideView), the KOS itself stays standard and
// references the base level with no frame.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const KI = require("../src/viewer/key-images.js");

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, K;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  K = await import("../src/core/objects/kos.js");
  await import("../src/core/objects/index.js"); // sets globalThis.DVObjects (latestOwn for fromMetadata)
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
});

const NOW = new Date("2026-12-12T10:00:00Z");
const WSI = "1.2.840.10008.5.1.4.1.1.77.1.6";
const TEACHING = { value: "113004", scheme: "DCM", meaning: "For Teaching" };
const items = (el) => (el && Array.isArray(el) ? el : el ? [el] : []);
const VIEW = { centerX: 700, centerY: 300, scale: 0.5, level: "auto", focalPlane: 0, opticalPath: 0, rotation: 0, flipH: false, flipV: false };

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

async function openSlideSource() {
  const files = F.syntheticSlide(wasm, { columns: 1024, rows: 768, tile: 256, levels: [1, 4] });
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.name)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm) })),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  withMemBlobs(source);
  const s = { source };
  s.metadata = async () => (await source.wsRequest("studies.metadata", { studyInstanceUID: F.SLIDE_STUDY })).metadata;
  s.md = await s.metadata();
  s.bySop = new Map(s.md.series.flatMap((x) => x.instances.map((i) => [i.SOPInstanceUID, i])));
  return s;
}

test("slimRef keeps a slide's view and no frame", () => {
  const out = KI.slimRef({ id: "k", kind: "image", study: "1", series: "2", sop: "3", sopClass: WSI, slideView: VIEW });
  assert.deepEqual(out.slideView, VIEW);
  assert.equal(out.frame, undefined);
  assert.equal(out.view, undefined);
});

test("slimRef keeps a copy of the slide view, not the caller's object", () => {
  const view = { ...VIEW };
  const out = KI.slimRef({ id: "k", study: "1", series: "2", sop: "3", slideView: view });
  view.centerX = 99;
  assert.equal(out.slideView.centerX, VIEW.centerX);
});

test("slimRef drops a slide view over 512 characters and keeps the rest of the ref", () => {
  const big = { ...VIEW, level: "x".repeat(600) };
  assert.ok(JSON.stringify(big).length > 512);
  const out = KI.slimRef({ id: "k", kind: "image", study: "1", series: "2", sop: "3", slideView: big });
  assert.equal(out.slideView, undefined);
  assert.equal(out.sop, "3");
  assert.deepEqual(KI.slimRef({ id: "k", study: "1", series: "2", sop: "3", slideView: { ...VIEW } }).slideView, VIEW);
  const exact = { ...VIEW, level: "x".repeat(512 - JSON.stringify({ ...VIEW, level: "" }).length) };
  assert.equal(JSON.stringify(exact).length, 512);
  assert.deepEqual(KI.slimRef({ id: "k", study: "1", series: "2", sop: "3", slideView: exact }).slideView, exact);
});

test("a slide key image round-trips: slideView kept in the draft ref, the KOS references the base level with no frame", async () => {
  const s = await openSlideSource();
  const base = s.md.series[0].instances.find((i) => Number([].concat(i.TotalPixelMatrixColumns)[0]) === 1024).SOPInstanceUID;
  const ref = KI.slimRef({ id: "k", kind: "image", study: F.SLIDE_STUDY, series: s.md.series[0].SeriesInstanceUID, sop: base, sopClass: WSI, slideView: VIEW });
  assert.deepEqual(ref.slideView, VIEW); // the draft keeps the view
  const kos = K.buildKos({ facts: C.studyFacts(s.bySop.get(base)), metadata: s.md, title: TEACHING, by: "Ana", user: "ana", supersedes: [], now: NOW, references: [ref] });
  const out = await s.source.addObjects([E.encodeObject(kos)]);
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  s.md = await s.metadata();
  const found = KI.fromMetadata(s.md, "ana");
  assert.deepEqual(found.items.map((r) => [r.sop, r.frame, r.slideView]), [[base, undefined, undefined]], "the KOS itself carries no view");
  const j = JSON.parse(wasm.readJson(E.encodeObject(kos).bytes));
  const image = items(j.ContentSequence).find((c) => [].concat(c.ValueType)[0] === "IMAGE");
  const refSop = items(image.ReferencedSOPSequence)[0];
  assert.equal([].concat(refSop.ReferencedSOPInstanceUID)[0], base);
  assert.equal(refSop.ReferencedFrameNumber, undefined);
  s.source.close();
});
