"use strict";
// Run: cd viewer && node --test test/local-texture-first.test.js   a source holding the study's files (the local viewer's
// WasmSource, capability `textureFirst`) has each stored image drawn from its texture as the first and only paint - no
// lossy studies.render first, no settle upgrade after, no lossy prefetch; the render action only where the texture
// can't be drawn. Any other source (a remote one) keeps the lossy-first strategy unchanged.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ss = require("../src/viewer/study-store.js");
const { DV_SOURCE_CAPABILITIES, DV_LOCAL_ONLY_CAPABILITIES } = require("../src/viewer/study-source.js");
const { FakeRemoteSource } = require("./fake-remote-source.js");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const CT = "1.2.840.10008.5.1.4.1.1.2";
const ctImage = (sop, n, extra = {}) => ({
  SOPInstanceUID: sop, SeriesInstanceUID: "ct", SOPClassUID: CT, InstanceNumber: n, Rows: 512, Columns: 512,
  TransferSyntaxUID: "1.2.840.10008.1.2.1", ...extra,
});

// A source: `textureFirst` (the WasmSource's), `remote` (every remote capability, as a host's remote source), or `bare`
// (no can(): a test's fake socket). Every request is logged.
function makeSource(kind, { renderFails = false } = {}) {
  const requests = [];
  const caps = kind === "textureFirst" ? ["metadata", "render", "imageTexture", "imageStackTexture", "mprVolumeTexture", "textureFirst"] : DV_SOURCE_CAPABILITIES;
  let n = 0;
  const source = {
    wsReady: true,
    wsRequest(action, payload) {
      requests.push({ action, payload });
      const promise = renderFails ? Promise.reject(new Error("render failed")) : Promise.resolve({ dataBytes: new Uint8Array([1]), mimeType: "image/png", windowCenter: 40, windowWidth: 400 });
      promise.requestId = `r${++n}`;
      return promise;
    },
    cancel() {},
  };
  if (kind !== "bare") source.can = (capability) => caps.includes(capability);
  return { source, requests, renders: () => requests.filter((r) => r.action === "studies.render") };
}

async function loadPane({ kind = "textureFirst", mprEligible = true, overlay = false, instances = 3 } = {}) {
  const metadata = {
    StudyInstanceUID: "1.2",
    series: [{ SeriesInstanceUID: "ct", SeriesNumber: 1, Modality: "CT", instances: Array.from({ length: instances }, (_, i) => ctImage(`s${i}`, i + 1, overlay ? { OverlayRows: 512 } : {})) }],
  };
  const store = new ss.StudyStore({ wsReady: true, wsRequest: async () => ({ metadata }) }, { headless: true });
  const entry = await store.getOrLoadStudy("1.2");
  const src = makeSource(kind);
  store.source = src.source;
  const timers = [];
  const context = vm.createContext({
    DVPrivateTags: require("../src/viewer/private-tags.js"),
    DVSeriesParts: require("../src/core/viewer-core/series-parts.js"),
    console, setTimeout, clearTimeout, setImmediate, performance, Blob, Uint8Array,
    URL: { createObjectURL: () => "blob:frame", revokeObjectURL() {} },
    DV: {
      MprController: { isSeriesEligible: () => mprEligible, drawsImagesFromVolume: () => mprEligible },
      resolveGpuRenderMode: () => true,
      getGpuRenderModeOverride: () => null,
      vcColorPassthroughEligible: () => false,
      vcGetWindowLevelPresets: () => [],
      VC_WINDOW_LEVEL_AUTO_INDEX: -2,
      classifyDisplayQuality: (q) => q,
      isLossyTransferSyntax: () => false,
      lossySourceSyntax: () => null,
      opfsCache: { get: async () => null, set: async () => {} },
    },
  });
  for (const file of ["../src/viewer/study-store.js", "../src/viewer/viewport-controller.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  }
  const VC = context.DV.ViewportController;
  const pane = Object.create(VC.prototype);
  const upgrades = []; // _performGpuUpgrade calls: {sop, cacheOnly}
  const textures = []; // images drawn from their own texture (_renderCurrentSeriesImageViaGpu)
  const hud = [];
  const state = { textureFails: false };
  Object.assign(pane, {
    source: src.source,
    studyEntry: entry,
    studyStore: store,
    selectedSeries: entry.seriesList[0],
    seriesIndex: 0,
    selectedSeriesImageIndex: 0,
    selectedFrameIndex: 0,
    isActivePane: false,
    destroyed: false,
    viewerToolMode: "scroll",
    _freshSeriesSelection: true,
    _autoWindowCache: new Map(),
    _gpuFrameTextureKey: null,
    _stackTextureKey: null,
    overlayIndexOverride: undefined,
    mprController: { isResidentVolumeFor: () => false, gpuRenderer: null },
    win: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} },
    findInstanceMetadataBySop: (series, sop) => metadata.series[0].instances.find((i) => i.SOPInstanceUID === sop) || null,
    isCurrentImageSelection(series, sop, frame) {
      const current = this.getSelectedImageInstance();
      return !!current && current.sopInstanceUID === sop && this.selectedFrameIndex === frame;
    },
    isCurrentSeriesSelection: () => true,
    _performGpuUpgrade: async (selected, frame, wc, ww, ts, { cacheOnly = false } = {}) => {
      upgrades.push({ sop: selected.sopInstanceUID, cacheOnly });
      return false;
    },
    _renderCurrentSeriesImageViaGpu: async ({ selected }) => {
      if (state.textureFails) throw new Error("decode failed");
      textures.push(selected.sopInstanceUID);
      hud.push({ mode: "client", lossless: true });
      return true;
    },
    updateWindowLevelPresetToolbar() {}, _setHud() {}, setViewerToolMode() {}, _syncToolbarForToolMode() {},
    updateMultiframeControls() {}, updateViewerToolControls() {}, isWindowLevelToolAvailable: () => true,
    getViewportSize: () => ({ width: 512, height: 512 }),
    setViewerImageSource() { hud.push({ mode: "server" }); },
    applyPresentationStateVisualsForCurrentImage() {}, updateOverlayToolbar() {},
  });
  const scrollTo = async (index) => {
    pane.selectedSeriesImageIndex = index;
    await pane._renderCurrentSeriesImage();
  };
  return { pane, store, entry, src, timers, upgrades, textures, hud, state, scrollTo };
}

test("sources: only the WasmSource-style source draws stored images directly; remote and can()-less sources never", () => {
  assert.deepStrictEqual([...DV_LOCAL_ONLY_CAPABILITIES], ["textureFirst"]);
  assert.ok(!DV_SOURCE_CAPABILITIES.includes("textureFirst"));
  // A host's remote source (test/fake-remote-source.js stands in for it, registered as "remote").
  const remote = new FakeRemoteSource({ wsRequest() {}, on() {}, onRequestComplete() {}, cancel() {} });
  assert.strictEqual(remote.can("textureFirst"), false);
  assert.strictEqual(ss.studySourceDrawsStoredImage(remote), false);
  assert.strictEqual(ss.studySourceDrawsStoredImage({ wsRequest() {} }), false);
  assert.strictEqual(ss.studySourceDrawsStoredImage(null), false);
  assert.strictEqual(ss.studySourceDrawsStoredImage({ can: (c) => c === "textureFirst" }), true);
});

test("textureFirst: opening and scrolling a CT draws each image from its texture, no studies.render, no settle upgrade", async () => {
  const { pane, src, timers, upgrades, textures, hud, scrollTo } = await loadPane();
  await pane._renderCurrentSeriesImage();
  // The browser-cache check first (cacheOnly), then the series volume started in the background - once.
  assert.deepStrictEqual(upgrades, [{ sop: "s0", cacheOnly: true }, { sop: "s0", cacheOnly: false }]);
  assert.deepStrictEqual(textures, ["s0"]);
  await scrollTo(1);
  await scrollTo(2);
  await scrollTo(1);
  assert.deepStrictEqual(textures, ["s0", "s1", "s2", "s1"]);
  assert.strictEqual(upgrades.length, 2, "no upgrade per scroll step");
  assert.strictEqual(src.renders().length, 0, "no lossy render");
  assert.deepStrictEqual(timers, [], "no settle-timer upgrade");
  assert.ok(hud.every((q) => q.mode === "client" && q.lossless), "the HUD never shows a server (lossy) render");
  assert.strictEqual(pane._freshSeriesSelection, false);
});

test("textureFirst: a single image has no series texture to start; it is drawn from its own", async () => {
  const { pane, src, upgrades, textures } = await loadPane({ mprEligible: false, instances: 1 });
  await pane._renderCurrentSeriesImage();
  assert.deepStrictEqual(upgrades, [{ sop: "s0", cacheOnly: true }]);
  assert.deepStrictEqual(textures, ["s0"]);
  assert.strictEqual(src.renders().length, 0);
});

test("textureFirst: a texture that fails is rendered with the render action (once: then from memory), and no GPU upgrade follows", async () => {
  const { pane, src, timers, upgrades, state } = await loadPane();
  state.textureFails = true;
  const warn = console.warn;
  console.warn = () => {};
  try {
    await pane._renderCurrentSeriesImage();
    await pane._renderCurrentSeriesImage();
  } finally {
    console.warn = warn;
  }
  assert.strictEqual(src.renders().length, 1);
  // Only the open's cacheOnly check and its background series texture: nothing dispatched after the renders.
  assert.deepStrictEqual(upgrades.map((u) => u.cacheOnly), [true, false]);
  assert.deepStrictEqual(timers, []);
});

test("textureFirst: an image the GPU tier doesn't draw (an overlay plane) is rendered, as with a remote source", async () => {
  const { pane, src, textures, upgrades } = await loadPane({ overlay: true });
  await pane._renderCurrentSeriesImage();
  assert.strictEqual(src.renders().length, 1);
  assert.deepStrictEqual(textures, []);
  assert.deepStrictEqual(upgrades, []);
});

test("a remote source, or one without can(): lossy render first, then the GPU upgrade", async () => {
  for (const kind of ["remote", "bare"]) {
    const { pane, src, timers, upgrades, textures, scrollTo } = await loadPane({ kind });
    await pane._renderCurrentSeriesImage();
    assert.strictEqual(src.renders().length, 1, kind);
    assert.deepStrictEqual(textures, [], kind);
    // The first render's upgrade fires at once (fresh series), after the cacheOnly check.
    assert.deepStrictEqual(upgrades, [{ sop: "s0", cacheOnly: true }, { sop: "s0", cacheOnly: false }], kind);
    await scrollTo(1);
    assert.strictEqual(src.renders().length, 2, kind);
    // Later renders: the settle-debounced upgrade.
    assert.strictEqual(timers.length, 1, kind);
    assert.ok(timers[0].ms > 0, kind);
  }
});

test("lossy prefetch: none for images drawn from textures on a textureFirst source; unchanged otherwise", async () => {
  const counts = {};
  for (const kind of ["textureFirst", "remote"]) {
    for (const overlay of [false, true]) {
      const metadata = {
        StudyInstanceUID: "1.2",
        series: [{ SeriesInstanceUID: "ct", SeriesNumber: 1, Modality: "CT", instances: Array.from({ length: 4 }, (_, i) => ctImage(`s${i}`, i + 1)) }],
      };
      const store = new ss.StudyStore({ wsReady: true, wsRequest: async () => ({ metadata }) }, { headless: true });
      const entry = await store.getOrLoadStudy("1.2");
      store.source = makeSource(kind).source;
      globalThis.DV.resolveGpuRenderMode = () => true;
      globalThis.DV.vcHasOverlayPlane = () => overlay;
      try {
        store.queue = [];
        store.queuedKeys.clear();
        store.enqueueSeriesForPrefetch(entry, entry.seriesList[0], 0);
        counts[`${kind}${overlay ? "+overlay" : ""}`] = store.queue.filter((t) => t.type === "image").length;
      } finally {
        delete globalThis.DV.resolveGpuRenderMode;
        delete globalThis.DV.vcHasOverlayPlane;
      }
    }
  }
  assert.deepStrictEqual(counts, { textureFirst: 0, "textureFirst+overlay": 4, remote: 4, "remote+overlay": 4 });
});

test("a series stack the local source refuses with LOCAL_FILE_TOO_LARGE goes per image and is never asked for again", async () => {
  const metadata = {
    StudyInstanceUID: "1.2",
    series: [{ SeriesInstanceUID: "ct", SeriesNumber: 1, Modality: "CT", instances: Array.from({ length: 3 }, (_, i) => ctImage(`s${i}`, i + 1)) }],
  };
  const store = new ss.StudyStore({ wsReady: true, wsRequest: async () => ({ metadata }) }, { headless: true });
  const entry = await store.getOrLoadStudy("1.2");
  const series = entry.seriesList[0];
  const fallback = [];
  store._runLosslessStackTask = async () => {
    const error = new Error("a file is too large to open here");
    error.code = "LOCAL_FILE_TOO_LARGE";
    throw error;
  };
  store._enqueuePerImageLosslessFallback = (e, s) => fallback.push(s.id);
  const cacheKey = ss.getGpuStackCacheKey("series", "1.2", series.id, null);
  await store._runLosslessTask({ type: "stack-series", studyEntry: entry, seriesInfo: series, seriesIndex: 0, cacheKey });
  assert.deepStrictEqual(fallback, [series.id]);
  assert.strictEqual(series.stackEligible, false);
  assert.ok(store.losslessUnavailableKeys.has(cacheKey));
});
