// Where the planes of a segmentation are, for the shader (src/viewer/gpu-segments.js); the drawing itself: test/ui/segment-volume.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");
globalThis.DV = { GpuVolumeRenderer: class {} };
const { stacksOf, tableOf, boxOf, SegmentTextures } = require("../src/viewer/gpu-segments.js");

const plane = (z, more = {}) => ({ rows: 10, columns: 20, geometry: { position: [0, 0, z], row: [1, 0, 0], column: [0, 1, 0], spacing: [2, 1], ...more } });
const at = (stack) => stack.entries.map((e) => [e.s, e.plane]);

test("a plane is there half a step to each side, and between two planes that follow one another", () => {
  const [stack] = stacksOf({ planes: [plane(4), plane(2), plane(6)], stepMm: 2 });
  assert.deepEqual(at(stack), [[-4, -1], [-2, 1], [0, 0], [2, 2], [4, -1]]);
});

test("a gap is one of the segment, unless no image is known to lie in it", () => {
  const grid = { planes: [plane(0), plane(2), plane(8)], stepMm: 2 };
  assert.deepEqual(at(stacksOf(grid)[0]), [[-2, -1], [0, 0], [2, 1], [4, -1], [6, -1], [8, 2], [10, -1]]);
  const known = (...z) => z.map((v) => [0, 0, v]);
  assert.deepEqual(at(stacksOf(grid, known(0, 2, 8))[0]), [[-2, -1], [0, 0], [2, 1], [8, 2], [10, -1]]);
  assert.deepEqual(at(stacksOf(grid, known(-3, 0, 2, 5, 8, 9))[0]), [[-3, -1], [0, 0], [2, 1], [5, -1], [8, 2], [9, -1]]);
});

test("a tilted stack: each plane has its own offset in the plane", () => {
  const c = Math.cos(0.3);
  const s = Math.sin(0.3);
  const tilted = (z) => plane(z, { column: [0, c, s] });
  const [stack] = stacksOf({ planes: [tilted(0), tilted(5)], stepMm: 5 * c });
  const [, a, b] = stack.entries;
  assert.equal(a.v, 0.5);
  assert.ok(Math.abs(b.s - 5 * c) < 1e-9);
  assert.ok(Math.abs(b.v - (0.5 - (5 * s) / 2)) < 1e-9);
});

test("planes of another direction, another size or at the same place are stacks of their own", () => {
  const planes = [plane(0), plane(2), plane(2), { ...plane(4), rows: 11 }, plane(0, { row: [0, 0, 1] }), { rows: 1, columns: 1, geometry: null }];
  assert.deepEqual(stacksOf({ planes, stepMm: 2 }).map((s) => s.entries.filter((e) => e.plane >= 0).map((e) => e.plane)), [[0, 1], [2], [3], [4]]);
});

test("the planes of images that the volume leaves out aren't there", () => {
  const planes = [plane(0), plane(2), plane(0), plane(2)];
  const known = [[0, 0, 0], [0, 0, 2]];
  assert.deepEqual(stacksOf({ planes, stepMm: 2 }, known, new Set([2, 3])).map(at), [[[-2, -1], [0, 0], [2, 1], [4, -1]]]);
  assert.deepEqual(stacksOf({ planes, stepMm: 2 }, known, new Set([0, 1, 2, 3])), []);
});

test("the table finds the plane below a position with one step at most", () => {
  const [stack] = stacksOf({ planes: [0, 2, 3, 9, 9.5].map((z) => plane(z)), stepMm: 0.5 }, [[0, 0, 0], [0, 0, 2], [0, 0, 3], [0, 0, 9], [0, 0, 9.5]]);
  const { data, width, bins, binMm } = tableOf(stack);
  const first = stack.entries[0].s;
  for (let b = 0; b < bins; b++) {
    const k = data[(width + b) * 4];
    const from = first + b * binMm;
    assert.ok(stack.entries[k].s <= from + 1e-6);
    assert.ok(k + 2 >= stack.entries.length || stack.entries[k + 2].s >= from + binMm - 1e-4, `bin ${b}`);
  }
});

test("boxOf: where a tile has anything", () => {
  const v = new Uint8Array(256 * 256);
  v[5 * 256 + 7] = 1;
  v[9 * 256 + 3] = 2;
  assert.deepEqual(boxOf(v), [3, 5, 8, 10]);
});

test("two panes that leave out other planes of one segmentation don't gather its bounds", () => {
  const gl = new Proxy({}, { get: (_, name) => (/^[A-Z]/.test(name) ? 1 : () => ({})) });
  const textures = new SegmentTextures(gl, 0);
  const model = { grid: { planes: [plane(0), plane(2)], stepMm: 2 } };
  const held = { stacks: [], rows: new Map([[0, new Map([[0, { slot: 0, rev: 1, box: [3, 5, 8, 10] }]])]]), box: null, grid: model.grid, planes: 2, knownAt: -1 };
  for (let i = 0; i < 6; i++) {
    textures._takePlanes(held, model, [], new Set([1]));
    const [stack] = held.stacks;
    assert.deepEqual(textures.boxOf(held, stack).max.slice(0, 2), [8.5, 10.5]);
    assert.equal(held.box.size, 1);
  }
});
