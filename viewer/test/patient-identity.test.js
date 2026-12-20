// The patient's identity in every object the viewer saves: PatientName (every component group, every value) and PatientID
// (every value) are copied exactly from the source, so the index files a saved object under the same patient and study
// (file-index.js patientKeyOf), in the session (source.addObjects) and when the folder is opened again.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const MS = require("../src/viewer/measurement-save.js");

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, G, K, S, SR, P, R;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  G = await import("../src/core/objects/gsps.js");
  K = await import("../src/core/objects/kos.js");
  S = await import("../src/core/objects/sc.js");
  SR = await import("../src/core/objects/sr.js");
  P = await import("../src/core/objects/pdf.js");
  R = await import("../src/core/objects/reg.js");
  await import("../src/core/objects/index.js");
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
});

const NOW = new Date("2026-12-12T10:00:00Z");
const MULTI_NAME = "Yamada^Tarou=山田^太郎=やまだ^たろう";
const CASES = [
  { label: "a three-group name", patientName: MULTI_NAME, patientId: "JP-0001", flatId: "JP-0001" },
  { label: "a multi-valued Patient ID", patientName: "SYNTHETIC^MULTI", patientId: ["ID-ONE", "ID-TWO"], flatId: "ID-ONE\\ID-TWO" },
  { label: "both, and a name of two values", patientName: `${MULTI_NAME}\\Other^Name`, patientId: ["A1", "B2"], flatId: "A1\\B2" },
];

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

async function open(files) {
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm) })),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  withMemBlobs(source);
  const md = (await source.wsRequest("studies.metadata", { studyInstanceUID: STUDY_P1 })).metadata;
  return { source, patients, md };
}

const STUDY_P1 = "1.2.826.0.1.3680043.10.1512.9"; // fixtures.mjs STUDY_P1 (F loads in before())
const SERIES = `${STUDY_P1}.1`;
const CT1 = `${SERIES}.1`;
const CT2 = `${SERIES}.2`;

// One object of each kind for the open study.
function buildAll(md) {
  const bySop = new Map(md.series.flatMap((x) => x.instances.map((i) => [i.SOPInstanceUID, i])));
  const facts = C.studyFacts(bySop.get(CT1));
  const record = {
    id: "m1", type: "length", space: "image", seriesUid: SERIES, sopUid: CT1, points: [[2, 3], [20, 24]], frameIndex: 0, text: "",
    sopClass: bySop.get(CT1).SOPClassUID, frameCount: 1, modality: "CT", cal: { calibrated: true, colMm: 0.5, rowMm: 0.5, source: "PixelSpacing" },
  };
  const request = MS.toRequestMeasurement(record, bySop.get(CT1));
  const gsps = G.planMeasurementGsps({ facts, metadata: md, saveId: "s-1", plan: { [SERIES]: { measurements: [request], supersedesSops: [], emptyImages: [] } }, by: "Ana", user: "ana", now: NOW });
  assert.deepEqual(gsps.skipped, []);
  const kos = K.buildKos({ facts, metadata: md, title: { value: "113000", scheme: "DCM", meaning: "Of Interest" }, by: "Ana", user: "ana", supersedes: [], now: NOW, references: [{ sop: CT1 }, { sop: CT2 }] });
  const sc = S.buildSecondaryCapture({ facts, metadata: md, rgb: Uint8Array.from({ length: 18 }, (_, i) => i * 10), width: 3, height: 2, by: "Ana", user: "ana", now: NOW, source: { sop: CT1, series: SERIES } });
  const sr = SR.buildReportSr({ facts, metadata: md, report: { findings: "Fine.", impression: "Normal." }, measurements: [{ ...request, id: "m1", series: SERIES, sop: CT1, label: "x" }], by: "Ana", user: "ana", supersedes: [], now: NOW });
  const pdfBytes = P.renderReportPdf({ facts, report: { findings: "Fine." }, by: "Ana", savedAt: NOW.toISOString() });
  const pdf = P.buildEncapsulatedPdf({ facts, metadata: md, pdf: pdfBytes, title: "Report", by: "Ana", user: "ana", supersedes: [], now: NOW });
  const reg = R.buildRegistration({
    facts, metadata: md,
    record: { fixed: { studyUid: STUDY_P1, seriesUid: SERIES, forUid: "2.25.111" }, moving: { studyUid: STUDY_P1, seriesUid: SERIES, forUid: "2.25.222" }, matrix: [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], source: "manual" },
    fixedInstances: [{ sopClassUid: bySop.get(CT1).SOPClassUID, sopInstanceUid: CT1 }], movingInstances: [{ sopClassUid: bySop.get(CT2).SOPClassUID, sopInstanceUid: CT2 }],
    by: "Ana", user: "ana", supersedes: [], now: NOW,
  });
  return [...gsps.objects, kos, sc, sr, pdf, reg];
}

for (const c of CASES) {
  test(`${c.label}: every builder copies PatientName and PatientID exactly, and the objects join the same study and patient`, async () => {
    const files = F.makePatientFixtures(wasm, { patientName: c.patientName, patientId: c.patientId });
    const first = await open(files);
    assert.equal(first.patients.length, 1);
    assert.equal(first.patients[0].name, c.patientName);
    assert.equal(first.patients[0].id, c.flatId);

    const built = buildAll(first.md);
    assert.deepEqual(built.map((b) => b.kind).sort(), ["gsps", "kos", "pdf", "reg", "sc", "sr"]);
    const encoded = built.map((b) => E.encodeObject(b));
    for (const enc of encoded) {
      const j = JSON.parse(wasm.readJson(enc.bytes));
      assert.equal(j.PatientName, c.patientName, `${enc.kind} PatientName`);
      assert.equal(j.PatientID, c.flatId, `${enc.kind} PatientID`);
    }

    // In the session: every object joins the open study (none "other_study").
    const out = await first.source.addObjects(encoded);
    assert.deepEqual(out.skipped, []);
    assert.deepEqual(out.failed, []);
    assert.deepEqual(out.added.slice().sort(), encoded.map((e) => e.sopInstanceUid).sort());
    first.source.close();

    // Opened again with the saved files next to the source: one patient, one study, every saved object listed.
    const again = await open([...files, ...encoded.map((e, i) => ({ path: `P/dcmnorm-viewer/${i}.dcm`, bytes: e.bytes }))]);
    assert.equal(again.patients.length, 1, "no second patient");
    const listed = new Set(again.md.series.flatMap((s) => s.instances.map((i) => i.SOPInstanceUID)));
    for (const e of encoded) assert.ok(listed.has(e.sopInstanceUid), `${e.kind} is listed on reopen`);
    again.source.close();
  });
}

test("studyFacts keeps every group and value of a DICOM JSON PN and of a multi-valued ID", () => {
  const facts = C.studyFacts({
    StudyInstanceUID: "1.2.3",
    PatientName: [{ Alphabetic: "Yamada^Tarou", Ideographic: "山田^太郎", Phonetic: "やまだ^たろう" }, { Alphabetic: "B" }],
    PatientID: ["X", "Y"],
    IssuerOfPatientID: "ISSUER",
    ReferringPhysicianName: "Doe^John=ドウ^ジョン",
  });
  assert.equal(facts.values["00100010"], `${MULTI_NAME}\\B`);
  assert.equal(facts.values["00100020"], "X\\Y");
  const ds = C.baseDataset({ facts, sopClass: C.SOP_CLASS.KOS, sopInstanceUid: "2.25.1", seriesInstanceUid: "2.25.2", series: C.SERIES.kos, instanceNumber: 1, now: NOW });
  assert.deepEqual(ds["00100010"].Value, [{ Alphabetic: "Yamada^Tarou", Ideographic: "山田^太郎", Phonetic: "やまだ^たろう" }, { Alphabetic: "B" }]);
  assert.deepEqual(ds["00100020"].Value, ["X", "Y"]);
  assert.deepEqual(ds["00100021"].Value, ["ISSUER"]);
  assert.deepEqual(ds["00080090"].Value, [{ Alphabetic: "Doe^John", Ideographic: "ドウ^ジョン" }]);
});

test("an identity longer than its VR maximum is copied, not clipped (the patient must not change)", () => {
  const long = `${"N".repeat(70)}^Given`;
  const facts = C.studyFacts({ StudyInstanceUID: "1.2.3", PatientName: long, PatientID: "I".repeat(80) });
  const ds = C.baseDataset({ facts, sopClass: C.SOP_CLASS.KOS, sopInstanceUid: "2.25.1", seriesInstanceUid: "2.25.2", series: C.SERIES.kos, instanceNumber: 1, now: NOW });
  assert.equal(ds["00100010"].Value[0].Alphabetic, long);
  assert.equal(ds["00100020"].Value[0], "I".repeat(80));
});
