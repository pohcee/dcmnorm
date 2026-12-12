// Local viewer index pass (src/core/index/file-index.js): what a folder, a file list or an archive of local files
// holds, by patient > study > series, from every file's own header (a DICOMDIR is only a listing). Synthetic files from
// test/fixtures.mjs, the vendored dcmnorm-wasm loaded with initSync.
// Run: cd viewer && node --test test/local-file-index.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let wasm, F, X, files, env;

test.before(async () => {
  F = await import("./fixtures.mjs");
  X = await import(path.join(__dirname, "../src/core/index/file-index.js"));
  wasm = await F.loadWasm();
  files = F.makeLocalFixtures(wasm);
  env = F.memEnv(wasm);
});

const asFiles = (list) => list.map((f) => new F.MemFile(f.bytes, f.path));
const inProcess = (items) => Promise.resolve(items.map((item) => X.readFileHeader(item, env)));

test("index: a disc with a partial DICOMDIR, viewer files and a truncated file -> 3 studies, 2 patients, every DICOM file", async () => {
  const index = await X.indexFiles(asFiles(files), { readHeaders: inProcess });
  assert.equal(index.studies.size, 3);
  assert.equal(index.patients.length, 2);
  const dicom = files.filter((f) => f.kind === "dicom");
  const found = [...index.studies.values()].flatMap((s) => s.instances.map((i) => i.path)).sort();
  assert.deepEqual(found, dicom.map((f) => f.path).sort(), "every DICOM file is found by its header, listed or not");
  assert.deepEqual(index.unreadable, [{ path: "DISC/DICOM/B1S1/I3", reason: "truncated" }]);
  assert.deepEqual(index.skipped.byKind, { viewer: 2, other: 1, dicomdir: 1 });
  assert.deepEqual(index.dicomdir, { listed: 5, missing: 1, unlisted: dicom.length - 4 });
  // Study B1 opens without the truncated file.
  assert.equal(index.studies.get(F.STUDY_B1).instances.length, 2);
});

test("index: patients by PatientID + PatientName + Issuer, studies newest first, the chooser's summary", async () => {
  const index = await X.indexFiles(asFiles(files), { readHeaders: inProcess });
  const summary = X.summarize(index);
  assert.deepEqual(
    summary.patients.map((p) => ({ name: p.name, id: p.id, studies: p.studies.map((s) => [s.studyUid, s.date, s.description, s.modalities, s.instanceCount]) })),
    [
      {
        name: "SYNTHETIC^ALPHA",
        id: "SYN-A",
        studies: [
          [F.STUDY_A1, "20261101", "CT CHEST SYNTHETIC", ["CT", "MR", "US", "XC", "DOC"], 7],
          [F.STUDY_A2, "20251101", "CT CHEST PRIOR SYNTHETIC", ["CT"], 2],
        ],
      },
      { name: "SYNTHETIC^BRAVO", id: "SYN-B", studies: [[F.STUDY_B1, "20261001", "CT HEAD SYNTHETIC", ["CT"], 2]] },
    ]
  );
  assert.ok(summary.patients.every((p) => typeof p.patientKey === "string" && p.patientKey.length > 0));
  assert.notEqual(summary.patients[0].patientKey, summary.patients[1].patientKey);
  assert.equal(X.patientKeyOf({ patientId: "X", patientName: "A^B", issuer: "" }), X.patientKeyOf({ patientId: "X", patientName: "A^B", issuer: "" }));
  assert.notEqual(X.patientKeyOf({ patientId: "X", patientName: "A^B", issuer: "" }), X.patientKeyOf({ patientId: "X", patientName: "A^B", issuer: "OTHER" }));
});

test("index: each instance carries the flat metadata dcmnorm's readJson gives for the whole file", async () => {
  const index = await X.indexFiles(asFiles(files), { readHeaders: inProcess });
  for (const f of files.filter((x) => x.kind === "dicom")) {
    const instance = index.studies.get(f.study).instances.find((i) => i.path === f.path);
    assert.deepEqual(instance.metadata, JSON.parse(wasm.readJson(f.bytes)), f.path);
  }
});

test("index: a .zip of the same disc gives the same studies (the import engine's archive reader, spooled in memory)", async () => {
  const I = await import("./browser/import-engine-fixtures.mjs");
  const zip = I.zipBytes(files.map((f) => ({ path: f.path, bytes: f.bytes })), new Set(files.filter((f) => f.kind !== "dicom").map((f) => f.path)));
  const index = await X.indexFiles([new F.MemFile(zip, "disc.zip")], { readHeaders: inProcess, spool: F.memSpool() });
  assert.equal(index.studies.size, 3);
  assert.equal(index.patients.length, 2);
  assert.deepEqual(index.unreadable.map((u) => u.reason), ["truncated"]);
});

test("index: nothing DICOM at all -> no patients, the files skipped silently", async () => {
  const index = await X.indexFiles(asFiles(files.filter((f) => f.kind === "viewer" || f.kind === "other")), { readHeaders: inProcess });
  assert.equal(index.patients.length, 0);
  assert.deepEqual(index.unreadable, []);
});

test("index: a study UID reused by another patient (bad export) never puts that patient's files in the study", async () => {
  const b = files.find((f) => f.path === "DISC/DICOM/B1S1/I1");
  const clash = wasm.editTags(b.bytes, { set: { StudyInstanceUID: F.STUDY_A1, SOPInstanceUID: `${F.STUDY_A1}.77.1` } });
  const index = await X.indexFiles(asFiles([...files, { path: "DISC/DICOM/CLASH/I1", bytes: clash }]), { readHeaders: inProcess });
  const a1 = index.studies.get(F.STUDY_A1);
  assert.equal(a1.instances.length, 7, "STUDY_A1 keeps only its own patient's files");
  assert.ok(!a1.instances.some((i) => i.path === "DISC/DICOM/CLASH/I1"));
  assert.deepEqual(index.warnings.find((w) => w.code === "study_patient_conflict"), { code: "study_patient_conflict", count: 1 });
});

// ---- the frame index in the header pass (phase 3) -----------------------------------------------------------------

const HTJ2K = "1.2.840.10008.1.2.4.201";
const bytesSource = (bytes) => ({ size: bytes.length, read: (offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length)) });

test("factsFromMetadata equals headerFacts", async () => {
  const D = await import(path.join(__dirname, "../src/core/import/dicom.js"));
  const all = [...files.filter((f) => f.kind === "dicom"), { path: "HT", bytes: F.transcodedMultiframe(wasm, HTJ2K) }];
  // Values headerFacts flattens: a multi-valued ID, a PN with ideographic groups, an issuer, an institution.
  all.push({ path: "EDITED", bytes: wasm.editTags(files[0].bytes, { set: { PatientName: "A^B=YAMADA^TARO=ya^ta", PatientID: "X1\\X2 ", IssuerOfPatientID: "ISS", InstitutionName: "INST\\B", StudyDate: "" } }) });
  for (const f of all) {
    const doc = D.readHeader(bytesSource(f.bytes), wasm);
    assert.deepEqual(D.factsFromMetadata(JSON.parse(wasm.readJson(f.bytes))), D.headerFacts(doc), f.path);
  }
});

test("truncated encapsulated file is listed unreadable", async () => {
  const ht = F.transcodedMultiframe(wasm, HTJ2K);
  const spans = wasm.indexFrames(bytesSource(ht), {}).spans;
  // 10 bytes into the last fragment's value (a span starts at its item header).
  const cut = ht.slice(0, spans[spans.length - 2] + 8 + 10);
  const index = await X.indexFiles([new F.MemFile(cut, "CUT/HT")], { readHeaders: inProcess });
  assert.deepEqual(index.unreadable, [{ path: "CUT/HT", reason: "truncated" }]);
});

test("the header pass carries a frame index", async () => {
  const mr = files.find((f) => f.path === "DISC/DICOM/A1S2/I1");
  const result = X.readFileHeader({ id: "0", path: mr.path, readable: { kind: "bytes", bytes: mr.bytes } }, env);
  assert.equal(result.kind, "dicom");
  assert.equal(result.frameIndexFrom, "scan");
  assert.equal(result.frameIndex.spans.length, 6, "3 spans");
  assert.equal(result.frameIndex.method, "native");
  assert.equal(result.frameIndex.wasmVersion, wasm.version());
  assert.ok(!("header" in result.frameIndex), "header bytes are never part of the cacheable index");
  // A file read whole (no Pixel Data) has none.
  const pdf = files.find((f) => f.pdf);
  const none = X.readFileHeader({ id: "1", path: pdf.path, readable: { kind: "bytes", bytes: pdf.bytes } }, env);
  assert.equal(none.kind, "dicom");
  assert.equal(none.frameIndex, null);
  assert.equal(none.frameIndexFrom, null);
});

test("indexFiles attaches frameIndex for any readHeaders", async () => {
  const index = await X.indexFiles(asFiles(files), { readHeaders: inProcess });
  const instances = [...index.studies.values()].flatMap((s) => s.instances);
  const images = instances.filter((i) => i.metadata.PixelData);
  assert.equal(images.length, instances.length - 1, "every instance but the PDF");
  for (const i of images) assert.ok(i.frameIndex && i.frameIndex.pixelDataOffset > 0, i.path);
  assert.equal(instances.find((i) => !i.metadata.PixelData).frameIndex, null);
  const mr = instances.find((i) => i.path === "DISC/DICOM/A1S2/I1");
  assert.equal(mr.frameIndex.spans.length, 6);
  for (const i of instances) {
    assert.equal(typeof i.size, "number");
    assert.ok(i.sop && i.series, "sop and series as before");
  }
});

test("no ceiling on opening", async () => {
  const source = F.virtualNative({ frames: 3072, rows: 1024, cols: 1024, bitsAllocated: 8 });
  assert.equal(source.size > 3 * 1024 ** 3, true, "3 GiB");
  let wholeReads = 0;
  const virtualEnv = F.memEnv(wasm);
  const readWhole = virtualEnv.readWhole;
  virtualEnv.readWhole = (readable) => {
    wholeReads += 1;
    return readWhole(readable);
  };
  const provider = {
    kind: "test",
    async *list() {
      yield { id: "big", path: "BIG/I1", size: source.size, lastModified: 1765500000000 };
    },
    readable: () => ({ kind: "test-virtual", source }),
  };
  const index = await X.indexFiles(provider, { readHeaders: async (items) => items.map((item) => X.readFileHeader(item, virtualEnv)) });
  assert.deepEqual(index.unreadable, []);
  const [study] = [...index.studies.values()];
  const [instance] = study.instances;
  assert.equal(instance.size, source.size);
  assert.equal(instance.frames, 3072);
  assert.equal(instance.frameIndex.spans.length, 2 * 3072);
  assert.equal(wholeReads, 0, "readWhole never called");
  // What is still read whole keeps its bound: no File Meta, deflated, no Pixel Data.
  assert.equal(X.WHOLE_READ_MAX_BYTES, 1024 ** 3);
  const pdf = files.find((f) => f.pdf);
  const big = X.readFileHeader({ id: "p", path: pdf.path, readable: { kind: "bytes", bytes: pdf.bytes } }, env, { wholeReadMaxBytes: 100 });
  assert.deepEqual([big.kind, big.reason], ["unreadable", "too_big"]);
});

// ---- fix round 1: a cached index is checked against the file; files indexFrames refuses ------------------------------

const headerOf = (bytes, cachedIndex) => X.readFileHeader({ id: "0", path: "F", readable: { kind: "bytes", bytes }, ...(cachedIndex ? { cachedIndex } : {}) }, env);
// The bytes of `bytes` with the first occurrence of ASCII `from` (after the preamble) replaced by `to` (same length).
function patchText(bytes, from, to) {
  assert.equal(from.length, to.length);
  const out = bytes.slice();
  const at = Buffer.from(out).indexOf(from, 132, "latin1");
  assert.ok(at > 0, from);
  out.set(new TextEncoder().encode(to), at);
  return out;
}

test("a fresh cached index of every repo test file is used (no needless rescans)", async () => {
  const fs = require("node:fs");
  const dir = path.join(__dirname, "../../test/files");
  let hits = 0;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".dcm"))) {
    const bytes = F.repoFile(name);
    const scanned = headerOf(bytes);
    if (scanned.frameIndexFrom !== "scan" || !scanned.frameIndex.complete || !scanned.frameIndex.spans) continue;
    const again = headerOf(bytes, scanned.frameIndex);
    assert.equal(again.frameIndexFrom, "cache", name);
    assert.deepEqual(again.metadata, scanned.metadata, name);
    hits += 1;
  }
  assert.ok(hits >= 20, `${hits} files`);
});

test("a stale cached index (the same-size file edited in place) is scanned again", async () => {
  const mr = files.find((f) => f.path === "DISC/DICOM/A1S2/I1").bytes;
  const fresh = headerOf(mr).frameIndex;
  assert.equal(headerOf(mr, fresh).frameIndexFrom, "cache");
  const stale = (bytes, cachedIndex, label) => {
    const result = headerOf(bytes, cachedIndex);
    assert.equal(result.frameIndexFrom, "scan", label);
    return result;
  };
  // The cached index disagrees with the file (each field the check reads).
  const pixel = (change) => ({ ...fresh, pixel: { ...fresh.pixel, ...change } });
  stale(mr, pixel({ rows: 10 }), "Rows");
  stale(mr, pixel({ columns: 10 }), "Columns");
  stale(mr, pixel({ bitsAllocated: 8 }), "BitsAllocated");
  stale(mr, pixel({ bitsStored: 16 }), "BitsStored");
  stale(mr, pixel({ pixelRepresentation: 1 }), "PixelRepresentation");
  stale(mr, pixel({ samplesPerPixel: 3 }), "SamplesPerPixel");
  stale(mr, pixel({ photometricInterpretation: "MONOCHROME1" }), "PhotometricInterpretation");
  stale(mr, pixel({ numberOfFrames: 2 }), "NumberOfFrames");
  stale(mr, pixel({ transferSyntaxUid: "1.2.840.10008.1.2" }), "TransferSyntaxUID");
  stale(mr, { ...fresh, values: { ...fresh.values, slope: new Float64Array([2, 2, 2]) } }, "RescaleSlope");
  stale(mr, { ...fresh, values: { ...fresh.values, intercept: new Float64Array([-1024, -1024, -1024]) } }, "RescaleIntercept");
  stale(mr, { ...fresh, valueLength: fresh.valueLength - 960 }, "element length");
  stale(mr, { ...fresh, pixelDataOffset: fresh.pixelDataOffset - 2 }, "Pixel Data tag");
  stale(mr, { ...fresh, version: 2 }, "version");
  // The file edited in place, its size kept (so its cache key too): Rows, the frame count, the rescale.
  const rows = mr.slice();
  const rowsAt = Buffer.from(rows).indexOf(Buffer.from([0x28, 0x00, 0x10, 0x00, 0x55, 0x53, 0x02, 0x00]), 132);
  rows[rowsAt + 8] = 10;
  assert.equal(stale(rows, fresh, "Rows edited").frameIndex.pixel.rows, 10);
  assert.equal(stale(patchText(mr, "IS\u0002\u00003 ", "IS\u0002\u00002 "), fresh, "NumberOfFrames edited").frameIndex.spans.length, 4);
  const ct = files.find((f) => f.path === "DISC/DICOM/A1S1/I1").bytes;
  const ctIndex = headerOf(ct).frameIndex;
  assert.equal(headerOf(ct, ctIndex).frameIndexFrom, "cache");
  assert.equal(stale(patchText(ct, "DS\u0002\u00001 ", "DS\u0002\u00002 "), ctIndex, "RescaleSlope edited").frameIndex.values.slope[0], 2);
  // Encapsulated: an item tag at the first span.
  const ht = F.transcodedMultiframe(wasm, HTJ2K);
  const htIndex = headerOf(ht).frameIndex;
  assert.equal(headerOf(ht, htIndex).frameIndexFrom, "cache");
  stale(ht, { ...htIndex, spans: Float64Array.from(htIndex.spans, (v, i) => (i === 0 ? v + 2 : v)) }, "first span");
  stale(ht, { ...htIndex, pixel: { ...htIndex.pixel, encapsulated: false } }, "undefined length");
});

test("an encapsulated value with no leading item is unparseable, not truncated", async () => {
  const ht = F.transcodedMultiframe(wasm, HTJ2K).slice();
  const { valueOffset } = wasm.indexFrames(bytesSource(ht), {});
  ht.fill(0, valueOffset, valueOffset + 4);
  assert.deepEqual([headerOf(ht).kind, headerOf(ht).reason], ["unreadable", "unparseable"]);
});

test("files indexFrames refuses take the header path as before", async () => {
  // An impossible NumberOfFrames: listed (frame 0 still renders), with no frame index.
  const mr = files.find((f) => f.path === "DISC/DICOM/A1S2/I1");
  const impossible = wasm.editTags(mr.bytes, { set: { NumberOfFrames: "9" } });
  assert.throws(() => wasm.indexFrames(bytesSource(impossible), {}), { code: "DV_FRAMES_IMPOSSIBLE" });
  const listed = headerOf(impossible);
  assert.equal(listed.kind, "dicom");
  assert.equal(listed.frameIndex, null);
  assert.deepEqual(listed.metadata, JSON.parse(wasm.readJson(impossible)));
  // A private transfer syntax: dcmnorm reads neither its header nor its frames (as before this phase): unparseable.
  const ct = files.find((f) => f.path === "DISC/DICOM/A1S1/I1").bytes;
  const privateTs = patchText(ct, "1.2.840.10008.1.2.1", "1.2.840.99999.1.2.1");
  assert.throws(() => D_readHeader(privateTs));
  assert.deepEqual([headerOf(privateTs).kind, headerOf(privateTs).reason], ["unreadable", "unparseable"]);
});

function D_readHeader(bytes) {
  return wasm.datasetRead(bytesSource(bytes), { untilPixelData: true, loadBulkData: false });
}
