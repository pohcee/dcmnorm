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
    atEnd: [],
    _seriesSelectionCount: 0,
    isImageSelectionActive: () => wsImagesOf(c.selectedSeries) > 0,
    stepImageSelection(direction) {
      const n = wsImagesOf(c.selectedSeries);
      const next = c.imageIndex + direction;
      if (next < 0 || next >= n) return false;
      c.imageIndex = next;
      return true;
    },
    // Like ViewportController._selectSeriesIndex: the selection is made at once, the render is what takes time.
    _selectSeriesIndex(index, { atEnd = false } = {}) {
      c._seriesSelectionCount += 1;
      c.selected.push(index);
      c.atEnd.push(atEnd);
      c.seriesIndex = index;
      c.selectedSeries = seriesList[index];
      c.imageIndex = atEnd ? wsImagesOf(c.selectedSeries) - 1 : 0;
      return Promise.resolve(c.load);
    },
  };
  return c;
}
const wsImagesOf = (s) => s.instances.filter((i) => i.kind === "image").length;
const settle = () => new Promise((resolve) => setImmediate(resolve));

test.beforeEach(() => { ws.wsClock.now = () => 1000; });

test("the last image of a projection series goes to the next series with images, skipping reports and paperwork", async () => {
  const paper = { modality: "OT", instances: [{ kind: "image", sopClassUID: "1.2.840.10008.5.1.4.1.1.7", conversionType: "SD" }] };
  const list = [series("CR", 1), series("SR", 0), paper, series("KO", 0), series("DX", 2)];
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
  assert.deepEqual(c.atEnd, [true], "the selection itself starts at the last image: one render");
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

test("a touchpad flick (an event every 16 ms for 1.5 s, instant loads) enters one series", async () => {
  const list = Array.from({ length: 8 }, () => series("CR", 1));
  const c = pane(list, 0, 0);
  for (let t = 1000; t <= 2500; t += 16) {
    ws.wsClock.now = () => t;
    ws.wsHandleWheel(c, 1);
    await settle();
  }
  assert.deepEqual(c.selected, [1]);
});

test("a change of direction does not end the lockout early", async () => {
  const c = pane(Array.from({ length: 4 }, () => series("CR", 1)), 1, 0);
  ws.wsClock.now = () => 1000;
  ws.wsHandleWheel(c, 1);
  await settle();
  for (const [t, d] of [[1100, -1], [1200, 1], [1300, -1], [1400, -1]]) {
    ws.wsClock.now = () => t;
    assert.equal(ws.wsHandleWheel(c, d), true);
  }
  assert.deepEqual(c.selected, [2]);
});

test("notches 200 ms apart: each may move on once its series has loaded and 350 ms have passed", async () => {
  const c = pane(Array.from({ length: 6 }, () => series("CR", 1)), 0, 0);
  for (const t of [1000, 1200, 1400, 1600, 1800, 2000, 2200]) {
    ws.wsClock.now = () => t;
    ws.wsHandleWheel(c, 1);
    await settle();
  }
  // 1000 crosses; 1200 blocked; 1400 crosses (400 since, 200 quiet); 1600 blocked; 1800 crosses; ...
  assert.deepEqual(c.selected, [1, 2, 3, 4]);
});

test("events are ignored while the series loads, and the lockout starts when it has loaded", async () => {
  const c = pane(Array.from({ length: 4 }, () => series("CR", 1)), 0, 0);
  let release;
  c.load = new Promise((resolve) => { release = resolve; });
  ws.wsClock.now = () => 1000;
  ws.wsHandleWheel(c, 1);
  ws.wsClock.now = () => 3000; // long after, still loading
  assert.equal(ws.wsHandleWheel(c, 1), true);
  ws.wsClock.now = () => 3200;
  release();
  await settle();
  ws.wsClock.now = () => 3500; // 300 since the load settled (at 3200): too soon
  ws.wsHandleWheel(c, 1);
  ws.wsClock.now = () => 3800; // 600 since, 300 quiet
  ws.wsHandleWheel(c, 1);
  assert.deepEqual(c.selected, [1, 2]);
});

test("a selection by anyone else releases the lock at once, and the old load's end changes nothing", async () => {
  const c = pane(Array.from({ length: 5 }, () => series("CR", 1)), 0, 0);
  let release;
  c.load = new Promise((resolve) => { release = resolve; });
  ws.wsClock.now = () => 1000;
  ws.wsHandleWheel(c, 1);
  c._selectSeriesIndex(3); // the reader picks a series while the load is pending
  c.load = null;
  ws.wsClock.now = () => 1010;
  ws.wsHandleWheel(c, 1);
  assert.deepEqual(c.selected, [1, 3, 4], "the wheel works at once");
  release();
  await settle();
  assert.deepEqual(c.atEnd, [false, false, false]);
});

test("a load that never settles does not leave the wheel dead", async () => {
  const c = pane(Array.from({ length: 4 }, () => series("CR", 1)), 0, 0);
  c.load = new Promise(() => {});
  ws.wsClock.now = () => 1000;
  ws.wsHandleWheel(c, 1);
  c.load = null;
  ws.wsClock.now = () => 1000 + ws.WS_LOAD_TIMEOUT_MS + 1000;
  ws.wsHandleWheel(c, 1);
  ws.wsClock.now = () => 1000 + ws.WS_LOAD_TIMEOUT_MS + 1600;
  ws.wsHandleWheel(c, 1);
  assert.deepEqual(c.selected, [1, 2]);
});

test("a wheel event with no vertical movement does nothing", () => {
  const c = pane([series("CR", 1), series("CR", 2)], 0, 0);
  assert.equal(ws.wsHandleWheel(c, 0), false);
  assert.deepEqual(c.selected, []);
});

test("paperwork: DOC, and Secondary Capture of Conversion Type SD whatever the modality; saved images and reformats are landed on", () => {
  const sc = (modality, conversionType, sopClassUID = "1.2.840.10008.5.1.4.1.1.7") => ({ modality, instances: [{ kind: "image", sopClassUID, conversionType }] });
  assert.equal(ws.wsIsLanding(series("DOC", 1)), false);
  assert.equal(ws.wsIsLanding(sc("OT", "SD")), false);
  assert.equal(ws.wsIsLanding(sc("CR", ["SD"])), false);
  assert.equal(ws.wsIsLanding(sc("SC", "SD", "1.2.840.10008.5.1.4.1.1.7.2")), false);
  assert.equal(ws.wsIsLanding(sc("SC", "WSD")), true, "a saved image");
  assert.equal(ws.wsIsLanding(sc("OT", "")), true);
  assert.equal(ws.wsIsLanding(sc("OT", "SD", "1.2.840.10008.5.1.4.1.1.2")), true, "SD on another class is not paperwork");
  assert.equal(ws.wsIsLanding(sc("OT", "SD", "1.2.840.10008.5.1.4.1.1.77.1.4")), true, "77.* is not Secondary Capture");
  assert.equal(ws.wsIsLanding(sc("OT", "SD", "1.2.840.10008.5.1.4.1.1.70")), true, "nor is 70");
  assert.equal(ws.wsIsLanding({ modality: "CT", instances: [{ kind: "image", sopClassUID: "1.2.840.10008.5.1.4.1.1.2" }] }), true);
});

test("a series of multi-frame images is a stack: it stops at its ends, also in a projection modality", () => {
  const tomo = { modality: "MG", instances: [{ kind: "image", numberOfFrames: "30" }] };
  const frames = { modality: "PX", instances: [{ kind: "image", numberOfFrames: 4 }, { kind: "image", numberOfFrames: 4 }] };
  assert.equal(ws.wsHandleWheel(pane([tomo, series("CR", 1)], 0, 0), 1), false);
  assert.equal(ws.wsHandleWheel(pane([series("CR", 1), frames], 1, 0), -1), false);
  assert.equal(ws.wsMayLeave(frames), false);
  assert.equal(ws.wsMayLeave(tomo), false);
});

test("a series that fails to open says so on the status line, but not once its pane is gone", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const destroyed of [false, true]) {
    const said = [];
    const c = pane([series("CR", 1), series("CR", 1)], 0);
    c.setStatusText = (text) => said.push(text);
    c.load = Promise.resolve().then(() => { c.destroyed = destroyed; throw new Error("no such file"); });
    ws.wsHandleWheel(c, 1);
    await settle();
    assert.deepEqual(said, destroyed ? [] : ["no such file"]);
  }
});
