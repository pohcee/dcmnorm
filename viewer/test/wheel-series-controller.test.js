// The controller side of the wheel across series and of late 2D draws: ViewportController methods on a stub pane
// (viewport-controller.js and study-store.js loaded in a vm like seam.test.js does).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { GpuTextureRegistry, GpuVolumeRenderer } = require("../src/viewer/gpu-volume-renderer.js");
const { MemoryCacheManager } = require("../src/viewer/lib/cache-manager.js");
const { StudyStore } = require("../src/viewer/study-store.js");

function load(names = {}) {
  const context = vm.createContext({
    DVPrivateTags: require("../src/viewer/private-tags.js"),
    DVSeriesParts: require("../src/core/viewer-core/series-parts.js"),
    DVViewState: require("../src/viewer/view-state.js"),
    console, setTimeout, clearTimeout, setImmediate, performance, Blob, Uint8Array, Float32Array,
    URL: { createObjectURL: () => "blob:frame", revokeObjectURL() {} },
    DV: {
      plgFgItem: require("../src/viewer/pane-link-geometry.js").plgFgItem,
      $: () => ({}),
      resolveGpuRenderMode: () => true,
      getGpuRenderModeOverride: () => null,
      probeGpuTextureCapabilities: () => ({ webgl2: true }),
      vcColorPassthroughEligible: () => false,
      vcGetWindowLevelPresets: () => [],
      VC_WINDOW_LEVEL_AUTO_INDEX: -2,
      classifyDisplayQuality: (q) => q,
      isLossyTransferSyntax: () => false,
      lossySourceSyntax: () => null,
      setStatusText() {},
      opfsCache: { get: async () => null, set: async () => {} },
      MprController: { isSeriesEligible: () => false, drawsImagesFromVolume: () => false },
      ...names,
    },
  });
  context.window = context;
  for (const file of ["../src/viewer/study-store.js", "../src/viewer/viewport-controller.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  }
  return context.DV.ViewportController;
}

const image = (sop, frames) => ({ kind: "image", sopInstanceUID: sop, seriesInstanceUID: "s", numberOfFrames: frames });

test("a series selected atEnd opens on its last image and that image's last frame, in one render, with no link broadcast", async () => {
  const VC = load();
  const series = { seriesInstanceUID: "s", modality: "MG", instances: [image("a"), image("b", "4")] };
  const renders = [];
  const interactions = [];
  const pane = Object.create(VC.prototype);
  Object.assign(pane, {
    studyEntry: { seriesList: [{ instances: [] }, series] },
    seriesIndex: 0,
    _paneWindowGone: () => false,
    _clearLoadFailure() {},
    applyDefaultFrameRateForSelection() {},
    _setDisplayRuleNow() {},
    clearViewport() {},
    isImageSelectionActive: () => true,
    setViewerToolMode() {},
    renderCurrentSeriesImage() { renders.push([this.selectedSeriesImageIndex, this.selectedFrameIndex]); return Promise.resolve(); },
    onSelectionChanged() {},
    paintToolbar() {},
    _notifyLinkInteraction: (kind) => interactions.push(kind),
  });
  await pane._selectSeriesIndex(1, { atEnd: true });
  assert.deepEqual(renders, [[1, 3]]);
  assert.deepEqual(interactions, []);
  await pane._selectSeriesIndex(1);
  assert.deepEqual(renders[1], [0, 0]);
});

// A pane of VC showing the first of three series of one image each.
function seriesPane(VC) {
  const series = (uid) => ({ seriesInstanceUID: uid, modality: "CR", instances: [image(uid)] });
  const pane = Object.create(VC.prototype);
  Object.assign(pane, {
    studyEntry: { seriesList: [series("1"), series("2"), series("3")] },
    seriesIndex: 0,
    userAssigned: false,
    _paneWindowGone: () => false,
    _clearLoadFailure() {},
    clearReserved() {},
    applyDefaultFrameRateForSelection() {},
    _setDisplayRuleNow() {},
    clearViewport() {},
    isImageSelectionActive: () => true,
    setViewerToolMode() {},
    renderCurrentSeriesImage: async () => {},
    onSelectionChanged() {},
    paintToolbar() {},
  });
  return pane;
}

test("a series the reader steps to makes the pane theirs, also when a thumbnail still loading then fails", async () => {
  const VC = load();
  const { ViewportGrid } = require("../src/viewer/viewport-grid.js");
  const pane = seriesPane(VC);
  await pane._selectSeriesIndex(1);
  assert.equal(pane.userAssigned, false, "a selection of the viewer's own claims nothing");
  pane.navigateSeries(5); // past the last series: no step
  assert.equal(pane.userAssigned, false);

  let fail;
  const grid = Object.create(ViewportGrid.prototype);
  const other = new Promise((resolve, reject) => { fail = reject; });
  Object.assign(grid, { controllers: [pane], studyStore: { getEntry: () => null, getOrLoadStudy: () => other } });
  const dropped = grid.activateSeriesInPane(0, "other", 0);
  pane.navigateSeries(1);
  assert.equal(pane.seriesIndex, 2);
  fail(new Error("the study did not load"));
  await assert.rejects(dropped);
  assert.equal(pane.userAssigned, true);
});

test("an image opened from a report's reference makes the pane the reader's, one that isn't in the study doesn't", () => {
  const pane = seriesPane(load());
  pane.setStatusText = () => {};
  pane.navigateToSopInstance("elsewhere");
  assert.equal(pane.userAssigned, false);
  pane.navigateToSopInstance("3");
  assert.equal(pane.seriesIndex, 2);
  assert.equal(pane.userAssigned, true);
});

test("a view the reader opens makes the pane theirs, one the viewer restores doesn't", async () => {
  const pane = seriesPane(load());
  const ref = (sop) => ({ kind: "image", study: "1", series: sop, sop });
  Object.assign(pane, {
    setStatusText() {},
    getNativeZoomInfo: () => null,
    noteReaderView() {},
    applyViewerImageState() {},
  });
  pane.studyEntry.studyInstanceUID = "1";
  assert.equal(await pane.applyViewState(ref("2")), true);
  assert.equal(pane.seriesIndex, 1);
  assert.equal(pane.userAssigned, false);
  assert.equal(await pane.applyViewState(ref("elsewhere"), { byReader: true }), false);
  assert.equal(pane.userAssigned, false);
  assert.equal(await pane.applyViewState(ref("3"), { byReader: true }), true);
  assert.equal(pane.seriesIndex, 2);
  assert.equal(pane.userAssigned, true);
});

test("a key image on the slide a pane shows already isn't opened again, and makes the pane the reader's", async () => {
  const pane = seriesPane(load());
  const slide = { levels: [{ sopInstanceUID: "1" }], base: { sop: "1" } };
  pane.studyEntry.seriesList[0].slide = slide;
  Object.assign(pane, {
    selectedSeries: pane.studyEntry.seriesList[0],
    slideViewport: { active: true, slide, applySlideView() {} },
    _selectSeriesIndex: () => assert.fail("the slide is opened again"),
  });
  assert.equal(await pane.applyViewState({ series: "1", sop: "1", slideView: {} }, { byReader: true }), true);
  assert.equal(pane.userAssigned, true);
});

test("a series list carries ConversionType on each instance record", () => {
  const ss = require("../src/viewer/study-store.js");
  const list = ss.buildSeriesList({
    StudyInstanceUID: "1",
    series: [{ SeriesInstanceUID: "s", Modality: "OT", instances: [{ SOPInstanceUID: "i", SOPClassUID: "1.2.840.10008.5.1.4.1.1.7", ConversionType: "SD", Columns: 4, Rows: 4 }] }],
  });
  assert.equal(list[0].instances[0].conversionType, "SD");
});

test("a 2D slice that loaded while the pane went into MPR or 3D is not drawn over it", async () => {
  const VC = load();
  const drawn = [];
  const renderer = {
    frameMeta: null,
    adoptSharedTexture: async () => null,
    uploadFrameTextureAuto: async () => (renderer.frameMeta = { lossless: true }),
    resize() { drawn.push("resize"); },
    drawFrame() { drawn.push("drawFrame"); },
  };
  const selected = { seriesInstanceUID: "s", sopInstanceUID: "a" };
  const make = () => {
    const pane = Object.create(VC.prototype);
    Object.assign(pane, {
      mprController: { active: false, ensureGpuRenderer: () => renderer, isResidentVolumeFor: () => false },
      selectedFrameIndex: 0,
      _gpuFrameTextureKey: null,
      getSelectedImageInstance: () => selected,
      _gpuFrameCacheKey: () => "k",
      _getCachedGpuFrameTexture: async () => ({ meta: {}, dataBytes: new Uint8Array(0) }),
      _cacheDecodedGpuFrameTexture() {},
      studyStore: { markInstanceFrameLosslessCached() {} },
      askedWindow: () => null,
      _resolveGpuTierSeriesInfo: () => null,
      _gpuFrameFitZoom: () => 1,
      showGpuCanvas: () => true,
      applyViewerImageState() {},
      applyPresentationStateVisualsForCurrentImage() {},
      updateOverlayToolbar() {},
      updateQualityHud() {},
    });
    return pane;
  };
  const args = { selected, requestFrameIndex: 0, finishRenderUi() {}, lossySourceSyntax: null };
  // MPR became active while the upload ran
  const late = make();
  renderer.uploadFrameTextureAuto = async () => { late.mprController.active = true; return (renderer.frameMeta = { lossless: true }); };
  assert.equal(await late._renderCurrentSeriesImageViaGpu(args), false);
  assert.deepEqual(drawn, []);
  // and the plain case still draws
  renderer.uploadFrameTextureAuto = async () => (renderer.frameMeta = { lossless: true });
  assert.equal(await make()._renderCurrentSeriesImageViaGpu(args), true);
  assert.deepEqual(drawn, ["resize", "drawFrame"]);
});

// A frame slot that holds one frame at a time, as the renderer's does: adoptSharedTexture waits on `hold`, an upload on
// `gates[key]` (its decode); isWanted is asked after the wait, and a load that isn't wanted leaves the slot and returns null.
// `taken` lists the frames the slot got. With `steals` > 0, another frame takes the slot before the caller resumes, or
// `stealLater` microtasks later.
function slotRenderer() {
  const r = {
    slot: "a",
    frameMeta: { lossless: true },
    hold: null,
    gates: {},
    shared: true, // adoptSharedTexture finds every frame
    steals: 0,
    stealLater: 0,
    taken: [],
    drawn: [],
    take(key) {
      r.taken.push(key);
      r.slot = key;
      const meta = (r.frameMeta = { lossless: true, key });
      if (r.steals > 0) {
        r.steals -= 1;
        const steal = (later) => {
          if (later > 0) return void Promise.resolve().then(() => steal(later - 1));
          r.slot = "thief";
          r.frameMeta = { lossless: true, key: "thief" };
        };
        steal(r.stealLater);
      }
      return meta;
    },
    async adoptSharedTexture(kind, key, { isWanted } = {}) {
      if (!r.shared) return null;
      if (r.hold) await r.hold;
      if (isWanted && !isWanted()) return null;
      return r.take(key);
    },
    async uploadFrameTextureAuto(meta, bytes, { isWanted } = {}) {
      await r.gates[meta.key];
      if (isWanted && !isWanted()) return null;
      const taken = r.take(meta.key);
      if (r.failUpload) throw new Error("upload failed");
      return taken;
    },
    resize() {},
    drawFrame() { r.drawn.push(r.slot); },
  };
  return r;
}

function slotPane(VC, renderer, state) {
  const pane = Object.create(VC.prototype);
  Object.assign(pane, {
    mprController: { active: false, ensureGpuRenderer: () => renderer, isResidentVolumeFor: () => false },
    selectedFrameIndex: 0,
    _gpuFrameTextureKey: "a:0",
    getSelectedImageInstance: () => ({ seriesInstanceUID: "s", sopInstanceUID: state.sop }),
    _gpuFrameCacheKey: (selected) => selected.sopInstanceUID,
    _getCachedGpuFrameTexture: async (key) => ({ meta: { key }, dataBytes: new Uint8Array(0) }),
    _cacheDecodedGpuFrameTexture() {},
    studyStore: { markInstanceFrameLosslessCached() {} },
    askedWindow: () => null,
    _resolveGpuTierSeriesInfo: () => null,
    _gpuFrameFitZoom: () => 1,
    showGpuCanvas: () => true,
    applyViewerImageState() {},
    applyPresentationStateVisualsForCurrentImage() {},
    updateOverlayToolbar() {},
    updateQualityHud() {},
  });
  return pane;
}
const frameArgs = (sop) => ({ selected: { seriesInstanceUID: "s", sopInstanceUID: sop }, requestFrameIndex: 0, finishRenderUi() {}, lossySourceSyntax: null });

test("a held shared upload that the reader steps back from leaves the frame slot and its key agreeing: a window change draws the right frame", async () => {
  const VC = load();
  const renderer = slotRenderer();
  const state = { sop: "b" };
  const pane = slotPane(VC, renderer, state);
  let release;
  renderer.hold = new Promise((resolve) => { release = resolve; });
  const late = pane._renderCurrentSeriesImageViaGpu(frameArgs("b")); // waits for the other pane's upload of b
  state.sop = "a"; // the reader steps back meanwhile
  release();
  assert.equal(await late, false);
  renderer.hold = null;
  // the window changes on a (the redraw asks for frame a again)
  assert.equal(await pane._renderCurrentSeriesImageViaGpu(frameArgs("a")), true);
  assert.deepEqual(renderer.drawn, ["a"], "a's own pixels");
});

test("an upload that replaces the slot and then ends late or fails never leaves the old frame's key on another frame's texture", async () => {
  const VC = load();
  for (const failUpload of [false, true]) {
    const renderer = slotRenderer();
    renderer.failUpload = failUpload;
    const state = { sop: "b" };
    const pane = slotPane(VC, renderer, state);
    const original = renderer.uploadFrameTextureAuto;
    renderer.uploadFrameTextureAuto = async (meta, ...rest) => {
      try { return await original(meta, ...rest); } finally { state.sop = "a"; }
    };
    renderer.shared = false;
    await pane._renderCurrentSeriesImageViaGpu(frameArgs("b")).catch(() => {});
    const key = pane._gpuFrameTextureKey;
    assert.ok(key === null || key === `${renderer.slot}:0`, `key ${key} with slot ${renderer.slot} (fail ${failUpload})`);
    renderer.uploadFrameTextureAuto = original;
    renderer.failUpload = false;
    await pane._renderCurrentSeriesImageViaGpu(frameArgs("a"));
    assert.equal(renderer.drawn[renderer.drawn.length - 1], "a");
  }
});

test("a pane that goes while its frame loads draws nothing, takes no slot and makes no new renderer", async () => {
  const VC = load();
  const renderer = slotRenderer();
  const pane = slotPane(VC, renderer, { sop: "b" });
  let open;
  renderer.shared = false;
  renderer.gates.b = new Promise((resolve) => { open = resolve; });
  const late = pane._renderCurrentSeriesImageViaGpu({ ...frameArgs("b"), finishRenderUi: () => assert.fail("nothing to tell") });
  await new Promise((resolve) => setImmediate(resolve));
  pane.destroyed = true;
  open();
  await late;
  assert.deepEqual(renderer.taken, []);
  assert.deepEqual(renderer.drawn, []);
  pane.mprController.ensureGpuRenderer = () => assert.fail("a renderer for a pane that is gone");
  await pane._renderCurrentSeriesImageViaGpu(frameArgs("b"));
});

// The three ways a frame gets into the slot: another pane's texture, this browser's cache, the source.
const FRAME_ORIGINS = ["shared", "cached", "fetched"];

// Frame `sop` of `pane` comes from `origin`, every other one from the cache.
function comesFrom(pane, renderer, sop, origin) {
  const adopt = renderer.adoptSharedTexture;
  renderer.adoptSharedTexture = async (kind, key, options) => (key === sop && origin === "shared" ? adopt(kind, key, options) : null);
  pane._getCachedGpuFrameTexture = async (key) => (key === sop && origin === "fetched" ? null : { meta: { key }, dataBytes: new Uint8Array(0) });
  pane.studyStore.dedupedGpuFetch = (key, fetch) => fetch();
  pane._fetchGpuFrameTexture = async (selected) => ({ texture: { key: selected.sopInstanceUID }, dataBytes: new Uint8Array(0) });
}

// Records what the slot held when a load of `sop` had drawn: [sop, slot].
const landing = (landed, renderer, sop) => ({ ...frameArgs(sop), finishRenderUi: () => landed.push([sop, renderer.slot]) });
const task = () => new Promise((resolve) => setImmediate(resolve));

for (const origin of FRAME_ORIGINS) {
  test(`two loads of one pane finish in one task, the stale one last: the wanted frame (${origin}) keeps the slot and is drawn`, async () => {
    const VC = load();
    const renderer = slotRenderer();
    const state = { sop: "b" };
    const pane = slotPane(VC, renderer, state);
    pane._gpuFrameTextureKey = null;
    comesFrom(pane, renderer, "a", origin);
    let open;
    const gate = new Promise((resolve) => { open = resolve; });
    Object.assign(renderer, { hold: gate, gates: { a: gate, b: gate.then(() => {}) } }); // b after a, in the same task
    const stale = pane._renderStoredImage(frameArgs("b").selected, 0);
    await task();
    state.sop = "a"; // the reader steps back
    const wanted = pane._renderStoredImage(frameArgs("a").selected, 0);
    await task();
    open();
    assert.deepEqual(await Promise.all([stale, wanted]), [null, true]);
    assert.deepEqual(renderer.taken, ["a"], "the stale frame never takes the slot");
    assert.deepEqual(renderer.drawn, ["a"]);
    assert.equal(pane._gpuFrameTextureKey, "a:0", "the stale load leaves the key of the frame in the slot");
  });

  test(`a load that lost the slot while its frame (${origin}) is still the wanted one loads again and never draws the other frame`, async () => {
    const VC = load();
    const renderer = slotRenderer();
    const pane = slotPane(VC, renderer, { sop: "x" });
    comesFrom(pane, renderer, "x", origin);
    renderer.steals = 1;
    const landed = [];
    assert.equal(await pane._renderCurrentSeriesImageViaGpu(landing(landed, renderer, "x")), true);
    assert.deepEqual(landed, [["x", "x"]]);
    assert.deepEqual(renderer.drawn, ["x"], "the frame that took the slot is not drawn as this one");
    assert.equal(pane._gpuFrameTextureKey, "x:0");
  });

  test(`whenever another frame takes the slot, a load (${origin}) draws its own frame only`, async () => {
    const VC = load();
    for (let stealLater = 0; stealLater < 10; stealLater += 1) {
      const renderer = slotRenderer();
      const pane = slotPane(VC, renderer, { sop: "x" });
      comesFrom(pane, renderer, "x", origin);
      Object.assign(renderer, { steals: 1, stealLater });
      assert.equal(await pane._renderCurrentSeriesImageViaGpu(frameArgs("x")), true);
      assert.deepEqual(renderer.drawn, ["x"], `taken ${stealLater} microtasks later`);
    }
  });

  test(`a load (${origin}) that loses the slot every time gives up: the image is rendered instead, and no key names another frame`, async () => {
    const VC = load();
    const renderer = slotRenderer();
    const pane = slotPane(VC, renderer, { sop: "x" });
    comesFrom(pane, renderer, "x", origin);
    renderer.steals = 50;
    assert.equal(await pane._renderStoredImage(frameArgs("x").selected, 0), false, "false: render it instead");
    assert.equal(renderer.taken.length, 3);
    assert.deepEqual(renderer.drawn, []);
    assert.equal(pane._gpuFrameTextureKey, null);
    // A look in the browser's caches only is a miss then, not a failure.
    if (origin !== "fetched") assert.equal(await pane._renderCurrentSeriesImageViaGpu({ ...frameArgs("x"), cacheOnly: true }), false);
  });
}

test("two loads of one pane that are both wanted when they resume: each draws only its own frame", async () => {
  const VC = load();
  const renderer = slotRenderer();
  renderer.shared = false;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  renderer.gates = { x: gate, y: gate };
  const pane = slotPane(VC, renderer, { sop: "a" });
  pane.isCurrentImageSelection = () => true; // the reader stepped back and forth
  const landed = [];
  const loads = [pane._renderCurrentSeriesImageViaGpu(landing(landed, renderer, "x")), pane._renderCurrentSeriesImageViaGpu(landing(landed, renderer, "y"))];
  await task();
  open();
  assert.deepEqual(await Promise.all(loads), [true, true]);
  assert.equal(landed.length, 2);
  for (const [sop, slot] of landed) assert.equal(slot, sop);
  assert.equal(pane._gpuFrameTextureKey, `${renderer.slot}:0`);
});

// Several loads of one image at once (a window drag renders on every mouse move), over the real renderer uploads, fetch
// deduplication and browser cache; only GL is faked: it keeps each texture's samples. `registry`: the window's panes
// share textures; without it (?gpuShared=0) every load has only its own pane's slot.
async function realLoads({ registry }) {
  const cache = new MemoryCacheManager(64);
  await cache.init();
  const VC = load({ opfsVolumeCache: cache });
  const live = new Set();
  let bound = null;
  const gl = new Proxy({
    createTexture: () => { const t = {}; live.add(t); return t; },
    deleteTexture: (t) => live.delete(t),
    bindTexture: (target, t) => { if (t) bound = t; },
    texImage2D: (...args) => { counts.uploads += 1; bound.samples = [...args.at(-1)]; },
  }, { get: (target, name) => (name in target ? target[name] : /^[A-Z_0-9]+$/.test(String(name)) ? 1 : () => ({})) });
  const counts = { uploads: 0, fetches: 0 };
  const renderer = Object.create(GpuVolumeRenderer.prototype);
  Object.assign(renderer, {
    gl, _lastDraw: null, frameTexture: null, frameMeta: null, drawn: [],
    _registry: registry ? new GpuTextureRegistry({ destroy: (t) => live.delete(t) }) : null,
    _slotEntries: { volume: null, frame: null, stack: null },
    resize() {},
    drawFrame() { renderer.drawn.push(renderer.frameTexture.samples[0] - 32768); },
  });
  const state = { sop: "a" };
  const pane = slotPane(VC, renderer, state);
  for (const own of ["_getCachedGpuFrameTexture", "_cacheDecodedGpuFrameTexture"]) delete pane[own];
  pane._gpuFrameTextureKey = null;
  pane._gpuFrameCacheKey = (selected) => `1/s/${selected.sopInstanceUID}/0`;
  pane._whenMainThreadIdle = (fn) => setImmediate(fn);
  pane.studyStore = new StudyStore({}, { headless: true });
  pane.studyStore.markInstanceFrameLosslessCached = () => {};
  // An image's samples are all its number: a = 1, b = 2.
  pane._fetchGpuFrameTexture = async (selected) => {
    counts.fetches += 1;
    await task();
    const value = { a: 1, b: 2 }[selected.sopInstanceUID];
    return { texture: frameTexture(), dataBytes: new Uint8Array(new Int16Array(4).fill(value).buffer) };
  };
  return { pane, renderer, state, counts, live };
}
const frameTexture = (more) => ({ width: 2, height: 2, sampleFormat: "int16", rescaleSlope: 1, rescaleIntercept: 0, lossless: true, ...more });

const LOADERS = {
  "the stored image": (pane, sop) => pane._renderStoredImage(frameArgs(sop).selected, 0),
  "?render=client": (pane, sop) => pane._renderCurrentSeriesImageViaGpu(frameArgs(sop)),
};
for (const registry of [false, true]) {
  for (const [name, render] of Object.entries(LOADERS)) {
    const how = `${name}, ${registry ? "with" : "without"} shared textures`;
    for (const n of [4, 6]) {
      test(`${n} loads of one image at once (${how}): each draws it, from one fetch and one texture`, async () => {
        const { pane, renderer, counts, live } = await realLoads({ registry });
        const results = await Promise.all(Array.from({ length: n }, () => render(pane, "a")));
        assert.deepEqual(results, Array(n).fill(true));
        assert.deepEqual(counts, { uploads: 1, fetches: 1 });
        assert.deepEqual(renderer.drawn, Array(n).fill(1));
        assert.equal(live.size, 1, "no texture left behind");
        assert.equal(pane._gpuFrameTextureKey, "a:0");
        // Again from the browser's cache, which by now keeps the decoded form of the same image.
        await task();
        await task();
        pane._gpuFrameTextureKey = null;
        assert.deepEqual(await Promise.all(Array.from({ length: n }, () => render(pane, "a"))), Array(n).fill(true));
        assert.deepEqual(counts, { uploads: 1, fetches: 1 });
        assert.equal(live.size, 1);
      });
    }

    test(`three loads of the wanted image and two of the one left behind in one task (${how})`, async () => {
      const { pane, renderer, state, counts, live } = await realLoads({ registry });
      state.sop = "b";
      let open;
      const gate = new Promise((resolve) => { open = resolve; });
      const decode = renderer._decodeSamples;
      let decoding = 0;
      renderer._decodeSamples = async (...args) => { decoding += 1; await gate; return decode.apply(renderer, args); };
      const stale = [render(pane, "b"), render(pane, "b")];
      for (let i = 0; i < 5; i += 1) await task(); // up to the decode
      assert.ok(decoding > 0);
      state.sop = "a";
      const wanted = [render(pane, "a"), render(pane, "a"), render(pane, "a")];
      for (let i = 0; i < 5; i += 1) await task();
      open();
      const superseded = name === "the stored image" ? null : false;
      assert.deepEqual(await Promise.all(stale), [superseded, superseded]);
      assert.deepEqual(await Promise.all(wanted), [true, true, true]);
      assert.deepEqual(counts, { uploads: 1, fetches: 2 });
      assert.deepEqual(renderer.drawn, [1, 1, 1]);
      assert.equal(live.size, 1);
      assert.equal(pane._gpuFrameTextureKey, "a:0");
    });
  }
}

// A load that finds its own frame in the slot under another load's upload, and one that finds another version of it.
for (const [what, version, uploads] of [
  ["the same frame", {}, 2],
  ["the frame at a reduced resolution", { texture: { downsampled: true, nativeWidth: 4, nativeHeight: 4 } }, 3],
  ["the frame with another rescale", { texture: { rescaleSlope: 2 } }, 3],
  ["the frame with other pixels", { value: 7 }, 3],
]) {
  test(`${what} takes the slot before the load resumes: ${uploads === 2 ? "held, drawn as it is" : "not this frame, loaded again"}`, async () => {
    const { pane, renderer, counts, live } = await realLoads({ registry: false });
    const upload = renderer.uploadFrameTextureAuto;
    let first = true;
    let loads = 0;
    renderer.uploadFrameTextureAuto = async (...args) => {
      loads += 1;
      const meta = await upload.apply(renderer, args);
      if (!first) return meta;
      first = false;
      // Another load's, into a slot that another frame had meanwhile.
      renderer._releaseTexture("frame");
      renderer.frameMeta = null;
      await upload.call(renderer, frameTexture(version.texture), new Uint8Array(new Int16Array(4).fill(version.value || 1).buffer), { textureKey: "1/s/a/0" });
      return meta;
    };
    assert.equal(await LOADERS["the stored image"](pane, "a"), true);
    assert.equal(loads, uploads - 1, "the load itself, again only if it lost the slot");
    assert.equal(counts.uploads, uploads);
    assert.equal(counts.fetches, 1);
    assert.deepEqual(renderer.drawn, [1]);
    assert.equal(renderer.frameMeta.rescaleSlope, 1);
    assert.equal(!!renderer.frameMeta.downsampled, false);
    assert.equal(live.size, 1);
  });
}
