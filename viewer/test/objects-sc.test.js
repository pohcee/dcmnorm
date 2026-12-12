// The Secondary Capture builder (src/core/objects/sc.js): built, encoded, added to an open WasmSource and read back.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
globalThis.supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, S, O, files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  S = await import("../src/core/objects/sc.js");
  O = await import("../src/core/objects/index.js"); // sets globalThis.DVObjects (latestOwn for fromMetadata)
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
  files = F.makeLocalFixtures(wasm);
});

const NOW = new Date("2026-12-12T10:00:00Z");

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

async function open() {
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm) })),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  withMemBlobs(source);
  const s = {
    source,
    async metadata() {
      return (await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 })).metadata;
    },
  };
  s.md = await s.metadata();
  s.bySop = new Map(s.md.series.flatMap((x) => x.instances.map((i) => [i.SOPInstanceUID, i])));
  return s;
}

const SER = () => ({ ct: `${F.STUDY_A1}.1`, mr: `${F.STUDY_A1}.2` });
const SOP = () => ({ ct1: `${F.STUDY_A1}.1.1`, ct2: `${F.STUDY_A1}.1.2`, mr: `${F.STUDY_A1}.2.1` });
const factsOf = (s) => C.studyFacts(s.bySop.get(SOP().ct1));

async function store(s, objects) {
  const out = await s.source.addObjects(objects.map((o) => E.encodeObject(o)));
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  s.md = await s.metadata();
  return out;
}

function build(s, extra = {}) {
  const sop = SOP();
  return K.buildKos({
    facts: factsOf(s), metadata: s.md, title: TEACHING, by: "Ana", user: "ana", supersedes: [], now: NOW,
    references: [{ sop: sop.ct1 }, { sop: sop.ct2 }, { sop: sop.mr, frame: 3 }],
    ...extra,
  });
}


const one = (v) => [].concat(v)[0];
const items = (v) => (v && Array.isArray(v) ? v : v ? [v] : []);
const RAMP = Uint8Array.from({ length: 18 }, (_, i) => i * 10);

function build(s, extra = {}) {
  return S.buildSecondaryCapture({
    facts: factsOf(s), metadata: s.md, rgb: RAMP, width: 3, height: 2, by: "Ana", user: "ana", now: NOW,
    source: { sop: SOP().ct1, series: SER().ct }, ...extra,
  });
}

test("a 3x2 ramp encodes as a single-frame RGB Secondary Capture and is added to the study", async () => {
  const s = await open();
  const sc = build(s, { caption: "line\u0007one\\two" });
  assert.deepEqual([sc.kind, sc.bulk], ["sc", RAMP]);
  const enc = E.encodeObject(sc);
  const j = JSON.parse(wasm.readJson(enc.bytes));
  assert.deepEqual([one(j.Rows), one(j.Columns), one(j.SamplesPerPixel), one(j.BitsAllocated), one(j.PlanarConfiguration)], [2, 3, 3, 8, 0]);
  assert.equal(one(j.PhotometricInterpretation), "RGB");
  assert.equal(one(j.SOPClassUID), C.SOP_CLASS.SECONDARY_CAPTURE);
  assert.deepEqual([one(j.Modality), one(j.ConversionType), one(j.BurnedInAnnotation), one(j.LossyImageCompression)], ["OT", "WSD", "YES", "00"]);
  assert.equal(one(j.ImageType), "DERIVED\\SECONDARY");
  assert.equal(one(j.SecondaryCaptureDeviceManufacturer), "dcmnorm");
  assert.equal(one(j.SecondaryCaptureDeviceManufacturerModelName), "dcmnorm Viewer");
  assert.ok("PatientOrientation" in j, "type 2: present, empty");
  assert.equal(j.PixelSpacing, undefined);
  assert.equal(j.ImagerPixelSpacing, undefined);
  assert.equal(one(j.ImageComments), "line one\\two", "control dropped; a backslash is fine in ST/LT");
  assert.deepEqual(Array.from(enc.bytes.slice(-18)), Array.from(RAMP), "the PixelData bulk is the 18 bytes");
  const src = items(j.SourceImageSequence);
  assert.equal(src.length, 1);
  assert.equal(one(src[0].ReferencedSOPInstanceUID), SOP().ct1);
  assert.equal(one(src[0].ReferencedSOPClassUID), one(s.bySop.get(SOP().ct1).SOPClassUID));
  assert.equal(src[0].ReferencedFrameNumber, undefined, "a single-frame image is referenced whole");
  assert.equal(one(j.StudyInstanceUID), F.STUDY_A1);
  assert.equal(one(j.PatientID), factsOf(s).values["00100020"]);
  const marker = C.markerOf(j);
  assert.deepEqual([marker.user, marker.set, marker.supersedes], ["ana", "sc", []]);

  const out = await s.source.addObjects([enc]);
  assert.equal(out.failed.length, 0);
  s.md = await s.metadata();
  const again = build(s);
  assert.equal(again.seriesInstanceUid, sc.seriesInstanceUid, "one Saved Images series");
  assert.equal(again.dataset["00200013"].Value[0], 2);
  s.source.close();
});

test("a frame is referenced only for a multi-frame image", async () => {
  const s = await open();
  const multi = new Map(s.bySop);
  const md = { ...s.md, series: s.md.series.map((x) => ({ ...x, instances: x.instances.map((i) => (i.SOPInstanceUID === SOP().ct2 ? { ...i, NumberOfFrames: 4 } : i)) })) };
  const j = (sc) => JSON.parse(wasm.readJson(E.encodeObject(sc).bytes));
  const ref = (sc) => items(j(sc).SourceImageSequence)[0];
  assert.equal(Number(one(ref(build(s, { metadata: md, source: { sop: SOP().ct2, frame: 3 } })).ReferencedFrameNumber)), 3);
  assert.equal(ref(build(s, { metadata: md, source: { sop: SOP().ct1, frame: 3 } })).ReferencedFrameNumber, undefined);
  assert.equal(j(build(s, { source: { sop: "1.2.3.not.here" } })).SourceImageSequence, undefined);
  assert.equal(j(build(s, { source: undefined })).SourceImageSequence, undefined);
  assert.ok(multi.size > 0);
  s.source.close();
});

test("sizes of 0 or over 65535 and a wrong pixel count throw", async () => {
  const s = await open();
  assert.throws(() => build(s, { width: 0, rgb: new Uint8Array(0) }), /size/);
  assert.throws(() => build(s, { height: 0, rgb: new Uint8Array(0) }), /size/);
  assert.throws(() => build(s, { width: 65536, height: 1, rgb: new Uint8Array(65536 * 3) }), /size/);
  assert.throws(() => build(s, { rgb: new Uint8Array(17) }), /bytes/);
  assert.throws(() => build(s, { facts: { studyUid: "", values: {} } }), /StudyInstanceUID/);
  s.source.close();
});
