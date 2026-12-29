// The measurement GSPS builder (src/core/objects/gsps.js): built, encoded, added to an open WasmSource and read back by the
// viewer's own reader (measurement-save.js recordsFromMetadata) as the same records.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { expectStudyClock, withTz } = require("./study-clock.js");
const path = require("node:path");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const MS = require("../src/viewer/measurement-save.js");

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, G, files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  G = await import("../src/core/objects/gsps.js");
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
  files = F.makeLocalFixtures(wasm);
});

const NOW = new Date("2026-12-12T10:00:00Z");

// The node env reads bytes synchronously: the source's `new Blob([bytes])` becomes a MemBlob (as add-objects.test.js).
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

const SER = () => ({ ct: `${F.STUDY_A1}.1`, mr: `${F.STUDY_A1}.2`, us: `${F.STUDY_A1}.3` });
const SOP = () => ({ ct1: `${F.STUDY_A1}.1.1`, ct2: `${F.STUDY_A1}.1.2`, mr: `${F.STUDY_A1}.2.1`, us: `${F.STUDY_A1}.3.1` });
const factsOf = (s) => C.studyFacts(s.bySop.get(SOP().ct1));

// A store record (measurements.js shape) on an image of the open study -> the request measurement the builder takes.
function rec(s, { id, type, sop, series, points, frameIndex = 0, frameCount, text, sopClass }) {
  const md = s.bySop.get(sop);
  const record = {
    id, type, space: "image", seriesUid: series, sopUid: sop, points, frameIndex, text: text || "",
    sopClass: sopClass === undefined ? md.SOPClassUID : sopClass,
    frameCount: frameCount || 1,
    modality: md.Modality,
    cal: { calibrated: true, colMm: 0.5, rowMm: 0.5, source: "PixelSpacing" },
  };
  return MS.toRequestMeasurement(record, md);
}

const entry = (measurements, supersedesSops = [], emptyImages = []) => ({ measurements, supersedesSops, emptyImages });

async function store(s, objects) {
  const out = await s.source.addObjects(objects.map((o) => E.encodeObject(o)));
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  s.md = await s.metadata();
  return out;
}

// readJson gives a multi-value as an array or a "\\"-joined string.
const nums = (v) => [].concat(v).flatMap((x) => String(x).split("\\")).map(Number);
const items = (el) => (el && Array.isArray(el) ? el : el ? [el] : []);

test("round trip: built, encoded, added, read back as the same records", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const len = rec(s, { id: "m-len", type: "length", sop: sop.ct1, series: ser.ct, points: [[2.5, 3.25], [20, 24.5]] });
  const ell = rec(s, { id: "m-ell", type: "ellipse", sop: sop.ct2, series: ser.ct, points: [[4, 4], [16, 10]] });
  const txt = rec(s, { id: "m-txt", type: "text", sop: sop.ct1, series: ser.ct, points: [[6, 28]], text: "Nodule" });
  const ang = rec(s, { id: "m-ang", type: "angle", sop: sop.mr, series: ser.mr, points: [[2, 2], [10, 10], [20, 4]], frameIndex: 1, frameCount: 3 });
  assert.equal(ang.frame, 2);
  const plan = { [ser.ct]: entry([len, ell, txt]), [ser.mr]: entry([ang]) };
  const { objects, skipped } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-1", plan, by: "Ana", user: "ana", now: NOW });
  assert.deepEqual(skipped, []);
  assert.equal(objects.length, 2);
  assert.deepEqual(objects.map((o) => o.imageSeriesUid), [ser.ct, ser.mr]);
  assert.equal(objects[0].seriesInstanceUid, objects[1].seriesInstanceUid, "one series per save");
  assert.deepEqual(objects.map((o) => o.dataset["00200013"].Value[0]), [1, 2]);

  const out = await store(s, objects);
  assert.deepEqual(out.added, objects.map((o) => o.sopInstanceUid));
  const records = MS.recordsFromMetadata(s.md, F.STUDY_A1);
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.deepEqual([...byId.keys()].sort(), ["m-ang", "m-ell", "m-len", "m-txt"]);
  for (const [m, o] of [[len, objects[0]], [ell, objects[0]], [txt, objects[0]], [ang, objects[1]]]) {
    const r = byId.get(m.id);
    assert.deepEqual(r.points, m.points, m.id);
    assert.equal(r.sopUid, m.sop);
    assert.equal(r.seriesUid, m.series);
    assert.equal(r.owner, "ana");
    assert.equal(r.gsps, o.sopInstanceUid);
  }
  assert.equal(byId.get("m-ang").frameIndex, 1);
  assert.equal(byId.get("m-ang").frameCount, 3);
  assert.equal(byId.get("m-len").frameIndex, 0);
  assert.equal(byId.get("m-txt").text, "Nodule");

  // The CT object as any DICOM reader sees it.
  const bytes = E.encodeObject(objects[0]).bytes;
  const j = JSON.parse(wasm.readJson(bytes));
  assert.equal([].concat(j.ContentLabel)[0], "DV_MEASURE");
  assert.equal([].concat(j.SOPClassUID)[0], C.SOP_CLASS.GSPS);
  assert.equal([].concat(j.Modality)[0], "PR");
  assert.equal([].concat(j["00990020"].Value)[0], "DCMNORM VIEWER");
  const pnText = (v) => { const x = [].concat(v)[0]; return x && typeof x === "object" ? x.Alphabetic : x; };
  assert.equal(pnText(j.ContentCreatorName), "Ana");
  assert.equal(pnText(j.OperatorsName), "Ana");
  const anns = items(j.GraphicAnnotationSequence);
  const graphics = anns.flatMap((a) => items(a.GraphicObjectSequence));
  const texts = anns.flatMap((a) => items(a.TextObjectSequence));
  const types = new Set(graphics.map((g) => [].concat(g.GraphicType)[0]));
  assert.ok(types.has("POLYLINE") && types.has("ELLIPSE"), [...types].join());
  assert.ok(texts.some((t) => [].concat(t.UnformattedTextValue)[0] === "Nodule"));
  assert.equal([].concat(items(j.GraphicLayerSequence)[0].GraphicLayer)[0], "DV MEASUREMENTS");
  assert.equal([].concat(items(j.GraphicLayerSequence)[0].GraphicLayerDescription)[0], "Measurements");
  // Geometry in PIXEL units, (0,0) the top-left corner of the first pixel: the record's points as they are.
  const poly = graphics.find((g) => [].concat(g.GraphicType)[0] === "POLYLINE");
  assert.equal([].concat(poly.GraphicAnnotationUnits)[0], "PIXEL");
  assert.deepEqual(nums(poly.GraphicData), [2.5, 3.25, 20, 24.5]);
  // Displayed area: the whole 32x32 image, 1-based pixel indices.
  const area = items(j.DisplayedAreaSelectionSequence)[0];
  assert.deepEqual(nums(area.DisplayedAreaTopLeftHandCorner), [1, 1]);
  assert.deepEqual(nums(area.DisplayedAreaBottomRightHandCorner), [32, 32]);
  // CT: the Modality LUT in HU.
  assert.equal([].concat(j.RescaleType)[0], "HU");
  // The marker.
  const marker = C.markerOf(j);
  assert.equal(marker.user, "ana");
  assert.equal(marker.set, `gsps:${ser.ct}`);
  assert.deepEqual(marker.supersedes, []);
  assert.equal(marker.savedAt, NOW.toISOString());
  // The MR object references frame 2 only.
  const mr = JSON.parse(wasm.readJson(E.encodeObject(objects[1]).bytes));
  const ref = items(items(mr.GraphicAnnotationSequence)[0].ReferencedImageSequence)[0];
  assert.deepEqual(nums(ref.ReferencedFrameNumber), [2]);
  s.source.close();
});

test("skips: MPR, no SOP class, no image size; nothing is built for them", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const mpr = { id: "k-mpr", type: "length", points: [[1, 1], [5, 5]] }; // a patient-space record has no source image
  const noClass = rec(s, { id: "k-class", type: "length", sop: sop.ct1, series: ser.ct, points: [[1, 1], [5, 5]], sopClass: "" });
  const noSize = rec(s, { id: "k-size", type: "length", sop: sop.ct2, series: ser.ct, points: [[1, 1], [5, 5]] });
  delete noSize.image.rows;
  const plan = { mpr: entry([mpr]), [ser.ct]: entry([noClass, noSize]) };
  const { objects, skipped } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-2", plan, by: "Ana", user: "ana", now: NOW });
  assert.equal(objects.length, 0);
  assert.deepEqual(
    skipped.map((x) => `${x.id}:${x.reason}`).sort(),
    ["k-class:sop_class_unknown", "k-mpr:mpr", "k-size:image_size_unknown"],
  );
  assert.equal(G.measurementGspsSkip({ ...rec(s, { id: "t", type: "text", sop: sop.ct1, series: ser.ct, points: [[1, 1]] }) }), "not_drawable");
  s.source.close();
});

const one = (v) => [].concat(v)[0];

test("colour images: a Color Softcopy Presentation State, without LUTs and with sRGB's profile, read back as the same records", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const us = rec(s, { id: "c-len", type: "length", sop: sop.us, series: ser.us, points: [[1, 1], [5, 5]] });
  const arrow = rec(s, { id: "c-arrow", type: "arrow", sop: sop.us, series: ser.us, points: [[2, 2], [9, 9]], text: "here" });
  us.image.window = { center: 100, width: 200 };
  Object.assign(us.image, { rescaleSlope: 1, rescaleIntercept: 0 });
  const save = (plan, saveId) => G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId, plan, by: "Ana", user: "ana", now: NOW });
  const { objects, skipped } = save({ [ser.us]: entry([us, arrow]) }, "save-c1");
  assert.deepEqual([skipped, objects.length, objects[0].kind], [[], 1, "gsps"]);
  await store(s, objects);
  assert.deepEqual(MS.recordsFromMetadata(s.md, F.STUDY_A1).map((r) => [r.id, r.points, r.gsps]).sort(), [
    ["c-arrow", arrow.points, objects[0].sopInstanceUid],
    ["c-len", us.points, objects[0].sopInstanceUid],
  ]);
  const j = JSON.parse(wasm.readJson(E.encodeObject(objects[0]).bytes));
  assert.deepEqual([one(j.SOPClassUID), one(j.Modality), one(j.ColorSpace)], [C.SOP_CLASS.COLOR_PS, "PR", "SRGB"]);
  for (const keyword of ["PresentationLUTShape", "SoftcopyVOILUTSequence", "RescaleSlope", "RescaleIntercept", "RescaleType"]) assert.equal(j[keyword], undefined, keyword);
  assert.ok(j.ICCProfile, "the profile is required");
  assert.equal(items(j.GraphicAnnotationSequence).flatMap((a) => items(a.GraphicObjectSequence)).length, 3);

  // Emptied: a colour one again, over the same image.
  const gone = save({ [ser.us]: entry([], [objects[0].sopInstanceUid], [{ sop: us.sop, sopClass: us.sopClass, image: us.image }]) }, "save-c2");
  await store(s, gone.objects);
  assert.equal(gone.objects[0].dataset["00080016"].Value[0], C.SOP_CLASS.COLOR_PS);
  assert.deepEqual(MS.recordsFromMetadata(s.md, F.STUDY_A1), []);
  s.source.close();
});

test("a series with grayscale and colour images: an object of each kind; palette images are in colour", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const make = (id, photometric, at) => {
    const m = rec(s, { id, type: "length", sop: at, series: ser.ct, points: [[1, 1], [5, 5]] });
    m.image = { ...m.image, photometric };
    return m;
  };
  const list = [make("a", "MONOCHROME2", sop.ct1), make("b", "YBR_FULL_422", sop.ct2), make("c", "PALETTE COLOR", sop.ct2)];
  const { objects } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-m", plan: { [ser.ct]: entry(list) }, by: "Ana", user: "ana", now: NOW });
  assert.deepEqual(objects.map((o) => o.dataset["00080016"].Value[0]), [C.SOP_CLASS.GSPS, C.SOP_CLASS.COLOR_PS]);
  assert.deepEqual(objects.map((o) => o.dataset["00700081"].Value[0]), ["Measurements (1)", "Measurements (2)"]);
  assert.equal(objects[0].seriesInstanceUid, objects[1].seriesInstanceUid);
  s.source.close();
});

test("the sRGB profile is an input profile that leaves the colours as they are", async () => {
  const { srgbInputProfile } = await import("../src/core/objects/srgb-profile.js");
  const profile = srgbInputProfile();
  const chars = (from, n) => String.fromCharCode(...profile.subarray(from, from + n));
  assert.deepEqual([chars(12, 4), chars(16, 4), chars(20, 4), chars(36, 4)], ["scnr", "RGB ", "XYZ ", "acsp"]);
  assert.equal(new DataView(profile.buffer).getUint32(0), profile.length);
  const picture = (own) => wasm.renderFrame(F.colourClip(wasm, { frames: 1, profile: own }).bytes, { format: "png", frameIndex: 0, applyIccProfile: true }).data;
  const { inflateSync } = require("node:zlib");
  const rowsOf = (png) => {
    const b = Buffer.from(png);
    const parts = [];
    for (let at = 8; at < b.length; at += 12 + b.readUInt32BE(at)) if (b.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(b.subarray(at + 8, at + 8 + b.readUInt32BE(at)));
    return { raw: inflateSync(Buffer.concat(parts)), type: b[25] };
  };
  const [plain, managed] = [rowsOf(picture(null)), rowsOf(picture(profile))];
  assert.deepEqual([managed.type, managed.raw.length], [plain.type, plain.raw.length]);
  let most = 0;
  plain.raw.forEach((v, i) => (most = Math.max(most, Math.min(Math.abs(v - managed.raw[i]), 256 - Math.abs(v - managed.raw[i])))));
  assert.ok(most <= 2, `a colour is off by ${most}`);
});

test("tombstone: an emptied series supersedes its old GSPS, both hidden", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const first = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-3", plan: { [ser.ct]: entry([rec(s, { id: "m1", type: "length", sop: sop.ct1, series: ser.ct, points: [[1, 1], [9, 9]] })]) }, by: "Ana", user: "ana", now: NOW });
  await store(s, first.objects);
  const old = first.objects[0].sopInstanceUid;
  const image = { sop: sop.ct1, sopClass: s.bySop.get(sop.ct1).SOPClassUID, image: MS.imageFacts(s.bySop.get(sop.ct1)) };
  const later = new Date(NOW.getTime() + 60000);
  const { objects } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-4", plan: { [ser.ct]: entry([], [old], [image]) }, by: "Ana", user: "ana", now: later });
  assert.equal(objects.length, 1);
  const tomb = objects[0];
  const marker = JSON.parse(tomb.dataset[C.PRIVATE.markerTag].Value[0]);
  assert.equal(marker.empty, true);
  assert.deepEqual(marker.supersedes, [old]);
  assert.equal(marker.set, `gsps:${ser.ct}`);
  assert.deepEqual(JSON.parse(tomb.dataset[C.PRIVATE.recordsTag].Value[0]).measurements, []);
  assert.equal(tomb.dataset["00700001"], undefined, "no graphic annotation");
  assert.equal(tomb.dataset["00700060"], undefined, "no graphic layer");
  assert.ok(tomb.dataset["00081115"].Value[0]["00081140"].Value.length, "references the image");
  await store(s, objects);
  const hidden = globalThis.DV.supersededSopUids(s.md);
  assert.ok(hidden.has(old) && hidden.has(tomb.sopInstanceUid));
  assert.deepEqual(MS.recordsFromMetadata(s.md, F.STUDY_A1), []);
  s.source.close();
});

test("every measurement of an entry skipped, with something to supersede: a tombstone, the skipped reported", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const first = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-3b", plan: { [ser.ct]: entry([rec(s, { id: "m1", type: "length", sop: sop.ct1, series: ser.ct, points: [[1, 1], [9, 9]] })]) }, by: "Ana", user: "ana", now: NOW });
  await store(s, first.objects);
  const old = first.objects[0].sopInstanceUid;
  const image = { sop: sop.ct1, sopClass: s.bySop.get(sop.ct1).SOPClassUID, image: MS.imageFacts(s.bySop.get(sop.ct1)) };
  const noClass = rec(s, { id: "m1", type: "length", sop: sop.ct1, series: ser.ct, points: [[1, 1], [9, 9]], sopClass: "" });
  const later = new Date(NOW.getTime() + 60000);
  const { objects, skipped } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-4b", plan: { [ser.ct]: entry([noClass], [old], [image]) }, by: "Ana", user: "ana", now: later });
  assert.deepEqual(skipped, [{ id: "m1", reason: "sop_class_unknown" }]);
  assert.equal(objects.length, 1);
  const marker = JSON.parse(objects[0].dataset[C.PRIVATE.markerTag].Value[0]);
  assert.equal(marker.empty, true);
  assert.deepEqual(marker.supersedes, [old]);
  s.source.close();
});

test("series reuse: a later save joins the series of the study's DV GSPS", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const a = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-5", plan: { [ser.ct]: entry([rec(s, { id: "a", type: "length", sop: sop.ct1, series: ser.ct, points: [[1, 1], [9, 9]] })]) }, by: "Ana", user: "ana", now: NOW });
  await store(s, a.objects);
  const b = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-6", plan: { [ser.mr]: entry([rec(s, { id: "b", type: "length", sop: sop.mr, series: ser.mr, points: [[1, 1], [9, 9]] })]) }, by: "Bo", user: "bo", now: NOW });
  assert.equal(b.objects[0].seriesInstanceUid, a.objects[0].seriesInstanceUid);
  assert.equal(b.objects[0].dataset["00200013"].Value[0], 2, "next instance number in that series");
  s.source.close();
});

test("output shape: seriesInstanceUid and imageSeriesUid, never seriesUid", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const { objects } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-7", plan: { [ser.ct]: entry([rec(s, { id: "x", type: "rect", sop: sop.ct1, series: ser.ct, points: [[1, 1], [9, 9]] })]) }, by: "Ana", user: "ana", now: NOW });
  for (const o of objects) {
    assert.equal(o.kind, "gsps");
    assert.ok(C.isUid(o.seriesInstanceUid) && C.isUid(o.sopInstanceUid));
    assert.match(o.sopInstanceUid, /^2\.25\./);
    assert.equal(o.imageSeriesUid, ser.ct);
    assert.equal(Object.hasOwn(o, "seriesUid"), false);
  }
  s.source.close();
});

test("measurementShapes: closed shapes repeat the first point, ellipse lists its major axis first", () => {
  const rect = G.measurementShapes({ type: "rect", points: [[10, 2], [2, 6]] });
  assert.deepEqual(rect, [{ type: "POLYLINE", points: [[2, 2], [10, 2], [10, 6], [2, 6], [2, 2]], closed: true }]);
  const tall = G.measurementShapes({ type: "ellipse", points: [[0, 0], [4, 10]] })[0];
  assert.deepEqual(tall.points, [[2, 0], [2, 10], [0, 5], [4, 5]]);
  const free = G.measurementShapes({ type: "freehand", points: [[0, 0], [4, 0], [4, 4]] })[0];
  assert.deepEqual(free.points.at(-1), [0, 0]);
});

// ---- fix round 1 ----

test("imageFacts: pixel aspect from the image's own spacing, reduced; none when square, unknown or only calibrated", () => {
  const base = { Rows: 10, Columns: 20 };
  assert.deepEqual(MS.imageFacts({ ...base, PixelSpacing: [0.5, 0.25] }).pixelAspect, [2, 1]);
  assert.deepEqual(MS.imageFacts({ ...base, PixelSpacing: "0.3\\0.2" }).pixelAspect, [3, 2]);
  assert.equal(MS.imageFacts({ ...base, PixelSpacing: [0.7, 0.7] }).pixelAspect, undefined);
  assert.deepEqual(MS.imageFacts({ ...base, PixelAspectRatio: "4\\3" }).pixelAspect, [4, 3]);
  assert.deepEqual(MS.imageFacts({ ...base, ImagerPixelSpacing: [0.2, 0.1], PixelAspectRatio: "1\\1" }).pixelAspect, [2, 1]);
  const shared = { SharedFunctionalGroupsSequence: [{ PixelMeasuresSequence: [{ PixelSpacing: [1.5, 1] }] }] };
  assert.deepEqual(MS.imageFacts({ ...base, ...shared }).pixelAspect, [3, 2]);
  assert.equal(MS.imageFacts(base, { cal: { calibrated: true, colMm: 0.1, rowMm: 0.3 } }).pixelAspect, undefined);
});

test("PresentationPixelAspectRatio: the image's aspect, one displayed-area item per aspect", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const wide = rec(s, { id: "w", type: "length", sop: sop.ct1, series: ser.ct, points: [[1, 1], [9, 9]] });
  wide.image.pixelAspect = MS.imageFacts({ ...s.bySop.get(sop.ct1), PixelSpacing: [0.5, 0.25] }).pixelAspect;
  const square = rec(s, { id: "q", type: "length", sop: sop.ct2, series: ser.ct, points: [[1, 1], [9, 9]] });
  const { objects } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-a", plan: { [ser.ct]: entry([wide, square]) }, by: "Ana", user: "ana", now: NOW });
  assert.equal(objects.length, 1);
  const j = JSON.parse(wasm.readJson(E.encodeObject(objects[0]).bytes));
  const areas = items(j.DisplayedAreaSelectionSequence);
  assert.equal(areas.length, 2);
  const bySop = new Map(areas.map((a) => [[].concat(items(a.ReferencedImageSequence)[0].ReferencedSOPInstanceUID)[0], nums(a.PresentationPixelAspectRatio)]));
  assert.deepEqual(bySop.get(sop.ct1), [2, 1]);
  assert.deepEqual(bySop.get(sop.ct2), [1, 1]);
  s.source.close();
});

test("ST text: disallowed controls dropped, clipped by code point", async () => {
  assert.equal(C.st("a\u0001b\tc\nd\re\u000cf\u001b\u0085"), "a b\tc\nd\re\u000cf  ");
  const astral = "\u{1D11E}";
  assert.equal(C.st("a".repeat(1023) + astral + "zz"), "a".repeat(1023) + astral);
  assert.doesNotMatch(C.st("a".repeat(1022) + astral.repeat(3)), /[\ud800-\udbff]$/);
  const s = await open();
  const ser = SER();
  const t = rec(s, { id: "t", type: "text", sop: SOP().ct1, series: ser.ct, points: [[4, 4]], text: "x\u0001y" });
  const { objects } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-b", plan: { [ser.ct]: entry([t]) }, by: "Ana", user: "ana", now: NOW });
  const text = objects[0].dataset["00700001"].Value[0]["00700008"].Value[0]["00700006"].Value[0];
  assert.equal(text, "x y");
  s.source.close();
});

test("a measurement under another series' plan entry is skipped: series_mismatch", async () => {
  const s = await open();
  const ser = SER();
  const m = rec(s, { id: "mm", type: "length", sop: SOP().mr, series: ser.mr, points: [[1, 1], [9, 9]] });
  const out = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-c", plan: { [ser.ct]: entry([m]) }, by: "Ana", user: "ana", now: NOW });
  assert.equal(out.objects.length, 0);
  assert.deepEqual(out.skipped, [{ id: "mm", reason: "series_mismatch" }]);
  s.source.close();
});

test("an image's window is that of its first measurement that has one: the reader may have set it after the first was made", async () => {
  const s = await open();
  const { ct: series } = SER();
  const { ct1: sop } = SOP();
  const measured = (id, window) => {
    const m = rec(s, { id, type: "length", sop, series, points: [[2, 3], [20, 24]] });
    return { ...m, image: { ...m.image, window } };
  };
  const windowsOf = (...windows) => {
    const plan = { [series]: entry(windows.map((w, i) => measured(`m${i}`, w))) };
    const { objects } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-w", plan, by: "Ana", user: "ana", now: NOW });
    assert.equal(objects.length, 1);
    return (objects[0].dataset["00283110"]?.Value || []).flatMap((i) => [i["00281050"].Value[0], i["00281051"].Value[0]]);
  };
  assert.deepEqual(windowsOf(undefined, { center: 40, width: 400 }, { center: 50, width: 350 }), [40, 400]);
  assert.deepEqual(windowsOf({ center: 40, width: 0 }, { center: 50, width: 350 }), [50, 350]);
  assert.deepEqual(windowsOf({ center: 40, width: 400 }, undefined), [40, 400]);
});

test("RescaleType default follows each measurement's modality before the study facts' (mixed CT/PT)", async () => {
  const s = await open();
  const ser = SER();
  const ct = rec(s, { id: "c", type: "length", sop: SOP().ct1, series: ser.ct, points: [[1, 1], [9, 9]] });
  const pt = rec(s, { id: "p", type: "length", sop: SOP().mr, series: ser.mr, points: [[1, 1], [9, 9]] });
  pt.modality = "PT";
  pt.image = { ...pt.image, rescaleSlope: 2, rescaleIntercept: 0 };
  delete pt.image.rescaleType;
  delete ct.image.rescaleType;
  const plan = { [ser.ct]: entry([ct]), [ser.mr]: entry([pt]) };
  const type = (o) => o.dataset["00281054"].Value[0];
  for (const modality of ["CT", "PT"]) {
    const { objects } = G.planMeasurementGsps({ facts: { ...factsOf(s), modality }, metadata: s.md, saveId: "save-d", plan, by: "Ana", user: "ana", now: NOW });
    assert.deepEqual(objects.map(type), ["HU", "US"], `facts modality ${modality}`);
  }
  // Without a measurement modality the facts decide.
  delete ct.modality;
  const { objects } = G.planMeasurementGsps({ facts: { ...factsOf(s), modality: "CT" }, metadata: s.md, saveId: "save-e", plan: { [ser.ct]: entry([ct]) }, by: "Ana", user: "ana", now: NOW });
  assert.equal(type(objects[0]), "HU");
  s.source.close();
});

test("one owner string: no user key -> the display name is both marker user and record by", async () => {
  const s = await open();
  const ser = SER();
  const m = rec(s, { id: "o", type: "length", sop: SOP().ct1, series: ser.ct, points: [[1, 1], [9, 9]] });
  const { objects } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-f", plan: { [ser.ct]: entry([m]) }, by: "Ana" });
  const ds = objects[0].dataset;
  assert.equal(JSON.parse(ds[C.PRIVATE.markerTag].Value[0]).user, "Ana");
  assert.equal(JSON.parse(ds[C.PRIVATE.recordsTag].Value[0]).by, "Ana");
  await store(s, objects);
  assert.equal(MS.recordsFromMetadata(s.md, F.STUDY_A1)[0].owner, "ana");
  const none = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-g", plan: { [ser.ct]: entry([m]) } }).objects[0].dataset;
  assert.equal(JSON.parse(none[C.PRIVATE.markerTag].Value[0]).user, "");
  assert.equal(JSON.parse(none[C.PRIVATE.recordsTag].Value[0]).by, "");
  s.source.close();
});

test("presentation groups: one series split in two objects (same set and saveId), read back as one save", async () => {
  const s = await open();
  const ser = SER();
  const a = rec(s, { id: "g1", type: "length", sop: SOP().ct1, series: ser.ct, points: [[1, 1], [9, 9]] });
  const b = rec(s, { id: "g2", type: "length", sop: SOP().ct2, series: ser.ct, points: [[2, 2], [8, 8]] });
  b.image = { ...b.image, rescaleIntercept: 0 };
  const { objects } = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "save-h", plan: { [ser.ct]: entry([a, b]) }, by: "Ana", user: "ana", now: NOW });
  assert.equal(objects.length, 2);
  const markers = objects.map((o) => JSON.parse(o.dataset[C.PRIVATE.markerTag].Value[0]));
  const records = objects.map((o) => JSON.parse(o.dataset[C.PRIVATE.recordsTag].Value[0]));
  assert.deepEqual(markers.map((x) => x.set), [`gsps:${ser.ct}`, `gsps:${ser.ct}`]);
  assert.deepEqual(records.map((x) => x.saveId), ["save-h", "save-h"]);
  assert.deepEqual(objects.map((o) => o.dataset["00281052"].Value[0]), [a.image.rescaleIntercept, 0]);
  await store(s, objects);
  const back = MS.recordsFromMetadata(s.md, F.STUDY_A1);
  assert.deepEqual(back.map((r) => r.id).sort(), ["g1", "g2"]);
  assert.deepEqual(new Set(back.map((r) => r.gsps)), new Set(objects.map((o) => o.sopInstanceUid)));
  s.source.close();
});

test("dates and times: in the source's TimezoneOffsetFromUTC (copied) when it has one, else local time with no offset", async () => {
  const s = await open();
  const ser = SER();
  const sop = SOP();
  const plan = () => ({ [ser.ct]: entry([rec(s, { id: "m", type: "length", sop: sop.ct1, series: ser.ct, points: [[2, 3], [20, 24]] })]) });
  const [local] = G.planMeasurementGsps({ facts: factsOf(s), metadata: s.md, saveId: "s", plan: plan(), by: "Ana", user: "ana", now: NOW }).objects;
  expectStudyClock(local.dataset, NOW, "");
  const [zoned] = G.planMeasurementGsps({ facts: withTz(factsOf(s), "+0100"), metadata: s.md, saveId: "s", plan: plan(), by: "Ana", user: "ana", now: NOW }).objects;
  expectStudyClock(zoned.dataset, NOW, "+0100");
});
