// Slide annotations without a browser (src/viewer/segmentation-shapes.js, src/core/objects/ann.js): shapes of a file and where they lie, those that are drawn, what is
// kept in a draft, and what is written.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const M = require("../src/viewer/segmentation-model.js");
const S = require("../src/viewer/segmentation-shapes.js");
const Slide = require("../src/viewer/segmentation-slide.js");
const Pack = require("../src/viewer/segmentation-pack.js");
const Draw = require("../src/viewer/segmentation-shapes-draw.js");

let A, E, F, G, wasm, expected;
test.before(async () => {
  E = await import("../src/core/objects/encode.js");
  A = await import("../src/core/objects/ann.js");
  F = await import("./fixtures.mjs");
  G = await import("./segmentation-fixtures.mjs");
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
  expected = JSON.parse(new TextDecoder().decode(F.repoFile("ann/expected.json")));
});

const near = (a, b, by = 1e-3) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= by);
const model = (more = {}) => new S.Shapes({ id: "2.25.71", title: "Cells", grid: { kind: "slide", isOfImages: true, frameOfReference: null, planes: [{ rows: 1000, columns: 2000, spacing: [0.0005, 0.0005], sources: [{ sop: "2.25.9", frame: 0 }] }] }, ...more });
const square = (x, y, size) => [x, y, x + size, y, x + size, y + size, x, y + size];

test("a file of another program: groups, points and what was measured", () => {
  const m = S.fromAnnotations(wasm.readAnnotations(F.repoFile("ann/flat.dcm")), { id: "1", title: "" });
  assert.deepEqual(m.segments.map((s) => [s.name, s.shape, m.count(s.slot)]), [["Nuclei", "POLYGON", 3], ["Marks", "POINT", 2], ["Edge", "POLYLINE", 2], ["Glands", "ELLIPSE", 1], ["Fields", "RECTANGLE", 1]]);
  const [nuclei, marks, edge] = m.segments;
  assert.deepEqual(nuclei.source, { kind: "automatic", name: "Stars", version: "3.1" });
  const { points, offsets } = expected["flat.dcm"];
  assert.deepEqual([...m.points(nuclei.slot, 1)], points.slice(2 * offsets[1], 2 * offsets[2]));
  assert.deepEqual([...m.points(marks.slot, 1)], [5.5, 6.25]);
  assert.deepEqual([...m.points(edge.slot, 1)], points.slice(2 * offsets[6], 2 * offsets[7]));
  assert.deepEqual(m.valuesOf(nuclei.slot, 0).map((v) => [v.type.meaning, v.value, Draw.shapeValue(v)]), [["Area", 12.5, "12.5 µm²"]]);
  assert.deepEqual(m.valuesOf(nuclei.slot, 1), [], "the file has none of it");
  assert.deepEqual(m.measuredOf(nuclei.slot).map(({ n, least, most, mean }) => [n, least, most, mean]), [[2, 12.5, 40, 26.25]]);
  assert.equal(m.readOnly, true);
});

test("where shapes lie: pixels of any level, mm on the glass, and one tile's", () => {
  const spacing = [0.0005, 0.0005];
  const slide = Slide.slideFrom({
    key: "a", spacing, levels: [{ sop: "l0", columns: 4000, rows: 3000 }, { sop: "l1", columns: 1000, rows: 750 }],
    headerOf: () => ({ FrameOfReferenceUID: "f", ImageOrientationSlide: [0, -1, 0, -1, 0, 0], TotalPixelMatrixOriginSequence: [{ XOffsetInSlideCoordinateSystem: 12, YOffsetInSlideCoordinateSystem: 40 }] }),
  });
  const at = (m, p, tile) => M.apply(M.invert(S.matrixOn(m, slide, tile)), p);
  const of = (sop) => model({ grid: { kind: "slide", planes: [{ sources: [{ sop, frame: 0 }] }] } });
  assert.deepEqual(at(of("l0"), [80, 60]), [80, 60]);
  assert.deepEqual(at(of("l1"), [80, 60]), [320, 240]);
  // The middle of the first pixel is at (12, 40); columns go down, rows to the left.
  assert.equal(S.matrixOn(of("l2"), slide), null, "an image that is no level here");
  assert.equal(S.matrixOn(of("l2"), slide, null, { columns: 999, rows: 750 }), null);
  assert.deepEqual(M.apply(M.invert(S.matrixOn(of("l2"), slide, null, { columns: 1000, rows: 750 })), [80, 60]), [320, 240]);
  assert.ok(near(at(model({ space: "mm" }), [12, 40]), [0.5, 0.5]));
  assert.ok(near(at(model({ space: "mm" }), [12 - 100 * 0.0005, 40 - 200 * 0.0005]), [200.5, 100.5]));
  const one = of("l0");
  one.frame = 7;
  assert.equal(S.matrixOn(one, slide), null, "a tile whose place isn't known");
  assert.deepEqual(at(one, [3, 4], { x: 256, y: 512 }), [259, 516]);
});

test("what comes and goes can be taken back, and a segment without a shape is of any type", () => {
  const m = model();
  const s = m.addSegment({ name: "Cells" });
  assert.equal(s.shape, null);
  const first = m.change(s.slot, { type: "POLYGON", add: [square(10, 10, 5), square(30, 10, 5)] });
  assert.deepEqual([s.shape, m.count(s.slot), first.ids], ["POLYGON", 2, [0, 1]]);
  const second = m.change(s.slot, { remove: [0], add: [square(50, 10, 5)] });
  assert.equal(m.hit([12, 12], 0.1), null);
  assert.deepEqual(m.hit([52, 12], 0.1), { slot: s.slot, id: 2 });
  second.undo();
  assert.deepEqual(m.hit([12, 12], 0.1), { slot: s.slot, id: 0 });
  assert.equal(m.hit([52, 12], 0.1), null);
  first.undo();
  assert.deepEqual([s.shape, m.hasShapes], [null, false]);
  first.redo();
  second.redo();
  assert.deepEqual([s.shape, m.count(s.slot), [...m.flat(s.slot).points]], ["POLYGON", 2, [...square(30, 10, 5), ...square(50, 10, 5)]]);
});

test("the shape at a point: a line that is near before what it is in, and the smallest of these", () => {
  const m = model();
  const big = m.addSegment({ name: "Big" });
  const small = m.addSegment({ name: "Small" });
  const line = m.addSegment({ name: "Line" });
  const round = m.addSegment({ name: "Round" });
  m.change(big.slot, { type: "RECTANGLE", add: [square(0, 0, 100)] });
  m.change(small.slot, { type: "POLYGON", add: [square(40, 40, 10)] });
  m.change(line.slot, { type: "POLYLINE", add: [[0, 200, 100, 200, 100, 300]] });
  m.change(round.slot, { type: "ELLIPSE", add: [[300, 200, 500, 200, 400, 150, 400, 250]] });
  const at = (...p) => (m.hit(p, 2) || {}).slot;
  assert.equal(at(45, 45), small.slot);
  assert.equal(at(80, 80), big.slot);
  assert.equal(at(41, 80), big.slot);
  assert.equal(at(50, 201), line.slot);
  assert.equal(at(50, 250), undefined, "a line has no inside");
  assert.equal(at(400, 245), round.slot);
  assert.equal(at(310, 160), undefined, "in its box, not in it");
  small.visible = false;
  assert.equal(at(45, 45), big.slot);
});

test("many: only those in the box are gone through, whatever block they are in", () => {
  const m = model();
  const s = m.addSegment({});
  const n = 3000;
  const points = new Float32Array(8 * n);
  for (let i = 0; i < n; i++) points.set(square(20 * (i % 60), 20 * Math.floor(i / 60), 8), 8 * i);
  m.addShapes(s, { type: "POLYGON", points, offsets: new Uint32Array(n + 1).map((_, i) => 4 * i) });
  const found = [];
  m.eachIn(s.slot, [205, 405, 233, 433], (id) => found.push(id));
  assert.deepEqual(found, [1210, 1211, 1270, 1271]);
  assert.deepEqual(m.extent(), [0, 0, 1188, 988]);
  assert.equal(Draw.leastSize(m, m.segments, [0, 0, 2000, 2000], 1), 3);
});

test("where there are too many points in view, the smaller shapes are dots", () => {
  const m = model();
  const [many, few] = [m.addSegment({}), m.addSegment({})];
  const n = 60000;
  const points = new Float32Array(8 * n);
  for (let i = 0; i < n; i++) points.set(square(20 * (i % 300), 20 * Math.floor(i / 300), 8), 8 * i);
  m.addShapes(many, { type: "POLYGON", points, offsets: new Uint32Array(n + 1).map((_, i) => 4 * i) });
  m.change(few.slot, { type: "POLYGON", add: [square(0, 0, 500)] });
  assert.equal(Draw.leastSize(m, m.segments, [0, 0, 1e5, 1e5], 1), 16);
  assert.equal(Draw.leastSize(m, m.segments, [0, 0, 100, 100], 1), 3);
});

test("a polygon that crosses itself loses the smaller loops, and what is left is one that the standard takes", () => {
  assert.deepEqual(S.uncrossed(square(0, 0, 10)), square(0, 0, 10));
  assert.deepEqual(S.uncrossed([0, 0, 0, 0, 10, 0, 14, 0, 10, 0, 10, 10, 0, 10]), square(0, 0, 10), "a point twice, and a way there and back");
  // A small loop at the corner where an outline ends beyond its beginning.
  const loop = S.uncrossed([0, 0, 100, 0, 100, 100, 0, 100, 0, 10, 10, -10]);
  assert.ok(loop.length >= 8);
  assert.deepEqual(S.uncrossed([0, 0, 10, 0, 20, 0]), [], "no area");
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const [spec, sources] = [{ sopInstanceUid: "2.25.1", seriesInstanceUid: "2.25.2", studyInstanceUid: "2.25.3" }, [{ SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6", SOPInstanceUID: "2.25.4", SeriesInstanceUID: "2.25.5" }]];
  for (let k = 0; k < 400; k++) {
    // Whole numbers too, where lines meet in points and run along each other.
    const isWhole = k % 2 === 0;
    const given = Array.from({ length: 2 * (3 + (k % 30)) }, () => (isWhole ? Math.floor(9 * random()) : 1000 * random()));
    const p = S.uncrossed(given);
    if (!p.length) continue;
    assert.doesNotThrow(() => wasm.writeAnnotations({ ...spec, groups: [{ label: "a", graphicType: "POLYGON", shapes: 1 }] }, sources, Float32Array.from(p), Uint32Array.of(0, p.length / 2)), `${given}`);
  }
});

test("a point of a shape that is moved leaves it of its type", () => {
  assert.deepEqual(S.moved("RECTANGLE", square(0, 0, 10), 2, [20, 5]), [0, 0, 20, 0, 20, 5, 0, 5]);
  assert.deepEqual(S.moved("RECTANGLE", square(0, 0, 10), 0, [-5, 2]), [-5, 2, 10, 2, 10, 10, -5, 10]);
  assert.deepEqual(S.moved("ELLIPSE", [0, 5, 20, 5, 10, 0, 10, 10], 1, [30, 9]), [0, 5, 30, 5, 15, 0, 15, 10]);
  assert.deepEqual(S.moved("POLYLINE", [0, 0, 5, 5], 1, [7, 8]), [0, 0, 7, 8]);
});

// Shapes of all types, some of a file and some drawn.
function drawn() {
  const from = S.fromAnnotations(wasm.readAnnotations(F.repoFile("ann/flat.dcm")), { id: "1", title: "" });
  const m = model();
  assert.equal(m.copyShapes(from, [2, 0, 0, 2, 100, 50]), 0);
  const [nuclei] = m.segments;
  m.change(nuclei.slot, { remove: [0], add: [square(500, 500, 30)] });
  m.addSegment({ name: "Nothing yet" });
  return m;
}

test("a copy to edit: its points on the slide's base, its measurements with the shapes that they are of; and a draft of it", () => {
  const m = drawn();
  const [nuclei, marks] = m.segments;
  assert.deepEqual([...m.points(marks.slot, 1)], [111, 62.5]);
  const { offsets, measurements } = m.flat(nuclei.slot);
  assert.deepEqual([offsets.length, [...measurements[0].values]], [4, [NaN, 40, NaN]]);
  const record = { id: m.id, studyUid: "2.25.3", title: "Cells", model: m, copyOf: null };
  const bytes = Pack.pack(record);
  const back = Pack.unpack(bytes);
  assert.equal(back.model.isShapes, true);
  assert.deepEqual(back.model.segments.map((s) => [s.name, s.shape, back.model.count(s.slot)]), m.segments.map((s) => [s.name, s.shape, m.count(s.slot)]));
  for (const s of m.segments.filter((x) => x.shape)) assert.deepEqual(back.model.flat(s.slot), m.flat(s.slot));
  assert.equal(Pack.sumOf(Pack.pack({ ...record, model: back.model })), Pack.sumOf(bytes), "the same again is the same version");
  assert.throws(() => Pack.unpack(bytes.subarray(0, bytes.length - 8)));
});

test("the file that is saved: read back it has the same groups, shapes, words and measurements", () => {
  const m = drawn();
  const headerOf = (sop) => ({ SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6", SOPInstanceUID: sop, SeriesInstanceUID: "2.25.8", TotalPixelMatrixColumns: 2000, TotalPixelMatrixRows: 1000 });
  const built = A.buildAnnotations({ facts: { studyUid: "2.25.3", values: { "00100020": "SYN" } }, metadata: { series: [] }, model: m, title: "Cells", headerOf, by: "Ana", user: "ana", supersedes: ["2.25.1"], sum: "ab", now: new Date("2026-12-26T10:00:00Z"), copyOf: { sop: "2.25.44", sopClass: "1.2.840.10008.5.1.4.1.1.91.1" } });
  const { bytes, kind } = E.encodeObject(built);
  assert.equal(kind, "ann");
  const { description: d, points, offsets } = wasm.readAnnotations(bytes);
  assert.deepEqual([d.contentDescription, d.seriesDescription, d.references[0].sopInstanceUid, d.pixelOrigin], ["Cells", "Slide Annotations", "2.25.9", "VOLUME"]);
  assert.deepEqual(d.groups.map((g) => [g.label, g.graphicType, g.shapes, g.algorithmType]), [["Nuclei", "POLYGON", 3, "AUTOMATIC"], ["Marks", "POINT", 2, "MANUAL"], ["Edge", "POLYLINE", 2, "MANUAL"], ["Glands", "ELLIPSE", 1, "MANUAL"], ["Fields", "RECTANGLE", 1, "MANUAL"]]);
  const again = S.fromAnnotations({ description: d, points, offsets }, { id: "2", title: "" });
  m.segments.filter((s) => s.shape).forEach((s, i) => {
    const t = again.segments[i];
    const boxes = (of, slot) => [...of.flat(slot).offsets.slice(1)].map((_, k) => [...of.groups.get(slot).box([...of.groups.get(slot).ids()][k])]);
    assert.ok(near(boxes(m, s.slot).flat(), boxes(again, t.slot).flat()), s.name);
    assert.equal(t.uid, s.uid);
  });
  assert.deepEqual([...again.flat(again.segments[0].slot).measurements[0].values], [NaN, 40, NaN]);
  const json = JSON.parse(wasm.readJson(bytes));
  assert.deepEqual([json.Modality, Number(json.SeriesNumber), json.PatientID], ["ANN", 9913, "SYN"]);
});
