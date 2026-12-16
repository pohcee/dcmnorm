"use strict";
// Run: cd viewer && node --test test/stack-playing.test.js   the order in which a stack's layers are uploaded while the pane
// plays it as a video: those to come first, around the end.
const test = require("node:test");
const assert = require("node:assert/strict");
const { GpuStackLayerSchedule, GpuSlabLayerReader, GpuVolumeRenderer } = require("../src/viewer/gpu-volume-renderer.js");

function upload(schedule, count = Infinity) {
  const order = [];
  for (let layer; order.length < count && (layer = schedule.next()) >= 0; order.push(layer)) {
    schedule.claimSlot(layer);
    schedule.markUploaded(layer);
  }
  return order;
}

test("outward from the centre while paused, forward and around the end while playing", () => {
  const paused = new GpuStackLayerSchedule(20, 17, { slots: 8 });
  assert.deepEqual(upload(paused), [17, 18, 16, 19, 15, 14, 13, 12]);
  const playing = new GpuStackLayerSchedule(20, 17, { slots: 8 });
  playing.setPlaying(true);
  assert.deepEqual(upload(playing), [17, 18, 19, 0, 1, 2, 16, 15]);
});

test("playing on, the window follows: one new layer for each, and the layer furthest behind goes", () => {
  const s = new GpuStackLayerSchedule(20, 0, { slots: 8 });
  s.setPlaying(true);
  upload(s);
  for (let layer = 1; layer < 45; layer++) {
    s.setCenter(layer % 20);
    assert.deepEqual(upload(s), [(layer + 5) % 20]);
    for (const near of [-2, -1, 0, 1, 2, 3, 4, 5]) assert.ok(s.isUploaded((layer + near + 20) % 20), `${near} from ${layer}`);
  }
});

test("the slab reader reads ahead as its source allows, the slabs to come first", async () => {
  const asked = [];
  const schedule = new GpuStackLayerSchedule(40, 36, { slots: 24 });
  schedule.setPlaying(true);
  const source = { slabFrames: 4, maxInFlight: 4, maxHeld: 5, fetchSlab: (index) => (asked.push(index), new Promise(() => {})) };
  const reader = new GpuSlabLayerReader(source, { schedule, convert: (r) => r });
  reader.prepare(36);
  await Promise.resolve();
  assert.deepEqual(asked, [9, 0, 1, 2]);
  reader.close();
});

test("a layer that a windowed stack has scrolled away from is not waited for", async () => {
  const schedule = new GpuStackLayerSchedule(100, 0, { slots: 10 });
  const renderer = Object.assign(Object.create(GpuVolumeRenderer.prototype), { stackTexture: {}, stackMeta: { depth: 100 }, _stackSchedule: schedule, _stackLayerWaiters: [] });
  const settled = [];
  const wait = (layer) => renderer.whenStackLayerUploaded(layer).then((landed) => settled.push([layer, landed]));
  wait(20);
  wait(22); // both are in the window around 22
  await Promise.resolve();
  assert.deepEqual(settled, []);
  wait(60);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(settled, [[20, false], [22, false]]);
  schedule.markUploaded(60);
  renderer._settleStackLayerWaiters(60);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(settled.at(-1), [60, true]);
});
