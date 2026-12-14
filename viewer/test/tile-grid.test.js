const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../src/viewer/tile-grid.js");

test("the last page is full and the range label reads like the spec", () => {
  const g = G.GRIDS["3x3"];
  assert.equal(G.clampFirst(500, 117, g), 108);
  assert.equal(G.rangeLabel(108, 117, g), "Images 109–117 / 117");
  assert.equal(G.rangeLabel(8, 117, g), "Images 9–17 / 117");
  assert.equal(G.clampFirst(3, 5, g), 0);
  assert.equal(G.rangeLabel(0, 5, g), "Images 1–5 / 5");
});

test("wheel moves one row, PageDown a page, clamped", () => {
  const g = G.GRIDS["3x3"];
  assert.equal(G.stepRows(0, 117, g, 1), 3);
  assert.equal(G.stepRows(0, 117, g, 3), 9);
  assert.equal(G.stepRows(105, 117, g, 3), 108);
  assert.equal(G.stepRows(1, 117, g, -1), 0);
});

test("positions are frames of a multi-frame instance, else the series' instances", () => {
  const multi = { instances: [{ kind: "image", numberOfFrames: 4, sopInstanceUID: "a" }] };
  assert.deepEqual(G.positionsFor(multi, multi.instances[0]).map((p) => p.frameIndex), [0, 1, 2, 3]);
  const single = { instances: [1, 2, 3].map((i) => ({ kind: "image", numberOfFrames: 1, sopInstanceUID: `s${i}` })) };
  assert.deepEqual(G.positionsFor(single, single.instances[1]).map((p) => p.imageIndex), [0, 1, 2]);
});

test("cell rects tile the area row-major and hit-test", () => {
  const rects = G.cellRects(202, 102, G.GRIDS["1x2"], 2);
  assert.deepEqual(rects, [{ x: 0, y: 0, w: 100, h: 102 }, { x: 102, y: 0, w: 100, h: 102 }]);
  assert.equal(G.cellAt(rects, 150, 50), 1);
  assert.equal(G.cellAt(rects, 101, 50), -1);
});

test("one image shown reads in the singular, and a multi-frame instance's frames are counted as frames", () => {
  const g = G.GRIDS["2x2"];
  assert.equal(G.rangeLabel(4, 5, G.GRIDS["1x1"]), "Image 5 / 5");
  assert.equal(G.rangeLabel(0, 1, g), "Image 1 / 1");
  assert.equal(G.rangeLabel(2, 6, g, "Frames"), "Frames 3–6 / 6");
  // non-image instances are skipped; a multi-frame instance among several gives its own frames, with its image index
  const series = { instances: [{ kind: "pdf" }, { kind: "image", numberOfFrames: 1 }, { kind: "image", numberOfFrames: "3" }] };
  assert.deepEqual(G.positionsFor(series, series.instances[2]), [{ imageIndex: 1, frameIndex: 0 }, { imageIndex: 1, frameIndex: 1 }, { imageIndex: 1, frameIndex: 2 }]);
  assert.deepEqual(G.positionsFor(series, null), [{ imageIndex: 0, frameIndex: 0 }, { imageIndex: 1, frameIndex: 0 }]);
  assert.equal(G.positionsFor(null, null).length, 0);
  assert.equal(G.clampFirst(-3, 12, g), 0);
  assert.equal(G.clampFirst(0, 0, g), 0);
  assert.equal(G.isFrames(series, series.instances[2]), true);
});

test("positionList reads a million-frame instance's positions without listing them, and finds a position", () => {
  const huge = { instances: [{ kind: "image", numberOfFrames: 1000000, sopInstanceUID: "h" }] };
  const list = G.positionList(huge, huge.instances[0]);
  assert.equal(list.length, 1000000);
  assert.deepEqual(list.at(999999), { imageIndex: 0, frameIndex: 999999 });
  assert.equal(list.at(1000000), null);
  assert.equal(list.at(-1), null);
  assert.equal(list.indexOf(0, 12345), 12345);
  assert.equal(list.indexOf(1, 0), -1); // an image the grid of frames does not hold
  const single = { instances: [1, 2, 3].map((i) => ({ kind: "image", numberOfFrames: 1, sopInstanceUID: `s${i}` })) };
  const images = G.positionList(single, single.instances[1]);
  assert.equal(images.length, 3);
  assert.deepEqual(images.at(2), { imageIndex: 2, frameIndex: 0 });
  assert.equal(images.indexOf(2, 0), 2);
  assert.equal(images.indexOf(2, 3), 2); // a grid of images: the frame's image
  assert.equal(images.indexOf(5, 0), -1);
  assert.equal(G.positionList(null, null).length, 0);
});
