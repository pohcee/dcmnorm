// maskToContours, contoursToMask, joinHoles, removeIslands, fillHoles, smoothMask, interpolateSlices and
// maskToMesh: what a page gives and gets. How they work is tested in src/dicom_io/segmentation_shape_tests.rs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, {
  contoursToMask, fillHoles, interpolateSlices, joinHoles, maskToContours, maskToMesh, removeIslands, smoothMask,
} from "../pkg/dcmnorm_wasm.js";

const here = dirname(fileURLToPath(import.meta.url));
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });

const refused = (run, words) => assert.throws(run, (e) => {
  assert.equal(e.code, "DV_SHAPES_ARGUMENT", e.message);
  assert.match(e.message, words);
  return true;
});
const count = (mask) => mask.reduce((n, v) => n + (v ? 1 : 0), 0);

// A ring with a dot in it.
const ring = Uint8Array.from("#####" + "#...#" + "#.#.#" + "#...#" + "#####", (c) => (c === "#" ? 1 : 0));
const lines = maskToContours(ring, 5, 5);
assert.ok(lines.points instanceof Float64Array && lines.offsets instanceof Uint32Array && lines.parents instanceof Int32Array);
assert.deepEqual([...lines.offsets], [0, 4, 8, 12]);
assert.deepEqual([...lines.parents], [-1, 0, -1]);
assert.deepEqual(contoursToMask(lines.points, lines.offsets, 5, 5), ring);
const joined = joinHoles(lines.points, lines.offsets, lines.parents);
assert.equal(joined.offsets.length, 3);
assert.deepEqual(contoursToMask(joined.points, joined.offsets, 5, 5), ring);

assert.equal(count(removeIslands(ring, [5, 5, 1])), 16);
assert.equal(count(removeIslands(ring, [5, 5, 1], { keep: 1, flat: true })), 17);
assert.equal(count(removeIslands(ring, [5, 5, 1], { keep: 2 })), 16);
assert.equal(count(removeIslands(ring, [5, 5, 1], { keep: "largest" })), 16);
assert.equal(count(fillHoles(ring, [5, 5, 1], { flat: true })), 25);
assert.equal(count(fillHoles(ring, [5, 5, 1], { flat: true, most: 7 })), 17);
assert.equal(count(fillHoles(ring, [5, 5, 1])), 17); // as a volume, one slice is all border

// A ball of 10 mm in voxels of 1 x 1 x 2 mm.
const size = [33, 31, 15];
const ball = new Uint8Array(33 * 31 * 15).map((_, i) => {
  const [x, y, z] = [i % 33 - 16, Math.floor(i / 33) % 31 - 15, (Math.floor(i / 33 / 31) - 7) * 2];
  return x * x + y * y + z * z <= 100 ? 1 : 0;
});
const mesh = maskToMesh(ball, size, { toPatient: [1, 0, 0, -50, 0, 1, 0, 20, 0, 0, 2, 0] });
assert.ok(mesh.positions instanceof Float32Array && mesh.triangles instanceof Uint32Array);
const volume = (4 / 3) * Math.PI * 1000;
assert.ok(Math.abs(mesh.volume / volume - 1) < 0.03, `${mesh.volume} of ${volume}`);
assert.ok(Math.abs(mesh.area / (4 * Math.PI * 100) - 1) < 0.05, `${mesh.area}`);
const highest = mesh.positions.filter((_, i) => i % 3 === 0).reduce((a, b) => Math.max(a, b));
assert.ok(Math.abs(highest - (-50 + 26)) < 1, `${highest}`);
assert.equal(maskToMesh(new Uint8Array(8), [2, 2, 2]).triangles.length, 0);

const slice = 33 * 31;
const gaps = ball.map((v, i) => (Math.floor(i / slice) % 3 === 1 ? v : 0));
const heights = Array.from({ length: 15 }, (_, z) => 2 * z);
const closed = interpolateSlices(gaps, size, [1, 1], heights);
const inside = (mask, z) => count(mask.subarray(z * slice, (z + 1) * slice));
for (let z = 4; z <= 10; z++) assert.ok(Math.abs(inside(closed, z) / inside(ball, z) - 1) < 0.12, `${z}`);
const smooth = smoothMask(ball, size, [1, 1, 0.5]);
assert.ok(Math.abs(count(smooth) / count(ball) - 1) < 0.05);

refused(() => maskToContours(ring, 5, 4), /25 bytes/);
refused(() => contoursToMask(lines.points, Uint32Array.of(0, 5), 5, 5), /offsets/);
refused(() => removeIslands(ring, [5, 5]), /size must be/);
refused(() => removeIslands(ring, [5, 5, 1], { keep: "most" }), /keep/);
refused(() => smoothMask(ring, [5, 5, 1], [1, 1]), /sigma/);
refused(() => interpolateSlices(ball, size, [1, 1], [1, 2, 3]), /3 heights/);
refused(() => interpolateSlices(ball, size, [1], heights), /pixelSpacing/);
refused(() => maskToMesh(ball, size, { toPatient: [1, 2] }), /twelve/);

console.log("shape tests passed");
