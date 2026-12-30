"use strict";
// The StudySource seam: the viewer keeps
// the source contract and its capability-gated remote paths, so a host can register a remote source
// (DVStudySource.register("remote", factory)) from its own repo. test/fake-remote-source.js is such a source, over the
// local files' WasmStudySource: with it (no `textureFirst`) a pane renders first and fetches the lossless texture after,
// and MPR is painted by studies.mprReformat; with the WasmSource itself, the texture comes first and no render.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ss = require("../src/viewer/study-store.js");
const { DVStudySource } = require("../src/viewer/study-source.js");
const { FakeRemoteSource, createFakeRemoteSource, REMOTE_CAPABILITIES } = require("./fake-remote-source.js");

const LOCAL = path.join(__dirname, "../src/core/decode");
const STUDY_A1 = "1.2.826.0.1.3680043.10.1512.1";
const tick = () => new Promise((resolve) => setImmediate(resolve));
// Waits until `ok()`, by the clock: how many turns of the event loop a decode in the source takes depends on the machine.
async function waitFor(ok, what = "the expected state", ms = 10000) {
  for (const end = performance.now() + ms; !ok(); await tick()) {
    if (performance.now() > end) assert.fail(`waited ${ms} ms for ${what}`);
  }
}
let F, W, Worker, wasm, files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  wasm = await F.loadWasm();
  files = F.makeViewerFixtures(wasm, { patient: "A" });
  globalThis.DVWasmStudySource = W;
});

async function openWasm() {
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm))),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  return source;
}

// What a source was asked, in order: the fake records it; a WasmSource is wrapped here the same way.
function recorded(source) {
  if (source instanceof FakeRemoteSource) return () => source.actions();
  const asked = [];
  const wsRequest = source.wsRequest.bind(source);
  source.wsRequest = (action, payload, opts) => {
    if (action !== "studies.cancel") asked.push(action);
    return wsRequest(action, payload, opts);
  };
  return () => asked.slice();
}

// The pane's jQuery root, enough for the MPR controller and clearViewport: its classes are kept (hasClass); every found
// element takes any call and returns itself.
function fakeRoot() {
  const classes = new Set();
  const el = new Proxy({}, { get: (target, key) => (key === "length" ? 1 : () => el) });
  return {
    classes,
    find: () => el,
    toggleClass(name, on) {
      if (on) classes.add(name);
      else classes.delete(name);
      return this;
    },
    hasClass: (name) => classes.has(name),
  };
}

// A ViewportController over `source` (study-store.js and viewport-controller.js, and mpr-controller.js with `mpr`), the
// GPU draw stubbed: drawing an image's texture fetches it from the source (studies.imageTexture) as the GPU tier does.
async function loadPane(source, { seriesNumber, mpr = false, gpu = true, statuses = [], vr = false, opfs = null }) {
  const store = new ss.StudyStore(source, { headless: true });
  const entry = await store.getOrLoadStudy(STUDY_A1);
  const seriesIndex = entry.seriesList.findIndex((s) => String(s.seriesNumber) === String(seriesNumber));
  assert.ok(seriesIndex >= 0, `series ${seriesNumber}`);
  const context = vm.createContext({
    DVPrivateTags: require("../src/viewer/private-tags.js"),
    DVSeriesParts: require("../src/core/viewer-core/series-parts.js"),
    DVViewState: require("../src/viewer/view-state.js"),
    console, setTimeout, clearTimeout, setImmediate, performance, Blob, Uint8Array, Float32Array,
    URL: { createObjectURL: () => "blob:frame", revokeObjectURL() {} },
    DV: {
      plgFgItem: require("../src/viewer/pane-link-geometry.js").plgFgItem,
      $: fakeRoot().find,
      resolveGpuRenderMode: () => gpu,
      getGpuRenderModeOverride: () => null,
      probeGpuTextureCapabilities: () => ({ webgl2: true, maxTextureSize: 16384, max3DTextureSize: 2048, eligible: true }),
      vcColorPassthroughEligible: () => false,
      vcGetWindowLevelPresets: () => [],
      VC_WINDOW_LEVEL_AUTO_INDEX: -2,
      classifyDisplayQuality: (q) => q,
      isLossyTransferSyntax: () => false,
      lossySourceSyntax: () => null,
      setStatusText: (text) => statuses.push(text),
      opfsCache: opfs || { get: async () => null, set: async () => {} },
      ...(vr ? { GpuVolumeRenderer: class { drawVolume() {} }, vrDefaultPreset: () => null, vrStepMm: () => 1, vrPresetMinipFloor: () => 0, VR_REFERENCE_STEP_MM: 1 } : {}),
      ...(mpr ? {} : { MprController: { isSeriesEligible: () => false, drawsImagesFromVolume: () => false } }),
    },
  });
  context.window = context;
  const scripts = ["../src/viewer/study-store.js", ...(mpr ? ["../src/viewer/mpr-controller.js"] : []), "../src/viewer/viewport-controller.js"];
  for (const file of scripts) vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  const VC = context.DV.ViewportController;
  const series = entry.seriesList[seriesIndex];
  const pane = Object.create(VC.prototype);
  const fetchTexture = async (selected, frameIndex) => {
    await source.wsRequest("studies.imageTexture", {
      studyInstanceUID: entry.studyInstanceUID,
      seriesInstanceUID: selected.seriesInstanceUID,
      sopInstanceUID: selected.sopInstanceUID,
      frameIndex,
    });
    return true;
  };
  Object.assign(pane, {
    source,
    studyEntry: entry,
    studyStore: store,
    selectedSeries: series,
    seriesIndex,
    selectedSeriesImageIndex: 0,
    selectedFrameIndex: 0,
    isActivePane: false,
    destroyed: false,
    viewerToolMode: "scroll",
    viewerImageState: {},
    currentWindowCenter: 40,
    currentWindowWidth: 400,
    orientationCube: null,
    $root: fakeRoot(),
    _freshSeriesSelection: true,
    _autoWindowCache: new Map(),
    _gpuFrameTextureKey: null,
    _stackTextureKey: null,
    selectionWatches: new Set(),
    overlayIndexOverride: undefined,
    win: { setTimeout: () => 0, clearTimeout: () => {} },
    findInstanceMetadataBySop: (seriesUid, sop) => {
      const s = (entry.metadata.series || []).find((x) => x.SeriesInstanceUID === seriesUid);
      return (s && s.instances.find((i) => i.SOPInstanceUID === sop)) || null;
    },
    isCurrentImageSelection() {
      return true;
    },
    isCurrentSeriesSelection: () => true,
    // The GPU upgrade after a render, and the texture-first draw: both fetch the image's texture.
    _performGpuUpgrade: async (selected, frame, wc, ww, ts, { cacheOnly = false } = {}) => (cacheOnly ? false : fetchTexture(selected, frame)),
    _renderCurrentSeriesImageViaGpu: async ({ selected, requestFrameIndex, cacheOnly }) => (cacheOnly ? false : fetchTexture(selected, requestFrameIndex)),
    updateWindowLevelPresetToolbar() {}, _setHud() {}, setViewerToolMode() {}, _syncToolbarForToolMode() {},
    updateMultiframeControls() {}, updateViewerToolControls() {}, isWindowLevelToolAvailable: () => true,
    getViewportSize: () => ({ width: 256, height: 256 }),
    setViewerImageSource() {},
    applyPresentationStateVisualsForCurrentImage() {}, updateOverlayToolbar() {},
    stopMultiframePlayback() {}, resetViewerImageState() {}, applyViewerImageState() {}, _updateMprDepthHud() {},
    updateQualityHud() {}, paintToolbar() {},
  });
  if (mpr) {
    const MprController = context.DV.MprController;
    pane.mprController = new MprController(pane);
  } else {
    pane.mprController = { isResidentVolumeFor: () => false, gpuRenderer: null };
  }
  return { pane, store, entry };
}

// Waits for the fire-and-forget upgrade after the first render.
async function settle(asked, until) {
  await waitFor(() => until(asked()), "the upgrade's request");
}

// The pane's series without a window in its files, the shown frame drawn in its own range (500/1000).
function withoutWindow(entry, pane) {
  for (const series of entry.metadata.series) for (const instance of series.instances) for (const tag of ["WindowCenter", "WindowWidth"]) delete instance[tag];
  Object.assign(pane, { currentWindowCenter: 500, currentWindowWidth: 1000 });
}

// A renderer that keeps what it is asked to draw. `volumeMeta` is the volume that an upload brings.
function drawingRenderer(volumeMeta) {
  const draws = [];
  const draw = (method) => (params) => draws.push([method, params.windowCenter, params.windowWidth]);
  return {
    draws,
    volumeMeta: null,
    async uploadVolumeTexture() {
      return (this.volumeMeta = volumeMeta);
    },
    async adoptSharedTexture() {
      return null;
    },
    resize() {},
    dispose() {},
    drawPlane: draw("plane"),
    drawFrame: draw("frame"),
    drawVolume: draw("volume"),
  };
}

const VOLUME = { width: 64, height: 64, depth: 8, sliceSpacingMm: 1, rowSpacingMm: 1, colSpacingMm: 1, origin: [0, 0, 0], rowDir: [1, 0, 0], colDir: [0, 1, 0], normalDir: [0, 0, 1], lossless: true, defaultWindowCenter: 900, defaultWindowWidth: 1800 };

test("server-tier MPR without a window in the files: one window for every plane, and the HUD's; the volume's once it is known", async () => {
  const inner = await openWasm();
  const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
  const { pane, entry } = await loadPane(remote, { seriesNumber: 6, mpr: true });
  withoutWindow(entry, pane);
  const m = pane.mprController;
  const asked = () => remote.asked.filter((a) => a.action === "studies.mprReformat").map((a) => [a.payload.windowCenter, a.payload.windowWidth]);
  assert.equal(await m.activate("coronal"), true);
  await m._requestReformat({ interpolation: "trilinear", settled: true });
  assert.deepEqual(asked(), [[500, 1000], [500, 1000]]);
  assert.deepEqual([pane.currentWindowCenter, pane.currentWindowWidth], [500, 1000]);
  // 3D's downsampled volume is on the GPU: its range is the planes'.
  m.gpuRenderer = { ...drawingRenderer(), volumeMeta: VOLUME };
  Object.assign(m, { _coarseVolume: true, _coarseSeriesUid: pane.selectedSeries.seriesInstanceUID });
  await m._requestReformat({ interpolation: "trilinear", settled: true });
  assert.deepEqual(asked().at(-1), [900, 1800]);
  assert.deepEqual([pane.currentWindowCenter, pane.currentWindowWidth], [900, 1800]);
  // Another series' volume says nothing about this one.
  m._coarseSeriesUid = "1.2.3";
  m.gpuRenderer.volumeMeta = { ...VOLUME, defaultWindowCenter: 1 };
  await m._requestReformat({ interpolation: "trilinear", settled: true });
  assert.deepEqual(asked().at(-1), [900, 1800]);
  // The reader's window stays the reader's.
  m._coarseSeriesUid = pane.selectedSeries.seriesInstanceUID;
  Object.assign(m, { windowCenter: null, windowWidth: null });
  m.setWindowLevel(10, 20);
  await m._requestReformat({ interpolation: "trilinear", settled: true });
  assert.deepEqual(asked().at(-1), [10, 20]);
  m.deactivate();
  inner.close();
});

test("a pane with nothing drawn yet: the first server plane's window is every plane's", async () => {
  const inner = await openWasm();
  const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
  const { pane, entry } = await loadPane(remote, { seriesNumber: 6, mpr: true });
  withoutWindow(entry, pane);
  Object.assign(pane, { currentWindowCenter: null, currentWindowWidth: null });
  const reformat = remote._reformat.bind(remote);
  remote._reformat = async (payload) => ({ ...(await reformat(payload)), windowCenter: 70, windowWidth: 80 });
  const m = pane.mprController;
  assert.equal(await m.activate("coronal"), true);
  await m._requestReformat({ interpolation: "trilinear", settled: true });
  const last = remote.asked.filter((a) => a.action === "studies.mprReformat").at(-1).payload;
  assert.deepEqual([last.windowCenter, last.windowWidth], [70, 80]);
  assert.deepEqual([pane.currentWindowCenter, pane.currentWindowWidth], [70, 80]);
  m.deactivate();
  inner.close();
});

test("3D and MPR take the full volume's window once it replaces the downsampled one, unless the reader set one", async () => {
  const inner = await openWasm();
  const { pane, entry } = await loadPane(inner, { seriesNumber: 6, mpr: true, vr: true });
  withoutWindow(entry, pane);
  const m = pane.mprController;
  const renderer = drawingRenderer(VOLUME);
  Object.assign(m, { gpuRenderer: renderer, ensureGpuRenderer: () => renderer, vrPreset: { id: "mip", mode: "mip" } });
  Object.assign(m, { active: true, currentView: "3d", gpuMode: true, _coarseVolume: true, _coarseSeriesUid: pane.selectedSeries.seriesInstanceUID });
  renderer.volumeMeta = { ...VOLUME, defaultWindowCenter: 850, defaultWindowWidth: 1500 };
  m._volumeClipPlane = () => null;
  pane.showGpuCanvas = () => true;
  const land = () => m._applyGpuVolumeTexture(pane.selectedSeries, { texture: {}, dataBytes: new Uint8Array(1) });
  m._drawGpuPlane();
  await land();
  assert.deepEqual(renderer.draws, [["volume", 850, 1500], ["volume", 900, 1800]]);
  assert.deepEqual([pane.currentWindowCenter, pane.currentWindowWidth], [900, 1800]);
  m.setWindowLevel(10, 20);
  await land();
  assert.deepEqual(renderer.draws.at(-1), ["volume", 10, 20]);
  inner.close();
});

test("a 2D slice of a volume is drawn in the volume's window, whichever texture landed last", async () => {
  const inner = await openWasm();
  const { pane, entry } = await loadPane(inner, { seriesNumber: 6, mpr: true });
  withoutWindow(entry, pane);
  for (const own of ["_renderCurrentSeriesImageViaGpu"]) delete pane[own];
  const m = pane.mprController;
  // Of the series' own images, as dcmnorm makes it.
  const { Columns, Rows } = pane.findInstanceMetadataBySop(pane.selectedSeries.seriesInstanceUID, pane.getSelectedImageInstance().sopInstanceUID);
  const { rowDir, colDir, axialOriginHint: origin } = m.checkGeometry(pane.selectedSeries);
  const normalDir = [0, 1, 2].map((i) => rowDir[(i + 1) % 3] * colDir[(i + 2) % 3] - rowDir[(i + 2) % 3] * colDir[(i + 1) % 3]);
  const volume = { ...VOLUME, width: Number(Columns), height: Number(Rows), depth: pane.selectedSeries.volumeLayers.size, origin, normalDir, sliceSpacingMm: 1, rowDir, colDir };
  const renderer = drawingRenderer(volume);
  Object.assign(m, { gpuRenderer: renderer, ensureGpuRenderer: () => renderer, adoptSharedGpuTexture: async () => null });
  m._getCachedGpuVolumeTexture = async () => ({ meta: {}, dataBytes: new Uint8Array(1) });
  // As another series' MPR left it.
  Object.assign(m, { windowCenter: 1, windowWidth: 2 });
  Object.assign(pane, { showGpuCanvas: () => true, _gpuFrameFitZoom: () => 1 });
  pane.studyStore.markInstanceFrameLosslessCached = () => {};
  const selected = pane.getSelectedImageInstance();
  const volumeLands = () => pane._performVolumeUpgrade(pane.selectedSeries, undefined, undefined, false);
  const ownLands = () => {
    pane._gpuFrameTextureKey = null;
    return pane._renderCurrentSeriesImageViaGpu({ selected, requestFrameIndex: 0, finishRenderUi() {} });
  };
  // As the real renderer: the upload leaves its meta as the slot's.
  renderer.uploadFrameTextureAuto = async () => (renderer.frameMeta = { width: 64, height: 64, lossless: true, defaultWindowCenter: 500, defaultWindowWidth: 1000 });
  await ownLands();
  assert.deepEqual(renderer.draws.splice(0), [["frame", 500, 1000]]);
  await volumeLands();
  assert.deepEqual(renderer.draws.splice(0), [["plane", 900, 1800]], "the volume replaces the image's own texture");
  await ownLands();
  assert.deepEqual(renderer.draws.splice(0), [["plane", 900, 1800]], "the image's own texture lands after the volume");
  assert.deepEqual([pane.currentWindowCenter, pane.currentWindowWidth], [900, 1800]);
  Object.assign(pane, { seriesWindowLevelOverride: { center: 10, width: 20 }, seriesWindowLevelOverrideSeriesUid: selected.seriesInstanceUID });
  await volumeLands();
  await ownLands();
  assert.deepEqual(renderer.draws, [["plane", 10, 20], ["plane", 10, 20]]);
  inner.close();
});

test("a saved measurement names a window only if the reader set one or the file has one", async () => {
  const Save = require("../src/viewer/measurement-save.js");
  const inner = await openWasm();
  const { pane, entry } = await loadPane(inner, { seriesNumber: 6, mpr: true });
  const selected = pane.getSelectedImageInstance();
  Object.assign(pane, { viewerImageState: { zoom: 1 }, getNativeZoomInfo: () => null });
  const saved = () => {
    const record = { id: "m1", type: "length", space: "image", seriesUid: selected.seriesInstanceUID, sopUid: selected.sopInstanceUID, points: [[1, 1], [2, 2]], view: pane.getViewState({}) };
    return Save.toRequestMeasurement(record, pane.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID)).image.window;
  };
  const md = pane.findInstanceMetadataBySop(selected.seriesInstanceUID, selected.sopInstanceUID);
  Object.assign(md, { WindowCenter: 40, WindowWidth: 400 });
  Object.assign(pane, { currentWindowCenter: 40, currentWindowWidth: 400 });
  assert.deepEqual(saved(), { center: 40, width: 400 }, "the file's");
  withoutWindow(entry, pane);
  assert.equal(saved(), undefined, "the shown frame's own range is not the file's window");
  assert.equal(pane.getViewState({}).window, null);
  // MPR: the volume's range is not the reader's window either.
  const m = pane.mprController;
  Object.assign(m, { active: true, currentView: "axial", rowDir: [1, 0, 0], colDir: [0, 1, 0], origin: [0, 0, 0] });
  assert.equal(pane.getViewState({}).window, null);
  m.setWindowLevel(10, 20);
  assert.deepEqual(pane.getViewState({}).window, { center: 10, width: 20 });
  m.active = false;
  Object.assign(pane, { currentWindowCenter: 10, currentWindowWidth: 20, seriesWindowLevelOverride: { center: 10, width: 20 }, seriesWindowLevelOverrideSeriesUid: selected.seriesInstanceUID });
  assert.deepEqual(saved(), { center: 10, width: 20 }, "the reader's");
  inner.close();
});

test("StudySource.register / create: a host registers a source kind; wasm is built in; an unknown kind throws", async () => {
  assert.equal(typeof DVStudySource.register, "function");
  assert.equal(typeof DVStudySource.create, "function");
  assert.throws(() => DVStudySource.create("nonesuch", {}), /no StudySource registered for "nonesuch"/);
  assert.throws(() => DVStudySource.register("", () => ({})), /kind/);
  assert.throws(() => DVStudySource.register("x", null), /factory/);
  assert.equal(DVStudySource.remote, undefined, "no built-in remote source: a host registers one");
  assert.equal(DVStudySource.RemoteStudySource, undefined);

  DVStudySource.register("remote", createFakeRemoteSource);
  const inner = await openWasm();
  const remote = DVStudySource.create("remote", { inner });
  assert.ok(remote instanceof FakeRemoteSource);
  assert.equal(remote.kind, "remote");
  assert.deepEqual([...remote.capabilities], [...REMOTE_CAPABILITIES]);
  assert.equal(remote.can("textureFirst"), false);
  assert.equal(ss.studySourceDrawsStoredImage(remote), false);
  for (const capability of remote.capabilities) assert.ok(DVStudySource.CAPABILITIES.includes(capability), capability);

  const local = DVStudySource.create("wasm", { files: [], createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm))) });
  assert.equal(local.kind, "wasm");
  local.close();
  inner.close();
});

test("remote-capable source drives gated paths", async (t) => {
  await t.test("a CT pane asks studies.render before studies.imageTexture (no textureFirst)", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner);
    const asked = recorded(remote);
    const { pane } = await loadPane(remote, { seriesNumber: 1 });
    await pane._renderCurrentSeriesImage();
    await settle(asked, (a) => a.includes("studies.imageTexture"));
    const panes = asked().filter((a) => a === "studies.render" || a === "studies.imageTexture");
    assert.deepEqual(panes.slice(0, 2), ["studies.render", "studies.imageTexture"]);
    inner.close();
  });

  // A pane over a source whose lossy render is held; `shown` collects what the pane paints, `drawn` the images asked for.
  async function heldPane({ opfs = null, gpu = false } = {}) {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner);
    const renders = [];
    let release;
    let held = new Promise((resolve) => { release = resolve; });
    const request = remote.wsRequest.bind(remote);
    remote.wsRequest = (action, payload, opts) => {
      if (action !== "studies.render") return request(action, payload, opts);
      renders.push(payload.sopInstanceUID);
      const pending = request(action, payload, opts);
      const late = held.then(() => pending);
      late.requestId = pending.requestId;
      return late;
    };
    const { pane, store } = await loadPane(remote, { seriesNumber: 1, gpu, mpr: true, opfs });
    const shown = [];
    pane.setViewerImageSource = (src) => shown.push(src);
    const unhold = () => { release(); held = Promise.resolve(); };
    const settleHold = () => { held = Promise.resolve(); };
    return { inner, pane, store, shown, renders, unhold, settleHold };
  }
  // A browser cache with a picture for every frame, its reads held until release().
  function heldOpfs() {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const opfs = {
      reads: 0,
      release,
      get: async () => {
        opfs.reads += 1;
        await gate;
        return { dataBytes: new Uint8Array([1, 2, 3]), mimeType: "image/jpeg", windowCenter: 1, windowWidth: 2, overlays: [], selectedOverlayIndex: 0 };
      },
      set: async () => {},
    };
    return opfs;
  }

  await t.test("a late studies.render answer after the pane went into MPR or 3D shows nothing and leaves the window alone; leaving MPR draws the slice then current", async () => {
    const { inner, pane, shown, renders, unhold } = await heldPane();
    const first = pane._renderCurrentSeriesImage();
    await waitFor(() => renders.length > 0, "the render request");
    pane.mprController.active = true; // the pane went into MPR or 3D while the render was on its way
    pane.currentWindowCenter = 12345;
    pane.currentWindowWidth = 54321;
    unhold();
    await first;
    assert.deepEqual(shown, [], "the late picture stays off the MPR canvas");
    assert.deepEqual([pane.currentWindowCenter, pane.currentWindowWidth], [12345, 54321], "MPR's window is not overwritten by the 2D one");
    // The reader leaves MPR, having moved the slice meanwhile: deactivate() draws the current one.
    delete pane.isCurrentImageSelection;
    pane.selectedSeriesImageIndex = 2;
    const sop = pane.getSelectedImageInstance().sopInstanceUID;
    pane.mprController.deactivate();
    await waitFor(() => shown.length > 0, "the current slice's picture");
    assert.equal(shown.length, 1);
    assert.equal(renders.at(-1), sop, "the slice that is current now");
    inner.close();
  });

  await t.test("the memory-cache landing paints nothing while MPR or 3D is active", async () => {
    const { inner, pane, shown, renders, settleHold } = await heldPane();
    settleHold();
    await pane._renderCurrentSeriesImage(); // fills the memory cache
    assert.equal(shown.length, 1);
    pane.mprController.active = true;
    await pane._renderCurrentSeriesImage();
    assert.equal(shown.length, 1, "the cached picture stays off the MPR canvas");
    assert.equal(renders.length, 1);
    pane.mprController.active = false;
    await pane._renderCurrentSeriesImage();
    assert.equal(shown.length, 2);
    inner.close();
  });

  await t.test("the OPFS landing paints nothing while MPR or 3D is active", async () => {
    const opfs = heldOpfs();
    const { inner, pane, shown } = await heldPane({ opfs });
    const render = pane._renderCurrentSeriesImage();
    await waitFor(() => opfs.reads > 0, "the cache read");
    pane.mprController.active = true;
    opfs.release();
    await render;
    assert.deepEqual(shown, []);
    inner.close();
  });

  // The reader changes the slice (MPR off) while a lossy picture is on its way: `held()` says that it is, `release()`
  // lets it land, and nothing of it may show - not the picture, not its window.
  async function changeSliceWhileHeld({ inner, pane, shown }, held, release) {
    delete pane.isCurrentImageSelection; // the real one
    const finished = [];
    pane.updateOverlayToolbar = () => finished.push("overlays");
    const late = pane._renderCurrentSeriesImage();
    await waitFor(held, "the held picture");
    assert.equal(pane.mprController.active, false);
    pane.selectedSeriesImageIndex = 2;
    Object.assign(pane, { currentWindowCenter: 12345, currentWindowWidth: 54321 });
    shown.length = 0;
    release();
    await late;
    assert.deepEqual(shown, [], "the picture of the slice left behind is not shown");
    assert.deepEqual(finished, []);
    assert.deepEqual([pane.currentWindowCenter, pane.currentWindowWidth], [12345, 54321]);
    inner.close();
  }

  await t.test("the slice changes while its studies.render answer is on its way: nothing of it shows", async () => {
    const held = await heldPane();
    await changeSliceWhileHeld(held, () => held.renders.length > 0, held.unhold);
  });

  await t.test("the slice changes while its picture is read from OPFS: nothing of it shows", async () => {
    const opfs = heldOpfs();
    await changeSliceWhileHeld(await heldPane({ opfs }), () => opfs.reads > 0, opfs.release);
  });

  await t.test("the slice changes before its picture in the memory cache is shown: nothing of it shows", async () => {
    const held = await heldPane({ gpu: true });
    const { pane } = held;
    held.settleHold();
    // The look for the image's texture in the browser's caches is what the memory cache waits for.
    let looks = 0;
    let release = null;
    pane._performGpuUpgrade = async (...args) => {
      if (args.at(-1).cacheOnly && release) { looks += 1; await release.gate; }
      return false;
    };
    await pane._renderCurrentSeriesImage(); // fills the memory cache
    assert.equal(held.shown.length, 1);
    assert.equal(held.renders.length, 1);
    release = {};
    release.gate = new Promise((resolve) => { release.open = resolve; });
    pane._freshSeriesSelection = true;
    await changeSliceWhileHeld(held, () => looks > 0, () => release.open());
    assert.equal(held.renders.length, 1, "it came from the memory cache");
  });

  // The viewer closes (the pane is destroyed) while a lossy picture is on its way: nothing of it is shown or said.
  for (const from of ["studies.render", "OPFS"]) {
    await t.test(`the pane goes while its picture from ${from} is on its way: nothing of it shows`, async () => {
      const opfs = from === "OPFS" ? heldOpfs() : null;
      const { inner, pane, shown, renders, unhold } = await heldPane({ opfs });
      const said = [];
      pane.updateOverlayToolbar = () => said.push("overlays");
      pane._setHud = () => said.push("hud");
      const asked = renders.length;
      const late = pane._renderCurrentSeriesImage();
      await waitFor(() => (opfs ? opfs.reads > 0 : renders.length > asked), "the held picture");
      pane.destroyed = true;
      unhold();
      if (opfs) opfs.release();
      await late;
      assert.deepEqual(shown, []);
      assert.deepEqual(said, []);
      if (opfs) assert.equal(renders.length, 0, "and nothing is asked for");
      inner.close();
    });
  }

  await t.test("the same pane over the WasmSource (textureFirst): the texture only, no render", async () => {
    const inner = await openWasm();
    const asked = recorded(inner);
    const { pane } = await loadPane(inner, { seriesNumber: 1 });
    await pane._renderCurrentSeriesImage();
    await settle(asked, (a) => a.includes("studies.imageTexture"));
    const panes = asked().filter((a) => a === "studies.render" || a === "studies.imageTexture");
    assert.equal(panes[0], "studies.imageTexture");
    assert.ok(!panes.includes("studies.render"), "no lossy render");
    inner.close();
  });

  await t.test("MPR opened without mprVolumeTexture asks studies.mprReformat", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    assert.equal(remote.can("mprVolumeTexture"), false);
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true });
    const before = remote.actions().length;
    assert.equal(await pane.mprController.activate("coronal"), true);
    const mprAsked = remote.actions().slice(before);
    assert.deepEqual(mprAsked.filter((a) => a.startsWith("studies.mpr")), ["studies.mprReformat"]);
    assert.ok(!mprAsked.includes("studies.mprVolumeTexture"));
    pane.mprController.deactivate();
    inner.close();
  });

  // A plane the source refuses: the pane never stays in MPR labelled with a view it cannot draw.
  await t.test("MPR whose first plane is refused (VOLUME_UNSUPPORTED): back to the stack, the series marked, the reason shown", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    remote._reformat = async () => {
      const error = new Error("inconsistent slice geometry: slice positions drift 9 pixels within the slice plane");
      error.code = "VOLUME_UNSUPPORTED";
      throw error;
    };
    const statuses = [];
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true, statuses });
    const MprController = pane.mprController.constructor;
    assert.equal(MprController.isMprAvailable(pane.selectedSeries, pane.findInstanceMetadataBySop), true);
    assert.equal(await pane.mprController.activate("coronal"), false);
    assert.equal(pane.mprController.active, false);
    assert.equal(MprController.isMprAvailable(pane.selectedSeries, pane.findInstanceMetadataBySop), false, "MPR no longer offered");
    assert.match(statuses.at(-1), /^MPR is not available for this series: inconsistent slice geometry/);
    assert.ok(!remote.actions().includes("studies.mprVolumeTexture"));
    inner.close();
  });

  await t.test("MPR whose first plane fails (not a refusal): back to the stack, the series still offered", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    remote._reformat = async () => {
      throw new Error("the source went away");
    };
    const statuses = [];
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true, statuses });
    assert.equal(await pane.mprController.activate("sagittal"), false);
    assert.equal(pane.mprController.active, false);
    assert.equal(pane.mprController.constructor.isMprAvailable(pane.selectedSeries, pane.findInstanceMetadataBySop), true);
    assert.match(statuses.at(-1), /^MPR could not load this series' volume: the source went away/);
    inner.close();
  });

  // I1: the series changes while the first plane is built: the new series is not hidden, the old build's failure is not
  // reported against it.
  await t.test("a series switch while MPR builds clears the awaiting state; the old build's late failure says nothing", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    let fail;
    remote._reformat = () => new Promise((resolve, reject) => (fail = reject));
    const statuses = [];
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true, statuses });
    const activating = pane.mprController.activate("coronal");
    await waitFor(() => fail, "the first plane's request");
    assert.ok(pane.$root.hasClass("mpr-awaiting-plane"), "hidden while the first plane builds");
    for (const fn of ["clearPresentationStateAnnotations", "setCrosshairOverlay", "_hidePixelProbe", "_hidePdfDocument"]) pane[fn] = () => {};
    pane.clearViewport();
    assert.ok(!pane.$root.hasClass("mpr-awaiting-plane"), "the next series is not hidden");
    assert.equal(pane.mprController.buildingVolume, false);
    const before = statuses.length;
    fail(new Error("the source went away"));
    await activating;
    assert.deepEqual(statuses.slice(before), [], "nothing reported against the new series");
    inner.close();
  });

  // I3: with the server reformat, a plane's labels change when the plane arrives; a later failure leaves MPR.
  await t.test("server-tier MPR: labels follow the drawn plane; a failed reformat after the first plane goes back to the stack", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    const reformat = remote._reformat.bind(remote);
    let gate = null;
    let failNext = false;
    remote._reformat = async (payload) => {
      if (gate) await gate;
      if (failNext) throw new Error("the source went away");
      return reformat(payload);
    };
    const statuses = [];
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true, statuses });
    const m = pane.mprController;
    assert.equal(await m.activate("axial"), true);
    const axial = m.getOrientationLabels();
    let open;
    gate = new Promise((r) => (open = r));
    m.setView("sagittal");
    assert.deepEqual(m.getOrientationLabels(), axial, "the axial plane is still drawn: its labels");
    open();
    gate = null;
    for (let i = 0; i < 200 && JSON.stringify(m.getOrientationLabels()) === JSON.stringify(axial); i += 1) await new Promise((r) => setTimeout(r, 5));
    const sagittal = m.getOrientationLabels();
    assert.notDeepEqual(sagittal, axial, "the sagittal plane arrived: its labels");
    failNext = true;
    m.setView("coronal");
    for (let i = 0; i < 200 && m.active; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(m.active, false, "back to the stack");
    assert.match(statuses.at(-1), /the source went away/);
    inner.close();
  });

  // I2: 3D shows no labels until the volume draws; a refused volume goes back to the stack.
  await t.test("3D entry hides the pane until the volume draws; a refused volume goes back to the stack", async () => {
    const inner = await openWasm();
    const statuses = [];
    const { pane } = await loadPane(inner, { seriesNumber: 6, mpr: true, vr: true, statuses });
    const m = pane.mprController;
    let hiddenWhileLoading = null;
    m._loadGpuVolume = async () => {
      hiddenWhileLoading = pane.$root.hasClass("mpr-awaiting-plane");
      const error = new Error("inconsistent slice geometry: drift");
      error.code = "VOLUME_UNSUPPORTED";
      throw error;
    };
    assert.equal(await m.activate("3d"), false);
    assert.equal(hiddenWhileLoading, true, "the stack frame is hidden under the 3D labels while the volume builds");
    assert.equal(m.active, false);
    assert.ok(!pane.$root.hasClass("mpr-awaiting-plane"));
    assert.match(statuses.join("\n"), /3D is not available for this series: inconsistent slice geometry/);
    inner.close();
  });

  // N4: a downsampled 3D volume still on the GPU when the series changes is never drawn under the next series.
  await t.test("3D on the next series never draws the previous series' downsampled volume", async () => {
    const inner = await openWasm();
    const { pane, entry } = await loadPane(inner, { seriesNumber: 1, mpr: true, vr: true });
    const m = pane.mprController;
    // Series 1 in 3D, its downsampled first frame on the GPU, the full volume still loading.
    Object.assign(m, { active: true, currentView: "3d", gpuMode: true, _coarseVolume: true, _fullVolumeLoad: new Promise(() => {}) });
    m.gpuRenderer = { volumeMeta: { width: 32, height: 32, depth: 3 }, resize() {}, dispose() {} };
    const events = [];
    m._drawGpuVolume = () => events.push("draw");
    m._loadGpuVolume = async (series) => {
      events.push(`load ${series.seriesInstanceUID}`);
      return null;
    };
    m._showDownsampledFirstFrame = async () => false;
    for (const fn of ["clearPresentationStateAnnotations", "setCrosshairOverlay", "_hidePixelProbe", "_hidePdfDocument"]) pane[fn] = () => {};
    pane.clearViewport();
    const next = entry.seriesList.find((x) => String(x.seriesNumber) === "6");
    pane.selectedSeries = next;
    pane.seriesIndex = entry.seriesList.indexOf(next);
    await m.activate("3d");
    assert.ok(events.length > 0 && events[0] === `load ${next.seriesInstanceUID}`, `the new series' volume is loaded first, not drawn from the old one: ${events.join(", ")}`);
    assert.ok(!events.includes("draw"), "the old volume is never drawn");
    inner.close();
  });

  // N5: a volume whose upload finishes after the series changed is not drawn over the next series.
  await t.test("a GPU volume upload that lands after a series switch draws nothing", async () => {
    const inner = await openWasm();
    const { pane } = await loadPane(inner, { seriesNumber: 6, mpr: true });
    const m = pane.mprController;
    let release;
    let uploading = false;
    const renderer = {
      volumeMeta: null,
      async uploadVolumeTexture() {
        uploading = true;
        await new Promise((r) => (release = r));
        this.volumeMeta = { width: 64, height: 64, depth: 8, lossless: true, defaultWindowCenter: 40, defaultWindowWidth: 400 };
        return this.volumeMeta;
      },
      resize() {},
    };
    m.ensureGpuRenderer = () => renderer;
    m.adoptSharedGpuTexture = async () => null;
    m._getCachedGpuVolumeTexture = async () => ({ meta: {}, dataBytes: new Uint8Array(1) });
    const drawn = [];
    m._drawGpuPlane = () => drawn.push("plane");
    let hud = 0;
    pane.updateQualityHud = () => (hud += 1);
    m.active = true;
    const loading = m._loadGpuVolume(pane.selectedSeries);
    await waitFor(() => uploading, "the upload to start");
    assert.ok(uploading, "the upload started");
    for (const fn of ["clearPresentationStateAnnotations", "setCrosshairOverlay", "_hidePixelProbe", "_hidePdfDocument"]) pane[fn] = () => {};
    pane.clearViewport();
    hud = 0; // clearing the pane resets it
    release();
    await loading;
    assert.deepEqual(drawn, [], "nothing drawn over the next series");
    assert.equal(m.gpuMode, false, "the pane is not put in GPU mode");
    assert.equal(hud, 0, "the quality HUD is not changed");
    inner.close();
  });

  // m5: a server plane that arrives once the pane draws its planes on the GPU is dropped (the GPU plane is newer).
  await t.test("a server reformat answered after the GPU volume landed does not replace the GPU plane", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    const reformat = remote._reformat.bind(remote);
    let gate = null;
    remote._reformat = async (payload) => {
      if (gate) await gate;
      return reformat(payload);
    };
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true });
    const m = pane.mprController;
    assert.equal(await m.activate("axial"), true);
    const painted = [];
    pane.setViewerImageSource = (url) => painted.push(url);
    let open;
    gate = new Promise((r) => (open = r));
    let answered = false;
    const asked = m._requestReformat({ interpolation: "trilinear", settled: true }).then(() => (answered = true));
    m.gpuMode = true; // the GPU volume landed meanwhile and drew the plane
    open();
    await asked;
    assert.ok(answered);
    assert.deepEqual(painted, [], "the late server plane is not painted over the GPU one");
    m.gpuMode = false;
    m.deactivate();
    inner.close();
  });

  // m4: with the server reformat, the HUD's view and depth and the cube's depth describe the plane drawn, not the one
  // asked for, until it arrives.
  await t.test("server-tier MPR: the HUD view and depth follow the drawn plane", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    const reformat = remote._reformat.bind(remote);
    let gate = null;
    remote._reformat = async (payload) => {
      if (gate) await gate;
      return reformat(payload);
    };
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true });
    const m = pane.mprController;
    assert.equal(await m.activate("axial"), true);
    let subtitle = null;
    const find = pane.$root.find;
    pane.$root.find = (sel) => (sel === ".hud-subtitle" ? { text: (t) => (subtitle = t), attr: () => undefined } : find(sel));
    pane._renderMeasurements = () => {};
    delete pane._updateMprDepthHud; // the real one (the harness stubs it)
    const depthShown = m.getDepthPosition({ shown: true }).percent;
    const cubeAt = [];
    pane.orientationCube = { render: (r, c, fraction) => cubeAt.push(fraction), hide() {} };
    let open;
    gate = new Promise((r) => (open = r));
    m.setDepthFromFraction(0.95);
    assert.equal(m.getDepthPosition({ shown: true }).percent, depthShown, "the depth of the plane still drawn");
    assert.ok(Math.abs(cubeAt.at(-1) - ((depthShown / 100) * 2 - 1)) < 1e-9, "the cube at the drawn plane's depth");
    m.setView("sagittal");
    assert.equal(subtitle, "Axial", "the HUD names the plane still drawn");
    open();
    gate = null;
    for (let i = 0; i < 200 && m.labelView() !== "sagittal"; i += 1) await new Promise((r) => setTimeout(r, 5));
    pane._updateMprDepthHud();
    assert.equal(subtitle, "Sagittal");
    m.deactivate();
    inner.close();
  });

  // m4: leaving 3D for a plane the server draws: the 3D render is hidden until that plane arrives.
  await t.test("3D to a server plane: the pane is hidden until the plane arrives", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    const reformat = remote._reformat.bind(remote);
    let gate = null;
    remote._reformat = async (payload) => {
      if (gate) await gate;
      return reformat(payload);
    };
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true, vr: true });
    const m = pane.mprController;
    assert.equal(await m.activate("axial"), true);
    // As if 3D showed a downsampled volume (the full one still loading).
    Object.assign(m, { currentView: "3d", gpuMode: true, _coarseVolume: true });
    let open;
    gate = new Promise((r) => (open = r));
    m.setView("coronal");
    assert.ok(pane.$root.hasClass("mpr-awaiting-plane"), "the 3D render is hidden while the plane is built");
    open();
    gate = null;
    for (let i = 0; i < 200 && pane.$root.hasClass("mpr-awaiting-plane"); i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.ok(!pane.$root.hasClass("mpr-awaiting-plane"), "shown once the plane arrived");
    assert.equal(m.labelView(), "coronal");
    m.deactivate();
    inner.close();
  });

  // B: the renderer holds one volume: an old series' upload that finishes after the switch never becomes the drawn volume.
  await t.test("an old series' volume upload finishing after a switch never replaces or draws over the new series' volume", async () => {
    const inner = await openWasm();
    const { pane, entry } = await loadPane(inner, { seriesNumber: 6, mpr: true });
    const m = pane.mprController;
    const oldSeries = pane.selectedSeries;
    const newSeries = entry.seriesList.find((x) => String(x.seriesNumber) === "1");
    let release;
    let uploading = false;
    const renderer = {
      volumeMeta: null,
      drawn: [],
      // One slot, as GpuVolumeRenderer: an upload binds its volume unless the caller no longer wants it.
      async uploadVolumeTexture(meta, bytes, { isWanted } = {}) {
        uploading = true;
        await new Promise((r) => (release = r));
        if (isWanted && !isWanted()) return null;
        this.volumeMeta = { ...meta };
        return this.volumeMeta;
      },
      drawPlane() {
        this.drawn.push(this.volumeMeta.series);
      },
      resize() {},
    };
    m.gpuRenderer = renderer;
    m.ensureGpuRenderer = () => renderer;
    m.adoptSharedGpuTexture = async () => null;
    m._getCachedGpuVolumeTexture = async (key, series) => ({ meta: { series: series.seriesInstanceUID, width: 8, height: 8, depth: 8 }, dataBytes: new Uint8Array(1) });
    pane.showGpuCanvas = () => {};
    m.active = true;
    const loadingOld = m._loadGpuVolume(oldSeries);
    await waitFor(() => uploading, "the upload to start");
    assert.ok(uploading);
    for (const fn of ["clearPresentationStateAnnotations", "setCrosshairOverlay", "_hidePixelProbe", "_hidePdfDocument"]) pane[fn] = () => {};
    pane.clearViewport();
    // The new series is selected and its volume is in the renderer (another pane's, adopted at once).
    pane.selectedSeries = newSeries;
    Object.assign(m, { active: true, gpuMode: true, _residentVolumeSeriesUid: newSeries.seriesInstanceUID });
    renderer.volumeMeta = { series: newSeries.seriesInstanceUID };
    release();
    await loadingOld;
    assert.equal(renderer.volumeMeta.series, newSeries.seriesInstanceUID, "the old upload did not replace the new series' volume");
    m._drawGpuPlane(); // the next wheel / rotate
    assert.deepEqual(renderer.drawn, [newSeries.seriesInstanceUID]);
    // And should the old series' volume be in the slot anyway, it is never drawn under the new series: reloaded.
    renderer.volumeMeta = { series: oldSeries.seriesInstanceUID };
    m._residentVolumeSeriesUid = oldSeries.seriesInstanceUID;
    const reloads = [];
    m._loadGpuVolume = async (series) => {
      reloads.push(series.seriesInstanceUID);
      return null;
    };
    m._drawGpuPlane();
    assert.deepEqual(renderer.drawn, [newSeries.seriesInstanceUID], "the old volume is not drawn");
    assert.deepEqual(reloads, [newSeries.seriesInstanceUID], "the new series' volume is loaded instead");
    inner.close();
  });

  // A reload of the selected series' volume that fails is not retried on every draw: after a few seconds, or on the
  // next explicit action (a view change).
  await t.test("a failing volume reload backs off instead of retrying on every interaction", async () => {
    const inner = await openWasm();
    const { pane, entry } = await loadPane(inner, { seriesNumber: 6, mpr: true });
    const m = pane.mprController;
    const other = entry.seriesList.find((x) => String(x.seriesNumber) === "1");
    m.gpuRenderer = { volumeMeta: { series: other.seriesInstanceUID }, drawPlane() {}, resize() {} };
    Object.assign(m, { active: true, gpuMode: true, _residentVolumeSeriesUid: other.seriesInstanceUID });
    let loads = 0;
    m._loadGpuVolume = async () => {
      loads += 1;
      throw new Error("the source went away");
    };
    m._drawGpuPlane();
    for (let i = 0; i < 5; i += 1) await tick();
    assert.equal(loads, 1);
    m._drawGpuPlane();
    m._drawGpuPlane();
    for (let i = 0; i < 5; i += 1) await tick();
    assert.equal(loads, 1, "no retry per interaction");
    m._volumeReloadFailedAt -= 60000; // a while later
    m._drawGpuPlane();
    for (let i = 0; i < 5; i += 1) await tick();
    assert.equal(loads, 2, "retried after the back-off");
    m._drawGpuPlane();
    for (let i = 0; i < 5; i += 1) await tick();
    assert.equal(loads, 2);
    m._clearVolumeReloadBackoff(); // what an explicit action (a view change) does
    m._drawGpuPlane();
    for (let i = 0; i < 5; i += 1) await tick();
    assert.equal(loads, 3, "retried on the next explicit action");
    m.active = false;
    inner.close();
  });

  // CodeRabbit 4903411855: a series switch during activation's cache lookup: the old activation sets nothing again.
  await t.test("a series switch during MPR activation's cache lookup leaves the next series visible", async () => {
    const inner = await openWasm();
    const { pane } = await loadPane(inner, { seriesNumber: 6, mpr: true });
    const m = pane.mprController;
    let release;
    let looking = false;
    m._loadGpuVolume = async (series, { cacheOnly } = {}) => {
      if (cacheOnly) {
        looking = true;
        await new Promise((r) => (release = r));
      }
      return null;
    };
    m._requestReformat = async () => {};
    const activating = m.activate("coronal");
    await waitFor(() => looking, "the cache look-up to start");
    assert.ok(looking);
    for (const fn of ["clearPresentationStateAnnotations", "setCrosshairOverlay", "_hidePixelProbe", "_hidePdfDocument"]) pane[fn] = () => {};
    pane.clearViewport();
    release();
    await activating;
    assert.ok(!pane.$root.hasClass("mpr-awaiting-plane"), "the next series is not hidden");
    assert.equal(m.buildingVolume, false);
    inner.close();
  });

  // CodeRabbit 4903411857: the GPU volume landing while a server plane is pending: the labels follow the GPU plane.
  await t.test("the GPU volume landing after a view change refreshes the plane's labels and HUD", async () => {
    const inner = await openWasm();
    const remote = new FakeRemoteSource(inner, { without: ["mprVolumeTexture"] });
    const reformat = remote._reformat.bind(remote);
    let gate = null;
    remote._reformat = async (payload) => {
      if (gate) await gate;
      return reformat(payload);
    };
    const { pane } = await loadPane(remote, { seriesNumber: 6, mpr: true });
    const m = pane.mprController;
    assert.equal(await m.activate("axial"), true);
    gate = new Promise(() => {}); // the sagittal plane never comes from the server
    m.setView("sagittal");
    let hud = 0;
    pane._updateOrientationHud = () => (hud += 1);
    const renderer = { volumeMeta: null, resize() {}, drawPlane() {} };
    m.ensureGpuRenderer = () => renderer;
    pane.showGpuCanvas = () => {};
    await m._applyGpuVolumeTexture(pane.selectedSeries, { adopted: { width: 8, height: 8, depth: 8, lossless: true } });
    assert.equal(m.labelView(), "sagittal");
    assert.ok(hud > 0, "the labels were redrawn for the GPU plane");
    m.gpuMode = false;
    m.deactivate();
    inner.close();
  });

  await t.test("a source with neither the GPU volume nor mprReformat never enters MPR", async () => {
    const inner = await openWasm();
    const asked = recorded(inner);
    const statuses = [];
    const { pane } = await loadPane(inner, { seriesNumber: 6, mpr: true, gpu: false, statuses });
    assert.equal(await pane.mprController.activate("coronal"), false);
    assert.equal(pane.mprController.active, false);
    assert.ok(!asked().some((a) => a.startsWith("studies.mpr")));
    assert.match(statuses.at(-1), /^MPR needs GPU rendering/);
    inner.close();
  });

  await t.test("a source without mprReformat (the WasmSource) never asks it", async () => {
    const inner = await openWasm();
    const asked = recorded(inner);
    const { pane } = await loadPane(inner, { seriesNumber: 6, mpr: true });
    await pane.mprController.activate("coronal");
    assert.ok(!asked().includes("studies.mprReformat"));
    pane.mprController.deactivate();
    inner.close();
  });
});

// The save hooks (src/viewer/hooks.js): measurement-save.js and key-images.js hand every change to DVHooks, no-ops by
// default, which a host or a later phase replaces.
test("save hooks: DVHooks.onMeasurementsChanged gets the user's records on every change; both hooks are no-ops by default", () => {
  const hooks = require("../src/viewer/hooks.js");
  assert.equal(globalThis.DVHooks, hooks);
  assert.equal(typeof hooks.onMeasurementsChanged, "function");
  assert.equal(typeof hooks.onKeyImagesChanged, "function");
  assert.equal(hooks.onMeasurementsChanged([]), undefined);
  assert.equal(hooks.onKeyImagesChanged([]), undefined);

  const Measurements = require("../src/viewer/measurements.js");
  const MeasurementSave = require("../src/viewer/measurement-save.js");
  const measurementStore = new Measurements.MeasurementStore();
  const studyStore = { getMeasurementStore: () => measurementStore, getEntry: () => null };
  const calls = [];
  const original = hooks.onMeasurementsChanged;
  hooks.onMeasurementsChanged = (records) => calls.push(records);
  try {
    assert.equal(MeasurementSave.init({ studyUid: STUDY_A1, grid: null, studyStore }), true);
    const record = measurementStore.add({ type: "length", studyUid: STUDY_A1, seriesUid: "s", sopUid: "i", frame: 0, space: "image", points: [[0, 0], [10, 0]] });
    measurementStore.remove(record.id);
    assert.equal(calls.length, 2);
    assert.ok(Array.isArray(calls[0]));
    assert.deepEqual(calls[1], []);
  } finally {
    hooks.onMeasurementsChanged = original;
  }
});

// DVHooks as listener lists (src/viewer/hooks.js).
function freshHooks(preassigned) {
  const id = require.resolve("../src/viewer/hooks.js");
  delete require.cache[id];
  delete globalThis.DVHooks;
  if (preassigned) globalThis.DVHooks = preassigned;
  return require(id);
}

test("hooks: a throwing listener does not stop the others and is logged once", () => {
  const hooks = freshHooks();
  const seen = [];
  hooks.add("onKeyImagesChanged", () => { throw new Error("boom"); });
  hooks.add("onKeyImagesChanged", (x) => seen.push(["a", x]));
  hooks.onKeyImagesChanged = (x) => seen.push(["assigned", x]);
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a);
  try {
    hooks.call("onKeyImagesChanged", 7);
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.deepEqual(seen.map((s) => s[0]).sort(), ["a", "assigned"]);
});

test("hooks: off() removes a listener; reassigning keeps one assigned listener and the added ones", () => {
  const hooks = freshHooks();
  const seen = [];
  const off = hooks.add("onMeasurementsChanged", () => seen.push("added"));
  hooks.onMeasurementsChanged = () => seen.push("first");
  hooks.onMeasurementsChanged = () => seen.push("second");
  hooks.call("onMeasurementsChanged");
  assert.deepEqual(seen, ["second", "added"]);
  off();
  seen.length = 0;
  hooks.call("onMeasurementsChanged");
  assert.deepEqual(seen, ["second"]);
  hooks.onMeasurementsChanged = null;
  const read = hooks.onMeasurementsChanged;
  hooks.onMeasurementsChanged = read; // reading the dispatcher and restoring it does not recurse
  seen.length = 0;
  hooks.call("onMeasurementsChanged");
  assert.deepEqual(seen, []);
});

test("hooks: chaining the previous value runs each listener once, without recursion", () => {
  const hooks = freshHooks();
  const seen = [];
  hooks.add("onKeyImagesChanged", () => seen.push("added"));
  const prev = hooks.onKeyImagesChanged;
  hooks.onKeyImagesChanged = (x) => { prev(x); seen.push("mine"); };
  hooks.call("onKeyImagesChanged", 1);
  assert.deepEqual(seen.sort(), ["added", "mine"]);
  const prev2 = hooks.onKeyImagesChanged;
  hooks.onKeyImagesChanged = (x) => { prev2(x); seen.push("outer"); };
  seen.length = 0;
  hooks.call("onKeyImagesChanged", 1);
  assert.equal(seen.filter((x) => x === "added").length, 1);
  assert.equal(seen.filter((x) => x === "outer").length, 1);
  assert.equal(seen.filter((x) => x === "mine").length, 1);
});

test("hooks: a function assigned before the script ran is adopted", () => {
  const seen = [];
  const hooks = freshHooks({ onKeyImagesChanged: (x) => seen.push(x) });
  hooks.call("onKeyImagesChanged", 1);
  assert.deepEqual(seen, [1]);
});

// start()'s sink and identity wiring, in a vm context with a fake window.
function startContext({ shellResult, sinks, blockedStorage = false }) {
  const stubClass = function () {};
  const ctx = {
    document: { getElementById: () => null, readyState: "complete" },
    DV_AUTOSTART: false,
    console,
    WebGL2RenderingContext: stubClass,
    WebAssembly: {},
    Blob: stubClass,
    URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    Worker: class { constructor(url, o) { void o.type; } terminate() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    DV: { setStatusText() {}, wirePage: () => () => {}, startViewer: () => () => [], SessionEvents: require("../src/viewer/session-events.js").SessionEvents },
    DVLocalShell: { open: () => ({ opened: Promise.resolve(shellResult), close() {} }) },
    DVSinks: sinks,
    DVIdentity: require("../src/viewer/identity.js"),
    performance,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  if (blockedStorage) {
    // Cookies off or a sandboxed iframe: reading window.localStorage throws a SecurityError. Defined inside the context (an
    // accessor on the sandbox object itself is not kept by vm).
    delete ctx.localStorage;
    vm.runInContext('window = globalThis; Object.defineProperty(globalThis, "localStorage", { get() { const e = new Error("The operation is insecure."); e.name = "SecurityError"; throw e; } });', ctx);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/start.js"), "utf8"), ctx);
  return ctx;
}

// The real DVSinks (an ES module); the context's window can write files (FileSystemFileHandle.createWritable).
let sinkStubs;
test.before(async () => {
  const S = await import(path.join(__dirname, "../src/core/sinks/index.js"));
  const real = S.defaultSinkFor;
  sinkStubs = { defaultSinkFor: (provider, win) => real(provider, { FileSystemFileHandle: { prototype: { createWritable() {} } }, document: win.document }) };
});
const hostSource = { wsRequest() {}, studies: () => [] };

test("default sink: an opened provider with a directory handle gives the directory sink", async () => {
  const ctx = startContext({ shellResult: { source: {}, studyUid: "1.2", provider: { directoryHandle: {} } }, sinks: sinkStubs });
  const session = await ctx.DV.DcmnormViewer.start({});
  await session.opened;
  assert.equal(ctx.DV.DcmnormViewer.sink().kind, "directory");
  assert.ok(ctx.DV.DcmnormViewer.identity() && typeof ctx.DV.DcmnormViewer.identity().current === "function");
  await session.close();
});

test("default sink: sink null is none, a host sink is returned as is", async () => {
  const shellResult = { source: {}, studyUid: "1.2", provider: { directoryHandle: {} } };
  let ctx = startContext({ shellResult, sinks: sinkStubs });
  let session = await ctx.DV.DcmnormViewer.start({ sink: null });
  await session.opened;
  assert.equal(ctx.DV.DcmnormViewer.sink(), null);
  await session.close();

  ctx = startContext({ shellResult, sinks: sinkStubs });
  const mine = { kind: "mine" };
  session = await ctx.DV.DcmnormViewer.start({ sink: mine });
  await session.opened;
  assert.equal(ctx.DV.DcmnormViewer.sink(), mine);
  await session.close();
});

test("a host source without a sink has none", async () => {
  const ctx = startContext({ shellResult: { source: hostSource, studyUid: "1.2", provider: null }, sinks: sinkStubs });
  const session = await ctx.DV.DcmnormViewer.start({ source: hostSource });
  await session.opened;
  assert.equal(ctx.DV.DcmnormViewer.sink(), null);
  await session.close();
});

test("identity(): the host's plugin when given", async () => {
  const ctx = startContext({ shellResult: { source: {}, studyUid: "1.2", provider: null }, sinks: sinkStubs });
  const mine = { current: () => ({ name: "H" }) };
  const session = await ctx.DV.DcmnormViewer.start({ plugins: { identity: mine } });
  assert.equal(ctx.DV.DcmnormViewer.identity(), mine);
  await session.close();
});

test("blocked localStorage: start() still opens the study; the local identity just has no stored name", async () => {
  const ctx = startContext({ shellResult: { source: {}, studyUid: "1.2", provider: { directoryHandle: {} } }, sinks: sinkStubs, blockedStorage: true });
  assert.throws(() => vm.runInContext("window.localStorage", ctx), /insecure/);
  const session = await ctx.DV.DcmnormViewer.start({});
  assert.equal((await session.opened).studyUid, "1.2");
  const identity = ctx.DV.DcmnormViewer.identity();
  assert.equal(identity.current(), null);
  assert.doesNotThrow(() => identity.set("Ana"));
  assert.equal(ctx.DV.DcmnormViewer.sink().kind, "directory");
  await session.close();
});

// openStudy of start(): `log` is what happens, in order; gates[uid] holds a study's opening, blank the old one's windows.
function studies() {
  const log = [];
  const gates = {};
  const heldBy = { blank: null };
  const ctx = startContext({ shellResult: null, sinks: sinkStubs });
  const sources = {};
  ctx.DVStudySource = {
    create: (name, { studyUid }) => {
      const heard = [];
      return (sources[studyUid] = { uid: studyUid, wsRequest() {}, studies: () => [], on: (event, fn) => heard.push(fn), revoke: (reason) => heard.forEach((fn) => fn({ reason })), close: () => log.push(`source ${studyUid} closed`) });
    },
  };
  ctx.DVLocalShell = {
    open: ({ source, studyUid }) => ({
      opened: Promise.resolve(gates[studyUid]).then(() => ({ source, studyUid, provider: null })),
      close: () => log.push(`shell ${studyUid} closed`),
    }),
  };
  ctx.DV.startViewer = (source, uid, { left }) => {
    log.push(`viewer ${uid}${left ? ` with the windows of ${left.of}` : ""}`);
    const teardown = () => {
      log.push(`viewer ${uid} closed`);
      return { of: uid, blanked: () => Promise.resolve(heldBy.blank).then(() => log.push("windows blank")), close() {}, list: () => [] };
    };
    return Object.assign(teardown, { laidOut: Promise.resolve(), layout: { get: () => uid, set: () => uid }, surfaces: { blank: () => log.push(`${uid} blanked`), list: () => [], closeAll() {} } });
  };
  return { ctx, log, gates, sources, heldBy };
}
const inOrder = (error) => `${error.name}: ${error.message}`;

test("openStudy: the old study is gone before the next one is begun, which waits for the windows and the host's listeners", async () => {
  const { ctx, log, heldBy } = studies();
  const revoked = [];
  const session = await ctx.DV.DcmnormViewer.start({ storage: {}, studyUid: "1", renew: () => log.push("markup"), onRevoked: (reason) => revoked.push(reason) });
  await session.opened;
  let blank;
  heldBy.blank = new Promise((resolve) => (blank = resolve));
  session.on("study-opening", ({ study }) => log.push(`told ${study}`));
  await new Promise((resolve) => setTimeout(resolve, 5));
  log.length = 0;
  const next = session.openStudy("2");
  assert.deepEqual(log, ["viewer 1 closed", "shell 1 closed", "markup"], "in the call itself");
  assert.deepEqual(session.layout.get().screens.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(log.slice(3), ["told 2"], "nothing is drawn while a window may show the old one");
  blank();
  assert.equal((await next).studyUid, "2");
  assert.deepEqual(log.slice(4), ["windows blank", "viewer 2 with the windows of 1"]);
  assert.equal(session.layout.get(), "2");
  await session.close();
});

test("openStudy: the last call wins, and what the others' storage still says is heard by nobody", async () => {
  const { ctx, log, gates, sources } = studies();
  const revoked = [];
  const session = await ctx.DV.DcmnormViewer.start({ storage: {}, studyUid: "1", onRevoked: (reason) => revoked.push(reason) });
  await session.opened;
  let late;
  gates[2] = new Promise((resolve) => (late = resolve));
  const second = session.openStudy("2").then(() => "opened", inOrder);
  const waiting = session.layout.set({}).then(() => "set", inOrder);
  const third = session.openStudy("3");
  assert.equal(await second, "AbortError: another study was opened instead");
  assert.match(await waiting, /^AbortError/);
  await third;
  late();
  sources[1].revoke("access");
  sources[2].revoke("access");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(!log.some((line) => line.startsWith("viewer 2")));
  assert.ok(log.includes("source 2 closed"));
  assert.deepEqual(revoked, []);
  sources[3].revoke("access");
  assert.deepEqual(revoked, ["access"]);
  await session.close();
  assert.match(await session.openStudy("4").catch(inOrder), /^AbortError/);
});

test("openStudy: the studies of a storage have the session's workers; a set that couldn't start is ended, then made anew", async () => {
  const { ctx, log } = studies();
  const sets = [];
  ctx.DVWasmStudySource = {
    createWorkers() {
      const n = sets.length + 1;
      const set = { n, started: n === 1 ? Promise.reject(new Error("no worker")) : Promise.resolve(), terminate: () => log.push(`workers ${n} ended`) };
      sets.push(set);
      return set;
    },
  };
  const create = ctx.DVStudySource.create;
  const pools = [];
  ctx.DVStudySource.create = (name, opts) => (pools.push(opts.pool && opts.pool.n), create(name, opts));
  const session = await ctx.DV.DcmnormViewer.start({ storage: {}, studyUid: "1" });
  await session.opened;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await session.openStudy("2");
  await session.openStudy("3");
  assert.deepEqual(pools, [1, 2, 2]);
  assert.deepEqual(log.filter((line) => line.startsWith("workers")), ["workers 1 ended"]);
  await session.close();
  assert.deepEqual(log.filter((line) => line.startsWith("workers")), ["workers 1 ended", "workers 2 ended"]);
});

test("openStudy: a study that can't be opened leaves the viewer without one, and the next call opens one", async () => {
  const { ctx, log, gates } = studies();
  const session = await ctx.DV.DcmnormViewer.start({ storage: {}, studyUid: "1" });
  await session.opened;
  gates[2] = Promise.reject(Object.assign(new Error("not yours"), { code: "DV_ACCESS_DENIED" }));
  assert.equal(await session.openStudy("2").catch((error) => error.code), "DV_ACCESS_DENIED");
  assert.ok(!log.includes("viewer 2"));
  assert.equal((await session.openStudy("3")).studyUid, "3");
  assert.equal(log.at(-1), "viewer 3 with the windows of 1");
  await session.close();
  const files = startContext({ shellResult: { source: hostSource, studyUid: "1.2", provider: null }, sinks: sinkStubs });
  const other = await files.DV.DcmnormViewer.start({ source: hostSource });
  assert.match(await other.openStudy("2").catch(inOrder), /^TypeError/);
  await other.close();
});
