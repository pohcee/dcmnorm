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

test("slide measurements are never saved", () => {
  const r = slideRecord([[0, 0], [10, 10]]);
  assert.equal(SAVE.toRequestMeasurement(r, {}), null);
  assert.equal(SAVE.toWorkspaceRecord(r, {}), null);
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

test("clearSlide: a pane of a destroyed controller left registered never keeps a slide's measurements; a live pane, or one loading the slide, does", () => {
  const { MeasurementOverlay } = DVM;
  const removed = [];
  const store = { list: () => [{ id: "m1", space: "slide", sopUid: "S" }, { id: "m2", space: "image", sopUid: "S" }], remove: (id) => removed.push(id) };
  const showing = () => ({ active: true, slide: { base: { sop: "S" } }, _study: "ST" });
  const closing = { c: {}, store: () => store, _closeTextInput() {} };
  // A controller whose destroy() threw before its overlay was destroyed: still registered, its slide viewport still active.
  const ghost = { c: { destroyed: true, slideViewport: showing() } };
  MeasurementOverlay.instances.add(ghost);
  try {
    MeasurementOverlay.prototype.clearSlide.call(closing, "ST", "S");
    assert.deepEqual(removed, ["m1"], "the slide's measurements go with the last live pane");
    const live = { c: { slideViewport: showing() } };
    MeasurementOverlay.instances.add(live);
    removed.length = 0;
    MeasurementOverlay.prototype.clearSlide.call(closing, "ST", "S");
    MeasurementOverlay.instances.delete(live);
    assert.deepEqual(removed, [], "another live pane still shows the slide");
    // A pane whose slide viewport is still asking for the same slide's layout (its selected series owns the closing
    // slide's base) is about to show it: the measurements stay. Once it is no longer loading, it doesn't count.
    const slideSeries = { slide: { levels: [{ sopInstanceUID: "S", studyInstanceUID: "ST" }], members: [], label: null, overview: null } };
    const loading = { c: { selectedSeries: slideSeries, slideViewport: { active: false, loading: true } } };
    MeasurementOverlay.instances.add(loading);
    MeasurementOverlay.prototype.clearSlide.call(closing, "ST", "S");
    assert.deepEqual(removed, [], "a pane loading the same slide keeps its measurements");
    MeasurementOverlay.prototype.clearSlide.call(closing, "OTHER", "S");
    assert.deepEqual(removed, ["m1"], "a pane loading a slide of another study does not");
    removed.length = 0;
    loading.c.slideViewport.loading = false;
    MeasurementOverlay.prototype.clearSlide.call(closing, "ST", "S");
    MeasurementOverlay.instances.delete(loading);
    assert.deepEqual(removed, ["m1"], "a pane that stopped loading and shows nothing does not");
  } finally {
    MeasurementOverlay.instances.delete(ghost);
  }
});
