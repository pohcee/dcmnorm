// What a brush, a ball and an outline on a plane through a stack are over, and growing a region (src/viewer/segmentation-space.js), against a slow
// count of every pixel.
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../src/viewer/segmentation-space.js");
const M = require("../src/viewer/segmentation-model.js");

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v) => v.map((x) => x / Math.hypot(...v));

function gridOf({ rows = 12, columns = 14, heights = [0, 3, 6, 9, 12], spacing = [1, 0.8], tilt = 0 } = {}) {
  const column = [0, Math.cos(tilt), Math.sin(tilt)];
  return {
    kind: "planes", isOfImages: true, stepMm: 3 * Math.cos(tilt),
    planes: heights.map((z) => ({ rows, columns, sources: [], geometry: { position: [0, 0, z], row: [1, 0, 0], column, spacing } })),
  };
}
const voxels = (crops) => {
  const out = new Set();
  for (const { plane, crop: c } of crops) c.data.forEach((v, i) => v && out.add(`${plane}/${c.x + (i % c.w)}/${c.y + Math.floor(i / c.w)}`));
  return [...out].sort();
};
const every = function* (grid) {
  for (let plane = 0; plane < grid.planes.length; plane++) {
    const { rows, columns, geometry } = grid.planes[plane];
    for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) yield { key: `${plane}/${x}/${y}`, plane, x, y, p: M.patientPoint(geometry, x + 0.5, y + 0.5) };
  }
};
const near = (p, a, b) => {
  const d = b.map((v, i) => v - a[i]);
  const l = d.reduce((n, v) => n + v * v, 0);
  const t = l ? Math.max(0, Math.min(1, d.reduce((n, v, i) => n + v * (p[i] - a[i]), 0) / l)) : 0;
  return Math.hypot(...p.map((v, i) => v - a[i] - t * d[i]));
};

test("a brush on a plane across the images is one voxel thick, also when the plane is between two rows", () => {
  const grid = gridOf();
  for (const [y, row] of [[4, 4], [4.3, 4], [4.5, 4], [4.51, 5], [3.5, 3]]) {
    const view = { point: [0, y, 0], row: [1, 0, 0], column: [0, 0, 1] };
    const [from, to] = [[3.1, y, 2.9], [8.3, y, 7.2]];
    const wanted = [...every(grid)].filter((v) => v.y === row && near([v.p[0], v.p[2]], [from[0], from[2]], [to[0], to[2]]) <= 2.2).map((v) => v.key).sort();
    assert.ok(wanted.length > 10);
    assert.deepEqual(voxels(S.disc(grid, view, from, to, 2.2)), wanted, `y ${y}`);
    // The other way round the same.
    assert.deepEqual(voxels(S.disc(grid, { ...view, row: [-1, 0, 0] }, from, to, 2.2)), wanted, `y ${y}, turned`);
  }
});

test("on the plane of the images it is the image under it, also halfway to the next", () => {
  const grid = gridOf({ heights: [0, 3, 7, 9, 12] });
  const planesAt = (z) => [...new Set(voxels(S.disc(grid, { point: [0, 0, z], row: [1, 0, 0], column: [0, 1, 0] }, [5, 5, z], [5, 5, z], 2)).map((k) => k.split("/")[0]))].join();
  assert.deepEqual([0, 1.5, 1.6, 4.9, 5, 5.1, 12, 13.4, 13.6].map(planesAt), ["0", "0", "1", "1", "1", "2", "4", "4", ""]);
});

test("an oblique plane: every voxel that it goes through, and no other", () => {
  for (const tilt of [0, 0.25]) {
    const grid = gridOf({ rows: 20, columns: 18, heights: [0, 2, 4, 7, 10, 12, 14], tilt });
    const row = unit([1, 0.4, 0.3]);
    const column = unit(cross(unit(cross(row, [0.1, -0.3, 1])), row));
    const point = [6, 8, 7];
    const view = { point, row, column };
    const at = (u, v) => point.map((p, k) => p + u * row[k] + v * column[k]);
    const found = new Set(voxels(S.outline(grid, view, [at(-5, -5), at(5, -5), at(5, 5), at(-5, 5)])));
    assert.ok(found.size > 60);
    for (let u = -3; u <= 3; u += 0.05) {
      for (let v = -3; v <= 3; v += 0.05) {
        const p = at(u, v);
        const one = S.voxelAt(grid, p);
        if (!one) continue;
        const { x, y } = M.imagePoint(grid.planes[one.plane].geometry, p);
        if ([x, y].some((c) => Math.abs(c - Math.round(c)) < 0.02)) continue;
        // Its centre can lie outside the outline, never further than a voxel.
        assert.ok(found.has(`${one.plane}/${one.x}/${one.y}`), `${u} ${v}`);
      }
    }
    const n = cross(row, column);
    for (const v of every(grid)) if (found.has(v.key)) assert.ok(Math.abs(dot(v.p.map((c, k) => c - point[k]), n)) <= Math.hypot(0.8, 1, 3) / 2 + 1e-6);
  }
});

test("a ball is as wide in every direction, on slices that are unevenly far apart", () => {
  const grid = gridOf({ heights: [0, 2, 5, 9, 12] });
  const [from, to] = [[4.1, 5.2, 3.3], [6.4, 5.2, 7.9]];
  const wanted = [...every(grid)].filter((v) => near(v.p, from, to) <= 2.6).map((v) => v.key).sort();
  assert.ok(new Set(wanted.map((k) => k[0])).size >= 3);
  assert.deepEqual(voxels(S.ball(grid, from, to, 2.6)), wanted);
});

test("the voxel under a tiny brush is there; a soft brush falls off", () => {
  const grid = gridOf();
  const view = { point: [0, 4, 0], row: [1, 0, 0], column: [0, 0, 1] };
  assert.deepEqual(voxels(S.disc(grid, view, [3.4, 4, 4.4], [3.4, 4, 4.4], 0.1)), ["1/4/4"]);
  assert.deepEqual(voxels(S.ball(grid, [3.4, 4, 4.4], [3.4, 4, 4.4], 0.1)), ["1/4/4"]);
  const [{ crop }] = S.disc(grid, view, [4, 4, 3], [4, 4, 3], 2.4, true).filter((c) => c.plane === 1);
  assert.deepEqual([...crop.data].filter(Boolean), [1, 170, 255, 255, 255, 170, 1], "from the edge to the middle and back");
});

test("an outline follows its edges, however it is turned", () => {
  const grid = gridOf();
  const view = { point: [0, 6, 0], row: [1, 0, 0], column: [0, 0, 1] };
  const shape = [[2, 1], [9, 1], [9, 10], [6, 10], [6, 4], [2, 4]].map(([x, z]) => [x, 6, z]);
  const isIn = (x, z) => x > 2 && x < 9 && z > 1 && z < 10 && !(x < 6 && z > 4);
  const wanted = [...every(grid)].filter((v) => v.y === 6 && isIn(v.p[0], v.p[2])).map((v) => v.key).sort();
  assert.deepEqual(voxels(S.outline(grid, view, shape)), wanted);
  assert.deepEqual(voxels(S.outline(grid, view, [...shape].reverse())), wanted);
});

test("voxelAt: none outside the stack", () => {
  const grid = gridOf();
  assert.deepEqual(S.voxelAt(grid, [1.6, 3, 3.2]), { plane: 1, x: 2, y: 3 });
  assert.equal(S.voxelAt(grid, [1.6, 3, 13.6]), null);
  assert.equal(S.voxelAt(grid, [-0.5, 3, 3]), null);
});

test("growing: what hangs together side by side, in a plane or through them", async () => {
  const grid = gridOf({ rows: 6, columns: 7, heights: [0, 3, 6, 9] });
  // A U through the planes: down in plane 0 at x 1, over in 1 and 2, up again in plane 0 at x 5; something in plane 3 apart from it.
  const on = [
    (x, y) => (x === 1 || x === 5) && y < 4,
    (x, y) => (x === 1 || x === 5) && y === 3,
    (x, y) => y === 3 && x > 0 && x < 6,
    (x, y) => y === 0,
  ];
  const asked = [];
  const wanted = async (plane) => {
    asked.push(plane);
    return Uint8Array.from({ length: 42 }, (_, i) => (on[plane](i % 7, Math.floor(i / 7)) ? 1 : 0));
  };
  const list = (map) => voxels([...map].map(([plane, crop]) => ({ plane, crop })));
  const seed = { plane: 0, x: 1, y: 0 };
  assert.deepEqual(list(await S.grow({ grid, seed, wanted })), ["0/1/0", "0/1/1", "0/1/2", "0/1/3"]);
  assert.deepEqual(asked, [0]);
  const all = await S.grow({ grid, seed, wanted, through: true });
  assert.deepEqual(list(all), [...every(grid)].filter((v) => v.plane < 3 && on[v.plane](v.x, v.y)).map((v) => v.key).sort());
  assert.equal(await S.grow({ grid, seed, wanted, through: true, turn: () => false }), null);
  assert.equal((await S.grow({ grid, seed: { plane: 0, x: 2, y: 0 }, wanted, through: true })).size, 0);
});
