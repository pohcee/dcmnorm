"use strict";
// What an extension is told of a measurement (src/extensions/annotation-values.js): its numbers with their units and its
// place in the patient, against values worked out by hand, and never a number of an image that is not here any more. On the
// page, with a storage that changes: test/ui/extensions-state.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const measurements = require("../src/viewer/measurements.js");
const load = () => import("../src/extensions/annotation-values.js");

const context = vm.createContext({ console, performance, window: {}, DV: {} });
for (const name of ["frame-registry.js", "gpu-volume-renderer.js", "mpr-controller.js", "pane-link-geometry.js", "suv.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/viewer", name), "utf8"), context, { filename: name });
}
context.DV.splitDicomMultiValue = require("../src/viewer/study-store.js").splitDicomMultiValue;
const plain = (value) => JSON.parse(JSON.stringify(value));

const CT = {
  SOPInstanceUID: "1.1.1", Modality: "CT", FrameOfReferenceUID: "1.9", PixelSpacing: ["4", "2"],
  ImagePositionPatient: ["10", "20", "30"], ImageOrientationPatient: ["1", "0", "0", "0", "1", "0"],
};
const CAL = { calibrated: true, rowMm: 4, colMm: 2, source: "PixelSpacing" };
const record = (more) => ({
  id: "m1", type: "length", studyUid: "1", seriesUid: "1.1", sopUid: "1.1.1", frameIndex: 0, frameCount: 1, modality: "CT",
  cal: CAL, points: [[0.5, 0.5], [3.5, 0.5]], ...more,
});

// A viewer with `headers` in its study; states: { sop: instanceState }, or none (files).
async function viewer({ headers = [CT], states = null, behind = [] } = {}) {
  const { createAnnotations } = await load();
  const DV = {
    ...context.DV,
    studyStore: {
      getEntry: () => ({
        metadata: {},
        seriesList: [{ seriesInstanceUID: "1.1", instances: (states ? Object.keys(states) : headers.map((h) => h.SOPInstanceUID)).map((sopInstanceUID) => ({ sopInstanceUID })) }],
      }),
    },
    findInstanceMetadataInStudy: (metadata, series, sop) => headers.find((h) => h.SOPInstanceUID === sop) || null,
    studySource: states ? { instanceState: (study, sop) => states[sop] || null } : {},
    studyArrival: { isBehind: (study, sop) => behind.includes(sop) },
  };
  const summary = createAnnotations({ DV, measurements: () => measurements });
  return (more) => plain(summary(record(more)));
}

test("a length, an angle and a mark: numbers with UCUM units, and where they are in the patient", async () => {
  const of = await viewer();
  const { trackingUid, ...length } = of();
  assert.match(trackingUid, /^2\.25\.\d+$/);
  assert.equal(of({ points: [[1, 1], [2, 2]] }).trackingUid, trackingUid, "the same after an edit");
  assert.deepEqual(length, {
    id: "m1", type: "length", kind: "measurement", study: "1", series: "1.1", sop: "1.1.1", value: measurements.describe(record()).short,
    state: "ready", values: [{ name: "length", value: 6, unit: "mm", shown: { text: "6.0 mm", value: 6, unit: "mm" } }],
    points: [[0.5, 0.5], [3.5, 0.5]], patient: { frameOfReference: "1.9", points: [[10, 20, 30], [16, 20, 30]] },
  });
  const angle = of({ type: "angle", points: [[4, 0], [0, 0], [0, 4]] });
  assert.deepEqual(angle.values, [{ name: "angle", value: 90, unit: "deg", shown: { text: "90.0°", value: 90, unit: "deg" } }]);
  assert.equal(angle.kind, "measurement");
  const cobb = of({ type: "cobb", points: [[0, 0], [4, 0], [0, 0], [0, 4]] });
  assert.deepEqual([cobb.kind, cobb.values[0].name, cobb.values[0].value], ["measurement", "angle", 90]);
  const arrow = of({ type: "arrow", points: [[0.5, 0.5], [1.5, 1.5]], text: "here" });
  assert.deepEqual([arrow.kind, arrow.values, arrow.text, "statistics" in arrow], ["mark", [], "here", false]);
  assert.deepEqual(arrow.patient.points, [[10, 20, 30], [12, 24, 30]]);
});

test("a region has its area, its statistics with their unit, and its outline", async () => {
  const of = await viewer();
  const stats = { mean: 40, sd: 5, min: 10, max: 80, n: 12 };
  const rect = of({ type: "rect", points: [[0.5, 0.5], [2.5, 1.5]], stats, statsState: "ready" });
  assert.equal(rect.kind, "region");
  assert.deepEqual(rect.values, [{ name: "area", value: 16, unit: "mm2", shown: { text: "16.0 mm²", value: 16, unit: "mm2" } }]);
  assert.deepEqual(rect.statistics, {
    state: "ready", mean: 40, sd: 5, min: 10, max: 80, count: 12, unit: "[hnsf'U]", shown: { mean: "40.0", sd: "5.0", min: "10.0", max: "80.0", unit: "HU" },
  });
  assert.deepEqual(rect.points, [[0.5, 0.5], [2.5, 0.5], [2.5, 1.5], [0.5, 1.5]], "as in the patient, one by one");
  assert.deepEqual(rect.patient.points, [[10, 20, 30], [14, 20, 30], [14, 24, 30], [10, 24, 30]]);
  const ellipse = of({ type: "ellipse", points: [[0.5, 0.5], [4.5, 1.5]], stats: { ...stats, approximate: true } });
  assert.equal(ellipse.statistics.approximate, true);
  assert.deepEqual(ellipse.patient.points, [[10, 22, 30], [18, 22, 30], [14, 20, 30], [14, 24, 30]], "the long axis first");
  assert.deepEqual(of({ type: "rect", stats: null, statsState: null }).statistics, { state: "waiting" });
  assert.deepEqual(of({ type: "rect", stats: null, statsState: "unavailable" }).statistics, { state: "unavailable" });
});

test("statistics are in HU, in SUV by body weight, in the stored unit, or have none that isn't known", async () => {
  const stats = { mean: 1000, sd: 100, min: 0, max: 2000, n: 4 };
  const of = async (more) => (await viewer({ headers: [{ ...CT, ...more }] }))({ type: "rect", stats }).statistics;
  const PT = {
    Modality: "PT", Units: "BQML", PatientWeight: "70", DecayCorrection: "ADMIN",
    RadiopharmaceuticalInformationSequence: [{ RadionuclideTotalDose: "350000000" }],
  };
  const suv = await of(PT);
  assert.equal(suv.unit, "g/ml{SUVbw}");
  assert.ok(Math.abs(suv.mean - 0.2) < 1e-9 && Math.abs(suv.max - 0.4) < 1e-9, JSON.stringify(suv));
  const others = [
    [{ ...PT, PatientWeight: undefined }, "Bq/ml"], [{ Modality: "PT", Units: "GML", SUVType: "LBM" }, "g/ml"], [{ Modality: "PT", Units: "CNTS" }, "{counts}"],
    [{ Modality: "PT", Units: "PROPCNTS" }, null], [{ Modality: "MR" }, null], [{ RescaleType: "US" }, null],
  ];
  for (const [more, unit] of others) {
    const made = await of(more);
    assert.deepEqual([made.unit, made.mean], [unit, 1000], JSON.stringify(more));
  }
  assert.equal((await of({ Modality: "PT", Units: "GML" })).unit, "g/ml{SUVbw}");
});

test("without a spacing the values are pixels; without a frame of reference there is no place in the patient", async () => {
  const none = { calibrated: false, rowMm: 1, colMm: 1 };
  const bare = await viewer({ headers: [{ SOPInstanceUID: "1.1.1", Modality: "DX" }] });
  const length = bare({ cal: none });
  assert.deepEqual(length.values, [{ name: "length", value: 3, unit: "{pixels}", shown: { text: "3.0 px", value: 3, unit: "{pixels}" } }]);
  assert.deepEqual(length.points, [[0.5, 0.5], [3.5, 0.5]], "there is one on the image all the same");
  assert.equal("patient" in length, false);
  assert.equal(bare({ type: "rect", cal: none, points: [[0, 0], [2, 2]] }).values[0].unit, "{square pixels}");
  const { FrameOfReferenceUID, ...unframed } = CT;
  assert.equal("patient" in (await viewer({ headers: [unframed] }))(), false);
  const detector = { Modality: "DX", SOPInstanceUID: "1.1.1", ImagerPixelSpacing: ["4", "2"] };
  const projected = (await viewer({ headers: [detector] }))({ cal: { ...CAL, detector: true } });
  assert.deepEqual([projected.state, projected.atDetector], ["ready", true]);
});

test("what is shown is what the label has, rounded the same way and in the same unit", async () => {
  const of = await viewer();
  const stats = { mean: 99.96, sd: 12.345, min: -1024.4, max: 1e3 / 3, n: 12 };
  const cases = [
    ...[0.04, 4.96, 4.975, 5.2, 161.3].map((to) => ({ points: [[0, 0], [to, 0]] })),
    { type: "angle", points: [[4, 0], [0, 0], [3, 1]] },
    { type: "cobb", points: [[0, 0], [4, 0], [0, 0], [3, 1]] },
    ...[[1, 1], [7, 7], [33.3, 21.7]].flatMap((to) => ["rect", "ellipse"].map((type) => ({ type, points: [[0, 0], to], stats }))),
    { cal: { calibrated: false, rowMm: 1, colMm: 1 } },
    { space: "slide", cal: { calibrated: true, rowMm: 0.0005, colMm: 0.0005 }, points: [[0, 0], [3000, 10]] },
    { space: "slide", type: "rect", cal: { calibrated: true, rowMm: 0.0005, colMm: 0.0005 }, points: [[0, 0], [3000, 3000]] },
  ];
  const UNITS = { mm: "mm", cm: "cm", "µm": "um", "mm²": "mm2", "cm²": "cm2", "°": "deg", px: "{pixels}" };
  for (const more of cases) {
    const { lines } = measurements.describe(record(more), CT);
    const made = await viewer({ headers: more.cal && !more.space ? [{ ...CT, PixelSpacing: undefined }] : [CT] }).then((as) => as(more));
    const [{ shown }] = made.values;
    const [, digits, unit] = /([\d.]+) ?([^\d\s(]+)/.exec(lines[0]);
    assert.deepEqual([shown.value, shown.unit], [Number(digits), UNITS[unit]], lines.join(" | "));
    assert.ok(lines[0].includes(shown.text), `${lines[0]}: ${shown.text}`);
    if (!more.stats) continue;
    const { mean, sd, min, max, unit: of } = made.statistics.shown;
    assert.deepEqual(lines.slice(1), [`Mean ${mean} ${of}  SD ${sd}`, `Min ${min}  Max ${max}`]);
  }
  const rect = of({ type: "rect", points: [[0, 0], [2, 2]], stats });
  assert.equal(rect.statistics.mean, 99.96, "as it is, beside it");
  assert.equal(rect.statistics.shown.mean, "100.0");
});

test("of a frame its own place, and its number from 1", async () => {
  const { ImagePositionPatient, ...rest } = CT;
  const frames = {
    ...rest,
    PerFrameFunctionalGroupsSequence: [5, 9].map((z) => ({ PlanePositionSequence: [{ ImagePositionPatient: [0, 0, z] }] })),
  };
  const made = (await viewer({ headers: [frames] }))({ frameIndex: 1, frameCount: 2 });
  assert.equal(made.frame, 2);
  assert.deepEqual(made.patient.points[0], [0, 0, 9]);
});

test("on all frames: it says so instead of a frame, and has no statistics and no one place in the patient", async () => {
  const of = await viewer();
  const stats = { mean: 1, sd: 0, min: 1, max: 1, n: 4 };
  const made = of({ type: "rect", points: [[0, 0], [2, 2]], allFrames: true, frameIndex: 3, frameCount: 9, stats, statsState: "ok" });
  assert.deepEqual([made.allFrames, "frame" in made, made.statistics, "patient" in made], [true, false, { state: "unavailable" }, false]);
  assert.equal(made.values[0].name, "area");
  assert.doesNotMatch(made.value, /mean/);
  assert.equal("allFrames" in of({ frameIndex: 3, frameCount: 9 }), false);
});

test("in a plane: no image, its points where they are in the patient", async () => {
  const of = await viewer();
  const plane = { origin: [7, 0, 0], rowDir: [0, 1, 0], colDir: [0, 0, -1] };
  const made = of({ type: "rect", space: "patient", plane, sopUid: null, cal: null, points: [[7, 1, -1], [7, 5, -3]] });
  assert.equal("sop" in made, false);
  assert.equal("points" in made, false);
  assert.deepEqual([made.state, made.values[0].value], ["ready", 8]);
  assert.deepEqual(made.patient, { frameOfReference: "1.9", points: [[7, 1, -1], [7, 5, -1], [7, 5, -3], [7, 1, -3]] });
});

test("in a plane: its view, to be opened again; on an image none", async () => {
  const { readView } = await import("../src/extensions/saved-view.js");
  const plane = { origin: [7, 0, 0], rowDir: [0, 1, 0], colDir: [0, 0, -1] };
  const mpr = { plane: "oblique", basis: [[0, 1, 0], [0, 0, -1], [-1, 0, 0]], origin: [7, 0, 0], slabMm: 4, projection: "mip", seriesUid: "1.1" };
  const view = { window: null, zoom: 1, pan: [0, 0], rotation: 0, flipH: false, flipV: false, invert: false, presentationState: null, layout: "1x1", mpr };
  const drawn = { type: "rect", space: "patient", plane, view, sopUid: null, cal: null, points: [[7, 1, -1], [7, 5, -3]] };
  const of = await viewer();
  const { layout, ...shown } = view;
  const kept = of(drawn).view;
  assert.deepEqual(kept, { version: 1, study: "1", series: "1.1", sop: null, frame: null, view: shown, slide: null, tiles: null, frameOfReference: "1.9" });
  assert.deepEqual([...readView(kept).lacks], []);
  assert.equal(of({ ...drawn, planeSop: "1.1.1" }).view.sop, "1.1.1", "the image under the plane, of the volume it was drawn in");
  assert.equal("view" in of({ view: { ...view, mpr: null } }), false);
  for (const view of [null, { ...shown, mpr: null }]) assert.equal("view" in of({ ...drawn, view }), false, "nothing is made up");
  const late = await viewer({ states: { "1.1.1": { state: "arriving" } } });
  assert.equal("view" in late(drawn), false, "the frame of reference may be another one");
});

test("the presentation state it is saved in, if it is", async () => {
  const of = await viewer();
  assert.equal(of({ gsps: "1.7" }).presentationState, "1.7");
  for (const gsps of [null, undefined]) assert.equal("presentationState" in of({ gsps }), false);
});

test("a number is only ever the image's that is here: otherwise there is none, and why", async () => {
  const stats = { mean: 1, sd: 1, min: 1, max: 1, n: 1 };
  const cases = [
    ["ready", { state: "complete" }, {}],
    ["waiting", { state: "arriving" }, {}],
    ["replaced", { state: "arriving", replaced: true }, { outdated: true }],
    ["waiting", { state: "arriving" }, { outdated: true }],
    ["withdrawn", { state: "arriving", withdrawn: true }, { outdated: true }],
    ["withdrawn", { state: "removed" }, {}],
    ["withdrawn", null, {}],
    ["failed", { state: "failed" }, {}],
    ["waiting", { state: "complete" }, { outdated: true }],
    ["replaced", { state: "complete" }, { cal: { ...CAL, colMm: 1 } }],
    ["replaced", { state: "complete" }, { cal: { ...CAL, rowMm: 1 } }],
  ];
  for (const [state, source, more] of cases) {
    const of = await viewer({ states: { "1.1.1": source } });
    const made = of({ type: "rect", points: [[0, 0], [2, 2]], stats, ...more });
    const what = JSON.stringify([source, more]);
    assert.equal(made.state, state, what);
    assert.equal(made.values.length, state === "ready" ? 1 : 0, what);
    assert.equal("patient" in made, state === "ready", what);
    assert.equal(made.statistics.state, state, what);
    assert.equal("mean" in made.statistics, state === "ready", what);
    assert.ok(made.value, "the viewer's text stays");
  }
  const behind = await viewer({ states: { "1.1.1": { state: "complete" } }, behind: ["1.1.1"] });
  assert.equal(behind().state, "waiting", "its header is corrected");
  assert.equal((await viewer({ headers: [] }))().state, "waiting");
});

test("a plane waits for all of its series, and doesn't miss what was removed from it", async () => {
  const plane = { space: "patient", sopUid: null, plane: { origin: [0, 0, 0], rowDir: [1, 0, 0], colDir: [0, 1, 0] }, points: [[0, 0, 0], [1, 0, 0]], cal: null };
  const of = async (a, b) => (await viewer({ states: { "1.1.1": a && { state: a }, "1.1.2": b && { state: b } } }))(plane).state;
  assert.equal(await of("complete", "complete"), "ready");
  assert.equal(await of("complete", "arriving"), "waiting");
  assert.equal(await of("complete", "removed"), "ready");
  assert.equal(await of("removed", null), "withdrawn");
  assert.equal(await of("complete", "failed"), "failed");
});

test("the viewer's text has the same number and unit as the statistics, by the header of now", async () => {
  const stats = { mean: 5000, sd: 100, min: 10, max: 20000, n: 4 };
  const PT = {
    ...CT, Modality: "PT", Units: "BQML", PatientWeight: "70", DecayCorrection: "ADMIN",
    RadiopharmaceuticalInformationSequence: [{ RadionuclideTotalDose: "350000000" }],
  };
  const of = async (header) => (await viewer({ headers: [header] }))({ type: "rect", points: [[0, 0], [2, 2]], stats });
  const cases = [
    [PT, 1, "32.0 mm², mean 1.00 SUVbw"],
    [{ ...PT, PatientWeight: "140" }, 2, "32.0 mm², mean 2.00 SUVbw"],
    [{ ...PT, PatientWeight: "" }, 5000, "32.0 mm², mean 5000 Bq/ml"],
    [CT, 5000, "32.0 mm², mean 5000 HU"],
    [{ ...CT, Modality: "MR" }, 5000, "32.0 mm², mean 5000"],
  ];
  for (const [header, mean, text] of cases) {
    const made = await of(header);
    assert.ok(Math.abs(made.statistics.mean - mean) < 1e-6, text);
    assert.equal(made.value, text);
  }
});

test("what is reported and referred to has the statistics of the label", () => {
  const stats = { mean: 5, sd: 1, min: 0, max: 9, n: 4 };
  const header = { ...CT, Modality: "PT", Units: "GML" };
  const { studyStore, findInstanceMetadataInStudy } = globalThis.DV;
  Object.assign(globalThis.DV, { studyStore: { getEntry: () => ({ metadata: header }) }, findInstanceMetadataInStudy: (metadata) => metadata });
  try {
    const rect = record({ type: "rect", points: [[0, 0], [2, 2]], stats });
    assert.equal(measurements.describe(rect).lines[1], "Mean 5.00 SUVbw  SD 1.00");
    assert.equal(measurements.toReference(rect).measurement.stats.unit, "SUVbw");
    assert.equal(require("../src/viewer/measurement-save.js").toRequestMeasurement(rect, header).label, "32.0 mm², mean 5.00 SUVbw");
  } finally {
    Object.assign(globalThis.DV, { studyStore, findInstanceMetadataInStudy });
  }
});

test("a reference says the unit, also when it isn't known: one that says nothing is in HU on a CT", async () => {
  const { statsUnit } = await import("../src/core/objects/sr.js");
  const { studyStore, findInstanceMetadataInStudy } = globalThis.DV;
  const unitOf = (header) => {
    Object.assign(globalThis.DV, { studyStore: { getEntry: () => ({ metadata: { ...CT, ...header } }) }, findInstanceMetadataInStudy: (metadata) => metadata });
    const { stats } = measurements.toReference(record({ type: "rect", points: [[0, 0], [2, 2]], stats: { mean: 5, sd: 1, min: 0, max: 9, n: 4 } })).measurement;
    return [stats.unit, statsUnit(JSON.parse(JSON.stringify(stats)), "CT")];
  };
  try {
    assert.deepEqual(unitOf({}), ["HU", "HU"]);
    for (const RescaleType of ["US", "MGML"]) assert.deepEqual(unitOf({ RescaleType }), ["", ""]);
    assert.equal(statsUnit({ mean: 5 }, "CT"), "HU", "of an older object");
  } finally {
    Object.assign(globalThis.DV, { studyStore, findInstanceMetadataInStudy });
  }
});

test("a region that leaves the image says so, and so does one whose numbers are approximate: not with the same word", async () => {
  const of = await viewer();
  const stats = { mean: 1, sd: 1, min: 1, max: 1, n: 1 };
  const made = (more) => of({ type: "rect", points: [[0, 0], [2, 2]], stats: { ...stats, ...more } }).statistics;
  assert.deepEqual([made({ clipped: true }).clipped, "approximate" in made({ clipped: true })], [true, false]);
  assert.deepEqual([made({ approximate: true }).approximate, "clipped" in made({ approximate: true })], [true, false]);
  const { _sampleStats } = measurements.MeasurementOverlay.prototype;
  const meta = { width: 10, height: 10, lossless: true, rescaleSlope: 1, effectiveIntercept: 0 };
  const source = { kind: "frame", meta, renderer: { readRegion: (kind, x, y, w, h) => new Array(w * h).fill(7) } };
  const sampled = (points) => _sampleStats({ mode: "2d", imageWidth: 10, imageHeight: 10 }, { type: "rect", points }, source);
  assert.deepEqual([sampled([[-6, -6], [4, 4]]).clipped, sampled([[-6, -6], [4, 4]]).n], [true, 16]);
  for (const edge of [[[4, 4], [12, 8]], [[4, 4], [8, 12]]]) assert.equal(sampled(edge).clipped, true);
  assert.equal(sampled([[0, 0], [10, 10]]).clipped, false);
});

test("a size on the detector is told from one in the patient; an angle has neither", async () => {
  const header = (more) => ({ SOPInstanceUID: "1.1.1", Modality: "DX", ...more });
  const of = async (more, shape = {}) => (await viewer({ headers: [header(more)] }))(shape);
  const IMAGER = { ImagerPixelSpacing: ["4", "2"] };
  assert.equal((await of(IMAGER)).atDetector, true);
  assert.equal((await of({ ...IMAGER, PixelSpacing: ["4", "2"] })).atDetector, true, "never corrected to the patient");
  assert.equal("atDetector" in (await of({ ...IMAGER, PixelSpacing: ["4", "2"], PixelSpacingCalibrationType: "GEOMETRY" })), false);
  assert.equal("atDetector" in (await of({ ImagerPixelSpacing: ["5", "3"], PixelSpacing: ["4", "2"] })), false);
  assert.equal("atDetector" in (await of(IMAGER, { type: "angle", points: [[4, 0], [0, 0], [0, 4]] })), false);
  const label = measurements.describe(record({ cal: measurements.resolveCalibration(header({ ...IMAGER, PixelSpacing: ["4", "2"] })) })).short;
  assert.match(label, /\(detector\)$/);
});

test("a size at the detector that was saved without saying so says it: the header of now decides, if it is of the same spacing", async () => {
  const IMAGER = { SOPInstanceUID: "1.1.1", Modality: "DX", ImagerPixelSpacing: ["4", "2"], PixelSpacing: ["4", "2"] };
  const { toRequestMeasurement } = require("../src/viewer/measurement-save.js");
  const says = async (header, cal = CAL) => {
    const { value, atDetector } = (await viewer({ headers: [header] }))({ cal });
    const saved = toRequestMeasurement(record({ cal }), header);
    assert.equal(saved.label, value);
    assert.equal(!!saved.cal.detector, /detector/.test(value));
    return [value, !!atDetector];
  };
  assert.deepEqual(await says(IMAGER), ["6.0 mm (detector)", true]);
  const corrected = { ...IMAGER, PixelSpacingCalibrationType: "GEOMETRY" };
  assert.deepEqual(await says(corrected, { ...CAL, detector: true }), ["6.0 mm", false]);
  const other = { ...IMAGER, PixelSpacing: ["8", "4"], ImagerPixelSpacing: ["8", "4"] };
  assert.equal(measurements.describe(record(), other).short, "6.0 mm", "of another spacing: what the record says");
});

test("on an ultrasound the scale is that of the region the measurement is in", async () => {
  const region = (x0, cm) => ({
    PhysicalUnitsXDirection: 3, PhysicalUnitsYDirection: 3, PhysicalDeltaX: cm, PhysicalDeltaY: cm,
    RegionLocationMinX0: x0, RegionLocationMinY0: 0, RegionLocationMaxX1: x0 + 9, RegionLocationMaxY1: 9,
  });
  const header = { SOPInstanceUID: "1.1.1", Modality: "US", SequenceOfUltrasoundRegions: [region(0, 0.1), region(20, 0.2)] };
  const of = await viewer({ headers: [header] });
  const made = of({ points: [[21, 1], [24, 1]], cal: { calibrated: true, rowMm: 2, colMm: 2 } });
  assert.deepEqual([made.state, made.values[0].value], ["ready", 6]);
});

test("seen on the image that came instead, the reader's own is of its spacing: once its header is known here", async () => {
  const spacing = { calibrated: true, rowMm: 1, colMm: 1 };
  const seen = async ({ behind = false, shown = true, ...more } = {}) => {
    const store = new measurements.MeasurementStore();
    const { id } = store.add(record({ outdated: true, ...more }));
    const told = [];
    store.on((event) => told.push(event));
    const overlay = { c: { pictureShown: shown }, store: () => store, _calibrate: () => spacing };
    const { studyArrival } = globalThis.DV;
    globalThis.DV.studyArrival = { isBehind: () => behind };
    try {
      measurements.MeasurementOverlay.prototype._seen.call(overlay, { mode: "2d" }, store.list());
    } finally {
      globalThis.DV.studyArrival = studyArrival;
    }
    const now = store.get(id);
    assert.deepEqual(told, [], "not in the middle of a drawing");
    await null;
    await null;
    return [now.outdated, now.cal.colMm, told.length];
  };
  assert.deepEqual(await seen(), [false, 1, 1], "a change to be saved");
  assert.deepEqual(await seen({ cal: spacing }), [false, 1, 0], "the same spacing: no change");
  assert.deepEqual(await seen({ readOnly: true }), [false, 2, 0], "another reader's stays");
  assert.deepEqual(await seen({ behind: true }), [true, 2, 0]);
  assert.deepEqual(await seen({ shown: false }), [true, 2, 0]);
});

test("the place in the patient follows a corrected header", async () => {
  const headers = [CT];
  const of = await viewer({ headers });
  const shape = record();
  const { createAnnotations } = await load();
  const DV = { ...context.DV, studyStore: { getEntry: () => ({ metadata: {} }) }, findInstanceMetadataInStudy: () => headers[0], studySource: {} };
  const summary = createAnnotations({ DV, measurements: () => measurements });
  assert.deepEqual(plain(summary(shape)).patient.points[0], [10, 20, 30]);
  headers[0] = { ...CT, ImagePositionPatient: ["0", "0", "0"] };
  assert.deepEqual(plain(summary(shape)).patient.points[0], [0, 0, 0], "of the same record");
  assert.deepEqual(of().patient.points[0], [0, 0, 0]);
});

test("the store tells who watches of the silent changes too", () => {
  const store = new measurements.MeasurementStore();
  let told = 0;
  const off = store.onAny(() => told++);
  const { id } = store.add(record());
  store.update(id, { stats: null }, { silent: true });
  store.remove(id, { silent: true });
  assert.equal(told, 3);
  off();
  store.add(record());
  assert.equal(told, 3);
});
