"use strict";
// Run: cd viewer && node --test test/colour-cine.test.js   a colour JPEG baseline cine in a source that draws the stored image
// (the local files, a host's storage: `textureFirst`) is decoded once, in the decode workers, into the frame stack and
// played by the clock as a video is; a remote source keeps its byte-for-byte passthrough. A pane's cine starting and stopping
// is told (the session's "playback" event).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { FakeRemoteSource } = require("./fake-remote-source.js");

const JPEG_BASELINE = "1.2.840.10008.1.2.4.50";
const LOCAL = path.join(__dirname, "../src/core/decode");
let F, W, Worker, Jobs, wasm;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  Jobs = await import(path.join(LOCAL, "frame-jobs.js"));
  wasm = await F.loadWasm();
});

// `fail(op, msg)`: called before each job a worker runs; what it throws is that job's answer (a worker that traps, a read
// that fails).
async function openClip(t, clip, { fail = null } = {}) {
  const handlerOf = () => {
    const handler = Worker.createDecodeHandler(F.memEnv(wasm));
    if (!fail) return handler;
    return { ...handler, handle: (op, msg, using) => (fail(op, msg), handler.handle(op, msg, using)), dispose: handler.dispose };
  };
  const source = W.createWasmSource({
    files: [new F.MemFile(clip.bytes, clip.path)],
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(handlerOf()),
    frameIndexCache: false,
  });
  t.after(() => source.close());
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  return source;
}

// ---- the source -----------------------------------------------------------------------------------------------------

test("WasmSource: a colour JPEG baseline cine is a frame stack of RGBA8 layers, each the one decode of its frame", async (t) => {
  const clip = F.colourClip(wasm, { frames: 6, rows: 32, cols: 48, ts: JPEG_BASELINE });
  const source = await openClip(t, clip);
  const of = { studyInstanceUID: clip.study, sopInstanceUID: clip.sop };
  const stack = await source.wsRequest("studies.imageStackTexture", of);
  assert.equal(stack.frameCount, 6);
  assert.equal(stack.texture.sampleFormat, "rgba8");
  assert.deepEqual([stack.texture.width, stack.texture.height, stack.texture.depth], [48, 32, 6]);
  const layers = Buffer.concat((stack.dataParts || [stack.dataBytes]).map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
  const layerBytes = 48 * 32 * 4;
  assert.equal(layers.length, 6 * layerBytes);
  // Each layer: the worker's frame decode, the one a texture of that frame is too. No second lossy step.
  const direct = Worker.createDecodeHandler(F.memEnv(wasm));
  const readable = { kind: "bytes", bytes: clip.bytes };
  const { result: [record] } = await direct.handle("header", { items: [{ id: "0", path: "p", readable }] });
  for (let k = 0; k < 6; k += 1) {
    const { result } = await direct.handle("frame", Jobs.frameMessage({ ...record, readable }, k, { output: "texture", icc: "apply" }));
    const expected = Buffer.from(Jobs.asRgba(result).dataBytes);
    F.assertBytesEqual(layers.subarray(k * layerBytes, (k + 1) * layerBytes), expected, `layer ${k}`);
    const texture = await source.wsRequest("studies.imageTexture", { ...of, frameIndex: k });
    F.assertBytesEqual(Buffer.from(texture.dataBytes), expected, `texture of frame ${k}`);
  }
  // The colours are the clip's (JPEG is lossy: near them), and the frames differ where the clip says they do.
  const at = (k, r, c) => [...layers.subarray(k * layerBytes + (r * 48 + c) * 4, k * layerBytes + (r * 48 + c) * 4 + 3)];
  for (const [r, c] of [[4, 4], [4, 40], [28, 4]]) {
    const want = F.clipColour(0, r, c, { rows: 32, cols: 48 });
    at(0, r, c).forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 12, `(${r}, ${c}): ${at(0, r, c)} against ${want}`));
  }
  assert.notDeepEqual(at(0, 28, 40), at(1, 28, 40));
});

test("WasmSource: a damaged frame of a colour JPEG cine is a black layer, the stack still comes, and it isn't decoded again", async (t) => {
  const clip = F.colourClip(wasm, { frames: 6, rows: 32, cols: 48, ts: JPEG_BASELINE });
  const source = await openClip(t, { ...clip, bytes: F.damageJpegFrame(clip.bytes, 3) });
  const of = { studyInstanceUID: clip.study, sopInstanceUID: clip.sop };
  assert.equal(source.frameDamage(clip.study, clip.sop), null, "nothing known before a decode");
  const layerBytes = 48 * 32 * 4;
  const layersOf = (stack) => Buffer.concat((stack.dataParts || [stack.dataBytes]).map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
  // A slab of frames 2..4 (the one with the damaged frame), then the whole stack.
  const slab = await source.wsRequest("studies.imageStackTexture", { ...of, frameStart: 2, frameCount: 3 });
  assert.equal(slab.frameCount, 3);
  const slabLayers = layersOf(slab);
  const black = Buffer.alloc(layerBytes);
  for (let i = 3; i < layerBytes; i += 4) black[i] = 255;
  F.assertBytesEqual(slabLayers.subarray(layerBytes, 2 * layerBytes), black, "frame 3 is black");
  assert.ok(slabLayers.subarray(0, layerBytes).some((v, i) => i % 4 !== 3 && v > 0), "frame 2 is decoded");
  const damage = source.frameDamage(clip.study, clip.sop);
  assert.equal(damage.damagedFrames.length, 1);
  assert.equal(damage.damagedFrames[0].frameIndex, 3);
  assert.ok(damage.damagedFrames[0].reason.length > 0);
  // The whole stack: every other frame is decoded, frame 3 is black again without another decode of it.
  const before = source.stats.decodes;
  const stack = await source.wsRequest("studies.imageStackTexture", of);
  assert.equal(stack.frameCount, 6);
  F.assertBytesEqual(layersOf(stack).subarray(3 * layerBytes, 4 * layerBytes), black, "frame 3 is black in the stack");
  assert.equal(source.stats.decodes - before, 5, "the five good frames only");
  // A slab of the damaged frame alone, asked again (a window let it go): black, with no decode.
  const alone = await source.wsRequest("studies.imageStackTexture", { ...of, frameStart: 3, frameCount: 1 });
  F.assertBytesEqual(layersOf(alone), black, "frame 3 alone");
  assert.equal(source.stats.decodes - before, 5);
});

test("WasmSource: the first request is a one-frame slab of a damaged frame: black from the header, remembered", async (t) => {
  const clip = F.colourClip(wasm, { frames: 6, rows: 32, cols: 48, ts: JPEG_BASELINE });
  const source = await openClip(t, { ...clip, bytes: F.damageJpegFrame(clip.bytes, 3) });
  const of = { studyInstanceUID: clip.study, sopInstanceUID: clip.sop };
  const alone = await source.wsRequest("studies.imageStackTexture", { ...of, frameStart: 3, frameCount: 1 });
  assert.equal(alone.frameCount, 1);
  assert.equal(alone.texture.sampleFormat, "rgba8");
  assert.deepEqual([alone.texture.width, alone.texture.height, alone.texture.depth], [48, 32, 1]);
  const black = Buffer.alloc(48 * 32 * 4);
  for (let i = 3; i < black.length; i += 4) black[i] = 255;
  F.assertBytesEqual(Buffer.from((alone.dataParts || [alone.dataBytes])[0]), black, "frame 3");
  assert.deepEqual(source.frameDamage(clip.study, clip.sop).damagedFrames.map((f) => f.frameIndex), [3]);
  assert.equal(alone.texture.incomplete, undefined, "damage is for good: the slab may be kept");
  // The frame's own texture (a pane's first paint of it) is black too, with no other decode of it.
  const before = source.stats.decodes;
  const texture = await source.wsRequest("studies.imageTexture", { ...of, frameIndex: 3 });
  assert.equal(texture.texture.sampleFormat, "rgba8");
  F.assertBytesEqual(Buffer.from(texture.dataBytes), black, "frame 3's texture");
  assert.equal(source.stats.decodes, before);
});

test("WasmSource: a damaged frame's own texture, asked for first, is black and the damage is said", async (t) => {
  const clip = F.colourClip(wasm, { frames: 6, rows: 32, cols: 48, ts: JPEG_BASELINE });
  const source = await openClip(t, { ...clip, bytes: F.damageJpegFrame(clip.bytes, 0) });
  const texture = await source.wsRequest("studies.imageTexture", { studyInstanceUID: clip.study, sopInstanceUID: clip.sop, frameIndex: 0 });
  assert.deepEqual([texture.texture.width, texture.texture.height], [48, 32]);
  assert.ok(Buffer.from(texture.dataBytes).every((v, i) => (i % 4 === 3 ? v === 255 : v === 0)));
  assert.deepEqual(source.frameDamage(clip.study, clip.sop).damagedFrames.map((f) => f.frameIndex), [0]);
});

// A frame job of frame `k` that fails as `error()` does, `times` times (Infinity: always).
const failing = (k, times, error) => {
  let left = times;
  return (op, msg) => {
    if (op === "frame" && msg.frameIndex === k && left > 0) {
      left -= 1;
      throw error();
    }
  };
};
const outOfMemory = () => new Error("RuntimeError: memory access out of bounds: out of memory");
// A File that can't be read (moved, replaced, a drive taken out): a DOMException, whose code is a number.
const unreadable = () => Object.assign(new Error("The requested file could not be read"), { name: "NotReadableError", code: 8 });

for (const [what, error] of [["a worker that runs out of memory", outOfMemory], ["a file read that fails", unreadable]]) {
  test(`WasmSource: ${what} is tried again, and the frame is decoded`, async (t) => {
    const clip = F.colourClip(wasm, { frames: 6, rows: 32, cols: 48, ts: JPEG_BASELINE });
    const source = await openClip(t, clip, { fail: failing(2, 1, error) });
    const stack = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: clip.study, sopInstanceUID: clip.sop });
    const layerBytes = 48 * 32 * 4;
    const layer = Buffer.from(stack.dataBytes.subarray(2 * layerBytes, 3 * layerBytes));
    assert.ok(layer.some((v, i) => i % 4 !== 3 && v > 0), "frame 2 is decoded");
    assert.equal(source.frameDamage(clip.study, clip.sop), null);
    assert.equal(stack.texture.incomplete, undefined);
  });

  test(`WasmSource: ${what} twice: black, said not to be damage, not remembered nor kept, decoded on a later request`, async (t) => {
    const clip = F.colourClip(wasm, { frames: 6, rows: 32, cols: 48, ts: JPEG_BASELINE });
    const source = await openClip(t, clip, { fail: failing(2, 2, error) });
    const of = { studyInstanceUID: clip.study, sopInstanceUID: clip.sop };
    const first = await source.wsRequest("studies.imageStackTexture", of);
    const layerBytes = 48 * 32 * 4;
    assert.ok(Buffer.from(first.dataBytes.subarray(2 * layerBytes, 3 * layerBytes)).every((v, i) => (i % 4 === 3 ? v === 255 : v === 0)), "black");
    assert.equal(first.texture.incomplete, true, "not to be kept");
    const said = source.frameDamage(clip.study, clip.sop);
    assert.deepEqual(said.damagedFrames, []);
    assert.deepEqual(said.unshownFrames.map((f) => f.frameIndex), [2]);
    // Asked again (nothing kept it): decoded now, and nothing is said any more.
    const before = source.stats.decodes;
    const again = await source.wsRequest("studies.imageStackTexture", of);
    assert.ok(source.stats.decodes > before, "decoded again, not from the texture cache");
    assert.ok(Buffer.from(again.dataBytes.subarray(2 * layerBytes, 3 * layerBytes)).some((v, i) => i % 4 !== 3 && v > 0));
    assert.equal(again.texture.incomplete, undefined);
    assert.equal(source.frameDamage(clip.study, clip.sop), null);
  });
}

// ---- the viewer's rule ----------------------------------------------------------------------------------------------

const colourJpeg = (sop, extra = {}) => ({
  SOPInstanceUID: sop, SeriesInstanceUID: "us", SOPClassUID: "1.2.840.10008.5.1.4.1.1.3.1", InstanceNumber: 1, Rows: 600,
  Columns: 800, SamplesPerPixel: 3, PhotometricInterpretation: "YBR_FULL_422", NumberOfFrames: 150, TransferSyntaxUID: JPEG_BASELINE, ...extra,
});
const textureFirst = { can: (c) => ["metadata", "render", "imageTexture", "imageStackTexture", "textureFirst"].includes(c) };
const remote = () => new FakeRemoteSource({ wsRequest() {}, on() {}, onRequestComplete() {}, cancel() {} });

// study-store.js, pane-video.js and viewport-controller.js in a context of their own, with what they need of a page.
function viewerContext() {
  const context = vm.createContext({
    DVPrivateTags: require("../src/viewer/private-tags.js"),
    DVSeriesParts: require("../src/core/viewer-core/series-parts.js"),
    console, setTimeout, clearTimeout, setImmediate, performance, Blob, Uint8Array, JSON, Map, Set,
    DV: {
      JPEG_BASELINE_TRANSFER_SYNTAX_UID: JPEG_BASELINE,
      MprController: { isSeriesEligible: () => false, drawsImagesFromVolume: () => false },
      resolveGpuRenderMode: () => true,
      getGpuRenderModeOverride: () => null,
      opfsCache: { get: async () => null, set: async () => {} },
    },
  });
  for (const file of ["../src/viewer/study-store.js", "../src/viewer/pane-video.js", "../src/viewer/viewport-controller.js"]) {
    const code = fs.readFileSync(path.join(__dirname, file), "utf8");
    vm.runInContext(file.endsWith("pane-video.js") ? code.replace("typeof module === \"object\" && module.exports", "false") : code, context, { filename: file });
  }
  return context;
}

test("the passthrough rule: never for a source that draws the stored image; a remote source, or none named, keeps it", () => {
  const { DV } = viewerContext();
  const meta = colourJpeg("a");
  assert.equal(DV.vcColorPassthroughEligible(meta), true);
  assert.equal(DV.vcColorPassthroughEligible(meta, remote()), true);
  assert.equal(DV.vcColorPassthroughEligible(meta, { wsRequest() {} }), true, "a source without can()");
  assert.equal(DV.vcColorPassthroughEligible(meta, textureFirst), false);
  assert.equal(DV.vcColorPassthroughEligible(colourJpeg("b", { TransferSyntaxUID: "1.2.840.10008.1.2.1" }), remote()), false);
});

// A store with one colour JPEG cine series (and `extra` instances of it), its source `source`.
async function storeWith(DV, source, instances = [colourJpeg("cine")]) {
  const metadata = { StudyInstanceUID: "1.2", series: [{ SeriesInstanceUID: "us", SeriesNumber: 1, Modality: "US", instances }] };
  const store = new DV.StudyStore({ wsReady: true, wsRequest: async () => ({ metadata }) }, { headless: true });
  const entry = await store.getOrLoadStudy("1.2");
  store.source = source;
  return { store, entry, metadata };
}

test("lossy prefetch: a cine that gets its stack is covered (a window), one passed through isn't (all its frames)", async () => {
  const { DV } = viewerContext();
  const local = await storeWith(DV, textureFirst);
  assert.equal(local.store._isLosslessCovered(local.entry.seriesList[0], local.entry), true);
  const far = await storeWith(DV, remote());
  assert.equal(far.store._isLosslessCovered(far.entry.seriesList[0], far.entry), false, "passed through: never a stack");
  const overlaid = await storeWith(DV, textureFirst, [colourJpeg("o", { OverlayRows: 600, PhotometricInterpretation: "MONOCHROME2", SamplesPerPixel: 1 })]);
  assert.equal(overlaid.store._isLosslessCovered(overlaid.entry.seriesList[0], overlaid.entry), true, "an overlay plane: a window, as before");
  // Without the entry (as before): the multiframe rule alone.
  assert.equal(far.store._isLosslessCovered(far.entry.seriesList[0]), true);
});

test("the lossless queue builds a colour JPEG cine's stack for a source that draws the stored image, not for a remote one", async () => {
  const { DV } = viewerContext();
  for (const [source, wanted] of [[textureFirst, true], [remote(), false]]) {
    const { store, entry } = await storeWith(DV, source);
    const pushed = [];
    store._pushLosslessTask = (e, s, i, type) => pushed.push(type);
    store._pushStackSlabLosslessTasks = () => pushed.push("stack-slabs");
    store.enqueueSeriesForLosslessPrefetch(entry, entry.seriesList[0], 0);
    assert.equal(pushed.some((type) => type.startsWith("stack")), wanted, `${source === textureFirst ? "textureFirst" : "remote"}: ${pushed}`);
  }
});

test("a slide's level is never a stack, although its tiles are frames: only the slide viewport asks for them", async () => {
  const { DV } = viewerContext();
  const level = colourJpeg("base", { SOPClassUID: "1.2.840.10008.5.1.4.1.1.77.1.6", TotalPixelMatrixColumns: 8000, TotalPixelMatrixRows: 6000 });
  const { store, entry } = await storeWith(DV, textureFirst, [level]);
  assert.ok(entry.seriesList[0].slide);
  const pushed = [];
  store._pushLosslessTask = (e, s, i, type) => pushed.push(type);
  store._pushStackSlabLosslessTasks = () => pushed.push("stack-slabs");
  store.enqueueSeriesForLosslessPrefetch(entry, entry.seriesList[0], 0);
  assert.deepEqual(pushed, []);
  assert.equal([...store.cacheStateByInstanceKey.values()][0].losslessExempt, true);
});

// A pane of the context's ViewportController over one instance, enough to start and stop its playback.
function paneOf(DV, source, meta) {
  const pane = Object.create(DV.ViewportController.prototype);
  const timers = [];
  Object.assign(pane, {
    source,
    playbackTimer: null,
    playbackFps: 30,
    selectedFrameIndex: 0,
    mprController: { gpuRenderer: null, ensureGpuRenderer: () => ({ setStackPlaying() {} }) },
    win: { setInterval: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearInterval: () => {} },
    getSelectedImageFrameCount: () => Number(meta.NumberOfFrames),
    getSelectedImageInstance: () => ({ studyInstanceUID: "1.2", seriesInstanceUID: meta.SeriesInstanceUID, sopInstanceUID: meta.SOPInstanceUID }),
    findInstanceMetadataBySop: () => meta,
    _triggerImmediateFrameStackUpgrade() {},
    updateMultiframeControls() {},
  });
  return { pane, timers };
}

test("a cine plays by the clock from its stack where it gets one: a colour JPEG of a textureFirst source, not of a remote one", () => {
  const { DV } = viewerContext();
  const cases = [
    [textureFirst, colourJpeg("a"), true],
    [remote(), colourJpeg("a"), false],
    [textureFirst, colourJpeg("g", { SamplesPerPixel: 1, PhotometricInterpretation: "MONOCHROME2", TransferSyntaxUID: "1.2.840.10008.1.2.4.201" }), true],
    [textureFirst, colourJpeg("o", { SamplesPerPixel: 1, PhotometricInterpretation: "MONOCHROME2", OverlayRows: 600 }), false],
  ];
  for (const [source, meta, clock] of cases) {
    const { pane, timers } = paneOf(DV, source, meta);
    assert.equal(pane._cinePlaysByClock(pane.getSelectedImageInstance()), clock, meta.SOPInstanceUID);
    pane.startMultiframePlayback();
    assert.equal(!!pane.playbackClock, clock, meta.SOPInstanceUID);
    // By the clock the timer runs at twice its rate, so that no frame is late by a whole tick.
    assert.equal(timers[0].ms, clock ? 500 / 30 : Math.round(1000 / 30));
    pane.stopMultiframePlayback();
  }
});

test("a cine of the stack never skips a frame: it buffers while the stack opens and waits for layers not uploaded", () => {
  const { DV } = viewerContext();
  const { pane, timers } = paneOf(DV, textureFirst, colourJpeg("a"));
  const shown = [];
  pane._paneStackKey = (kind, selected) => `${kind}:${selected.sopInstanceUID}`;
  pane.renderCurrentSeriesImage = () => (shown.push(pane.selectedFrameIndex), Promise.resolve());
  pane.startMultiframePlayback();
  const clock = pane.playbackClock;
  assert.equal(clock.constructor.name, "CineClock");
  const selected = pane.getSelectedImageInstance();
  // The stack is being opened: nothing is ready yet, the pane buffers.
  pane._stackUpgradeInFlightKey = "instance:a";
  assert.equal(pane._dueClockFrame(clock, selected), null);
  assert.equal(clock.buffering, true);
  timers[0].fn();
  assert.equal(pane._buffering, true);
  // It is up, with frames 0..4 uploaded: the window is 8 layers, so it waits for 4 ahead and then goes.
  const asked = [];
  let uploaded = 5;
  pane.mprController.gpuRenderer = {
    stackTexture: {}, stackMeta: { residentLayers: 8 },
    isStackLayerUploaded: (f) => f < uploaded, prioritizeStackLayer: (f) => asked.push(f),
  };
  pane._stackTextureKey = "instance:a";
  pane._stackUpgradeInFlightKey = null;
  assert.equal(pane._dueClockFrame(clock, selected), 1);
  assert.equal(clock.buffering, false);
  // Frame 5 isn't up when 4 is due: the clock stalls, asks for it and shows nothing until it is there.
  pane.selectedFrameIndex = 1;
  for (let f = 2; f <= 4; f += 1) {
    clock.nextAt = 0;
    assert.equal(pane._dueClockFrame(clock, selected), f);
    pane.selectedFrameIndex = f;
  }
  clock.nextAt = 0;
  assert.equal(pane._dueClockFrame(clock, selected), null);
  assert.equal(clock.stalls, 1);
  assert.deepEqual(asked, [5]);
  uploaded = 7;
  assert.equal(pane._dueClockFrame(clock, selected), 5);
  assert.equal(clock.skipped, 0);
  pane.stopMultiframePlayback();
  assert.equal(pane._buffering, false);
});

test("a local video goes by the same clock: it never skips a frame either", () => {
  const { DV } = viewerContext();
  const video = { ...textureFirst, isVideo: () => true };
  const { pane } = paneOf(DV, video, colourJpeg("v"));
  pane.startMultiframePlayback();
  assert.equal(pane.playbackClock.constructor.name, "CineClock");
  pane.stopMultiframePlayback();
});

test("playback: each pane's start, stop and buffering is told, with whether any plays; a later listener is told how many play", () => {
  const { DV } = viewerContext();
  const told = [];
  assert.equal(DV.vcOnPlayback((detail) => told.push(detail)), 0);
  const a = paneOf(DV, textureFirst, colourJpeg("a")).pane;
  const b = paneOf(DV, textureFirst, colourJpeg("b", { TransferSyntaxUID: "1.2.840.10008.1.2.4.201" })).pane;
  // a's stack is being opened: it starts buffering. b has no stack coming (each frame is drawn for itself): it doesn't.
  a._stackUpgradeInFlightKey = a._paneStackKey("instance", a.getSelectedImageInstance());
  a.startMultiframePlayback();
  b.startMultiframePlayback();
  a.stopMultiframePlayback();
  a.stopMultiframePlayback(); // stopped already: nothing to tell
  assert.equal(DV.vcOnPlayback((detail) => told.push(detail)), 1);
  // b is not buffering: told nothing; then it waits (told, with started still true).
  b._showBuffering(false);
  b._showBuffering(true);
  b._showBuffering(true); // the same: nothing to tell
  b.stopMultiframePlayback();
  DV.vcOnPlayback(null);
  assert.deepEqual(JSON.parse(JSON.stringify(told)), [
    { playing: true, panes: 1, started: true, study: "1.2", series: "us", sop: "a", fps: 30, clock: true, buffering: true },
    { playing: true, panes: 2, started: true, study: "1.2", series: "us", sop: "b", fps: 30, clock: true, buffering: false },
    { playing: true, panes: 1, started: false, study: "1.2", series: "us", sop: "a", buffering: false },
    { playing: true, panes: 1, started: true, study: "1.2", series: "us", sop: "b", fps: 30, clock: true, buffering: true },
    { playing: false, panes: 0, started: false, study: "1.2", series: "us", sop: "b", buffering: false },
  ]);
  // Restarting a pane that plays is a stop and a start; with no listener nothing fails.
  a.startMultiframePlayback();
  a.startMultiframePlayback();
  a.stopMultiframePlayback();
});

test("the session's events have \"playback\", and the package names the feature", async () => {
  const { SessionEvents } = require("../src/viewer/session-events.js");
  assert.ok(SessionEvents.NAMES.includes("playback"));
  const { FEATURES } = require("../src/features.js");
  assert.ok(FEATURES.includes("playback"));
});

// ---- a study of many loops ------------------------------------------------------------------------------------------

// An echo study of `loops` colour JPEG cines of one series (small frames: this is about how many are decoded), opened by
// a WasmSource and a headless store of the viewer's context; the store counts nothing itself, the source counts decodes.
async function manyLoops(t, { loops = 12, frames = 8, cacheBytes } = {}) {
  const clips = Array.from({ length: loops }, (_, i) => F.colourClip(wasm, { frames, rows: 32, cols: 48, ts: JPEG_BASELINE, instance: i + 1 }));
  const source = W.createWasmSource({
    files: clips.map((clip) => new F.MemFile(clip.bytes, clip.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm))),
    frameIndexCache: false,
  });
  t.after(() => source.close());
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  const { DV } = viewerContext();
  if (cacheBytes) DV.opfsVolumeCache = { maxSizeBytes: cacheBytes };
  const store = new DV.StudyStore(source, { headless: true });
  const entry = await store.getOrLoadStudy(clips[0].study);
  // Each multiframe image is a series part of its own: one loop each, in instance order.
  const sops = entry.seriesList.flatMap((series) => DV.getSeriesImageInstances(series).map((image) => image.sopInstanceUID));
  assert.equal(sops.length, loops);
  // Which loops had frames decoded: a stack request names its instance.
  const asked = [];
  const { wsRequest } = source;
  source.wsRequest = function (action, payload) {
    if (action === "studies.imageStackTexture") asked.push(sops.indexOf(payload.sopInstanceUID));
    return wsRequest.call(this, action, payload);
  };
  return { source, store, entry, sops, asked };
}

test("many colour JPEG loops: the queue builds the open one and the next two, not every loop of the study", async (t) => {
  const { source, store, entry, asked } = await manyLoops(t);
  store.initializeStudyPrefetchQueue(entry);
  assert.equal(await store.drainHeadless(), true);
  assert.deepEqual([...new Set(asked)].sort((a, b) => a - b), [0, 1, 2]);
  assert.equal(source.stats.decodes, 3 * 8, "three loops of 8 frames, decoded once each");
  // The reader opens loop 6: it and the two after it are queued and built, nothing before it again.
  asked.length = 0;
  store.slidePrefetchWindow(entry.studyInstanceUID, 6, 0, 0);
  assert.equal(await store.drainHeadless(), true);
  assert.deepEqual([...new Set(asked)].sort((a, b) => a - b), [6, 7, 8]);
  assert.equal(source.stats.decodes, 6 * 8);
  // At the last loop there is none after it.
  asked.length = 0;
  store.slidePrefetchWindow(entry.studyInstanceUID, 11, 0, 0);
  await store.drainHeadless();
  assert.deepEqual([...new Set(asked)], [11]);
});

test("many colour JPEG loops: what is built ahead stays within half of the page's texture cache", async (t) => {
  // A loop is 8 x 48 x 32 RGBA8 = 48 KiB; half of this cache holds two and a half of them: two are built.
  const { source, store, entry, asked } = await manyLoops(t, { cacheBytes: 5 * 48 * 1024 });
  store.initializeStudyPrefetchQueue(entry);
  await store.drainHeadless();
  assert.deepEqual([...new Set(asked)].sort((a, b) => a - b), [0, 1]);
  assert.equal(source.stats.decodes, 2 * 8);
});

test("many colour JPEG loops: while a cine plays nothing else is decoded ahead of time; its own work goes on", async (t) => {
  const { source, store, entry, sops, asked } = await manyLoops(t);
  store.setPlaying([{ study: entry.studyInstanceUID, series: entry.seriesList[1].seriesInstanceUID, sop: sops[1] }]);
  store.initializeStudyPrefetchQueue(entry);
  await store.drainHeadless();
  assert.deepEqual(asked, [1], "the playing loop's stack only");
  assert.equal(source.stats.decodes, 8);
  assert.ok(store.losslessQueue.length > 0, "the others wait in the queue");
  // It stops: the others are built.
  store.setPlaying([]);
  await store.drainHeadless();
  assert.deepEqual([...new Set(asked)].sort((a, b) => a - b), [0, 1, 2]);
  assert.equal(source.stats.decodes, 3 * 8);
});

test("a slab that fails whole is asked for frame by frame: only a frame that fails again is black, and the stack stays", async () => {
  const { DV } = viewerContext();
  const pane = Object.create(DV.ViewportController.prototype);
  const plan = { totalFrames: 8, slabFrames: 4, slabCount: 2, residency: "full", slots: 8 };
  const layer = (frame) => ({ texture: { width: 2, height: 1, depth: 1, sampleFormat: "rgba8", compression: "none" }, dataBytes: new Uint8Array(8).fill(frame + 1), frameStart: frame });
  const asked = [];
  pane.studyEntry = { studyInstanceUID: "1.2", seriesList: [] };
  pane.studyStore = {
    fetchStackSlab: async (entry, kind, instanceInfo, seriesInfo, p, index) => {
      asked.push([p.slabFrames, index]);
      if (p.slabFrames === 4) throw Object.assign(new Error("the workers went away"), { code: "LOCAL_WORKER_FAILED" });
      if (index === 6) throw new Error("still failing");
      return layer(index);
    },
  };
  const selected = { studyInstanceUID: "1.2", seriesInstanceUID: "us", sopInstanceUID: "a" };
  const slab = await pane._slabFrameByFrame("instance", selected, null, plan, 1, new Error("x"));
  assert.deepEqual(asked.map(([n, i]) => `${n}:${i}`), ["1:4", "1:5", "1:6", "1:7"]);
  assert.equal(slab.texture.depth, 4);
  assert.equal(slab.texture.frameStart, 4);
  assert.equal(slab.texture.incomplete, true, "a black layer: not kept");
  assert.deepEqual([...slab.dataBytes], [...Array(8).fill(5), ...Array(8).fill(6), 0, 0, 0, 255, 0, 0, 0, 255, ...Array(8).fill(8)]);
  // Refused for good, or cancelled: the slab's own error stands (the per-frame fallback of the whole stack takes over).
  for (const code of ["GPU_VOLUME_TOO_LARGE", "CANCELLED"]) {
    const refused = Object.assign(new Error(code), { code });
    await assert.rejects(pane._slabFrameByFrame("instance", selected, null, plan, 0, refused), (e) => e === refused);
  }
  // No frame comes: the slab's error stands.
  pane.studyStore.fetchStackSlab = async () => {
    throw new Error("nothing");
  };
  const whole = new Error("whole");
  await assert.rejects(pane._slabFrameByFrame("instance", selected, null, plan, 0, whole), (e) => e === whole);
});

test("a slab failure that isn't about a frame stands: no frame-by-frame requests (storage, data pending, workers, closed, server)", async () => {
  const { DV } = viewerContext();
  const pane = Object.create(DV.ViewportController.prototype);
  const plan = { totalFrames: 8, slabFrames: 4, slabCount: 2, residency: "full", slots: 8 };
  let asked = 0;
  pane.studyEntry = { studyInstanceUID: "1.2", seriesList: [] };
  pane.studyStore = { fetchStackSlab: async () => (asked++, null) };
  const selected = { studyInstanceUID: "1.2", seriesInstanceUID: "us", sopInstanceUID: "a" };
  const failures = [
    ...["DV_STORAGE_FAILED", "DV_DATA_PENDING", "DV_WORKERS_UNAVAILABLE", "LOCAL_SOURCE_CLOSED", "DV_ACCESS_DENIED"].map((code) => Object.assign(new Error(code), { code })),
    Object.assign(new Error("bad gateway"), { status: 502 }),
    Object.assign(new Error("timed out"), { name: "TimeoutError" }),
    Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
  ];
  for (const error of failures) {
    await assert.rejects(pane._slabFrameByFrame("instance", selected, null, plan, 0, error), (e) => e === error, error.message);
  }
  assert.equal(asked, 0, "not one 1-frame request");
  // A frame's own failure (a worker that went away, a trap, a file read) still falls back frame by frame.
  for (const error of [Object.assign(new Error("w"), { code: "LOCAL_WORKER_FAILED" }), new Error("unreachable"), Object.assign(new Error("r"), { name: "NotReadableError", code: 8 })]) {
    assert.equal(DV.vcNotAboutAFrame(error), false, error.message);
  }
});

// A pane showing a multiframe image whose whole stack is on the GPU, with frame 2 unshown until `recovered`.
function unshownPane(DV, { rewritable = true } = {}) {
  const pane = Object.create(DV.ViewportController.prototype);
  const timers = [];
  const state = { recovered: false, asked: [], written: [], rendered: 0 };
  const selected = { studyInstanceUID: "1.2", seriesInstanceUID: "us", sopInstanceUID: "a" };
  const renderer = {
    canRewriteStackLayers: () => rewritable,
    rewriteStackLayers: (range, response) => (state.written.push([range.start, range.count, response.dataBytes[0]]), true),
  };
  Object.assign(pane, {
    source: { frameDamage: () => (state.recovered ? null : { damagedFrames: [], unshownFrames: [{ frameIndex: 2, reason: "out of memory" }] }) },
    studyEntry: { studyInstanceUID: "1.2", seriesList: [] },
    studyStore: {
      fetchStackSlab: async (entry, kind, instanceInfo, seriesInfo, plan, index) => {
        state.asked.push([kind, plan.slabFrames, index]);
        state.recovered = true;
        return { texture: { width: 2, height: 1, depth: 1, sampleFormat: "rgba8", compression: "none" }, dataBytes: new Uint8Array(8).fill(9), frameStart: index };
      },
    },
    mprController: { gpuRenderer: renderer },
    _stackTextureKey: "stack-a",
    _paneStackKey: () => "stack-a",
    _resolveGpuTierSeriesInfo: () => null,
    _currentDisplayMode: "2d",
    selectedFrameIndex: 0,
    playbackTimer: null,
    win: { setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimeout: () => {} },
    $root: { find: () => ({ text: () => ({ prop() {} }) }), attr() {} },
    getSelectedImageInstance: () => selected,
    getSelectedImageFrameCount: () => 6,
    _isLocalVideo: () => false,
    renderCurrentSeriesImage: async () => { state.rendered++; },
  });
  return { pane, timers, state };
}

test("a frame that couldn't be shown in a stack whole on the GPU is asked for again after a while, and written into its layer", async () => {
  const { DV } = viewerContext();
  const { pane, timers, state } = unshownPane(DV);
  pane.updateVideoNote();
  assert.match(pane._videoNote, /Frame 3 couldn't be shown/);
  assert.equal(timers.length, 1, "a retry is set");
  assert.equal(timers[0].ms, DV.ViewportController.UNSHOWN_RETRY_MS);
  assert.equal(DV.ViewportController.UNSHOWN_RETRY_MS, 10000);
  pane.updateVideoNote();
  assert.equal(timers.length, 1, "one at a time");
  timers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(state.asked, [["instance", 1, 2]], "frame 3 alone, as a 1-frame slab");
  assert.deepEqual(state.written, [[2, 1, 9]], "its layer written over the black one");
  assert.equal(state.rendered, 1, "and the pane drawn again");
  assert.equal(pane._videoNote, null, "the note is gone");
});

test("a frame that couldn't be shown is asked for again on the next Play; not when the stack is a window, or it fails again", async () => {
  const { DV } = viewerContext();
  {
    const { pane, state } = unshownPane(DV);
    Object.assign(pane, {
      playbackFps: 30,
      win: { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} },
      findInstanceMetadataBySop: () => null,
      _triggerImmediateFrameStackUpgrade() {},
      updateMultiframeControls() {},
      drawsStoredImageDirectly: () => false,
    });
    pane.startMultiframePlayback();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(state.asked, [["instance", 1, 2]]);
    assert.deepEqual(state.written, [[2, 1, 9]]);
    assert.equal(state.rendered, 0, "playing: the next tick draws it");
    pane.stopMultiframePlayback();
  }
  {
    // A window on the GPU asks for its slabs again as it comes back to them: nothing here.
    const { pane, state } = unshownPane(DV, { rewritable: false });
    assert.equal(await pane._retryUnshownFrames(), false);
    assert.deepEqual(state.asked, []);
  }
  {
    // It fails again (an incomplete texture, or a rejection): nothing written, and a later retry is set again.
    const { pane, timers, state } = unshownPane(DV);
    pane.studyStore.fetchStackSlab = async () => ({ texture: { width: 2, height: 1, depth: 1, sampleFormat: "rgba8", incomplete: true }, dataBytes: new Uint8Array(8) });
    assert.equal(await pane._retryUnshownFrames(), false);
    pane.studyStore.fetchStackSlab = async () => { throw new Error("out of memory"); };
    assert.equal(await pane._retryUnshownFrames(), false);
    assert.deepEqual(state.written, []);
    assert.equal(timers.length, 1, "tried again later");
  }
});

test("a colour JPEG cine for the prefetch cap: 8-bit baseline or extended, of a source that draws the stored image", async () => {
  const { DV } = viewerContext();
  const { store } = await storeWith(DV, textureFirst);
  const cine = (meta) => store._isCineLoop({ numberOfFrames: 150, sopInstanceUID: meta.SOPInstanceUID }, meta);
  assert.equal(cine(colourJpeg("a")), true);
  assert.equal(cine(colourJpeg("b", { TransferSyntaxUID: "1.2.840.10008.1.2.4.51" })), true);
  assert.equal(cine(colourJpeg("c", { TransferSyntaxUID: "1.2.840.10008.1.2.4.70" })), false);
  assert.equal(cine(colourJpeg("d", { SamplesPerPixel: 1, PhotometricInterpretation: "MONOCHROME2" })), false);
  const far = await storeWith(DV, remote());
  assert.equal(far.store._isCineLoop({ numberOfFrames: 150 }, colourJpeg("a")), false);
});
