// RT Structure Sets (src/viewer/segmentation-contours.js, src/core/objects/rtstruct.js): contours of a file on the images' planes, what is inside them, and
// masks written as contours and read back.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const M = require("../src/viewer/segmentation-model.js");
const C = require("../src/viewer/segmentation-contours.js");

let E, O, F, wasm, shape;
test.before(async () => {
  E = await import("../src/core/objects/encode.js");
  O = await import("../src/core/objects/rtstruct.js");
  F = await import("./segmentation-fixtures.mjs");
  wasm = await (await import("./fixtures.mjs")).loadWasm();
  await E.initObjects(wasm);
  shape = (await import("../src/core/decode/shape-ops.js")).createShapeOps({ wasm }).shape;
});

const FOR = "2.25.4003";
const ballGrid = () => {
  const { BALL, ballPoint } = F;
  return {
    kind: "planes", isOfImages: true, frameOfReference: `${BALL.series.replace(/\.2$/, "")}.3`, matrix: null, stepMm: 2,
    planes: BALL.z.map((_, k) => ({ rows: BALL.rows, columns: BALL.columns, sources: [{ sop: `${BALL.series}.${k + 1}`, frame: 0 }], spacing: [...BALL.spacing], geometry: { position: ballPoint(k, 0, 0), row: [...BALL.row], column: [...BALL.column], spacing: [...BALL.spacing] } })),
  };
};
function filled({ model, contours }) {
  const { rows, columns } = model.grid.planes[0];
  const fills = C.fillsOf(contours);
  const { result } = shape({ name: "fillContours", args: [fills, columns, rows] });
  result.forEach((crop, i) => model.addFrame(fills[i].slot, fills[i].plane, crop));
  return model;
}

test("contours of a file: each on its image, at its own points; the inside is where the ball is, and a line inside another is a hole", () => {
  const { BALL, ballPoint } = F;
  const { bytes, lines, circle } = F.ballStructures(wasm);
  const read = C.fromStructureSet(wasm.readStructureSet(bytes), { id: "a", title: "A", grid: ballGrid() });
  assert.equal(read.off, 0);
  const { model, contours } = read;
  assert.deepEqual(model.segments.map((s) => [s.name, M.rgbToHex(s.color), s.source, s.interpretedType]), [["Ball", "#ff0000", { kind: "manual" }, "GTV"], ["Ring", "#0000ff", { kind: "automatic", name: "Ringer" }, undefined], ["Marks", "#00ff00", { kind: "manual" }, undefined]]);
  assert.equal([...contours.values()].flat().length, lines.length);
  for (const { k, points } of lines) {
    const mine = contours.get(k).find((l) => l.points.length === 2 * points.length && points.every((p, i) => {
      const q = M.patientPoint(model.grid.planes[k].geometry, l.points[2 * i], l.points[2 * i + 1]);
      return Math.hypot(...q.map((v, j) => v - p[j])) < 1e-4;
    }));
    assert.ok(mine, `a line of slice ${k}`);
  }
  filled(read);
  const [ball, ring, marks] = model.segments;
  for (let k = 0; k < BALL.z.length; k++) {
    const at = circle(k);
    const [a, b] = [model.maskOf(ball.slot, k), model.maskOf(ring.slot, k)];
    for (let y = 0; y < BALL.rows; y++) for (let x = 0; x < BALL.columns; x++) {
      const r = at ? Math.hypot(...ballPoint(k, x, y).map((v, i) => v - at.middle[i])) : Infinity;
      const i = y * BALL.columns + x;
      if (!at || Math.abs(r - at.radius) > 0.01) assert.equal(!!(a && a[i]), !!at && r < at.radius);
      if (!at || (Math.abs(r - 12) > 0.01 && Math.abs(r - 6) > 0.01)) assert.equal(!!(b && b[i]), !!at && at.radius >= 14 && r < 12 && r > 6);
    }
  }
  assert.equal(model.pixelsByPlane(marks.slot).size, 0);
});

test("contours that are on no image are counted, and of those between two images the nearest are taken", () => {
  const geometry = (k) => ({ position: [0, 0, 5 * k], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] });
  const grid = { kind: "planes", frameOfReference: FOR, stepMm: 5, planes: [0, 1, 2].map((k) => ({ rows: 20, columns: 20, sources: [{ sop: `2.25.${k + 1}`, frame: 0 }], geometry: geometry(k) })) };
  const square = (z, size, tilt = 0) => [[2, 2, z], [2 + size, 2, z + tilt], [2 + size, 2 + size, z + tilt], [2, 2 + size, z]];
  const all = [square(4, 3), square(5.5, 4), square(6.9, 5), square(10, 6), square(30, 6), square(5, 6, 4), [[1, 1, 0], [1, 5, 0], [1, 5, 9]]];
  const offsets = Uint32Array.from([0, ...all.map((_, i) => all.slice(0, i + 1).flat().length)]);
  const description = { sopInstanceUid: "2.25.9", seriesInstanceUid: "2.25.8", rois: [{ number: 3, label: "A" }], contours: { roi: all.map(() => 3), type: all.map(() => "CLOSED_PLANAR") } };
  const { contours, off } = C.fromStructureSet({ description, points: Float64Array.from(all.flat(2)), offsets }, { id: "a", title: "", grid });
  assert.equal(off, 3);
  assert.deepEqual([...contours].map(([plane, lines]) => [plane, lines.map((l) => l.points[2] - l.points[0])]), [[1, [4]], [2, [6]]]);
});

test("a region in another frame of reference than the images is left out, and counted", () => {
  const grid = { kind: "planes", frameOfReference: FOR, stepMm: null, planes: [{ rows: 20, columns: 20, sources: [], geometry: { position: [0, 0, 0], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] } }] };
  const description = {
    sopInstanceUid: "2.25.9", frameOfReferenceUid: "2.25.77", contours: { roi: [1, 2, 3, 4], type: Array(4).fill("CLOSED_PLANAR") },
    rois: [{ number: 1, label: "Here", frameOfReferenceUid: FOR }, { number: 2, label: "There", frameOfReferenceUid: "2.25.76" }, { number: 3, label: "By the file's" }, { number: 4, label: "Here too", frameOfReferenceUid: FOR }],
  };
  const points = Float64Array.from([1, 2, 3, 4].flatMap(() => [2, 2, 0, 5, 2, 0, 5, 5, 0]));
  const { model, contours, off, elsewhere } = C.fromStructureSet({ description, points, offsets: Uint32Array.from([0, 3, 6, 9, 12]) }, { id: "a", title: "", grid });
  assert.deepEqual([model.segments.map((s) => s.name), contours.get(0).length, off, elsewhere], [["Here", "Here too"], 2, 0, 2]);
});

test("a mask becomes contours and the same mask again: holes, corners that touch, the image's edge, on a tilted slice with uneven pixels", () => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const [rows, columns] = [23, 31];
  const c = Math.cos(0.3);
  const s = Math.sin(0.3);
  const geometry = (k) => ({ position: [10, -20.5, 30 + 2.5 * k], row: [1, 0, 0], column: [0, c, s], spacing: [0.8, 0.7] });
  const grid = { kind: "planes", isOfImages: true, frameOfReference: FOR, stepMm: 2.5, planes: Array.from({ length: 5 }, (_, k) => ({ rows, columns, sources: [{ sop: `2.25.500${k}`, frame: 0 }], geometry: geometry(k), spacing: [0.8, 0.7] })) };
  const model = new M.Segmentation({ id: "2.25.7001", title: "Kidneys", grid, encoding: "rtstruct" });
  const names = ["Noise", "Block with a hole", "Overlapping"];
  const segments = names.map((name, i) => model.addSegment({ uid: `2.25.710${i}`, name, color: [200, 10 * i, 40], ...(i ? {} : { interpretedType: "ORGAN" }), source: i === 1 ? { kind: "semiautomatic", name: "Region growing" } : { kind: "manual" } }));
  const edit = model.beginEdit();
  const paint = (segment, plane, fn) => edit.paint(segment.slot, plane, { x: 0, y: 0, w: columns, h: rows, data: Uint8Array.from({ length: rows * columns }, (_, i) => (fn(i % columns, Math.floor(i / columns)) ? 1 : 0)) }, { overlap: "allow" });
  for (const k of [0, 1, 4]) paint(segments[0], k, () => random() < 0.5);
  paint(segments[1], 2, (x, y) => !(x > 5 && x < 12 && y > 3 && y < 9) || (x === 8 && y === 6));
  paint(segments[2], 1, (x) => x < 9);
  edit.commit();
  const headerOf = (sop) => ({ SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: sop, SeriesInstanceUID: "2.25.4002", Rows: rows, Columns: columns });
  const given = { facts: { studyUid: "2.25.4001", values: { "00100010": "Müller^Jörg", "00100020": "SYN" } }, metadata: { series: [] }, model, title: "Kidneys", headerOf, by: "Ana", user: "ana", supersedes: ["2.25.1"], now: new Date("2026-12-26T10:00:00Z"), sum: "abc", copyOf: { sop: "2.25.77", sopClass: "1.2.840.10008.5.1.4.1.1.481.3" } };
  const { bytes, kind } = E.encodeObject(O.buildStructureSet(given));
  assert.equal(kind, "rtstruct");
  const set = wasm.readStructureSet(bytes);
  assert.deepEqual(set.description.rois.map((r) => [r.number, r.label, r.color, r.interpretedType, r.algorithmType, r.trackingUid]), [
    [1, "Noise", "#c80028", "ORGAN", "MANUAL", "2.25.7100"], [2, "Block with a hole", "#c80a28", null, "SEMIAUTOMATIC", "2.25.7101"], [3, "Overlapping", "#c81428", null, "MANUAL", "2.25.7102"],
  ]);
  const { sources: _, ...rest } = set.description.contours; // eslint-disable-line no-unused-vars
  assert.ok(rest.type.every((type) => type === "CLOSED_PLANAR"));
  const again = C.fromStructureSet(set, { id: "b", title: "", grid });
  assert.equal(again.off, 0);
  filled(again);
  segments.forEach((segment, i) => {
    for (let k = 0; k < 5; k++) assert.deepEqual(again.model.maskOf(again.model.segments[i].slot, k), model.maskOf(segment.slot, k), `${names[i]}, ${k}`);
  });
  const flat = JSON.parse(wasm.readJson(bytes));
  assert.deepEqual([flat.Modality, Number(flat.SeriesNumber), flat.StructureSetName, flat.PatientID], ["RTSTRUCT", 9911, "Kidneys", "SYN"]);
  const marker = JSON.parse(DVPrivateTags.privateText(flat, DVPrivateTags.ELEMENT_MARKER));
  assert.deepEqual([marker.set, marker.supersedes, marker.sum], ["seg:2.25.7001", ["2.25.1"], "abc"]);
  // Nothing left of it.
  const none = wasm.readStructureSet(E.encodeObject(O.buildStructureSet({ ...given, empty: true })).bytes);
  assert.deepEqual([none.offsets.length, none.description.rois.length], [1, 3]);
  // A projection has no place in the patient.
  const xray = new M.Segmentation({ id: "2.25.1", grid: { kind: "image", planes: [{ rows, columns, sources: [{ sop: "2.25.3", frame: 0 }] }] } });
  assert.throws(() => O.buildStructureSet({ ...given, model: xray }), { code: "seg_no_place" });
});

test("the seam from an outline to the hole in it isn't an edge", () => {
  // A square of 10 with a hole of 2, joined by the way (0,4) - (4,4).
  const points = [0, 4, 4, 4, 6, 4, 6, 6, 4, 6, 4, 4, 0, 4, 0, 0, 10, 0, 10, 10, 0, 10];
  assert.deepEqual([...C.seamsOf({ points })].sort(), [0, 5]);
  assert.equal(C.seamsOf({ points: [0, 0, 4, 0, 4, 4] }).size, 0);
});

test("placed anew on other images, a region has the looks that it had, also when another one comes before it", () => {
  Object.assign(globalThis, { DVSegmentationModel: M, DVSegmentationContours: C });
  const { SegmentationStore } = require("../src/viewer/segmentation-store.js");
  const store = new SegmentationStore({ source: null, studyStore: { getEntry: () => null } });
  let grid = { ...ballGrid(), frameOfReference: "2.25.1" };
  Object.assign(store, { _gridOfStructures: () => ({ grid, on: null }), _fill: async () => {} });
  const structures = {
    description: { sopInstanceUid: "2.25.9", seriesInstanceUid: "2.25.8", rois: [{ number: 7, label: "There", frameOfReferenceUid: "2.25.2" }, { number: 4, label: "Everywhere" }], contours: { roi: [], type: [] } },
    points: new Float64Array(0), offsets: new Uint32Array(1),
  };
  const record = { id: "a", model: null, seriesTitle: "" };
  assert.equal(store._takeStructures(record, structures), true);
  const looks = () => Object.fromEntries(record.model.segments.map((s) => [s.name, [s.visible, s.opacity]]));
  Object.assign(record.model.segments[0], { visible: false, opacity: 0.5 });
  assert.deepEqual(looks(), { Everywhere: [false, 0.5] });
  grid = { ...ballGrid(), frameOfReference: "2.25.2", planes: ballGrid().planes.slice(1) };
  store._takeStructures(record, structures);
  assert.deepEqual(looks(), { There: [true, 1], Everywhere: [false, 0.5] });
  store.close();
});
