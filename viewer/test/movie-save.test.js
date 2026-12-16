"use strict";
// Run: cd viewer && node --test test/movie-save.test.js   Save Movie: the numbers of its dialog, the encoding loop (every
// frame once and in order, cancelled at any point), the encoder's worker protocol over a fake MovieWriter.
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../src/viewer/movie-save.js");
globalThis.DVPaneVideo = require("../src/viewer/pane-video.js");

// dcmnorm-wasm's MovieWriter as far as the viewer knows it; the "file" is a line about it and the first byte of each frame.
class FakeMovieWriter {
  constructor(width, height, rate, format) {
    if (width > 100) throw new Error("too large for H.264");
    Object.assign(this, { width, height, rate, format, frames: [] });
  }
  addRgba(pixels) {
    if (pixels.length !== this.width * this.height * 4) throw new Error("wrong size");
    this.frames.push(pixels[0]);
  }
  finish() {
    return { mimeType: "video/mp4", data: new TextEncoder().encode(JSON.stringify(this)) };
  }
  free() {}
}

function workerOf(handler, log = []) {
  const listeners = { message: [], error: [] };
  const worker = {
    ended: false,
    postMessage({ id, op, ...msg }) {
      log.push(op);
      setTimeout(() => {
        if (worker.ended) return;
        let data;
        try {
          data = { id, ok: true, result: handler.handle(op, msg).result };
        } catch (error) {
          data = { id, ok: false, error: error.message };
        }
        listeners.message.forEach((fn) => fn({ data }));
      });
    },
    addEventListener: (type, fn) => listeners[type].push(fn),
    terminate: () => (worker.ended = true),
  };
  return worker;
}

async function fakeEncoder(wasm = { MovieWriter: FakeMovieWriter }) {
  const { createMovieEncoder } = await import("../src/core/movie/movie-encoder.js");
  const { createMovieHandler } = await import("../src/core/movie/movie-worker.js");
  const workers = [];
  const log = [];
  const encoder = createMovieEncoder({
    createWorker: () => {
      const worker = workerOf(createMovieHandler(wasm), log);
      workers.push(worker);
      return worker;
    },
  });
  return { encoder, workers, log };
}

const framesOf = (count, over = {}) => {
  const frames = { count, width: 4, height: 2, drawn: [], closed: 0, async frame(i) { frames.drawn.push(i); return new Uint8ClampedArray(32).fill(i + 1); }, close() { frames.closed += 1; }, ...over };
  return frames;
};

test("one turn: the asked number of frames, the last a step before the first", () => {
  assert.equal(M.turnPlan(8, 30), 240);
  assert.equal(M.turnPlan(0.5, 29.97), 15);
  const angles = Array.from({ length: 240 }, (_, i) => M.turnAngle(i, 240));
  assert.equal(angles[0], 0);
  assert.equal(angles[1], 1.5);
  assert.equal(angles[239], 358.5);
});

test("what the dialog takes", () => {
  assert.equal(M.checkRate("29.97"), 29.97);
  assert.equal(M.checkRate(" 12,5 "), 12.5);
  for (const bad of ["", "0", "-3", "abc", "121", "NaN"]) assert.equal(M.checkRate(bad), null, bad);
  assert.equal(M.checkSeconds("8"), 8);
  for (const bad of ["", "0.2", "500", "x"]) assert.equal(M.checkSeconds(bad), null, bad);
});

test("the rate that a header gives, as dcmnorm reads it (src/dicom_io/timing.rs)", () => {
  const { headerFrameRate } = require("../src/viewer/study-store.js");
  for (const [header, rate] of [
    [{}, null],
    [{ frameTimeVector: "0\\40\\40\\40" }, 25],
    [{ frameTimeVector: "0\\30\\50" }, 25],
    [{ frameTimeVector: ["0", "2000", "2000"] }, 0.5],
    [{ frameTimeVector: { vr: "DS", Value: [0, 100] } }, 10],
    [{ frameTimeVector: "0" }, null],
    [{ frameTimeVector: "0\\x\\-4" }, null],
    [{ frameTimeVector: { BulkDataURI: "?offset=1&length=2" } }, null],
    [{ frameTime: "2000", frameTimeVector: "0\\40" }, 0.5],
    [{ frameTime: "0", frameTimeVector: "0\\40" }, 25],
    [{ cineRate: "12", frameTime: "40" }, 12],
    [{ recommendedDisplayFrameRate: 8, cineRate: "12" }, 8],
    [{ recommendedDisplayFrameRateInFloat: 7.5, recommendedDisplayFrameRate: 8 }, 7.5],
    [{ frameTime: "1" }, 1000],
  ]) assert.equal(headerFrameRate(header), rate, JSON.stringify(header));
});

test("the rate starts at the file's own, else at the viewer's cine rate", () => {
  const controller = (own, fps) => ({ ownFrameRate: () => own, getSelectedImageInstance: () => ({}), playbackFps: fps });
  assert.equal(M.defaultRate(controller(30000 / 1001, 12)), 29.97);
  assert.equal(M.defaultRate(controller(null, 12)), 12);
  // Not rounded away when it is low; as near as a movie can have when it is out of range, which the dialog says.
  assert.equal(M.defaultRate(controller(1 / 3, 1)), 0.3333);
  assert.equal(M.defaultRate(controller(0.05, 1)), 0.1);
  assert.equal(M.defaultRate(controller(1000, 120)), 120);
});

test("every frame is drawn and encoded once, in order, at the asked rate", async () => {
  const { encoder, workers } = await fakeEncoder();
  const frames = framesOf(7);
  const seen = [];
  const bytes = await M.encode(frames, 12.5, { encoder, signal: new AbortController().signal, report: (done, count) => seen.push([done, count]) });
  const movie = JSON.parse(new TextDecoder().decode(bytes));
  assert.deepEqual(movie, { width: 4, height: 2, rate: 12.5, format: "mp4", frames: [1, 2, 3, 4, 5, 6, 7] });
  assert.deepEqual(seen.at(-1), [7, 7]);
  assert.deepEqual(frames.drawn, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(frames.closed, 1);
  assert.ok(workers.every((w) => w.ended));
});

test("cancelled, or failed by a frame or the encoder: no movie, the worker ends and the pane is given back", async () => {
  const { encoder, workers } = await fakeEncoder();
  const run = (frames, signal = new AbortController().signal, report = () => {}) => M.encode(frames, 10, { encoder, signal, report });

  const abort = new AbortController();
  const frames = framesOf(50);
  await assert.rejects(run(frames, abort.signal, (done) => done === 3 && abort.abort()), { code: "CANCELLED" });
  assert.equal(frames.drawn.length, 3);
  assert.equal(frames.closed, 1);

  const damaged = framesOf(5, { async frame(i) { if (i === 2) throw new Error("Frame 3 is damaged"); return new Uint8ClampedArray(32); } });
  await assert.rejects(run(damaged), /Frame 3 is damaged/);
  assert.equal(damaged.closed, 1);

  const large = framesOf(5, { width: 200 });
  await assert.rejects(run(large), /too large for H\.264/);
  assert.equal(large.closed, 1);
  assert.ok(workers.every((w) => w.ended));
});

test("cancelled while the worker does not answer: the movie ends and so does the worker", async () => {
  const { createMovieEncoder } = await import("../src/core/movie/movie-encoder.js");
  const worker = { ended: false, postMessage() {}, addEventListener() {}, terminate: () => (worker.ended = true) };
  const encoder = createMovieEncoder({ createWorker: () => worker });
  const abort = new AbortController();
  const frames = framesOf(3);
  const run = M.encode(frames, 10, { encoder, signal: abort.signal, report: () => {} });
  setTimeout(() => abort.abort(), 5);
  await assert.rejects(Promise.race([run, new Promise((_, reject) => setTimeout(reject, 1000, new Error("still waiting")))]), { code: "CANCELLED" });
  assert.ok(worker.ended);
  assert.equal(frames.closed, 1);
});

test("a page whose dcmnorm-wasm has no MovieWriter says so", async () => {
  const { encoder, workers } = await fakeEncoder({});
  await assert.rejects(encoder.create({ width: 4, height: 2, frameRate: 10 }), /dcmnorm-wasm is too old to write movies/);
  assert.ok(workers[0].ended);
});

test("inverted: 255 minus each colour, opaque as before", () => {
  const data = new Uint8ClampedArray([0, 10, 255, 255, 1, 2, 3, 255]);
  assert.deepEqual([...M.invertPixels(data)], [255, 245, 0, 255, 254, 253, 252, 255]);
});

const controllerOf = ({ local = true, can = [], frames = 60, active = false, volume = false, invert = false, video, taken = true } = {}) => ({
  selectedSeries: {},
  mprController: { active },
  viewerImageState: { invert },
  _isVolumeRendering: () => volume,
  getSelectedImageFrameCount: () => frames,
  drawsStoredImageDirectly: () => local,
  sourceCan: (c) => can.includes(c),
  _isLocalVideo: () => video !== undefined,
  getSelectedImageInstance: () => ({ studyInstanceUID: "1", sopInstanceUID: "2", videoFrameRate: taken ? 25 : undefined }),
  source: { videoStatus: () => video, isVideo: () => video !== undefined },
});

test("the button: multi-frame images and 3D panes, and only where something can make the movie", async () => {
  assert.equal(M.kind(controllerOf()), "frames");
  assert.equal(M.kind(controllerOf({ frames: 1 })), null);
  assert.equal(M.kind(controllerOf({ active: true })), null);
  assert.equal(M.kind(controllerOf({ active: true, volume: true })), "turn");
  // Without the browser's encoder only a server can, and not everything.
  delete globalThis.DVMovieEncoder;
  assert.equal(M.canSave(controllerOf()), false);
  assert.equal(M.canSave(controllerOf({ local: false, can: ["movie"] })), true);
  assert.equal(M.canSave(controllerOf({ local: false, can: ["movie"], invert: true })), false);
  assert.equal(M.canSave(controllerOf({ local: false, can: ["movie"], active: true, volume: true })), false);
  assert.equal(M.canSave(controllerOf({ local: false })), false);
  // With it all can, and nothing is loaded to say so.
  globalThis.DVMovieEncoder = new Proxy({}, { get: (_, name) => assert.fail(`asked for ${String(name)}`) });
  for (const over of [{}, { active: true, volume: true }, { local: false }, { local: false, active: true, volume: true }, { local: false, can: ["movie"], invert: true }]) assert.equal(M.canSave(controllerOf(over)), true);
  // A video only once it is open: one that can't be played never is.
  assert.equal(M.canSave(controllerOf({ video: null })), false);
  assert.equal(M.canSave(controllerOf({ video: { damagedFrames: [] } })), true);
  // Read by the source (for a thumbnail), but the pane still has the file's own frame count.
  assert.equal(M.canSave(controllerOf({ video: { damagedFrames: [] }, taken: false })), false);
});
