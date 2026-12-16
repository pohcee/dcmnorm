// The wheel across series (src/viewer/wheel-series.js): where it crosses, where it stops, one series per flick.
const test = require("node:test");
const assert = require("node:assert/strict");
const ws = require("../src/viewer/wheel-series.js");

const img = (n = 1) => Array.from({ length: n }, (_, i) => ({ kind: "image", sopInstanceUID: `i${i}` }));
const series = (modality, images, extra = {}) => ({ modality, instances: img(images), ...extra });

// A pane over a study: stepImageSelection moves within the series' images and says whether it moved.
function pane(seriesList, seriesIndex, imageIndex = 0) {
  const c = {
    studyEntry: { seriesList },
    seriesIndex,
    selectedSeries: seriesList[seriesIndex],
    imageIndex,
    selected: [],
    edges: [],
    isImageSelectionActive: () => wsImagesOf(c.selectedSeries) > 0,
    stepImageSelection(direction) {
      const n = wsImagesOf(c.selectedSeries);
      const next = c.imageIndex + direction;
      if (next < 0 || next >= n) return false;
      c.imageIndex = next;
      return true;
    },
    async _selectSeriesIndex(index) {
      c.selected.push(index);
      c.seriesIndex = index;
      c.selectedSeries = seriesList[index];
      c.imageIndex = 0;
      await c.load;
    },
    goToImageEdge(edge) {
      c.edges.push(edge);
      c.imageIndex = wsImagesOf(c.selectedSeries) - 1;
      return true;
    },
  };
  return c;
}
const wsImagesOf = (s) => s.instances.filter((i) => i.kind === "image").length;
const settle = () => new Promise((resolve) => setImmediate(resolve));

test.beforeEach(() => { ws.wsClock.now = () => 1000; });

test("the last image of a projection series goes to the next series with images, skipping reports and paperwork", async () => {
  const list = [series("CR", 1), series("SR", 0), series("SC", 1), series("KO", 0), series("DX", 2)];
  const c = pane(list, 0, 0);
  assert.equal(ws.wsHandleWheel(c, 1), true);
  await settle();
  assert.deepEqual(c.selected, [4]);
  assert.equal(c.imageIndex, 0);
});

test("the first image of a projection series goes back to the previous series' last image", async () => {
  const list = [series("MG", 3), series("SR", 0), series("MG", 2)];
  const c = pane(list, 2, 0);
  ws.wsHandleWheel(c, -1);
  await settle();
  assert.deepEqual(c.selected, [0]);
  assert.deepEqual(c.edges, ["last"]);
  assert.equal(c.imageIndex, 2);
});

test("inside a projection series the wheel only steps", async () => {
  const c = pane([series("CR", 3), series("CR", 1)], 0, 0);
  ws.wsHandleWheel(c, 1);
  await settle();
  assert.deepEqual(c.selected, []);
  assert.equal(c.imageIndex, 1);
});

test("a series of one image of any modality crosses", async () => {
  const c = pane([series("CT", 1), series("MR", 5)], 0, 0);
  ws.wsHandleWheel(c, 1);
  await settle();
  assert.deepEqual(c.selected, [1]);
});

test("CT and MR stacks stop at their ends", async () => {
  for (const modality of ["CT", "MR", "US", "PT"]) {
    const list = [series("CR", 1), series(modality, 4), series("CR", 1)];
    const last = pane(list, 1, 3);
    assert.equal(ws.wsHandleWheel(last, 1), false, modality);
    const first = pane(list, 1, 0);
    assert.equal(ws.wsHandleWheel(first, -1), false, modality);
    await settle();
    assert.deepEqual([last.selected, first.selected], [[], []], modality);
  }
});

test("a series of one multi-frame image is a stack: it stops", async () => {
  const stack = { modality: "CT", instances: [{ kind: "image", numberOfFrames: "40" }] };
  const c = pane([stack, series("CR", 1)], 0, 0);
  assert.equal(ws.wsHandleWheel(c, 1), false);
});

test("no series with images beyond: it stops, and key-image views and slides are no place to leave from or land on", async () => {
  const c = pane([series("CR", 1), series("SR", 0)], 0, 0);
  assert.equal(ws.wsHandleWheel(c, 1), false);
  assert.equal(ws.wsHandleWheel(pane([series("CR", 1), series("CR", 1, { slide: {} })], 0, 0), 1), false);
  const key = pane([series("CR", 1, { isKosReference: true }), series("CR", 1)], 0, 0);
  assert.equal(ws.wsHandleWheel(key, 1), false);
});

test("one series per flick: events are ignored while the series loads and for 350 ms after", async () => {
  const list = [series("CR", 1), series("CR", 1), series("CR", 1)];
  const c = pane(list, 0, 0);
  let release;
  c.load = new Promise((resolve) => { release = resolve; });
  let now = 1000;
  ws.wsClock.now = () => now;
  assert.equal(ws.wsHandleWheel(c, 1), true);
  await settle();
  assert.equal(ws.wsHandleWheel(c, 1), true, "swallowed while loading");
  release();
  await settle();
  now = 1000 + ws.WS_LOCKOUT_MS - 1;
  assert.equal(ws.wsHandleWheel(c, 1), true, "swallowed in the lockout");
  assert.deepEqual(c.selected, [1]);
  now = 1000 + ws.WS_LOCKOUT_MS + 1;
  ws.wsHandleWheel(c, 1);
  await settle();
  assert.deepEqual(c.selected, [1, 2]);
});

test("a failed load ends the wait too", async () => {
  const c = pane([series("CR", 1), series("CR", 1)], 0, 0);
  c.load = Promise.reject(new Error("no"));
  const errors = [];
  const original = console.error;
  console.error = (e) => errors.push(e);
  try {
    ws.wsHandleWheel(c, 1);
    await settle();
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  ws.wsClock.now = () => 1000 + ws.WS_LOCKOUT_MS + 1;
  c.load = null;
  ws.wsHandleWheel(c, -1);
  assert.equal(c.imageIndex, 0);
});
