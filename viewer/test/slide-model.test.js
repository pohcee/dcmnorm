const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../src/viewer/slide-model.js");
const level = (sop, columns, rows, tile, extra = {}) => ({ level: { sopInstanceUid: sop, totalColumns: columns, totalRows: rows, tileColumns: tile, tileRows: tile,
  focalPlanes: 1, opticalPaths: 1, samplesPerPixel: 3, photometricInterpretation: "RGB", imageType: ["ORIGINAL", "PRIMARY", "VOLUME"], pixelSpacingMm: [0.00025 * columns / 1000 * 4, 0.00025 * columns / 1000 * 4], ...extra },
  tiles: { kind: "full", tilesAcross: Math.ceil(columns / tile), tilesDown: Math.ceil(rows / tile) } });
const pyramid = () => M.buildSlide({ levels: [level("l0", 1000, 750, 256, { pixelSpacingMm: [0.0005, 0.0005] }), level("l1", 500, 375, 256), level("l2", 250, 188, 128)], extras: [], skipped: [], opticalPaths: [{ identifier: "1" }] });

test("per-axis mapping uses each axis's own ratio", () => {
  const s = pyramid();
  const l2 = s.levels[2];
  assert.equal(l2.scaleX, 4);
  assert.ok(Math.abs(l2.scaleY - 750 / 188) < 1e-12);
  assert.deepEqual(M.levelToBase(l2, [250, 188]), [1000, 750]);   // bottom-right corner maps to the base's exactly
  assert.deepEqual(M.baseToLevel(l2, [1000, 750]), [250, 188]);
});
test("auto level choice: smallest level whose pixels are not bigger than screen pixels, else base; a pin wins", () => {
  const s = pyramid();
  assert.equal(M.chooseLevel(s, 0.3, null), 1);    // 1/0.3 = 3.33: l1 (2) fits, l2 (4) would be magnified
  assert.equal(M.chooseLevel(s, 0.25, null), 2);
  assert.equal(M.chooseLevel(s, 2, null), 0);
  assert.equal(M.chooseLevel(s, 2, 2), 2);
});
test("a level whose aspect differs by more than 1% is left out with a warning", () => {
  const warnings = [];
  const s = M.buildSlide({ levels: [level("l0", 1000, 750, 256), level("bad", 500, 400, 256), level("ok", 250, 188, 128)], extras: [], skipped: [], opticalPaths: [] }, { warn: (m) => warnings.push(m) });
  assert.deepEqual(s.levels.map((l) => l.sop), ["l0", "ok"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /bad/);
});
test("visibleTiles crops edge tiles to the matrix and follows the frame order", () => {
  const s = pyramid();
  const tiles = M.visibleTiles(s, 0, { x: 700, y: 500, w: 1000, h: 1000 }, 0, 0);
  assert.deepEqual(tiles.map((t) => [t.column, t.row, t.frame]), [[2, 1, 6], [3, 1, 7], [2, 2, 10], [3, 2, 11]]);
  const corner = tiles.find((t) => t.column === 3 && t.row === 2);
  assert.deepEqual(corner.baseRect, { x: 768, y: 512, w: 232, h: 238 });
  assert.deepEqual(corner.uv, [232 / 256, 238 / 256]);
});
const sparseFrames = (withOffGrid) => {
  const frames = [];
  let f = 0;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 5; c++) if (!["1,1", "4,0", "2,2"].includes(`${c},${r}`)) frames.push({ frame: f++, columnPx: c * 128, rowPx: r * 128, focalPlane: 0, opticalPath: 0 });
  if (withOffGrid) frames.push({ frame: f, columnPx: 192, rowPx: 0, focalPlane: 0, opticalPath: 0 });
  return frames;
};
test("missingCells lists sparse holes and visibleTiles never returns them", () => {
  const s = M.buildSlide({ levels: [{ ...level("sp", 520, 330, 128), tiles: { kind: "sparse", frames: sparseFrames(false) } }], extras: [], skipped: [], opticalPaths: [] });
  const all = { x: 0, y: 0, w: 520, h: 330 };
  const cells = M.visibleTiles(s, 0, all, 0, 0).map((t) => `${t.column},${t.row}`);
  for (const hole of ["1,1", "4,0", "2,2"]) assert.ok(!cells.includes(hole), hole);
  assert.deepEqual(M.missingCells(s, 0, all, 0, 0).map((t) => `${t.column},${t.row}`).sort(), ["1,1", "2,2", "4,0"]);
});
test("a sparse tile off the grid is placed at its own pixel position, in frame order", () => {
  // sparse_native.dcm: 12 grid tiles plus frame 12 at (192, 0), overlapping cells (1,0) and (2,0).
  const s = M.buildSlide({ levels: [{ ...level("sp", 520, 330, 128), tiles: { kind: "sparse", frames: sparseFrames(true) } }], extras: [], skipped: [], opticalPaths: [] });
  const tiles = M.visibleTiles(s, 0, { x: 0, y: 0, w: 520, h: 128 }, 0, 0);
  const off = tiles.find((t) => t.frame === 12);
  assert.deepEqual(off.baseRect, { x: 192, y: 0, w: 128, h: 128 });
  assert.equal(tiles.at(-1).frame, 12, "drawn last, over the grid tiles it overlaps");
  assert.equal(M.frameFor(s.levels[0], 1, 0, 0, 0), 1, "the on-grid tile of cell (1,0) is still frame 1");
  assert.equal(M.frameFor(s.levels[0], 4, 0, 0, 0), null);
  assert.equal(M.missingCells(s, 0, { x: 0, y: 0, w: 520, h: 128 }, 0, 0).length, 1, "only hole (4,0); the cells under the off-grid tile are covered");
});
test("visibleTiles of a 100k slide at fit is bounded by the coarsest level", () => {
  const levels = [1, 4, 16, 64].map((d) => level(`d${d}`, Math.ceil(100000 / d), Math.ceil(100000 / d), 256));
  const s = M.buildSlide({ levels, extras: [], skipped: [], opticalPaths: [] });
  const cam = M.fitCamera(s, 1920, 1080);
  const li = M.chooseLevel(s, cam.scale, null);
  assert.equal(li, 3);
  assert.ok(M.visibleTiles(s, li, M.viewRect(cam, 1920, 1080), 0, 0).length <= 49);
  assert.ok(M.visibleTiles(s, li, M.viewRect(cam, 1920, 1080), 0, 0).length + M.visibleTiles(s, 0, M.viewRect(M.zoomAbout(cam, 200, [960, 540], 1920, 1080), 1920, 1080), 0, 0).length < 200);
});
test("magnification and scale bar: 0.25 µm per screen px is 40×", () => {
  const s = pyramid(); // base spacing 0.0005 mm = 0.5 µm
  const cam = { centerX: 500, centerY: 375, scale: 2, rotation: 0, flipH: false, flipV: false };
  assert.equal(M.magnification(s, cam), 40);
  assert.equal(M.magnification(s, cam, 2), 40, "devicePixelRatio does not change the reported magnification");
  assert.equal(M.formatMagnification(40), "≈ 40×");
  assert.equal(M.formatMagnification(4.24), "≈ 4.2×");
  const bar = M.scaleBar(s, cam, 120);
  assert.deepEqual([bar.lengthUm, bar.px, bar.label], [20, 80, "20 µm"]);
  assert.equal(M.scaleBar(s, { ...cam, scale: 0.01 }, 120).label, "5 mm");
  assert.equal(M.scaleBar(s, { ...cam, scale: 0.025 }, 120).label, "2 mm");
});
test("no pixel spacing means no magnification and no scale bar", () => {
  const s = M.buildSlide({ levels: [level("l0", 1000, 750, 256, { pixelSpacingMm: undefined })], extras: [], skipped: [], opticalPaths: [] });
  const cam = M.fitCamera(s, 800, 600);
  assert.equal(s.pixelSpacingMm, null);
  assert.equal(M.magnification(s, cam), null);
  assert.equal(M.scaleBar(s, cam), null);
});
test("zoomAbout keeps the base point under the pointer", () => {
  const s = pyramid();
  const cam = M.fitCamera(s, 800, 600);
  const before = M.screenToBase(cam, [123, 456], 800, 600);
  const after = M.screenToBase(M.zoomAbout(cam, 3.7, [123, 456], 800, 600), [123, 456], 800, 600);
  assert.ok(Math.abs(before[0] - after[0]) < 1e-9 && Math.abs(before[1] - after[1]) < 1e-9);
});
test("camera round trip, pan, and placeholder levels", () => {
  const s = pyramid();
  const cam = { ...M.fitCamera(s, 800, 600), rotation: Math.PI / 2, flipH: true };
  const p = M.baseToScreen(cam, [300, 200], 800, 600);
  const b = M.screenToBase(cam, p, 800, 600);
  assert.ok(Math.abs(b[0] - 300) < 1e-9 && Math.abs(b[1] - 200) < 1e-9);
  const plain = M.fitCamera(s, 800, 600);
  const moved = M.panBy(plain, 80, 0);
  assert.ok(Math.abs(moved.centerX - (plain.centerX - 80 / plain.scale)) < 1e-9, "dragging right moves the centre left");
  assert.deepEqual(M.placeholderLevels(s, 0), [2, 1]);
  assert.deepEqual(M.placeholderLevels(s, 2), []);
});
test("fitCamera of an empty layout is a neutral camera, not a throw", () => {
  const s = M.buildSlide({ levels: [], extras: [], skipped: [], opticalPaths: [] });
  assert.equal(s.base, null);
  assert.deepEqual(M.fitCamera(s, 800, 600), { centerX: 0, centerY: 0, scale: 1, rotation: 0, flipH: false, flipV: false });
});
test("viewRect covers all four canvas corners under rotation", () => {
  const s = pyramid();
  for (const rotation of [Math.PI / 2, Math.PI / 6, 2.4]) {
    const cam = { ...M.fitCamera(s, 800, 600), rotation, flipV: rotation > 2 };
    const r = M.viewRect(cam, 800, 600);
    for (const corner of [[0, 0], [800, 0], [0, 600], [800, 600]]) {
      const [x, y] = M.screenToBase(cam, corner, 800, 600);
      assert.ok(x >= r.x - 1e-9 && x <= r.x + r.w + 1e-9 && y >= r.y - 1e-9 && y <= r.y + r.h + 1e-9, `${rotation} ${corner}`);
    }
  }
});
test("visibleTiles on the non-square l2 level with an off-centre view", () => {
  const s = pyramid();
  const l2 = s.levels[2]; // 250 x 188, tile 128: 2 x 2 cells; base rows per level row 750/188
  const tiles = M.visibleTiles(s, 2, { x: 600, y: 520, w: 300, h: 180 }, 0, 0);
  assert.deepEqual(tiles.map((t) => [t.column, t.row, t.frame]), [[1, 1, 3]]);
  const t = tiles[0];
  assert.ok(Math.abs(t.baseRect.x - 128 * 4) < 1e-9 && Math.abs(t.baseRect.y - 128 * l2.scaleY) < 1e-9);
  assert.ok(Math.abs(t.baseRect.x + t.baseRect.w - 1000) < 1e-9 && Math.abs(t.baseRect.y + t.baseRect.h - 750) < 1e-9, "the edge tile ends exactly at the base corner");
  assert.deepEqual(t.uv, [(250 - 128) / 128, (188 - 128) / 128]);
});
test("a large sparse level answers a small view from its buckets and matches a full scan", () => {
  const across = 400;
  const down = 250; // 100k tiles
  const frames = [];
  let f = 0;
  for (let r = 0; r < down; r++) for (let c = 0; c < across; c++) if ((c * 7 + r * 13) % 50 !== 0) frames.push({ frame: f++, columnPx: c * 256, rowPx: r * 256, focalPlane: 0, opticalPath: 0 });
  frames.push({ frame: f, columnPx: 256 * 201 + 100, rowPx: 256 * 101 + 40, focalPlane: 0, opticalPath: 0 }); // off grid, last
  const s = M.buildSlide({ levels: [{ ...level("big", across * 256, down * 256, 256), tiles: { kind: "sparse", frames } }], extras: [], skipped: [], opticalPaths: [] });
  const view = { x: 256 * 198 + 10, y: 256 * 99 + 10, w: 256 * 4, h: 256 * 3 };
  assert.ok([198, 199, 200, 201, 202].some((c) => [99, 100, 101, 102].some((r) => (c * 7 + r * 13) % 50 === 0)), "the view contains a hole");
  const start = Date.now();
  let tiles; let holes;
  for (let i = 0; i < 200; i++) { tiles = M.visibleTiles(s, 0, view, 0, 0); holes = M.missingCells(s, 0, view, 0, 0); }
  assert.ok(Date.now() - start < 2000, "200 calls on a 100k-tile level are fast");
  const expected = frames.filter((t) => t.columnPx < view.x + view.w && t.rowPx < view.y + view.h && t.columnPx + 256 > view.x && t.rowPx + 256 > view.y).map((t) => t.frame);
  assert.deepEqual(tiles.map((t) => t.frame), expected, "same tiles, in frame order, the off-grid one last");
  assert.equal(tiles.at(-1).frame, f);
  for (const h of holes) assert.ok((h.column * 7 + h.row * 13) % 50 === 0, `${h.column},${h.row}`);
  assert.ok(holes.length > 0);
});

test("levelRatioLabel keeps a level's own ratio and opticalPathsOf numbers undescribed paths", () => {
  assert.equal(M.levelRatioLabel({ scaleX: 4 }), "1/4");
  assert.equal(M.levelRatioLabel({ scaleX: 3.9894 }), "1/3.99");
  assert.equal(M.levelRatioLabel(null), "1/1");
  const slide = { opticalPaths: [{ identifier: "A", description: "d" }], base: { opticalPaths: 3 } };
  assert.deepEqual(M.opticalPathsOf(slide).map((p) => p.identifier), ["A", "2", "3"]);
  assert.equal(M.opticalPathsOf({ opticalPaths: [], base: { opticalPaths: 1 } }).length, 1);
});
test("the level chosen has the focal plane and optical path asked for, auto or pinned; the coarse level stays for plane 0", () => {
  const s = M.buildSlide({ levels: [level("l0", 4096, 4096, 256, { focalPlanes: 2, opticalPaths: 2 }), level("l1", 2048, 2048, 256)], extras: [], skipped: [], opticalPaths: [{ identifier: "1" }, { identifier: "2" }] });
  assert.equal(M.chooseLevel(s, 0.25, null, 0, 0), 1);
  assert.equal(M.chooseLevel(s, 0.25, null, 1, 0), 0);
  assert.equal(M.chooseLevel(s, 0.25, null, 0, 1), 0);
  assert.equal(M.chooseLevel(s, 0.25, 1, 1, 0), 0); // a pin on a level without the plane falls back to one that has it
  assert.equal(M.chooseLevel(s, 0.25, 1, 0, 0), 1);
});
test("missingCells lists the parts of a cell an off-grid tile leaves uncovered, and nothing a tile covers", () => {
  // 512 x 256 at 256 px tiles; the only tile is at (128, 0): x 0-128 and 384-512 have no tile.
  const s = M.buildSlide({ levels: [{ ...level("sp", 512, 256, 256), tiles: { kind: "sparse", frames: [{ frame: 0, columnPx: 128, rowPx: 0, focalPlane: 0, opticalPath: 0 }] } }], extras: [], skipped: [], opticalPaths: [] });
  const holes = M.missingCells(s, 0, { x: 0, y: 0, w: 512, h: 256 }, 0, 0).map((h) => h.baseRect).sort((a, b) => a.x - b.x);
  assert.deepEqual(holes, [{ x: 0, y: 0, w: 128, h: 256 }, { x: 384, y: 0, w: 128, h: 256 }]);
  // A cell an on-grid tile fills is not a hole.
  const grid = M.buildSlide({ levels: [{ ...level("sp", 512, 256, 256), tiles: { kind: "sparse", frames: [{ frame: 0, columnPx: 0, rowPx: 0, focalPlane: 0, opticalPath: 0 }] } }], extras: [], skipped: [], opticalPaths: [] });
  assert.deepEqual(M.missingCells(grid, 0, { x: 0, y: 0, w: 512, h: 256 }, 0, 0).map((h) => h.baseRect), [{ x: 256, y: 0, w: 256, h: 256 }]);
});
test("frames stacked on one cell are bounded: a frame a later one covers is dropped, then at most maxTiles stay, the latest", () => {
  const stacked = Array.from({ length: 2048 }, (_, i) => ({ frame: i, columnPx: 0, rowPx: 0, focalPlane: 0, opticalPath: 0 }));
  const s = M.buildSlide({ levels: [{ ...level("st", 256, 256, 256), tiles: { kind: "sparse", frames: stacked } }], extras: [], skipped: [], opticalPaths: [] });
  const view = { x: 0, y: 0, w: 256, h: 256 };
  assert.deepEqual(M.visibleTiles(s, 0, view, 0, 0, 1024).map((t) => t.frame), [2047]);
  // 2048 frames at distinct offsets inside a few cells: none covers another, so only the bound applies (later frames win).
  const shifted = Array.from({ length: 2048 }, (_, i) => ({ frame: i, columnPx: i, rowPx: 0, focalPlane: 0, opticalPath: 0 }));
  const t = M.buildSlide({ levels: [{ ...level("sh", 2304, 256, 256), tiles: { kind: "sparse", frames: shifted } }], extras: [], skipped: [], opticalPaths: [] });
  const tiles = M.visibleTiles(t, 0, { x: 0, y: 0, w: 2304, h: 256 }, 0, 0, 1024);
  assert.equal(tiles.length, 1024);
  assert.equal(tiles[0].frame, 1024);
  assert.equal(tiles.at(-1).frame, 2047);
  // No bound given: every uncovered frame.
  assert.equal(M.visibleTiles(t, 0, { x: 0, y: 0, w: 2304, h: 256 }, 0, 0).length, 2048);
});
test("a bounded view of a camera centred off the slide keeps the visible part of the slide", () => {
  const s = M.buildSlide({ levels: [level("huge", 100000, 100000, 256)], extras: [], skipped: [], opticalPaths: [] });
  const view = M.viewRect({ centerX: -50000, centerY: 50000, scale: 0.0108, rotation: 0, flipH: false, flipV: false }, 1920, 1080);
  const bounded = M.boundedView(s.levels[0], view, 1024);
  assert.ok(M.viewCellCount(s.levels[0], bounded) <= 1024);
  assert.ok(M.visibleTiles(s, 0, bounded, 0, 0).length > 0);
});

// ---- a file per channel ----

const channelLevel = (sop, columns, rows, more = {}) => ({
  level: { sopInstanceUid: sop, totalColumns: columns, totalRows: rows, tileColumns: 256, tileRows: 256, focalPlanes: 1, opticalPaths: 1, samplesPerPixel: 1, ...more },
  tiles: { kind: "full", tilesAcross: Math.ceil(columns / 256), tilesDown: Math.ceil(rows / 256) },
});

test("optical paths in instances of their own are counted after the base's, and their tiles name their own instance", () => {
  const slide = M.buildSlide({
    levels: [channelLevel("a0", 1024, 512), channelLevel("a1", 512, 256), channelLevel("a2", 256, 128)],
    opticalPaths: [{ identifier: "0", description: "DAPI" }],
    channels: [
      { levels: [channelLevel("b0", 1024, 512, { opticalPaths: 2 }), channelLevel("b1", 512, 256, { opticalPaths: 2 }), channelLevel("b2", 256, 128, { opticalPaths: 2 })], opticalPaths: [{ identifier: "1", description: "CD20" }, { identifier: "2" }] },
      { levels: [channelLevel("c0", 1024, 512, { tileColumns: 512, tileRows: 512 }), channelLevel("c2", 256, 128)], opticalPaths: [{ identifier: "3" }] },
      { levels: [channelLevel("d0", 2000, 512)], opticalPaths: [{ identifier: "4" }] }, // over another matrix
    ],
  }, { warn: () => {} });
  assert.equal(slide.pathCount, 4);
  assert.deepEqual(M.opticalPathsOf(slide).map((p) => p.description || p.identifier), ["DAPI", "CD20", "2", "3"]);
  const whole = { x: 0, y: 0, w: 1024, h: 512 };
  const tiles = (level, path) => M.visibleTiles(slide, level, whole, 0, path).map((t) => `${t.sop}:${t.frame}`);
  assert.deepEqual(tiles(1, 0), ["a1:0", "a1:1"]);
  assert.deepEqual(tiles(1, 1), ["b1:0", "b1:1"]);
  assert.deepEqual(tiles(1, 2), ["b1:2", "b1:3"]); // the second path of one file
  assert.deepEqual(tiles(1, 3), []); // the channel has no such level
  assert.equal(M.frameFor(slide.levels[0], 1, 0, 0, 2), 9);
  // The channel's own tile size, in the slide's base pixels.
  const full = { ...slide.levels[0].channels[1].level, tiles: { kind: "full", tilesAcross: 2, tilesDown: 1 } };
  slide.levels[0].channels[1].level = full;
  assert.deepEqual(M.visibleTiles(slide, 0, whole, 0, 3).map((t) => [t.sop, t.frame, t.baseRect.w]), [["c0", 0, 512], ["c0", 1, 512]]);
  // A level that the channel lacks isn't chosen, pinned or not.
  assert.equal(M.chooseLevel(slide, 0.5, null, 0, 0), 1);
  assert.equal(M.chooseLevel(slide, 0.5, null, 0, 3), 0);
  assert.equal(M.chooseLevel(slide, 0.5, 1, 0, 3), 0);
  assert.equal(M.chooseLevel(slide, 0.5, null, 0, 4), 0);
});

test("a channel's own pyramid: sizes that the first one lacks, its focal planes, and its coarsest level", () => {
  const slide = M.buildSlide({
    levels: [channelLevel("a0", 4096, 2048), channelLevel("a1", 1024, 512)],
    opticalPaths: [{ identifier: "0" }],
    channels: [
      { levels: [channelLevel("b0", 4096, 2048, { focalPlanes: 2 }), channelLevel("b1", 256, 128, { focalPlanes: 2 })], opticalPaths: [{ identifier: "1" }] },
      { levels: [channelLevel("c0", 4096, 2048)], opticalPaths: [{ identifier: "2" }] },
    ],
  }, { warn: () => {} });
  assert.deepEqual(slide.levels.map((l) => [l.index, l.columns, l.opticalPaths]), [[0, 4096, 1], [1, 1024, 1], [2, 256, 0]]);
  assert.equal(slide.base.sop, "a0");
  // Fitted, each path is at the coarsest level that it has itself.
  assert.deepEqual([0, 1, 2].map((path) => M.chooseLevel(slide, 1 / 16, null, 0, path)), [1, 2, 0]);
  assert.deepEqual([0, 1, 2].map((path) => M.coarsestOf(slide, 0, path)), [1, 2, 0]);
  assert.deepEqual([0, 1, 2].map((path) => M.focalPlanesOf(slide, path)), [1, 2, 1]);
  const whole = { x: 0, y: 0, w: 4096, h: 2048 };
  assert.deepEqual(M.visibleTiles(slide, 2, whole, 0, 1).map((t) => t.sop), ["b1"]);
  assert.deepEqual(M.visibleTiles(slide, 2, whole, 0, 0), []);
  assert.equal(M.frameFor(slide.levels[2], 0, 0, 0, 0), null);
});
