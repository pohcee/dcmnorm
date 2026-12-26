// What the drawing tools rest on: brushes with a soft edge, a change that takes only what is nobody's, the three encodings of one
// segmentation, the images' values, and the worker's shape functions (src/core/decode/shape-ops.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../src/viewer/segmentation-model.js");
const Masks = require("../src/viewer/segmentation-mask.js");

globalThis.DVSegmentationModel = M;
Object.assign((globalThis.DV = globalThis.DV || {}), require("../src/viewer/suv.js"));
const { SegmentValues, within, valueAround } = require("../src/viewer/segmentation-values.js");
const { gpuGraySamplesFromBytes } = require("../src/viewer/gpu-volume-renderer.js");

const plane = (k) => ({ rows: 300, columns: 270, sources: [{ sop: `1.${k}`, frame: 0 }], geometry: { position: [0, 0, 2 * k], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] } });
const grid = () => ({ kind: "planes", isOfImages: true, stepMm: 2, planes: [0, 1, 2].map(plane) });
const box = (x, y, w, h, value = 1) => ({ x, y, w, h, data: new Uint8Array(w * h).fill(value) });
const pixels = (model, slot) => model.grid.planes.map((_, p) => [...(model.maskOf(slot, p) || [])].flatMap((v, i) => (v ? [i] : [])));

test("a soft brush: whole in its inner half, less towards the edge, and less on a plane that it only reaches", () => {
  const at = { rows: 20, columns: 20, matrix: [1, 0, 0, 1, 0, 0], inverse: [1, 0, 0, 1, 0, 0] };
  const row = (crop) => [...crop.data.subarray(((10 - crop.y) * crop.w), (11 - crop.y) * crop.w)].filter(Boolean);
  assert.deepEqual(row(Masks.strokeCrop([10.5, 10.5], [10.5, 10.5], { radius: 4, soft: { radius: 4, lift: 0 } }, at)), [1, 128, 255, 255, 255, 255, 255, 128, 1]);
  assert.deepEqual(row(Masks.strokeCrop([10.5, 10.5], [10.5, 10.5], { radius: Math.sqrt(7), soft: { radius: 4, lift: 3 } }, at)), [50, 107, 128, 107, 50]);
  assert.deepEqual(row(Masks.strokeCrop([10.5, 10.5], [10.5, 10.5], { radius: 2 }, at)), [1, 1, 1, 1, 1]);
});

test('"leave" takes only pixels that are nobody\'s', () => {
  const model = new M.Segmentation({ id: "a", grid: grid() });
  const [a, b] = [model.addSegment(), model.addSegment()];
  const edit = model.beginEdit();
  edit.paint(a.slot, 0, box(254, 0, 4, 1));
  assert.equal(edit.paint(b.slot, 0, box(250, 0, 10, 1), { overlap: "leave" }), true);
  assert.equal(edit.paint(b.slot, 0, box(254, 0, 4, 1), { overlap: "leave" }), false);
  edit.commit();
  assert.deepEqual(pixels(model, a.slot)[0], [254, 255, 256, 257]);
  assert.deepEqual(pixels(model, b.slot)[0], [250, 251, 252, 253, 258, 259]);
});

test("one segmentation as yes or no, as probabilities and back: the same pixels, also where two are on one", () => {
  const model = new M.Segmentation({ id: "a", grid: grid() });
  const [a, b, empty] = [model.addSegment(), model.addSegment(), model.addSegment()];
  const edit = model.beginEdit();
  edit.paint(a.slot, 0, box(200, 240, 70, 60));
  edit.paint(a.slot, 2, box(0, 0, 256, 256)); // a tile of one value
  edit.paint(b.slot, 0, box(190, 250, 30, 20), { overlap: "allow" });
  edit.commit();
  assert.equal(model.hasOverlap, true);
  const before = [a, b, empty].map((s) => pixels(model, s.slot));
  const { bytes, version } = model;
  const was = model.as(model.converted("fractional"));
  assert.deepEqual([model.encoding, a.fraction, model.layers.length], ["fractional", true, 3]);
  assert.deepEqual([a, b, empty].map((s) => pixels(model, s.slot)), before);
  assert.equal(model.maskOf(a.slot, 0, { fraction: true })[245 * 270 + 201], 255);
  assert.equal(model.hasOverlap, true);
  const soft = model.beginEdit();
  soft.paint(a.slot, 1, box(5, 5, 2, 1, 100));
  soft.paint(a.slot, 1, box(7, 5, 2, 1, 130));
  soft.commit();
  model.as(model.converted("binary"));
  assert.deepEqual([a.fraction, model.layers.length], [false, 2]);
  assert.deepEqual(pixels(model, a.slot)[1], [5 * 270 + 7, 5 * 270 + 8], "from one half up");
  assert.deepEqual([pixels(model, a.slot)[0], pixels(model, b.slot)[0]], [before[0][0], before[1][0]]);
  model.as(was);
  assert.deepEqual([model.encoding, a.fraction, model.bytes], ["binary", false, bytes]);
  assert.ok(model.version > version);
  assert.deepEqual([a, b, empty].map((s) => pixels(model, s.slot)), before);
});

test("in a label map a stroke takes the pixels from the other segment, whatever the setting", () => {
  const model = new M.Segmentation({ id: "a", grid: grid(), encoding: "labelmap" });
  const [a, b] = [model.addSegment(), model.addSegment()];
  const edit = model.beginEdit();
  edit.paint(a.slot, 0, box(0, 0, 4, 1));
  edit.paint(b.slot, 0, box(2, 0, 4, 1), { overlap: "allow" });
  edit.commit();
  assert.equal(model.hasOverlap, false);
  assert.deepEqual([pixels(model, a.slot)[0], pixels(model, b.slot)[0]], [[0, 1], [2, 3, 4, 5]]);
});

test("the images' values: rescaled, in the readout's unit, read once and given up when there is no room", async () => {
  const asked = [];
  const metadata = { Modality: "PT", Units: "BQML", PatientWeight: "80", DecayCorrection: "ADMIN", RadiopharmaceuticalInformationSequence: [{ RadionuclideTotalDose: "400000000" }], SeriesInstanceUID: "1.9" };
  Object.assign(DV, { gpuGraySamplesFromBytes, findInstanceMetadataInStudy: (_, series, sop) => (sop === "colour" ? { SamplesPerPixel: "3" } : metadata) });
  const small = { ...grid(), planes: grid().planes.map((p) => ({ ...p, rows: 2, columns: 3 })) };
  const ask = async (action, payload) => {
    asked.push([action, payload.sopInstanceUID, payload.seriesInstanceUID]);
    const k = Number(payload.sopInstanceUID.split(".")[1]);
    return { texture: { sampleFormat: "int16", compression: "none", rescaleSlope: 1000, rescaleIntercept: 500, width: 3, height: 2 }, dataBytes: new Uint8Array(Int16Array.from([0, 1, 2, 3, 4, -5].map((v) => v + 10 * k)).buffer) };
  };
  const all = new SegmentValues({ ask, limit: 24 });
  const values = all.valuesOf(small, { entry: { metadata: {}, studyInstanceUID: "1" }, image: { sop: "1.0", frame: 0 } });
  assert.deepEqual([values.unit, values.digits], ["SUVbw", 2]);
  assert.equal(values.isReady([0]), false);
  await Promise.all([values.load([0]), values.load([0])]);
  assert.equal(values.isReady([0]), true);
  const perUnit = 80000 / 4e8;
  const near = (got, wanted) => got.forEach((v, i) => assert.ok(Math.abs(v - wanted[i]) < 1e-5, `${v} ${wanted[i]}`));
  near(values.read(0, { x: 1, y: 0, w: 2, h: 2 }), [1500, 2500, 4500, -4500].map((v) => v * perUnit));
  assert.ok(Math.abs(valueAround(values, 0, 0, 0, small.planes[0]) - 3500 * perUnit) < 1e-5);
  await values.load([1, 2]);
  assert.deepEqual([values.isReady([0]), values.isReady([1, 2])], [false, true]);
  assert.ok(Number.isNaN(values.read(0, { x: 0, y: 0, w: 1, h: 1 })[0]));
  assert.deepEqual(asked, [0, 1, 2].map((k) => ["studies.imageTexture", `1.${k}`, "1.9"]));
  assert.match(all.valuesOf(small, { entry: { metadata: {} }, image: { sop: "colour" } }).why, /color/);
  assert.deepEqual([...within(box(0, 0, 4, 1), [1, 2, NaN, 3], [2, 3]).data], [0, 1, 0, 1]);
  assert.equal(within(box(0, 0, 2, 1), [1, 2], [5, 6]), null);
});

test("the worker's shape functions, and no others", async () => {
  const { createShapeOps } = await import("../src/core/decode/shape-ops.js");
  const wasm = await (await import("./fixtures.mjs")).loadWasm();
  const { shape } = createShapeOps({ wasm });
  const mask = Uint8Array.from([1, 1, 1, 0, 1, 1, 0, 1, 0, 0, 1, 1, 1, 0, 0]);
  const run = (name, ...args) => [...shape({ name, args: [mask, [5, 3, 1], ...args] }).result];
  assert.deepEqual(run("removeIslands", { flat: true, keep: "largest" }), [1, 1, 1, 0, 0, 1, 0, 1, 0, 0, 1, 1, 1, 0, 0]);
  assert.deepEqual(run("fillHoles", { flat: true }), [1, 1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 1, 1, 0, 0]);
  const { result, transfer } = shape({ name: "interpolateSlices", args: [Uint8Array.from([1, 0, 1]), [1, 1, 3], [1, 1], [0, 1, 2]] });
  assert.deepEqual([...result], [1, 1, 1]);
  assert.deepEqual(transfer, [result.buffer]);
  assert.throws(() => shape({ name: "readSegmentation", args: [] }), /no shape function/);
});
