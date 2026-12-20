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
  assert.deepEqual(of(), {
    id: "m1", type: "length", kind: "measurement", study: "1", series: "1.1", sop: "1.1.1", value: measurements.describe(record()).short,
    state: "ready", values: [{ name: "length", value: 6, unit: "mm" }],
    patient: { frameOfReference: "1.9", points: [[10, 20, 30], [16, 20, 30]] },
  });
  const angle = of({ type: "angle", points: [[4, 0], [0, 0], [0, 4]] });
  assert.deepEqual(angle.values, [{ name: "angle", value: 90, unit: "deg" }]);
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
  assert.deepEqual(rect.values, [{ name: "area", value: 16, unit: "mm2" }]);
  assert.deepEqual(rect.statistics, { state: "ready", mean: 40, sd: 5, min: 10, max: 80, count: 12, unit: "[hnsf'U]" });
  assert.deepEqual(rect.patient.points, [[10, 20, 30], [14, 20, 30], [14, 24, 30], [10, 24, 30]]);
  const ellipse = of({ type: "ellipse", points: [[0.5, 0.5], [4.5, 1.5]], stats: { ...stats, approximate: true } });
  assert.equal(ellipse.statistics.approximate, true);
  assert.deepEqual(ellipse.patient.points, [[10, 22, 30], [18, 22, 30], [14, 20, 30], [14, 24, 30]], "the long axis first");
  assert.deepEqual(of({ type: "rect", stats: null, statsState: null }).statistics, { state: "waiting" });
  assert.deepEqual(of({ type: "rect", stats: null, statsState: "unavailable" }).statistics, { state: "unavailable" });
});

test("statistics are HU, SUV by body weight, or have no unit: never one that isn't known", async () => {
  const stats = { mean: 1000, sd: 100, min: 0, max: 2000, n: 4 };
  const of = async (more) => (await viewer({ headers: [{ ...CT, ...more }] }))({ type: "rect", stats }).statistics;
  const PT = {
    Modality: "PT", Units: "BQML", PatientWeight: "70", DecayCorrection: "ADMIN",
    RadiopharmaceuticalInformationSequence: [{ RadionuclideTotalDose: "350000000" }],
  };
  const suv = await of(PT);
  assert.equal(suv.unit, "g/ml{SUVbw}");
  assert.ok(Math.abs(suv.mean - 0.2) < 1e-9 && Math.abs(suv.max - 0.4) < 1e-9, JSON.stringify(suv));
  for (const more of [{ ...PT, PatientWeight: undefined }, { Modality: "MR" }, { RescaleType: "US" }, { Modality: "PT", Units: "GML", SUVType: "LBM" }]) {
    const { unit, mean } = await of(more);
    assert.deepEqual([unit, mean], [null, 1000], JSON.stringify(more));
  }
  assert.equal((await of({ Modality: "PT", Units: "GML" })).unit, "g/ml{SUVbw}");
});

test("without a spacing the values are pixels; without a frame of reference there is no place in the patient", async () => {
  const none = { calibrated: false, rowMm: 1, colMm: 1 };
  const bare = await viewer({ headers: [{ SOPInstanceUID: "1.1.1", Modality: "DX" }] });
  const length = bare({ cal: none });
  assert.deepEqual(length.values, [{ name: "length", value: 3, unit: "{pixels}" }]);
  assert.equal("patient" in length, false);
  assert.equal(bare({ type: "rect", cal: none, points: [[0, 0], [2, 2]] }).values[0].unit, "{square pixels}");
  const { FrameOfReferenceUID, ...unframed } = CT;
  assert.equal("patient" in (await viewer({ headers: [unframed] }))(), false);
  const detector = { Modality: "DX", SOPInstanceUID: "1.1.1", ImagerPixelSpacing: ["4", "2"] };
  const projected = (await viewer({ headers: [detector] }))({ cal: { ...CAL, detector: true } });
  assert.deepEqual([projected.state, projected.atDetector], ["ready", true]);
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

test("in a plane: no image, its points where they are in the patient", async () => {
  const of = await viewer();
  const plane = { origin: [7, 0, 0], rowDir: [0, 1, 0], colDir: [0, 0, -1] };
  const made = of({ type: "rect", space: "patient", plane, sopUid: null, cal: null, points: [[7, 1, -1], [7, 5, -3]] });
  assert.equal("sop" in made, false);
  assert.deepEqual([made.state, made.values[0].value], ["ready", 8]);
  assert.deepEqual(made.patient, { frameOfReference: "1.9", points: [[7, 1, -1], [7, 5, -1], [7, 5, -3], [7, 1, -3]] });
});

test("a number is only ever the image's that is here: otherwise there is none, and why", async () => {
  const stats = { mean: 1, sd: 1, min: 1, max: 1, n: 1 };
  const cases = [
    ["ready", { state: "complete" }, {}],
    ["waiting", { state: "arriving" }, {}],
    ["replaced", { state: "arriving", replaced: true }, { outdated: true }],
    ["withdrawn", { state: "arriving" }, { outdated: true }],
    ["withdrawn", { state: "removed" }, {}],
    ["withdrawn", null, {}],
    ["failed", { state: "failed" }, {}],
    ["replaced", { state: "complete" }, { outdated: true }],
    ["replaced", { state: "complete" }, { cal: { ...CAL, colMm: 1 } }],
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
