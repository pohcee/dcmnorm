// The slide measurement SR builder (src/core/objects/slide-sr.js): a Comprehensive SR (TID 1500) of a slide series'
// measurements and count points, built through planMeasurementGsps, encoded, added to an open WasmSource with a synthetic
// slide and read back by the viewer's own reader (measurement-save.js recordsFromMetadata) as the same records.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const MS = require("../src/viewer/measurement-save.js");

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, G, SR;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  G = await import("../src/core/objects/gsps.js");
  SR = await import("../src/core/objects/slide-sr.js");
  await import("../src/core/objects/index.js");
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
});

const NOW = new Date("2026-12-12T10:00:00Z");
const WSI = "1.2.840.10008.5.1.4.1.1.77.1.6";
const COMPREHENSIVE_SR = "1.2.840.10008.5.1.4.1.1.88.33";
const CAL = { calibrated: true, colMm: 0.00025, rowMm: 0.00025, source: "PixelSpacing" }; // 0.25 µm per pixel
const items = (el) => (el && Array.isArray(el) ? el : el ? [el] : []);
const one = (v) => [].concat(v)[0];
const nums = (v) => [].concat(v).flatMap((x) => String(x).split("\\")).map(Number);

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

async function openSlide() {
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
  const series = s.md.series.find((x) => x.instances.some((i) => one(i.SOPClassUID) === WSI));
  s.series = series.SeriesInstanceUID;
  s.base = series.instances.find((i) => Number(one(i.TotalPixelMatrixColumns)) === 1024);
  s.facts = C.studyFacts(s.base);
  return s;
}

// A store record on the slide's base level -> the request measurement the builder takes.
function rec(s, { id, type, points, text = "", cls, uid, cal = CAL }) {
  const record = {
    id, type, space: "slide", studyUid: F.SLIDE_STUDY, seriesUid: s.series, sopUid: s.base.SOPInstanceUID, sopClass: WSI,
    points, text, cal, uid, modality: "SM",
  };
  if (cls !== undefined) record.cls = cls;
  return MS.toRequestMeasurement(record, s.base);
}

const plan = (s, measurements, extra = {}) => ({ [s.series]: { measurements, supersedesSops: [], emptyImages: [], slide: true, ...extra } });

// Every content item under `root`, depth first.
function walk(root, out = []) {
  for (const it of items(root.ContentSequence)) {
    out.push(it);
    walk(it, out);
  }
  return out;
}
const conceptOf = (it) => {
  const c = items(it.ConceptNameCodeSequence)[0];
  return c ? `${one(c.CodingSchemeDesignator)}:${one(c.CodeValue)}` : null;
};
const unitOf = (it) => one(items(items(it.MeasuredValueSequence)[0].MeasurementUnitsCodeSequence)[0].CodeValue);
const valueOf = (it) => Number(one(items(it.MeasuredValueSequence)[0].NumericValue));

function build(s, measurements, extra = {}, now = NOW) {
  return G.planMeasurementGsps({ facts: s.facts, metadata: s.md, saveId: `save-${now.getTime()}`, plan: plan(s, measurements, extra), by: "Ana", user: "ana", now });
}
const LATER = new Date("2026-12-12T11:00:00Z");
const LATEST = new Date("2026-12-12T12:00:00Z");

test("content tree: TID 1500, the base level with VOLUME, length and area in µm, tracking UIDs, counts and density per class", async () => {
  const s = await openSlide();
  const len = rec(s, { id: "len", type: "length", points: [[100, 100], [500, 100]], uid: "2.25.1001" }); // 400 px = 100 µm
  // A 2000 x 2000 px polygon is 0.5 mm x 0.5 mm = 0.25 mm² (shown in mm² as 250000 µm²).
  const poly = rec(s, { id: "poly", type: "polygon", points: [[0, 0], [2000, 0], [2000, 2000], [0, 2000]], uid: "2.25.1002" });
  const c1 = rec(s, { id: "c1", type: "count", points: [[10, 10]], cls: 0, text: "Tumour" });
  const c2 = rec(s, { id: "c2", type: "count", points: [[20, 20]], cls: 0, text: "Tumour" });
  const c3 = rec(s, { id: "c3", type: "count", points: [[30, 30]], cls: 2 });
  const c4 = rec(s, { id: "c4", type: "count", points: [[3000, 30]], cls: 2 }); // outside the polygon
  const { objects, skipped } = build(s, [len, poly, c1, c2, c3, c4]);
  assert.deepEqual(skipped, []);
  assert.equal(objects.length, 1);
  const [o] = objects;
  assert.equal(o.kind, "sr");
  assert.equal(o.imageSeriesUid, s.series);
  assert.notEqual(o.seriesInstanceUid, s.series);
  const j = JSON.parse(wasm.readJson(E.encodeObject(o).bytes));
  assert.equal(one(j.SOPClassUID), COMPREHENSIVE_SR);
  assert.equal(one(j.Modality), "SR");
  assert.equal(one(j.SeriesDescription), "Slide Measurements");
  assert.equal(one(items(j.ConceptNameCodeSequence)[0].CodeValue), "126000");
  const template = items(j.ContentTemplateSequence)[0];
  assert.equal(one(template.TemplateIdentifier), "1500");
  const all = walk(j);
  // Procedure reported: Whole Slide Imaging.
  const proc = all.find((it) => conceptOf(it) === "DCM:121058");
  assert.equal(one(items(proc.ConceptCodeSequence)[0].CodeValue), "112703");
  // Every SCOORD selects the base level, with VOLUME pixel origin.
  const scoords = all.filter((it) => one(it.ValueType) === "SCOORD");
  assert.ok(scoords.length >= 4, String(scoords.length));
  for (const sc of scoords) {
    const image = items(sc.ContentSequence).find((it) => one(it.ValueType) === "IMAGE");
    assert.equal(one(image.RelationshipType), "SELECTED FROM");
    const ref = items(image.ReferencedSOPSequence)[0];
    assert.equal(one(ref.ReferencedSOPInstanceUID), s.base.SOPInstanceUID);
    assert.equal(one(ref.ReferencedSOPClassUID), WSI);
    assert.equal(one(ref.PixelOriginInterpretation), "VOLUME");
  }
  const groups = all.filter((it) => conceptOf(it) === "DCM:125007");
  const tracking = (g) => one(items(g.ContentSequence).find((it) => conceptOf(it) === "DCM:112040").UID);
  const label = (g) => one(items(g.ContentSequence).find((it) => conceptOf(it) === "DCM:112039").TextValue);
  assert.deepEqual(groups.map(label), [len.label, poly.label, "Count: Tumour", "Count: Class 3"]);
  assert.deepEqual(groups.slice(0, 2).map(tracking), ["2.25.1001", "2.25.1002"]);
  // Length: SCT 410668003 in µm; the polygon's area SCT 42798000 in mm² (0.25 mm²), a closed POLYLINE.
  const [gLen, gPoly, gTumour, gOther] = groups;
  const lenNum = items(gLen.ContentSequence).find((it) => conceptOf(it) === "SCT:410668003");
  assert.equal(unitOf(lenNum), "um");
  assert.ok(Math.abs(valueOf(lenNum) - 100) < 1e-6);
  const area = items(gPoly.ContentSequence).find((it) => conceptOf(it) === "SCT:42798000");
  assert.equal(unitOf(area), "um2");
  assert.ok(Math.abs(valueOf(area) - 250000) < 1e-3, String(valueOf(area)));
  const polyScoord = items(gPoly.ContentSequence).find((it) => one(it.ValueType) === "SCOORD");
  assert.equal(one(polyScoord.GraphicType), "POLYLINE");
  const gd = nums(polyScoord.GraphicData);
  assert.deepEqual(gd.slice(0, 2), gd.slice(-2), "closed: the first point repeated");
  // The polygon's counts: Tumour 2, Class 3 1, each with its density per mm² (2 / 0.25 = 8, 1 / 0.25 = 4).
  const counts = items(gPoly.ContentSequence).filter((it) => conceptOf(it) === "99DV:DV-COUNT");
  const densities = items(gPoly.ContentSequence).filter((it) => conceptOf(it) === "99DV:DV-DENSITY");
  const classOf = (it) => one(items(it.ContentSequence).find((c) => conceptOf(c) === "99DV:DV-CLASS").TextValue);
  assert.deepEqual(counts.map((it) => [classOf(it), valueOf(it), unitOf(it)]), [["Tumour", 2, "{count}"], ["Class 3", 1, "{count}"]]);
  assert.deepEqual(densities.map((it) => [classOf(it), valueOf(it), unitOf(it)]), [["Tumour", 8, "{count}/mm2"], ["Class 3", 4, "{count}/mm2"]]);
  // A class's group: its points as a MULTIPOINT, their number.
  const sc = items(gTumour.ContentSequence).find((it) => one(it.ValueType) === "SCOORD");
  assert.equal(one(sc.GraphicType), "MULTIPOINT");
  assert.deepEqual(nums(sc.GraphicData), [10, 10, 20, 20]);
  assert.equal(valueOf(items(gOther.ContentSequence).find((it) => conceptOf(it) === "99DV:DV-COUNT")), 2);
  // The private coding scheme is declared.
  assert.ok(items(j.CodingSchemeIdentificationSequence).some((it) => one(it.CodingSchemeDesignator) === "99DV"));
  // The marker.
  const marker = C.markerOf(j);
  assert.equal(marker.set, `slide:${s.series}`);
  assert.equal(marker.user, "ana");
  s.source.close();
});

test("tracking UIDs: a record's own, kept from save to save; a class's the same each time it is made", async () => {
  const s = await openSlide();
  const len = rec(s, { id: "len", type: "length", points: [[0, 0], [10, 0]], uid: "2.25.42" });
  const c = rec(s, { id: "c", type: "count", points: [[5, 5]], cls: 1 });
  const uidsOf = (o) => {
    const j = JSON.parse(wasm.readJson(E.encodeObject(o).bytes));
    return walk(j).filter((it) => conceptOf(it) === "DCM:112040").map((it) => one(it.UID));
  };
  const a = uidsOf(build(s, [len, c]).objects[0]);
  const b = uidsOf(build(s, [len, c]).objects[0]);
  assert.deepEqual(a, b);
  assert.equal(a[0], "2.25.42");
  assert.match(a[1], /^2\.25\.\d+$/);
  assert.equal(SR.derivedUid("x"), SR.derivedUid("x"));
  assert.notEqual(SR.derivedUid("x"), SR.derivedUid("y"));
  assert.ok(SR.derivedUid("x").length <= 64);
  s.source.close();
});

test("round trip: stored, read back as the same records; a later save supersedes it; emptied, a tombstone hides both", async () => {
  const s = await openSlide();
  const poly = rec(s, { id: "poly", type: "polygon", points: [[0, 0], [400, 0], [400, 300], [0, 300]], uid: "2.25.7" });
  const txt = rec(s, { id: "txt", type: "text", points: [[50, 60]], text: "Margin" });
  const arrow = rec(s, { id: "arr", type: "arrow", points: [[70, 80], [90, 100]], text: "Here" });
  const c = rec(s, { id: "c", type: "count", points: [[100, 100]], cls: 3, text: "Lymphocyte" });
  const first = build(s, [poly, txt, arrow, c]).objects;
  let out = await s.source.addObjects(first.map((o) => E.encodeObject(o)));
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  s.md = await s.metadata();
  const records = MS.recordsFromMetadata(s.md, F.SLIDE_STUDY);
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.deepEqual([...byId.keys()].sort(), ["arr", "c", "poly", "txt"]);
  for (const m of [poly, txt, arrow, c]) {
    const r = byId.get(m.id);
    assert.equal(r.space, "slide", m.id);
    assert.deepEqual(r.points, m.points, m.id);
    assert.equal(r.sopUid, s.base.SOPInstanceUID);
    assert.equal(r.seriesUid, s.series);
    assert.equal(r.owner, "ana");
    assert.equal(r.gsps, first[0].sopInstanceUid);
  }
  assert.equal(byId.get("poly").uid, "2.25.7");
  assert.equal(byId.get("c").cls, 3);
  assert.equal(byId.get("c").text, "Lymphocyte");
  assert.equal(byId.get("txt").text, "Margin");
  assert.equal(byId.get("poly").cal.colMm, CAL.colMm);

  // The owner's object in force, as the save plans with it: a slide entry, its tombstone referencing the base level.
  const [own] = MS.storedOwnFrom(globalThis.DVObjects.ownInForce(s.md, "ana", "slide:"));
  assert.equal(own.slide, true);
  assert.equal(own.series, s.series);
  assert.deepEqual(own.images.map((i) => [i.sop, i.sopClass]), [[s.base.SOPInstanceUID, WSI]]);

  // Saved again with a change: supersedes the first.
  const moved = { ...poly, points: [[0, 0], [800, 0], [800, 300], [0, 300]] };
  const second = build(s, [moved, txt, arrow, c], { supersedesSops: [first[0].sopInstanceUid] }, LATER).objects;
  assert.equal(second[0].seriesInstanceUid, first[0].seriesInstanceUid, "the same slide measurement series");
  assert.deepEqual(C.markerOf(JSON.parse(wasm.readJson(E.encodeObject(second[0]).bytes))).supersedes, [first[0].sopInstanceUid]);
  out = await s.source.addObjects(second.map((o) => E.encodeObject(o)));
  assert.equal(out.failed.length, 0);
  s.md = await s.metadata();
  const after = MS.recordsFromMetadata(s.md, F.SLIDE_STUDY);
  assert.deepEqual(after.find((r) => r.id === "poly").points, moved.points);
  assert.deepEqual(after.map((r) => [r.id, r.gsps === second[0].sopInstanceUid, r.gsps === first[0].sopInstanceUid]).sort(), [["arr", true, false], ["c", true, false], ["poly", true, false], ["txt", true, false]]);

  // Everything deleted: a tombstone over the second.
  const tomb = build(s, [], { supersedesSops: [second[0].sopInstanceUid], emptyImages: [{ sop: s.base.SOPInstanceUID, sopClass: WSI }] }, LATEST).objects;
  assert.equal(tomb.length, 1);
  const tj = JSON.parse(wasm.readJson(E.encodeObject(tomb[0]).bytes));
  assert.equal(C.markerOf(tj).empty, true);
  out = await s.source.addObjects(tomb.map((o) => E.encodeObject(o)));
  assert.equal(out.failed.length, 0);
  s.md = await s.metadata();
  assert.deepEqual(MS.recordsFromMetadata(s.md, F.SLIDE_STUDY), []);
  s.source.close();
});

test("another reader's slide SR is read back read-only, theirs", async () => {
  const s = await openSlide();
  const len = rec(s, { id: "len", type: "length", points: [[0, 0], [40, 0]] });
  const { objects } = G.planMeasurementGsps({ facts: s.facts, metadata: s.md, saveId: "x", plan: plan(s, [len]), by: "Ben", user: "ben", now: NOW });
  await s.source.addObjects(objects.map((o) => E.encodeObject(o)));
  s.md = await s.metadata();
  const [r] = MS.recordsFromMetadata(s.md, F.SLIDE_STUDY, { me: "ana" });
  assert.equal(r.owner, "ben");
  assert.equal(r.space, "slide");
  s.source.close();
});

test("skips: no SOP class, a text with no text, too few points; nothing built for them", async () => {
  const s = await openSlide();
  const noClass = { ...rec(s, { id: "a", type: "length", points: [[0, 0], [1, 1]] }), sopClass: undefined };
  const noText = rec(s, { id: "b", type: "text", points: [[0, 0]] });
  const short = rec(s, { id: "c", type: "polygon", points: [[0, 0], [1, 1]] });
  const { objects, skipped } = build(s, [noClass, noText, short]);
  assert.deepEqual(objects, []);
  assert.deepEqual(skipped.map((x) => x.id).sort(), ["a", "b", "c"]);
  assert.equal(SR.slideMeasurementSkip(rec(s, { id: "d", type: "count", points: [[2, 2]], cls: 0 })), null);
  s.source.close();
});

test("values: µm below 1 mm, mm above; µm² below 1 mm², mm² above; pixels without a spacing", () => {
  const m = (type, points, cal = CAL) => ({ type, points, cal });
  assert.deepEqual(SR.slideValueOf(m("length", [[0, 0], [400, 0]])), { value: 100, unit: "um" });
  const long = SR.slideValueOf(m("length", [[0, 0], [8000, 0]]));
  assert.equal(long.unit, "mm");
  assert.ok(Math.abs(long.value - 2) < 1e-12);
  const big = SR.slideValueOf(m("polygon", [[0, 0], [8000, 0], [8000, 8000], [0, 8000]]));
  assert.equal(big.unit, "mm2");
  assert.ok(Math.abs(big.value - 4) < 1e-9);
  assert.deepEqual(SR.slideValueOf(m("rect", [[0, 0], [10, 20]], null)), { value: 200, unit: "px2" });
});

test("countsIn and regionContains: rectangle, ellipse, polygon, freehand", () => {
  const pt = (x, y, cls) => ({ type: "count", points: [[x, y]], cls });
  const points = [pt(5, 5, 0), pt(9, 1, 1), pt(50, 50, 0), pt(1, 9, 1)];
  assert.deepEqual([...SR.countsIn({ type: "rect", points: [[0, 0], [10, 10]] }, points)].sort(), [[0, 1], [1, 2]]);
  assert.deepEqual([...SR.countsIn({ type: "ellipse", points: [[0, 0], [10, 10]] }, points)], [[0, 1]]);
  const tri = { type: "polygon", points: [[0, 0], [10, 0], [0, 10]] };
  assert.equal(SR.regionContains(tri, 2, 2), true);
  assert.equal(SR.regionContains(tri, 8, 8), false);
  assert.equal(SR.regionContains({ ...tri, type: "freehand" }, 2, 2), true);
  assert.equal(SR.regionContains({ type: "length", points: [[0, 0], [10, 10]] }, 5, 5), false);
});
