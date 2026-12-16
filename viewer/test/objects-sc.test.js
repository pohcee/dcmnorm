// The Secondary Capture builder (src/core/objects/sc.js): built, encoded, added to an open WasmSource and read back.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { expectStudyClock, withTz } = require("./study-clock.js");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;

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

const one = (v) => [].concat(v)[0];
const items = (v) => (v && Array.isArray(v) ? v : v ? [v] : []);
const RAMP = Uint8Array.from({ length: 18 }, (_, i) => i * 10);

function build(s, extra = {}) {
  return S.buildSecondaryCapture({
    facts: factsOf(s), metadata: s.md, rgb: RAMP, width: 3, height: 2, by: "Ana", user: "ana", now: NOW,
    source: { sop: SOP().ct1, series: SER().ct }, ...extra,
  });
}

const inst = (s, sop) => s.md.series.flatMap((x) => x.instances).find((i) => i.SOPInstanceUID === sop);
const withInstance = (s, sop, extra) => ({ ...s.md, series: s.md.series.map((x) => ({ ...x, instances: x.instances.map((i) => (i.SOPInstanceUID === sop ? { ...i, ...extra } : i)) })) });
const lossyOf = (sc) => {
  const j = JSON.parse(wasm.readJson(E.encodeObject(sc).bytes));
  return { flag: one(j.LossyImageCompression), ratio: j.LossyImageCompressionRatio === undefined ? undefined : String(one(j.LossyImageCompressionRatio)).split("\\").map(Number), method: j.LossyImageCompressionMethod === undefined ? undefined : one(j.LossyImageCompressionMethod) };
};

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

  await store(s, [sc]);
  const again = build(s);
  assert.equal(again.seriesInstanceUid, sc.seriesInstanceUid, "one Saved Images series");
  assert.equal(again.dataset["00200013"].Value[0], 2);
  s.source.close();
});

test("a frame is referenced only for a multi-frame image", async () => {
  const s = await open();
  const md = { ...s.md, series: s.md.series.map((x) => ({ ...x, instances: x.instances.map((i) => (i.SOPInstanceUID === SOP().ct2 ? { ...i, NumberOfFrames: 4 } : i)) })) };
  const j = (sc) => JSON.parse(wasm.readJson(E.encodeObject(sc).bytes));
  const ref = (sc) => items(j(sc).SourceImageSequence)[0];
  assert.equal(Number(one(ref(build(s, { metadata: md, source: { sop: SOP().ct2, frame: 3 } })).ReferencedFrameNumber)), 3);
  assert.equal(ref(build(s, { metadata: md, source: { sop: SOP().ct1, frame: 3 } })).ReferencedFrameNumber, undefined);
  assert.equal(j(build(s, { source: { sop: "1.2.3.not.here" } })).SourceImageSequence, undefined);
  assert.equal(j(build(s, { source: undefined })).SourceImageSequence, undefined);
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

test("Lossy Image Compression follows the shown image (PS3.3 C.7.6.1.1.5)", async () => {
  const s = await open();
  const ct1 = SOP().ct1;
  const ct2 = SOP().ct2;
  assert.equal(inst(s, ct1).LossyImageCompression, undefined, "the fixture CT is not marked lossy");
  assert.deepEqual(lossyOf(build(s)), { flag: "00", ratio: undefined, method: undefined }, "a lossless source");
  assert.equal(lossyOf(build(s, { source: undefined })).flag, "00", "no source image (MPR, 3D)");
  const jpeg = withInstance(s, ct1, { TransferSyntaxUID: "1.2.840.10008.1.2.4.50" });
  assert.equal(lossyOf(build(s, { metadata: jpeg })).flag, "01", "a lossy transfer syntax");
  assert.equal(lossyOf(build(s, { metadata: withInstance(s, ct1, { TransferSyntaxUID: "1.2.840.10008.1.2.4.90" }) })).flag, "00", "lossless JPEG 2000");
  const marked = withInstance(s, ct1, { LossyImageCompression: "01", LossyImageCompressionRatio: "10.5\\20", LossyImageCompressionMethod: "ISO_10918_1\\ISO_14495_1" });
  assert.deepEqual(lossyOf(build(s, { metadata: marked })), { flag: "01", ratio: [10.5, 20], method: "ISO_10918_1\\ISO_14495_1" }, "flag, every ratio and method copied");
  const single = withInstance(s, ct1, { LossyImageCompression: "01", LossyImageCompressionRatio: "10", LossyImageCompressionMethod: "ISO_10918_1" });
  assert.deepEqual(lossyOf(build(s, { metadata: single })), { flag: "01", ratio: [10], method: "ISO_10918_1" }, "single-valued strings");
  const arrays = withInstance(s, ct1, { LossyImageCompression: "01", LossyImageCompressionRatio: [4, "5"], LossyImageCompressionMethod: ["ISO_10918_1"] });
  assert.deepEqual(lossyOf(build(s, { metadata: arrays })), { flag: "01", ratio: [4, 5], method: "ISO_10918_1" }, "arrays too");
  const other = lossyOf(build(s, { metadata: marked, source: { sop: ct2 } }));
  assert.equal(other.flag, "00", "another image of the study");
  s.source.close();
});

test("the capture scale never takes a side over 65535", () => {
  const V = require("../src/viewer/view-state.js");
  const sides = (w, h, dpr) => [w, h].map((n) => Math.round(n * V.snapshotScale(w, h, dpr, 65535)));
  assert.deepEqual(sides(800, 600, 2), [1600, 1200]);
  assert.ok(Math.max(...sides(40000, 100, 3)) <= 65535);
  assert.ok(Math.max(...sides(70000, 10, 1)) <= 65535);
});

// Saved objects with the frame-index cache on (memory backend): the added SC is indexed by the same header pass, gets a
// frame index, decodes through the frame op, and writes no cache entry (it has no lastModified, so no key).
test("a Secondary Capture added with the frame-index cache on gets a frame index, decodes, and is not cached", async () => {
  const FIC = await import("../src/core/index/frame-index-cache.js");
  const backend = FIC.memoryBackend();
  const cache = FIC.createFrameIndexCache({ backend });
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    frameIndexCache: cache,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm) })),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  withMemBlobs(source);
  await cache.idle();
  const keysBefore = (await backend.keys()).sort();
  assert.ok(keysBefore.length > 0, "the opened files were cached");
  const scannedBefore = source.stats.frameIndex.scanned;
  const md = (await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 })).metadata;
  const s = { source, md, bySop: new Map(md.series.flatMap((x) => x.instances.map((i) => [i.SOPInstanceUID, i]))) };
  const sc = build(s);
  const enc = E.encodeObject(sc);
  const out = await source.addObjects([enc]);
  assert.deepEqual(out, { added: [enc.sopInstanceUid], skipped: [], failed: [] });
  assert.equal(source.stats.frameIndex.scanned, scannedBefore + 1, "the saved object counts as scanned");
  const rec = source._index.studies.get(F.STUDY_A1).instances.find((i) => i.sop === enc.sopInstanceUid);
  assert.ok(rec.frameIndex && rec.frameIndex.spans, "the saved object has a frame index");
  assert.equal(rec.frameIndex.method, "native");
  const routes = () => Object.values(source.stats.routes).reduce((a, b) => a + b, 0);
  const routesBefore = routes();
  const wasmBefore = source.stats.routes.wasm;
  const px = await source._decodeForTest(enc.sopInstanceUid, 0);
  assert.deepEqual([px.width, px.height, px.sampleFormat], [3, 2, "rgba8"]);
  assert.deepEqual(Array.from(px.dataBytes.slice(0, 4)), [RAMP[0], RAMP[1], RAMP[2], 255]);
  assert.equal(routes(), routesBefore + 1, "decoded through the frame op");
  assert.equal(source.stats.routes.wasm, wasmBefore + 1, "the frame op's wasm route");
  assert.equal(px.wholeRead, undefined);
  await cache.idle();
  assert.deepEqual((await backend.keys()).sort(), keysBefore, "no cache entry for the saved object");
  source.close();
});

test("dates and times: in the source's TimezoneOffsetFromUTC (copied) when it has one, else local time with no offset", async () => {
  const s = await open();
  expectStudyClock(build(s).dataset, NOW, "");
  expectStudyClock(build(s, { facts: withTz(factsOf(s), "+0930") }).dataset, NOW, "+0930");
});
