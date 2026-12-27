// Surfaces without a browser (src/viewer/segmentation-surfaces.js, src/core/objects/surface.js): meshes of a file, what a plane cuts of them, how those of a mask
// get to where its slices are, what is kept in a draft, and what is written.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = { GpuVolumeRenderer: class {} }).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;
const S = require("../src/viewer/segmentation-surfaces.js");
const Pack = require("../src/viewer/segmentation-pack.js");
const Gpu = require("../src/viewer/gpu-surfaces.js");
const { stacksOf } = require("../src/viewer/gpu-segments.js");

let B, Seg, E, G, wasm;
test.before(async () => {
  E = await import("../src/core/objects/encode.js");
  B = await import("../src/core/objects/surface.js");
  Seg = await import("../src/core/objects/seg.js");
  G = await import("./segmentation-fixtures.mjs");
  wasm = await (await import("./fixtures.mjs")).loadWasm();
  await E.initObjects(wasm);
});

const read = (bytes) => S.fromSurfaces(wasm.readSurfaceSegmentation(bytes), { id: "2.25.5", title: "Model" });
const ballMl = (r) => (4 / 3) * Math.PI * r ** 3 / 1000;
const dot = (a, b) => a.reduce((n, v, i) => n + v * b[i], 0);

test("a file: its segments, their meshes, volumes and middles; a cloud of points has none", () => {
  const m = read(G.ballSurfaces(wasm));
  assert.deepEqual(m.segments.map((s) => [s.name, s.color, s.source.kind]), [["Ball", [255, 0, 0], "automatic"], ["Core", [0, 0, 255], "manual"], ["Marks", [0, 255, 0], "manual"]]);
  const [ball, core, marks] = m.segments.map((s) => m.measure(s.slot));
  assert.ok(Math.abs(ball.volumeMl / ballMl(22) - 1) < 0.01, `${ball.volumeMl}`);
  assert.ok(Math.abs(core.volumeMl / ballMl(11) - 1) < 0.02);
  assert.deepEqual([marks.pixels, marks.triangles, marks.volumeMl], [3, 0, null]);
  m.middleOf(0, m.segments[1].slot).forEach((v, i) => assert.ok(Math.abs(v - G.BALL.centre[i]) < 0.1));
  assert.equal(m.grid.planes.length, G.BALL.z.length);
  assert.equal(m.maskOf ? m.layers.every((l) => !l.planes.size) : true, true);
});

test("what a plane cuts of a ball is a circle, closed, in the plane's own units, however it lies", () => {
  const { centre } = G.BALL;
  const mesh = read(G.ballSurfaces(wasm)).meshesOf(1)[0];
  const turned = [[Math.cos(0.4), Math.sin(0.4), 0], [-Math.sin(0.4) * Math.cos(1), Math.cos(0.4) * Math.cos(1), Math.sin(1)]];
  for (const [u, v, away] of [[[1, 0, 0], [0, 1, 0], 0], [[0.7, 0, 0], [0, 0, 1.3], 9], [turned[0].map((c) => c * 0.5), turned[1].map((c) => c * 2), -13], [[1, 0, 0], [0.4, 1, 0], 5]]) {
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const origin = centre.map((c, k) => c + (away * n[k]) / Math.hypot(...n) - 7 * u[k] + 3 * v[k]);
    const lines = S.sectionOf(mesh, { origin, u, v });
    assert.ok(lines.length > 100);
    const ends = new Map();
    for (let i = 0; i < lines.length; i += 2) {
      const p = origin.map((o, k) => o + lines[i] * u[k] + lines[i + 1] * v[k]);
      const from = p.map((c, k) => c - centre[k]);
      assert.ok(Math.abs(dot(from, n) / Math.hypot(...n) - away) < 1e-3);
      assert.ok(Math.abs(Math.hypot(...from) - 22) < 0.12, `${Math.hypot(...from)}`);
      const key = `${Math.round(lines[i] * 500)}/${Math.round(lines[i + 1] * 500)}`;
      ends.set(key, (ends.get(key) || 0) + 1);
    }
    const lonely = [...ends.values()].filter((k) => k % 2).length;
    assert.ok(lonely <= ends.size * 0.05, `${lonely} of ${ends.size} ends have no other`); // rounded into two cells
  }
  assert.equal(S.sectionOf(mesh, { origin: [0, 0, 200], u: [1, 0, 0], v: [0, 1, 0] }).length, 0);
});

test("on an image: in its pixels from the corner, and kept for the next time", () => {
  const { centre, row, column, spacing } = G.BALL;
  const mesh = read(G.ballSurfaces(wasm)).meshesOf(1)[0];
  const position = G.ballPoint(15, 0, 0);
  const lines = S.sectionOnImage(mesh, { position, row, column, spacing });
  assert.ok(lines.length > 0);
  for (let i = 0; i < lines.length; i += 2) assert.ok(Math.abs(Math.hypot(...G.ballPoint(15, lines[i] - 0.5, lines[i + 1] - 0.5).map((v, k) => v - centre[k])) - 22) < 0.12);
  assert.equal(S.sectionOnImage(mesh, { position, row, column, spacing }), lines);
});

test("the mesh of a mask lies where its slices are: tilted, and unevenly far apart", () => {
  const { rows, columns, row, column, spacing, z, centre } = G.BALL;
  const planes = z.map((_, k) => ({ rows, columns, sources: [], geometry: { position: G.ballPoint(k, 0, 0), row, column, spacing } }));
  const [stack] = stacksOf({ planes, stepMm: null }, planes.map((p) => p.geometry.position));
  assert.equal(stack.entries.length, z.length + 2);
  const at = { x: 10, y: 5 };
  const [w, h] = [columns - 10, rows - 5];
  const mask = new Uint8Array(w * h * stack.entries.length);
  stack.entries.forEach((e, k) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (e.plane >= 0 && G.inBall(G.ballPoint(e.plane, x + at.x, y + at.y))) mask[(k * h + y) * w + x] = 1;
  });
  const { positions, triangles } = wasm.maskToMesh(mask, [w, h, stack.entries.length], { toPatient: S.affineOfStack(stack, at), smoothing: 10 });
  const points = S.placeOnStack(stack, positions);
  let worst = 0;
  for (let i = 0; i < points.length; i += 3) worst = Math.max(worst, Math.abs(Math.hypot(points[i] - centre[0], points[i + 1] - centre[1], points[i + 2] - centre[2]) - 22));
  assert.ok(worst < 1.8, `${worst} mm`); // the slices are up to 3 mm apart
  const volume = S.volumeOf({ points, triangles });
  assert.ok(Math.abs(volume / ballMl(22) - 1) < 0.03, `${volume} of ${ballMl(22)}`);
});

test("the volume of a mask over uneven slices is what the slices stand for; a file's left out planes are no thick slices", () => {
  const { thicknessOf } = require("../src/viewer/segmentation-model.js");
  const at = (...z) => z.map((v) => ({ geometry: { position: [0, 0, v], row: [1, 0, 0], column: [0, 1, 0], spacing: [1, 1] } }));
  assert.deepEqual(thicknessOf({ planes: at(0, 2, 5, 9), stepMm: 2, isOfImages: true }), [2, 2.5, 3.5, 4]);
  assert.deepEqual(thicknessOf({ planes: at(9, 0, 2, 5, 5), stepMm: 2 }), [2, 2, 2.5, 3, 3]);
  assert.deepEqual(thicknessOf({ planes: at(0, 2, 8, 10), stepMm: 2 }), [2, 2, 2, 2]);
  assert.deepEqual(thicknessOf({ planes: at(4), stepMm: 3 }), [3]);
});

test("a copy, a draft of it, and the file that is saved: the same surfaces again", () => {
  const given = read(G.ballSurfaces(wasm));
  const m = new S.Surfaces({ id: "2.25.71", title: "Model", grid: given.grid, on: { study: G.BALL.study, series: G.BALL.series } });
  m.copySurfaces(given);
  m.segments[1].name = "Inside";
  const record = { id: m.id, studyUid: G.BALL.study, title: "Model", model: m, copyOf: null };
  const bytes = Pack.pack(record);
  const back = Pack.unpack(bytes);
  assert.equal(back.model.isSurfaces, true);
  for (const s of m.segments) assert.deepEqual(back.model.meshesOf(s.slot).map(({ points, triangles, volumeMl }) => ({ points, triangles, volumeMl })), m.meshesOf(s.slot).map(({ points, triangles, volumeMl }) => ({ points, triangles, volumeMl })));
  assert.equal(Pack.sumOf(Pack.pack({ ...record, model: back.model })), Pack.sumOf(bytes));
  assert.throws(() => Pack.unpack(bytes.subarray(0, bytes.length - 8)));

  const headerOf = (sop) => ({ SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SOPInstanceUID: sop, SeriesInstanceUID: G.BALL.series, Rows: 72, Columns: 80 });
  const facts = { studyUid: G.BALL.study, values: { "00100020": "SYN-BALL" } };
  const how = { facts, metadata: { series: [] }, model: back.model, title: "Model", headerOf, by: "Ana", user: "ana", sum: "ab", now: new Date("2026-12-26T10:00:00Z") };
  const stored = E.encodeObject(B.buildSurfaces(how));
  assert.equal(stored.kind, "surface");
  const found = wasm.readSurfaceSegmentation(stored.bytes);
  assert.deepEqual([found.description.seriesNumber ?? 9912, found.description.contentDescription, found.description.references.length], [9912, "Model", G.BALL.z.length]);
  const again = S.fromSurfaces(found, { id: "1", title: "" });
  assert.deepEqual(again.segments.map((s) => [s.name, s.color, s.source.kind]), m.segments.map((s) => [s.name, s.color, s.source.kind]));
  again.segments.forEach((s, i) => assert.deepEqual(again.meshesOf(s.slot)[0].points, m.meshesOf(m.segments[i].slot)[0].points));
  assert.deepEqual(again.meshesOf(1)[0].triangles, m.meshesOf(1)[0].triangles);

  // Nothing left of it: a file of masks without a pixel, of an image that it named.
  const tombstone = Seg.buildSegmentation({ ...how, empty: true, supersedes: [stored.sopInstanceUid] });
  assert.equal(E.encodeObject(tombstone).kind, "seg");
});

test("for the GPU: normals point outwards, and a matrix is turned round", () => {
  const { centre } = G.BALL;
  const mesh = G.sphere(centre, 22, 2);
  const normals = Gpu.normalsOf(mesh);
  for (let i = 0; i < normals.length; i += 3) {
    const n = [...normals.subarray(i, i + 3)];
    const out = [0, 1, 2].map((k) => mesh.points[i + k] - centre[k]);
    assert.ok(dot(n, out) / Math.hypot(...n) / 22 > 0.99);
  }
  const m = [0.8, -0.6, 0, 5, 0.6, 0.8, 0, -3, 0, 0, 1, 9, 0, 0, 0, 1];
  const r = Gpu.invert4(m);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) assert.ok(Math.abs([0, 1, 2, 3].reduce((n, k) => n + m[4 * i + k] * r[4 * k + j], 0) - (i === j ? 1 : 0)) < 1e-9);
});
