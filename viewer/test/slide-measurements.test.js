const test = require("node:test");
const assert = require("node:assert/strict");
const DVM = require("../src/viewer/measurements.js");
const SAVE = require("../src/viewer/measurement-save.js");

const CAL = { rowMm: 0.0005, colMm: 0.0005, calibrated: true, source: "slide" };
const slideRecord = (points, extra = {}) => ({ id: "m1", type: "length", space: "slide", points, cal: CAL, sopUid: "base", seriesUid: "s", ...extra });

test("a slide length is in base pixels and shown in µm below 1 mm, mm above", () => {
  const v = DVM.computeValues(slideRecord([[0, 0], [300, 400]])); // 500 base px x 0.5 µm = 250 µm
  assert.equal(v.unit, "um");
  assert.equal(DVM.formatLength(v.value, v.unit), "250 µm");
  const w = DVM.computeValues(slideRecord([[0, 0], [3000, 4000]])); // 2.5 mm
  assert.equal(DVM.formatLength(w.value, w.unit), "2.50 mm");
});

test("a slide length below 10 µm has one decimal", () => {
  const v = DVM.computeValues(slideRecord([[0, 0], [9, 0]])); // 4.5 µm
  assert.equal(DVM.formatLength(v.value, v.unit), "4.5 µm");
});

test("a slide length uses the row and column spacings separately", () => {
  const cal = { rowMm: 0.001, colMm: 0.0005, calibrated: true, source: "slide" };
  const horizontal = DVM.computeValues(slideRecord([[0, 0], [400, 0]], { cal })); // 400 x 0.5 µm
  assert.equal(DVM.formatLength(horizontal.value, horizontal.unit), "200 µm");
  const vertical = DVM.computeValues(slideRecord([[0, 0], [0, 400]], { cal })); // 400 x 1 µm
  assert.equal(DVM.formatLength(vertical.value, vertical.unit), "400 µm");
  const rect = DVM.computeValues(slideRecord([[0, 0], [200, 100]], { cal, type: "rect" })); // 100 µm x 100 µm
  assert.equal(DVM.formatArea(rect.value, rect.unit), "10000 µm²");
});

test("a slide area is shown in µm² below 1 mm², mm² above", () => {
  const v = DVM.computeValues(slideRecord([[0, 0], [200, 100]], { type: "rect" })); // 100 µm x 50 µm
  assert.equal(DVM.formatArea(v.value, v.unit), "5000 µm²");
  const big = DVM.computeValues(slideRecord([[0, 0], [4000, 2000]], { type: "rect" })); // 2 mm x 1 mm
  assert.equal(DVM.formatArea(big.value, big.unit), "2.00 mm²");
});

test("a slide angle is unchanged", () => {
  const v = DVM.computeValues(slideRecord([[10, 0], [0, 0], [0, 10]], { type: "angle" }));
  assert.equal(v.unit, "deg");
  assert.equal(DVM.describe(slideRecord([[10, 0], [0, 0], [0, 10]], { type: "angle" })).short, "90.0°");
});

test("a slide without PixelSpacing measures in pixels, never in µm", () => {
  const v = DVM.computeValues(slideRecord([[0, 0], [300, 400]], { cal: null }));
  assert.equal(v.unit, "px");
  assert.equal(v.calibrated, false);
  assert.equal(DVM.describe(slideRecord([[0, 0], [300, 400]], { cal: null })).short, "500.0 px (uncalibrated)");
  const area = DVM.computeValues(slideRecord([[0, 0], [20, 10]], { cal: null, type: "rect" }));
  assert.equal(DVM.formatArea(area.value, area.unit), "200 px²");
});

test("a slide ROI label shows the area only, no statistics", () => {
  const d = DVM.describe(slideRecord([[0, 0], [200, 100]], { type: "rect" }));
  assert.deepEqual(d.lines, ["5000 µm²"]);
});

test("slide measurements are saved: the request keeps space slide, the tracking uid, a count point's class", () => {
  const md = { TotalPixelMatrixColumns: 4000, TotalPixelMatrixRows: 3000 };
  const r = slideRecord([[0, 0], [10, 10]], { uid: "2.25.1", sopClass: "1.2.840.10008.5.1.4.1.1.77.1.6" });
  const out = SAVE.toRequestMeasurement(r, md);
  assert.equal(out.space, "slide");
  assert.equal(out.uid, "2.25.1");
  assert.deepEqual(out.image, { rows: 3000, columns: 4000 });
  assert.ok(out.label, "a length has its label");
  const count = SAVE.toRequestMeasurement(slideRecord([[5, 5]], { id: "c1", type: "count", cls: 2, text: "Mitosis" }), md);
  assert.equal(count.cls, 2);
  assert.equal(count.text, "Mitosis");
  assert.equal(count.label, undefined, "a count point has no label");
  assert.ok(SAVE.toWorkspaceRecord(r, md), "a slide record is in the working set");
});

test("a slide value that rounds to 1000 µm shows in mm", () => {
  assert.equal(DVM.formatLength(999.6, "um"), "1.00 mm");
  assert.equal(DVM.formatLength(999.4, "um"), "999 µm");
  assert.equal(DVM.formatArea(999999.6, "um2"), "1.00 mm²");
});

test("a measurement's value stays inside a narrow area when it fits on neither side of the shape", () => {
  // A 150 px tile cell, a length from x 20 to x 146: no room right (past 146) or left (before 20) for its value.
  const record = { id: "m1", type: "length", space: "image", points: [[20, 50], [146, 50]], cal: { rowMm: 0.1, colMm: 0.1, calibrated: true, source: "pixel" }, sopUid: "s" };
  const [group] = DVM.buildDisplayList([{ record, imgPts: record.points }], { project: (p) => p, areaWidth: 150, areaHeight: 100 });
  const width = Math.max(...group.label.lines.map((l) => l.length)) * 12 * 0.6;
  assert.equal(group.label.anchor, "start");
  assert.ok(group.label.x >= 4 && group.label.x + width <= 150 - 4 + 1e-9, JSON.stringify(group.label));
  // With room on the left it goes there, as before.
  const left = { ...record, points: [[100, 50], [146, 50]] };
  const [l] = DVM.buildDisplayList([{ record: left, imgPts: left.points }], { project: (p) => p, areaWidth: 150, areaHeight: 100 });
  assert.equal(l.label.anchor, "end");
  assert.equal(l.label.x, 92);
});

test("clearSlide: only what is half drawn goes; the slide's measurements stay in the store", () => {
  const { MeasurementOverlay } = DVM;
  const removed = [];
  const store = { list: () => [{ id: "m1", space: "slide", sopUid: "S" }], remove: (id) => removed.push(id) };
  const overlay = { c: {}, store: () => store, pending: { tool: "polygon" }, drag: {}, selectedId: "m1", _closeTextInput() {}, render() {} };
  MeasurementOverlay.prototype.clearSlide.call(overlay, "ST", "S");
  assert.deepEqual(removed, []);
  assert.equal(overlay.pending, null);
  assert.equal(overlay.drag, null);
  assert.equal(overlay.selectedId, null);
});

test("polygon: its area as a freehand's, closed; a path of three points or more", () => {
  const square = slideRecord([[0, 0], [2000, 0], [2000, 2000], [0, 2000]], { type: "polygon" });
  const v = DVM.computeValues(square);
  assert.equal(v.unit, "um2");
  assert.ok(Math.abs(v.value - 1e6) < 1e-3, String(v.value));
  assert.equal(DVM.formatArea(v.value, v.unit), "1.00 mm²");
  assert.ok(DVM.isPath("polygon") && DVM.isPath("freehand") && !DVM.isPath("rect"));
  assert.equal(DVM.TOOLS.polygon.key, "U");
  assert.equal(DVM.TOOLS.count.key, "D");
});

test("count: points of each class inside a region, their density per mm² on a calibrated slide", () => {
  const region = slideRecord([[0, 0], [2000, 0], [2000, 2000], [0, 2000]], { type: "polygon" }); // 1 mm²
  const pt = (id, x, y, cls, text = "") => slideRecord([[x, y]], { id, type: "count", cls, text });
  const points = [pt("a", 10, 10, 0, "Tumour"), pt("b", 100, 100, 0, "Tumour"), pt("c", 50, 50, 1), pt("d", 5000, 5000, 1), pt("e", 1, 1, 3)];
  assert.deepEqual(DVM.countsIn(region, points), [2, 1, 0, 1]);
  assert.equal(DVM.countClassName(0, points), "Tumour");
  assert.equal(DVM.countClassName(1, points), "Class 2");
  const lines = DVM.countLines(region, points);
  assert.deepEqual(lines, ["Tumour: 2 (2.0/mm²)", "Class 2: 1 (1.0/mm²)", "Class 4: 1 (1.0/mm²)"]);
  // Without a spacing: the counts only.
  const raw = { ...region, cal: null };
  assert.deepEqual(DVM.countLines(raw, points), ["Tumour: 2", "Class 2: 1", "Class 4: 1"]);
  // A count point is described by its class.
  const d = DVM.describe(points[0]);
  assert.equal(d.short, "Tumour");
  assert.equal(d.aria, "Count point: Tumour");
});
