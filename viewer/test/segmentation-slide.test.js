// Segmentations on a slide without a browser (src/viewer/segmentation-slide.js): where they lie, what a view reads, what is drawn when zoomed out.
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../src/viewer/segmentation-model.js");
const S = require("../src/viewer/segmentation-slide.js");

const slide = (more = {}) => ({
  base: { columns: 4000, rows: 3000 }, levels: [{ columns: 4000, rows: 3000 }, { columns: 1000, rows: 750 }], sops: new Set(["1.1", "1.2"]), frameOfReference: "F",
  geometry: { position: [10, 40, 0], row: [0, -1, 0], column: [-1, 0, 0], spacing: [0.001, 0.001] }, ...more,
});
const grid = (columns, rows, more = {}) => ({ kind: "slide", frameOfReference: "F", planes: [{ rows, columns, sources: [], spacing: [0.001, 0.001] }], matrix: null, ...more });

test("a matrix of a level's size is that level, another one of the whole slide is scaled, a part of it lies by its coordinates", () => {
  assert.deepEqual(S.matrixOn(grid(1000, 750), slide()), [0.25, 0, 0, 0.25, 0, 0]);
  assert.deepEqual(S.matrixOn(grid(500, 375), slide({ geometry: null })), [0.125, 0, 0, 0.125, 0, 0]);
  // 100 x 100 pixels of 2 base pixels, whose corner is at the base's (600, 200).
  const part = grid(100, 100, { matrix: { origin: [10 - 199.5 * 0.001 - 0.001, 40 - 599.5 * 0.001 - 0.001], orientation: [0, -1, 0, -1, 0, 0] } });
  part.planes[0].spacing = [0.002, 0.002];
  const at = S.matrixOn(part, slide());
  for (const [p, q] of [[[600, 200], [0, 0]], [[800, 400], [100, 100]], [[602, 200], [1, 0]]]) M.apply(at, p).forEach((v, i) => assert.ok(Math.abs(v - q[i]) < 1e-6, `${p}: ${M.apply(at, p)}`));
  // From the slide's corner, a tenth of its pixels each way, and half its size on the glass: it lies by its coordinates, with a note.
  const half = grid(400, 300, { matrix: { origin: [10 - 0.002, 40 - 0.002], orientation: [0, -1, 0, -1, 0, 0] } });
  half.planes[0].spacing = [0.005, 0.005];
  M.apply(S.matrixOn(half, slide()), [2000, 1500]).forEach((v, i) => assert.ok(Math.abs(v - [400, 300][i]) < 1e-6));
  half.planes[0].spacing = [0.01, 0.01];
  assert.ok(!S.seemsWhole(half, slide()));
  half.planes[0].spacing = [0.005, 0.005];
  assert.ok(S.seemsWhole(half, slide()));
  assert.ok(!S.seemsWhole(part, slide()));
  // A part that doesn't say where: not placed.
  assert.equal(S.matrixOn(grid(100, 100), slide()), null);
});

test("it is of a slide that it names, or whose frame of reference it has", () => {
  assert.ok(S.isOf({ grid: grid(1, 1, { frameOfReference: null }), references: ["1.2"] }, slide()));
  assert.ok(S.isOf({ grid: grid(1, 1), references: [] }, slide()));
  assert.ok(!S.isOf({ grid: grid(1, 1, { frameOfReference: "G" }), references: ["9"] }, slide()));
  assert.ok(!S.isOf({ grid: grid(1, 1, { frameOfReference: null }), references: [] }, slide({ frameOfReference: null })));
});

test("the file and the size to draw: no pixel is larger than one of the screen while there is a smaller one", () => {
  const levels = [{ columns: 4096 }, { columns: 1024 }];
  assert.deepEqual([8, 1, 0.5, 0.3, 0.25, 0.1, 0.01].map((s) => S.levelFor(levels, s)), [
    { level: 0, k: 0 }, { level: 0, k: 0 }, { level: 0, k: 1 }, { level: 0, k: 1 }, { level: 1, k: 0 }, { level: 1, k: 1 }, { level: 1, k: 4 },
  ]);
});

const settle = () => new Promise((r) => setTimeout(r, 5));
const framesOf = (across, down, size) => Array.from({ length: across * down }, (_, i) => ({ index: i, plane: 0, slot: 1, x: (i % across) * size, y: Math.floor(i / across) * size }));

test("a view asks for its own frames, the middle first; another view's that aren't on their way are forgotten", async () => {
  const asked = [];
  const waiting = [];
  const reader = new S.SlideReader({ frames: framesOf(100, 100, 256), size: { rows: 256, columns: 256 }, ask: (batch) => new Promise((resolve) => { asked.push(batch.map((f) => f.index)); waiting.push(resolve); }) });
  const box = (x, y, n) => ({ x0: x * 256, y0: y * 256, x1: (x + n) * 256, y1: (y + n) * 256 });
  reader.want(box(0, 0, 10), 0);
  assert.equal(asked.length, 2);
  assert.ok([44, 45, 54, 55].map((v) => Math.floor(v / 10) * 100 + (v % 10)).every((i) => asked[0].slice(0, 4).includes(i)), String(asked[0].slice(0, 4)));
  assert.equal(reader.left, 100);
  reader.want(box(90, 90, 2), 0);
  assert.equal(reader.left, 68); // 64 on their way, 4 new ones
  assert.ok(!reader.has(box(90, 90, 2), 0));
  for (let i = 0; i < 3; i++) {
    while (waiting.length) waiting.shift()();
    await settle();
  }
  assert.ok(reader.has(box(90, 90, 2), 0));
  assert.deepEqual([asked.length, reader.read, reader.left, reader.isAll], [3, 68, 0, false]);
  assert.deepEqual(asked[2].sort(), [9090, 9091, 9190, 9191]);
  // What went is read again when it is in view.
  assert.equal(reader.forget((f) => f.x >= 90 * 256), 4);
  reader.want(box(90, 90, 2), 0);
  assert.deepEqual(asked[3].sort(), [9090, 9091, 9190, 9191]);
});

test("a slide of 100,000 pixels takes a set number of requests, however far it is zoomed out", async () => {
  let asked = 0;
  const reader = new S.SlideReader({ frames: framesOf(390, 390, 256), size: { rows: 256, columns: 256 }, ask: async () => void (asked += 1) });
  reader.want({ x0: 0, y0: 0, x1: 390 * 256, y1: 390 * 256 }, 0);
  assert.equal(reader.isShort, true);
  for (let i = 0; i < 400 && reader.left; i++) await settle();
  assert.equal(reader.left, 0);
  assert.equal(asked, S.MAX_VIEW_FRAMES / 32);
});

test("smaller: every segment that is there stays to be seen, in its place, and only what changed is made again", () => {
  const [rows, columns] = [1500, 2100];
  const model = new M.Segmentation({ id: "a", grid: { kind: "slide", planes: [{ rows, columns, sources: [] }] } });
  const slots = ["large", "speck"].map((name) => model.addSegment({ name }).slot);
  const fill = (slot, x, y, w, h) => model.addFrame(slot, 0, { x, y, w, h, data: new Uint8Array(w * h).fill(1) });
  fill(slots[0], 0, 0, 1100, 1300);
  fill(slots[1], 1733, 911, 1, 1);
  fill(slots[0], 2090, 1490, 10, 10); // the last corner
  const small = new S.Reductions(model);
  const all = { x0: 0, y0: 0, x1: columns, y1: rows };
  for (const k of [0, 1, 3, 5]) {
    const { model: m, layers: [layer] } = small.at(k, 0, all);
    const n = 2 ** k;
    assert.deepEqual([m.grid.planes[0].columns, m.grid.planes[0].rows], [Math.ceil(columns / n), Math.ceil(rows / n)]);
    const value = (x, y) => {
      const tile = layer.planes.get(0).get((y >> 8) * m.tilesAcross(0) + (x >> 8));
      return !tile ? 0 : typeof tile.v === "number" ? tile.v : tile.v[(y & 255) * 256 + (x & 255)];
    };
    for (let y = 0; y < rows / n; y += 3) for (let x = 0; x < columns / n; x += 3) {
      const inside = (x + 1) * n <= 1100 && (y + 1) * n <= 1300;
      const outside = x * n >= 1100 || y * n >= 1300;
      if (inside) assert.equal(value(x, y), slots[0], `${k}: ${x},${y}`);
      if (outside && x * n < 1700 && y * n < 1450) assert.equal(value(x, y), 0, `${k}: ${x},${y}`);
    }
    assert.equal(value(Math.floor(1733 / n), Math.floor(911 / n)), slots[1]);
    assert.equal(value(Math.floor(2095 / n), Math.floor(1495 / n)), slots[0]);
  }
  const tilesAt = () => small.at(2, 0, all).layers[0].planes.get(0);
  const before = new Map(tilesAt());
  const edit = model.beginEdit();
  edit.paint(slots[1], 0, { x: 1900, y: 900, w: 40, h: 40, data: new Uint8Array(1600).fill(1) });
  edit.commit();
  const after = tilesAt();
  const changed = [...after].filter(([i, t]) => before.get(i) !== t).map(([i]) => i);
  assert.deepEqual(changed, [1]); // 1900 / 4 = 475, 900 / 4 = 225: the second tile of the first row
});

// ---- painting ----

const [BASE, SMALL] = [{ sop: "1.1", columns: 4100, rows: 3070 }, { sop: "1.2", columns: 1367, rows: 1023 }];
const headers = {
  "1.1": { FrameOfReferenceUID: "F", TotalPixelMatrixOriginSequence: [{ XOffsetInSlideCoordinateSystem: "10", YOffsetInSlideCoordinateSystem: "40" }], ImageOrientationSlide: "0\\-1\\0\\-1\\0\\0", SharedFunctionalGroupsSequence: [{ PixelMeasuresSequence: [{ PixelSpacing: "0.0005\\0.0005" }] }] },
  "1.2": { FrameOfReferenceUID: "F" },
};

test("the grid of a level: its own size, pixel size and place on the glass, also where its header doesn't say them", () => {
  const of = S.slideFrom({ key: "k", levels: [BASE, SMALL], sops: ["1.9"], headerOf: (sop) => headers[sop] });
  assert.ok(["1.1", "1.2", "1.9"].every((sop) => of.sops.has(sop)));
  const base = S.gridOn(of, of.levels[0]);
  assert.deepEqual([base.matrix, base.planes[0].spacing, base.frameOfReference], [{ columns: 4100, rows: 3070, origin: [10, 40], orientation: [0, -1, 0, -1, 0, 0] }, [0.0005, 0.0005], "F"]);
  const small = S.gridOn(of, of.levels[1]);
  assert.ok(Math.abs(small.planes[0].spacing[1] - (0.0005 * 4100) / 1367) < 1e-12);
  // The corner of its first pixel is that of the base's first one.
  const cornerOf = (g) => M.patientPoint({ position: [...g.matrix.origin, 0], row: g.matrix.orientation.slice(0, 3), column: g.matrix.orientation.slice(3), spacing: g.planes[0].spacing }, 0, 0);
  cornerOf(small).forEach((v, i) => assert.ok(Math.abs(v - cornerOf(base)[i]) < 1e-9));
  assert.deepEqual(S.matrixOn(small, of).map((v) => Number(v.toFixed(9))), [1367 / 4100, 0, 0, 1023 / 3070, 0, 0].map((v) => Number(v.toFixed(9))));
  assert.ok(S.isOf({ grid: small, references: ["1.2"] }, of));
});

test("a slide without a size or place: its levels have names all the same, and none is made up", () => {
  const of = S.slideFrom({ key: "k", levels: [BASE, SMALL, { sop: "1.3", columns: 205, rows: 153 }], headerOf: () => null });
  const g = S.gridOn(of, of.levels[1]);
  assert.deepEqual([g.frameOfReference, g.planes[0].spacing, g.matrix], [null, null, { columns: 1367, rows: 1023 }]);
  assert.deepEqual(of.levels.map((l) => S.levelName(l, of)), ["1/1", "1/3", "1/20"]);
  assert.equal(S.usualLevel(of).sop, "1.2");
});

test("the usual level is the smallest with pixels of 2 micrometers or finer", () => {
  const levels = [[100000, 0.00025], [25000, 0.001], [12500, 0.002], [6250, 0.004]].map(([columns, mm], i) => ({ sop: `1.${i}`, columns, rows: columns, spacing: [mm, mm] }));
  const of = S.slideFrom({ key: "k", levels, headerOf: () => null, spacing: [0.00025, 0.00025] });
  assert.equal(S.usualLevel(of).columns, 12500);
  assert.deepEqual(of.levels.map((l) => S.levelName(l, of)), ["40×", "10×", "5×", "2.5×"]);
  // Of a slide that was scanned coarsely it is the base.
  assert.equal(S.usualLevel(S.slideFrom({ key: "k", levels: levels.slice(3), headerOf: () => null, spacing: [0.004, 0.004] })).columns, 6250);
});

test("the part of a plane that a segment is on, its tiles and each tile's pixels are those of its mask", () => {
  const [rows, columns] = [600, 900];
  for (const fraction of [false, true]) {
    const model = new M.Segmentation({ id: "a", encoding: fraction ? "fractional" : "binary", grid: { kind: "slide", planes: [{ rows, columns, sources: [] }] } });
    const [a, b] = ["a", "b"].map((name) => model.addSegment({ name }, { fraction }).slot);
    const edit = model.beginEdit();
    const box = (x, y, w, h, v) => ({ x, y, w, h, data: new Uint8Array(w * h).fill(fraction ? v : 1) });
    edit.paint(a, 0, box(300, 270, 590, 320, 255));
    edit.settle();
    edit.paint(a, 0, box(310, 280, 2, 2, 40), { erase: true });
    edit.paint(b, 0, box(5, 5, 9, 9, 100));
    edit.commit();
    for (const slot of [a, b]) {
      const whole = model.maskOf(slot, 0, { fraction });
      const crop = model.cropOf(slot, 0, { fraction });
      const again = new Uint8Array(rows * columns);
      for (let y = 0; y < crop.h; y++) again.set(crop.data.subarray(y * crop.w, (y + 1) * crop.w), (crop.y + y) * columns + crop.x);
      assert.deepEqual(again, whole);
      assert.equal(crop.x % 256 + crop.y % 256, 0);
      const byTile = new Uint8Array(rows * columns);
      for (const index of model.tilesWith(slot, 0)) {
        const tile = model.tileMask(slot, 0, index, { fraction });
        const [x0, y0] = [(index % 4) * 256, Math.floor(index / 4) * 256];
        for (let i = 0; i < tile.length; i++) {
          const [x, y] = [x0 + (i % 256), y0 + (i >> 8)];
          if (x < columns && y < rows) byTile[y * columns + x] = tile[i];
          else assert.equal(tile[i], 0);
        }
      }
      assert.deepEqual(byTile, whole);
    }
    assert.deepEqual([model.tilesWith(a, 0), model.tilesWith(b, 0), model.tilesWith(null, 0)], [[5, 6, 7, 9, 10, 11], [0], [0, 5, 6, 7, 9, 10, 11]]);
    assert.deepEqual(model.cropOf(a, 0, { isTooLarge: (n) => n > 1000 }).data, null);
  }
});
