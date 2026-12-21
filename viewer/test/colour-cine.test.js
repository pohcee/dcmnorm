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

async function openClip(t, clip) {
  const source = W.createWasmSource({
    files: [new F.MemFile(clip.bytes, clip.path)],
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm))),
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
      MprController: { isSeriesEligible: () => false },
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
  assert.equal(overlaid.store._isLosslessCovered(overlaid.entry.seriesList[0], overlaid.entry), false, "an overlay plane");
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
  a.startMultiframePlayback();
  b.startMultiframePlayback();
  a.stopMultiframePlayback();
  a.stopMultiframePlayback(); // stopped already: nothing to tell
  assert.equal(DV.vcOnPlayback((detail) => told.push(detail)), 1);
  // b's frames come: it stops buffering (told, with started still true), then again waits.
  b._showBuffering(false);
  b._showBuffering(false); // the same: nothing to tell
  b._showBuffering(true);
  b.stopMultiframePlayback();
  DV.vcOnPlayback(null);
  assert.deepEqual(JSON.parse(JSON.stringify(told)), [
    { playing: true, panes: 1, started: true, study: "1.2", series: "us", sop: "a", fps: 30, clock: true, buffering: true },
    { playing: true, panes: 2, started: true, study: "1.2", series: "us", sop: "b", fps: 30, clock: true, buffering: true },
    { playing: true, panes: 1, started: false, study: "1.2", series: "us", sop: "a", buffering: false },
    { playing: true, panes: 1, started: true, study: "1.2", series: "us", sop: "b", fps: 30, clock: true, buffering: false },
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
  const source = fs.readFileSync(path.join(__dirname, "../src/index.js"), "utf8");
  assert.match(/export const FEATURES = Object\.freeze\((\[[^\]]*\])\)/.exec(source)[1], /"playback"/);
});
