const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

globalThis.DV = globalThis.DV || {};
globalThis.DVI18n = require("../src/viewer/i18n.js");
const Cad = require("../src/viewer/cad-marks.js");

// test/cad-report.dcm: of GRID images 1 to 3 of fixtures.mjs gridStack, written by `dcmnorm --cad-create`. On image 1 a mass (84%), a
// cluster of two calcifications (61.5%) and an optional mass; on image 2 a mass that isn't for presentation; on image 3 the
// detection of clusters failed.
let sr;
let grid;
before(async () => {
  const F = await import("./fixtures.mjs");
  sr = () => JSON.parse(wasm.readJson(fs.readFileSync(path.join(__dirname, "cad-report.dcm"))));
  const wasm = await F.loadWasm();
  grid = F.STUDY_GRID;
});
const image = (n) => `${grid}.1.${n}`;
const header = (n, more) => ({ SOPInstanceUID: image(n), Modality: "MG", Rows: 12, Columns: 16, ...more });
const study = (...reports) => ({ StudyInstanceUID: grid, series: [{ instances: reports }, { instances: [1, 2, 3, 4].map((n) => header(n)) }] });

test("a report's marks have their image, words, certainty and shapes, and what isn't for presentation is left out", () => {
  const report = Cad.readReport(sr());
  assert.deepEqual(report.algorithms, ["Synthetic Finder 2.1"]);
  assert.deepEqual(report.marks.map((m) => [m.sop, m.frame, m.label, m.certainty, m.intent, m.isPart]), [
    [image(1), null, "Mammographic breast mass", 84, "required", false],
    [image(1), null, "Calcification Cluster", 61.5, "required", false],
    [image(1), null, "Individual Calcification", null, "required", true],
    [image(1), null, "Individual Calcification", null, "required", true],
    [image(1), null, "Mammographic breast mass", 22, "optional", false],
  ]);
  assert.deepEqual(report.marks[0].shapes, [{ type: "POLYLINE", points: [[2, 2], [6, 2], [6, 6], [2, 6], [2, 2]] }]);
  assert.deepEqual(report.marks[4].center, [13, 3]);
  assert.deepEqual(report.looked.map((x) => [x.what, x.isDone, [...x.sops]]), [
    ["Mammographic breast mass", true, [1, 2, 3].map(image)],
    ["Calcification Cluster", true, [1, 2].map(image)],
    ["Calcification Cluster", false, [image(3)]],
  ]);
  assert.deepEqual([...report.images.keys()], [1, 2, 3].map(image));
});

test("what was looked for on a series that the report doesn't list isn't said of its other images", () => {
  const report = sr();
  const walk = (item, fn) => (item.ContentSequence || []).forEach((x) => { fn(x); walk(x, fn); });
  const named = (x, value) => x.ConceptNameCodeSequence?.[0].CodeValue === value;
  walk(report, (x) => {
    if (!named(x, "111022")) return;
    x.ContentSequence = [...x.ContentSequence.filter((y) => y.ValueType !== "IMAGE" && y.ReferencedContentItemIdentifier === undefined && !named(y, "112002")),
      { RelationshipType: "HAS PROPERTIES", ValueType: "UIDREF", ConceptNameCodeSequence: [{ CodeValue: "112002", CodingSchemeDesignator: "DCM" }], UID: "2.25.404" }];
  });
  const read = Cad.readReport(report);
  assert.deepEqual(read.looked.map((x) => [...x.sops]), [[], [], []]);
  assert.deepEqual(Cad.resultsOf({ reports: [read], find: () => null }, header(2))[0].looked, []);
});

test("a vendor's code with the value of one of the standard isn't taken for it", () => {
  const report = sr();
  const walk = (item, fn) => (item.ContentSequence || []).forEach((x) => { fn(x); walk(x, fn); });
  walk(report, (x) => {
    if (x.ConceptNameCodeSequence?.[0].CodeValue === "111056") x.ConceptNameCodeSequence[0].CodingSchemeDesignator = "99CAD";
  });
  assert.deepEqual([...new Set(Cad.readReport(report).marks.map((m) => m.intent))], ["required"]);
});

test("a part is presented as what it is in unless it says otherwise, and never when that isn't", () => {
  const without = sr();
  const seen = [];
  const walk = (item, fn) => (item.ContentSequence || []).forEach((x) => { fn(x); walk(x, fn); });
  walk(without, (x) => { if (x.ConceptNameCodeSequence?.[0].CodeValue === "111059") seen.push(x); });
  const cluster = seen.find((x) => x.ConceptCodeSequence[0].CodeMeaning === "Calcification Cluster");
  cluster.ContentSequence.find((x) => x.ConceptNameCodeSequence?.[0].CodeValue === "111056").ConceptCodeSequence[0].CodeValue = "111152";
  assert.equal(Cad.readReport(without).marks.filter((m) => /alcification/.test(m.label)).length, 0);
});

test("a report that another one replaces isn't read, and one without a tree is none", () => {
  const next = { ...sr(), SOPInstanceUID: "2.25.7", PredecessorDocumentsSequence: [{ ReferencedSeriesSequence: [{ ReferencedSOPSequence: [{ ReferencedSOPInstanceUID: sr().SOPInstanceUID }] }] }] };
  assert.deepEqual(Cad.reportsOf(study(sr(), next)).map((r) => r.sop), ["2.25.7"]);
  assert.deepEqual(Cad.reportsOf(study({ ...sr(), ContentSequence: undefined })), []);
  assert.deepEqual(Cad.readReport({ SOPInstanceUID: "2.25.8", ContentSequence: [] }).marks, []);
});

test("marks lie on an image that is made from the analysed one only where the header says how", () => {
  const raw = image(1);
  const from = (more, own) => ({ SOPInstanceUID: "2.25.9", Rows: 12, Columns: 16, SourceImageSequence: [{ ReferencedSOPInstanceUID: raw, ...more }], ...own });
  const none = () => null;
  const same = { flipX: false, flipY: false };
  assert.deepEqual(Cad.placeOf(header(1), raw, none), same);
  assert.equal(Cad.placeOf(header(2), raw, none), null);
  assert.deepEqual(Cad.placeOf(from({ SpatialLocationsPreserved: "YES" }), raw, none), same);
  assert.equal(Cad.placeOf(from({ SpatialLocationsPreserved: "NO" }), raw, none), "unknown");
  assert.equal(Cad.placeOf(from({}), raw, none), "unknown");
  // Turned over, as the header's directions say it.
  const turned = from({ SpatialLocationsPreserved: "REORIENTED_ONLY", PatientOrientation: ["A", "FL"] }, { PatientOrientation: "P\\FL" });
  assert.deepEqual(Cad.placeOf(turned, raw, none), { flipX: true, flipY: false });
  assert.equal(Cad.placeOf({ ...turned, PatientOrientation: "FL\\A" }, raw, none), "unknown"); // a quarter turn
  assert.deepEqual(Cad.placeOf(from({ SpatialLocationsPreserved: "REORIENTED_ONLY" }, { PatientOrientation: "A\\HR" }), raw, none, ["A", "FL"]), { flipX: false, flipY: true });
  // Nothing is said, but the analysed image is here, and is as large and the same way up.
  const found = (more) => () => header(1, { PatientOrientation: "A\\F", ...more });
  assert.deepEqual(Cad.placeOf(from({}, { PatientOrientation: "A\\F" }), raw, found()), same);
  assert.equal(Cad.placeOf(from({}, { PatientOrientation: "A\\F" }), raw, found({ Rows: 13 })), "unknown");
});

const layer = Object.create(Cad.CadLayer.prototype);
const shown = (n, report, more = {}) => {
  const ctx = { mode: "2d", modality: "MG", frameIndex: 0, frameCount: 1, metadata: header(n, more.header), ...more.ctx };
  return [{ ctx, results: Cad.resultsOf({ reports: [report], find: () => null }, ctx.metadata) }];
};
const line = (images, choice) => (layer.lineOf(images, { marks: true, optional: false, ...choice }) || {}).text;

test("the pane's line tells nothing marked, failed and not analysed apart, and nothing of the results while marks are off", () => {
  const report = Cad.readReport(sr());
  assert.equal(line(shown(1, report), { marks: false }), "CAD results: off");
  assert.equal(line(shown(3, report), { marks: false }), "CAD results: off");
  assert.equal(line(shown(4, report), { marks: false }), undefined);
  assert.equal(line(shown(1, report)), "CAD: 2 marks · 1 optional mark hidden");
  assert.equal(line(shown(1, report), { optional: true }), "CAD: 3 marks");
  assert.equal(line(shown(2, report)), "CAD: nothing marked");
  assert.equal(line(shown(3, report)), "CAD: nothing marked · failed: Calcification Cluster");
  assert.equal(line(shown(4, report)), "CAD: this image wasn't analyzed");
  assert.equal(line(shown(4, report, { ctx: { modality: "US" } })), undefined);
  const allFailed = { ...report, looked: report.looked.filter((x) => !x.isDone) };
  assert.equal(line(shown(3, allFailed)), "CAD: failed: Calcification Cluster");
  const other = shown(1, report, { header: { SOPInstanceUID: "2.25.9", SourceImageSequence: [{ ReferencedSOPInstanceUID: image(1) }] } });
  assert.equal(line(other), "CAD: marks can't be placed on this version of the image");
});

test("of an image with several frames, the line counts the marks of the one that is shown", () => {
  const report = Cad.readReport(sr());
  report.marks = report.marks.map((m, i) => ({ ...m, frame: i ? 5 : 2 }));
  assert.equal(line(shown(1, report, { ctx: { frameIndex: 2, frameCount: 9 } }), { optional: true }), "CAD: 1 mark · 2 on other frames");
  assert.equal(line(shown(1, report, { ctx: { frameIndex: 0, frameCount: 9 } }), { optional: true }), "CAD: 0 marks · 3 on other frames");
});

test("an ellipse is drawn through the ends of its axes, a circle through its point", () => {
  const near = (pts, p) => pts.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-9);
  const { pts, closed } = Cad.linesOf({ type: "ELLIPSE", points: [[9, 8], [13, 8], [11, 7], [11, 9]] });
  assert.ok(closed);
  for (const p of [[9, 8], [13, 8], [11, 7], [11, 9]]) assert.ok(near(pts, p), String(p));
  assert.ok(near(Cad.linesOf({ type: "CIRCLE", points: [[5, 5], [8, 5]] }).pts, [8, 5]));
  assert.equal(Cad.linesOf({ type: "MULTIPOINT", points: [[5, 5]] }), null);
});

test("nothing is taken for the same place where the geometry of the two images differs", () => {
  const made = (more) => header(9, { PatientOrientation: "A\\F", SourceImageSequence: [{ ReferencedSOPInstanceUID: image(1) }], ...more });
  const place = (own, source) => Cad.placeOf(made(own), image(1), () => header(1, { PatientOrientation: "A\\F", ...source }));
  const spacing = { ImagerPixelSpacing: "0.07\\0.07" };
  assert.deepEqual(place(spacing, { ImagerPixelSpacing: ["0.070", "0.07"] }), { flipX: false, flipY: false });
  assert.equal(place(spacing, { ImagerPixelSpacing: "0.1\\0.1" }), "unknown");
  assert.equal(place(spacing, {}), "unknown");
  assert.equal(place({ ImagePositionPatient: "0\\0\\0" }, { ImagePositionPatient: "0\\5\\0" }), "unknown");
  assert.equal(place({ FieldOfViewOrigin: "0\\0" }, { FieldOfViewOrigin: "0\\40" }), "unknown");
});

const madeFrom = (more, own) => header(9, { SourceImageSequence: [{ ReferencedSOPInstanceUID: image(1), SpatialLocationsPreserved: "YES", ...more }], ...own });

test("marks of the analysed image are shown also when the report names the one made from it", () => {
  const report = Cad.readReport(sr());
  const of = (r) => Cad.resultsOf({ reports: [r], find: () => null }, madeFrom())[0];
  assert.equal(of(report).marks.length, 5);
  const both = { ...report, images: new Map([...report.images, [image(9), { orientation: null }]]) };
  assert.equal(of(both).marks.length, 5);
  assert.equal(of(both).looked.length, 2);
  // Its own marks, and those of the other.
  const own = { ...both, marks: [...both.marks, { ...both.marks[0], sop: image(9) }] };
  assert.equal(of(own).marks.length, 6);
});

test("a mark on a frame is on the frame that was made of it, and on none that nothing is known of", () => {
  const report = Cad.readReport(sr());
  report.marks = [1, 5].map((frame) => ({ ...report.marks[0], frame }));
  const of = (head, source = null) => Cad.resultsOf({ reports: [report], find: () => source }, head)[0];
  const frames = (result) => result.marks.map((m) => m.frame);
  // One image of frame 6 (5 from 0) of the analysed one.
  assert.deepEqual(frames(of(madeFrom({ ReferencedFrameNumber: 6 }))), [0]);
  assert.deepEqual(frames(of(madeFrom({ ReferencedFrameNumber: "6\\2" }, { NumberOfFrames: 2 }))), [1, 0]);
  assert.equal(of(madeFrom({ ReferencedFrameNumber: 6 })).hasUnplaced, false);
  // As many frames as the other has; another number of them; an analysed image that isn't there.
  assert.deepEqual(frames(of(madeFrom({}, { NumberOfFrames: 9 }), header(1, { NumberOfFrames: 9 }))), [1, 5]);
  for (const source of [header(1, { NumberOfFrames: 9 }), null]) {
    const result = of(madeFrom(), source);
    assert.deepEqual([frames(result), result.hasUnplaced], [[], true]);
  }
});

test("a shape of very many points gets its label", () => {
  globalThis.DVMeasurements ||= { STYLE: { fontSize: 12, lineHeight: 15 } };
  const points = Array.from({ length: 20000 }, (_, i) => [i % 100, 50 + (i % 40)]);
  const mark = { label: "Mass", certainty: null, shapes: [{ type: "MULTIPOINT", points }], intent: "required" };
  const [group] = Cad.groupsOf([mark], { project: (p) => p });
  assert.equal(group.label.x, 99 + 3 + 8);
});
