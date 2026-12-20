// The report SR builder (src/core/objects/sr.js): a Comprehensive SR (TID 2000) built, encoded, added to an open WasmSource
// and read back: the content tree, the private record the report tab re-opens, supersession through the marker.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { expectStudyClock, withTz } = require("./study-clock.js");
const path = require("node:path");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, S, files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  S = await import("../src/core/objects/sr.js");
  await import("../src/core/objects/index.js");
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

const SOP = () => ({ ct1: `${F.STUDY_A1}.1.1` });
const SER = () => ({ ct: `${F.STUDY_A1}.1` });
const factsOf = (s) => C.studyFacts(s.bySop.get(SOP().ct1));

async function store(s, objects) {
  const out = await s.source.addObjects(objects.map((o) => E.encodeObject(o)));
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  s.md = await s.metadata();
  return out;
}

// One CT length as the report tab hands it over (measurement-save.js toRequestMeasurement's shape): 3-4-5 pixels at 0.5 mm.
const ctLength = (s) => ({
  id: "m1", type: "length", series: SER().ct, sop: SOP().ct1, sopClass: s.bySop.get(SOP().ct1).SOPClassUID,
  points: [[10, 10], [16, 18]], label: "5.0 mm", modality: "CT", cal: { calibrated: true, colMm: 0.5, rowMm: 0.5 },
});

function build(s, extra = {}) {
  return S.buildReportSr({
    facts: factsOf(s), metadata: s.md, report: { findings: "Two nodules.\n\nNo effusion.", impression: "Stable." },
    measurements: [ctLength(s)], by: "Ana", user: "ana", supersedes: [], now: NOW, ...extra,
  });
}

const items = (el) => (el && Array.isArray(el) ? el : el ? [el] : []);
const one = (v) => { const x = [].concat(v)[0]; return x && typeof x === "object" && x.Alphabetic !== undefined ? x.Alphabetic : x; };
const type = (c) => one(c.ValueType);
// Multi-valued numbers inside a sequence item read back as one "a\\b" string.
const nums = (v) => [].concat(v).flatMap((x) => String(x).split("\\")).map(Number);
const concept = (c) => one(items(c.ConceptNameCodeSequence)[0] && items(c.ConceptNameCodeSequence)[0].CodeValue);
const child = (c, value) => items(c.ContentSequence).filter((x) => concept(x) === value);

test("findings paragraphs, the impression and a CT length make a TID 2000 Comprehensive SR", async () => {
  const s = await open();
  const sr = build(s);
  assert.equal(sr.kind, "sr");
  const j = JSON.parse(wasm.readJson(E.encodeObject(sr).bytes));
  assert.equal(one(j.SOPClassUID), C.SOP_CLASS.COMPREHENSIVE_SR);
  assert.equal(one(j.Modality), "SR");
  assert.equal(one(j.CompletionFlag), "COMPLETE");
  assert.equal(one(j.VerificationFlag), "UNVERIFIED");
  assert.equal(one(j.SpecificCharacterSet), "ISO_IR 192");
  assert.equal(one(j.ValueType), "CONTAINER");
  assert.equal(concept(j), "18748-4");
  assert.equal(one(items(j.ContentTemplateSequence)[0].TemplateIdentifier), "2000");
  const root = items(j.ContentSequence);
  const lang = root.find((c) => concept(c) === "121049");
  assert.equal(one(items(lang.ConceptCodeSequence)[0].CodeValue), "en-US");
  assert.equal(one(root.find((c) => type(c) === "PNAME").PersonName), "Ana");

  const findings = root.find((c) => concept(c) === "121070");
  const impression = root.find((c) => concept(c) === "121072");
  assert.deepEqual(child(findings, "121071").map((c) => one(c.TextValue)), ["Two nodules.", "No effusion."]);
  assert.deepEqual(child(impression, "121073").map((c) => one(c.TextValue)), ["Stable."]);
  const texts = root.flatMap((c) => items(c.ContentSequence)).filter((c) => type(c) === "TEXT");
  assert.equal(texts.length, 3, "three TEXT items under the two containers");

  const [group] = child(findings, "125007");
  assert.ok(group, "a measurement group in Findings");
  assert.equal(one(child(group, "112039")[0].TextValue), "5.0 mm");
  const [scoord] = child(group, "111030");
  assert.equal(one(scoord.GraphicType), "POLYLINE");
  assert.deepEqual(nums(scoord.GraphicData), [10, 10, 16, 18]);
  const selected = items(scoord.ContentSequence)[0];
  assert.equal(one(selected.RelationshipType), "SELECTED FROM");
  assert.equal(one(items(selected.ReferencedSOPSequence)[0].ReferencedSOPInstanceUID), SOP().ct1);
  const [num] = child(group, "410668003");
  const mv = items(num.MeasuredValueSequence)[0];
  assert.equal(one(items(mv.MeasurementUnitsCodeSequence)[0].CodeValue), "mm");
  assert.equal(Number(one(mv.NumericValue)), 5);

  const evidence = items(j.CurrentRequestedProcedureEvidenceSequence)[0];
  const refSeries = items(evidence.ReferencedSeriesSequence)[0];
  assert.equal(one(refSeries.SeriesInstanceUID), SER().ct);
  assert.equal(one(items(refSeries.ReferencedSOPSequence)[0].ReferencedSOPInstanceUID), SOP().ct1);
  assert.equal(j.PredecessorDocumentsSequence, undefined);
  s.source.close();
});

test("the record round-trips through privateText; the marker set is sr", async () => {
  const s = await open();
  const sr = build(s);
  await store(s, [sr]);
  const inst = s.md.series.flatMap((x) => x.instances).find((i) => i.SOPInstanceUID === sr.sopInstanceUid);
  const text = globalThis.DVPrivateTags.privateText(inst, globalThis.DVPrivateTags.ELEMENT_RECORDS);
  assert.deepEqual(JSON.parse(text), {
    v: 1, kind: "report", findings: "Two nodules.\n\nNo effusion.", impression: "Stable.", measurementIds: ["m1"],
    savedAt: NOW.toISOString(), by: "Ana",
  });
  const marker = C.markerOf(inst);
  assert.deepEqual([marker.user, marker.set, marker.supersedes], ["ana", "sr", []]);
  const own = C.latestOwn(s.md, "ana", "sr");
  assert.equal(own.length, 1);
  assert.equal(own[0].records.findings, "Two nodules.\n\nNo effusion.");
  s.source.close();
});

test("a findings text of Müller survives", async () => {
  const s = await open();
  const sr = build(s, { report: { findings: "Müller 山田", impression: "" }, measurements: [] });
  await store(s, [sr]);
  const j = JSON.parse(wasm.readJson(E.encodeObject(sr).bytes));
  const findings = items(j.ContentSequence).find((c) => concept(c) === "121070");
  assert.equal(one(child(findings, "121071")[0].TextValue), "Müller 山田");
  assert.equal(items(j.ContentSequence).find((c) => concept(c) === "121072"), undefined, "no empty Impression container");
  assert.equal(C.latestOwn(s.md, "ana", "sr")[0].records.findings, "Müller 山田");
  s.source.close();
});

test("a second SR names its predecessor and hides the first", async () => {
  const s = await open();
  const first = build(s);
  await store(s, [first]);
  const later = new Date(NOW.getTime() + 60000);
  const second = build(s, {
    report: { findings: "One nodule.", impression: "" }, measurements: [], now: later,
    supersedes: [first.sopInstanceUid, "1.2.3.not.here"], predecessor: { series: first.seriesInstanceUid, sop: first.sopInstanceUid },
  });
  assert.equal(second.seriesInstanceUid, first.seriesInstanceUid, "one report series");
  assert.equal(second.dataset["00200013"].Value[0], 2);
  const j = JSON.parse(wasm.readJson(E.encodeObject(second).bytes));
  const pred = items(j.PredecessorDocumentsSequence)[0];
  const ps = items(pred.ReferencedSeriesSequence)[0];
  assert.equal(one(ps.SeriesInstanceUID), first.seriesInstanceUid);
  assert.equal(one(items(ps.ReferencedSOPSequence)[0].ReferencedSOPInstanceUID), first.sopInstanceUid);
  assert.equal(one(items(ps.ReferencedSOPSequence)[0].ReferencedSOPClassUID), C.SOP_CLASS.COMPREHENSIVE_SR);
  assert.deepEqual(C.markerOf(j).supersedes, [first.sopInstanceUid]);
  await store(s, [second]);
  assert.ok(globalThis.DV.supersededSopUids(s.md).has(first.sopInstanceUid));
  const own = C.latestOwn(s.md, "ana", "sr");
  assert.deepEqual(own.map((o) => o.sop), [second.sopInstanceUid]);
  assert.equal(own[0].records.findings, "One nodule.");
  s.source.close();
});

test("measurement groups: angle, Cobb, rectangle, ellipse, freehand, uncalibrated; text and MPR get none", async () => {
  const s = await open();
  const base = ctLength(s);
  const ms = [
    { ...base, id: "a", type: "angle", points: [[0, 10], [10, 10], [10, 0]], label: "90.0°" },
    { ...base, id: "c", type: "cobb", points: [[0, 0], [10, 0], [0, 5], [10, 15]] },
    { ...base, id: "r", type: "rect", points: [[0, 0], [10, 20]] },
    { ...base, id: "e", type: "ellipse", points: [[0, 0], [20, 10]] },
    { ...base, id: "f", type: "freehand", points: [[0, 0], [10, 0], [10, 10]] },
    { ...base, id: "u", cal: undefined },
    { ...base, id: "t", type: "text", points: [[1, 1]], text: "note" },
    { ...base, id: "p", sop: undefined },
  ];
  const sr = build(s, { measurements: ms });
  const j = JSON.parse(wasm.readJson(E.encodeObject(sr).bytes));
  const findings = items(j.ContentSequence).find((c) => concept(c) === "121070");
  const groups = child(findings, "125007");
  assert.equal(groups.length, 6);
  const numOf = (g) => items(g.ContentSequence).find((c) => type(c) === "NUM");
  const shapeOf = (g) => items(g.ContentSequence).find((c) => type(c) === "SCOORD");
  const unit = (g) => one(items(items(numOf(g).MeasuredValueSequence)[0].MeasurementUnitsCodeSequence)[0].CodeValue);
  const val = (g) => Number(one(items(numOf(g).MeasuredValueSequence)[0].NumericValue));
  const [angle, cobb, rect, ellipse, free, uncal] = groups;
  assert.deepEqual([unit(angle), val(angle), one(shapeOf(angle).GraphicType)], ["deg", 90, "POLYLINE"]);
  assert.deepEqual([unit(cobb), Math.round(val(cobb)), one(shapeOf(cobb).GraphicType), nums(shapeOf(cobb).GraphicData).length], ["deg", 45, "MULTIPOINT", 8]);
  assert.deepEqual([unit(rect), val(rect), one(shapeOf(rect).GraphicType), nums(shapeOf(rect).GraphicData).length], ["mm2", 50, "POLYLINE", 10]);
  assert.deepEqual([unit(ellipse), one(shapeOf(ellipse).GraphicType), nums(shapeOf(ellipse).GraphicData)], ["mm2", "ELLIPSE", [0, 5, 20, 5, 10, 0, 10, 10]]);
  assert.ok(Math.abs(val(ellipse) - (Math.PI * 10 * 5) / 4) < 1e-3);
  assert.deepEqual([unit(free), val(free)], ["mm2", 12.5]);
  assert.deepEqual([unit(uncal), val(uncal)], ["{pixels}", 10]);
  const recs = JSON.parse(sr.dataset["00992010"].Value[0]);
  assert.deepEqual(recs.measurementIds, ["a", "c", "r", "e", "f", "u"], "only the measurements in the SR");
  s.source.close();
});

test("a precomputed value and ROI statistics are used as given", async () => {
  const s = await open();
  const m = { ...ctLength(s), id: "r", type: "rect", points: [[0, 0], [10, 10]], value: 42.5, unit: "mm2", stats: { mean: 40, sd: 2, min: 30, max: 50, unit: "HU" } };
  const j = JSON.parse(wasm.readJson(E.encodeObject(build(s, { measurements: [m] })).bytes));
  const [group] = child(items(j.ContentSequence).find((c) => concept(c) === "121070"), "125007");
  const numItems = items(group.ContentSequence).filter((c) => type(c) === "NUM");
  assert.equal(Number(one(items(numItems[0].MeasuredValueSequence)[0].NumericValue)), 42.5);
  assert.deepEqual(numItems.slice(1).map((n) => [concept(n), one(items(items(n.MeasuredValueSequence)[0].MeasurementUnitsCodeSequence)[0].CodeValue)]), [
    ["112031", "[hnsf'U]"], ["112031", "[hnsf'U]"], ["112031", "[hnsf'U]"], ["112031", "[hnsf'U]"],
  ]);
  s.source.close();
});

test("a region's statistics are written with their own unit: SUV, activity, or none", async () => {
  const s = await open();
  const coded = (stats, modality) => {
    const m = { ...ctLength(s), modality, id: "r", type: "rect", points: [[0, 0], [10, 10]], value: 1, unit: "mm2", stats: { mean: 2, sd: 1, min: 0, max: 3, ...stats } };
    const j = JSON.parse(wasm.readJson(E.encodeObject(build(s, { measurements: [m] })).bytes));
    const [group] = child(items(j.ContentSequence).find((c) => concept(c) === "121070"), "125007");
    const mean = items(group.ContentSequence).filter((c) => type(c) === "NUM")[1];
    return [concept(mean), one(items(items(mean.MeasuredValueSequence)[0].MeasurementUnitsCodeSequence)[0].CodeValue)];
  };
  assert.deepEqual(coded({ unit: "SUVbw", ucum: "g/ml{SUVbw}" }, "PT"), ["126401", "g/ml{SUVbw}"]);
  assert.deepEqual(coded({ unit: "Bq/ml", ucum: "Bq/ml" }, "PT"), ["DV-PIXVAL", "Bq/ml"]);
  assert.deepEqual(coded({ unit: "counts", ucum: "{counts}" }, "PT"), ["DV-PIXVAL", "{counts}"]);
  assert.deepEqual(coded({ unit: "", ucum: null }, "CT"), ["DV-PIXVAL", "1"], "a CT that isn't in HU, or was none");
  assert.deepEqual(coded({}, "CT"), ["112031", "[hnsf'U]"]);
  s.source.close();
});

test("supersedes keeps a previous SR the study's metadata doesn't list yet", async () => {
  const s = await open();
  const first = build(s); // never added to the source: the metadata doesn't know it
  const second = build(s, {
    measurements: [], now: new Date(NOW.getTime() + 60000), supersedes: [first.sopInstanceUid, first.sopInstanceUid, "not a uid"],
    predecessor: { series: first.seriesInstanceUid, sop: first.sopInstanceUid },
  });
  assert.deepEqual(C.markerOf(JSON.parse(wasm.readJson(E.encodeObject(second).bytes))).supersedes, [first.sopInstanceUid]);
  s.source.close();
});

test("no AuthorObserverSequence with empty required-if attributes: the observer context names the author", async () => {
  const s = await open();
  const j = JSON.parse(wasm.readJson(E.encodeObject(build(s)).bytes));
  assert.equal(j.AuthorObserverSequence, undefined);
  const observer = items(j.ContentSequence).find((c) => concept(c) === "121008");
  assert.equal(one(observer.PersonName), "Ana");
  s.source.close();
});

test("dates and times: in the source's TimezoneOffsetFromUTC (copied) when it has one, else local time with no offset", async () => {
  const s = await open();
  expectStudyClock(build(s).dataset, NOW, "");
  expectStudyClock(build(s, { facts: withTz(factsOf(s), "-0800") }).dataset, NOW, "-0800");
});

test("the private scheme 99DV is identified (CodingSchemeIdentificationSequence) when the content uses it, and only then", async () => {
  const s = await open();
  const plain = build(s).dataset;
  assert.equal(plain["00080110"], undefined, "a length only: SCT and UCUM");
  // Text that reads "99DV" (a label, the findings) is not a code of that scheme.
  const texty = build(s, { report: { findings: "99DV", impression: "" }, measurements: [{ ...ctLength(s), label: "99DV" }] }).dataset;
  assert.equal(texty["00080110"], undefined, "no 99DV code in the content");
  const angle = { ...ctLength(s), id: "a", type: "angle", points: [[0, 10], [10, 10], [10, 0]], label: "90.0°" };
  const ds = build(s, { measurements: [angle] }).dataset;
  const ids = ds["00080110"].Value;
  assert.equal(ids.length, 1);
  assert.equal(ids[0]["00080102"].Value[0], "99DV");
  assert.ok(ids[0]["00080115"].Value[0]);
  const j = JSON.parse(wasm.readJson(E.encodeObject(build(s, { measurements: [angle] })).bytes));
  assert.equal(items(j.CodingSchemeIdentificationSequence)[0].CodingSchemeDesignator, "99DV");
});
