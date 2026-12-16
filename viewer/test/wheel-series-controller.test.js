// The controller side of the wheel across series and of late 2D draws: ViewportController methods on a stub pane
// (viewport-controller.js and study-store.js loaded in a vm like seam.test.js does).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load() {
  const context = vm.createContext({
    DVPrivateTags: require("../src/viewer/private-tags.js"),
    DVViewState: require("../src/viewer/view-state.js"),
    plgFgItem: require("../src/viewer/pane-link-geometry.js").plgFgItem,
    $: () => ({}),
    console, setTimeout, clearTimeout, setImmediate, performance, Blob, Uint8Array, Float32Array,
    URL: { createObjectURL: () => "blob:frame", revokeObjectURL() {} },
    resolveGpuRenderMode: () => true,
    getGpuRenderModeOverride: () => null,
    probeGpuTextureCapabilities: () => ({ webgl2: true }),
    vcColorPassthroughEligible: () => false,
    vcGetWindowLevelPresets: () => [],
    VC_WINDOW_LEVEL_AUTO_INDEX: -2,
    classifyDisplayQuality: (q) => q,
    isLossyTransferSyntax: () => false,
    setStatusText() {},
    opfsCache: { get: async () => null, set: async () => {} },
    MprController: { isSeriesEligible: () => false },
  });
  context.window = context;
  for (const file of ["../src/viewer/study-store.js", "../src/viewer/viewport-controller.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  }
  return vm.runInContext("ViewportController", context);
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
  const args = { selected, requestFrameIndex: 0, finishRenderUi() {}, sourceTransferSyntaxUid: null };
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

// A frame slot that holds one frame at a time, as the renderer's does; adoptSharedTexture waits on `hold`.
function slotRenderer() {
  const r = {
    slot: "a",
    frameMeta: { lossless: true },
    hold: null,
    drawn: [],
    async adoptSharedTexture(kind, key, { isWanted } = {}) {
      if (r.hold) await r.hold;
      if (isWanted && !isWanted()) return null;
      r.slot = key;
      return (r.frameMeta = { lossless: true, key });
    },
    async uploadFrameTextureAuto(meta) {
      r.slot = meta.key;
      if (r.failUpload) throw new Error("upload failed");
      return (r.frameMeta = { lossless: true, key: meta.key });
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
const frameArgs = (sop) => ({ selected: { seriesInstanceUID: "s", sopInstanceUID: sop }, requestFrameIndex: 0, finishRenderUi() {}, sourceTransferSyntaxUid: null });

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
    renderer.adoptSharedTexture = async () => null;
    await pane._renderCurrentSeriesImageViaGpu(frameArgs("b")).catch(() => {});
    const key = pane._gpuFrameTextureKey;
    assert.ok(key === null || key === `${renderer.slot}:0`, `key ${key} with slot ${renderer.slot} (fail ${failUpload})`);
    renderer.uploadFrameTextureAuto = original;
    renderer.failUpload = false;
    await pane._renderCurrentSeriesImageViaGpu(frameArgs("a"));
    assert.equal(renderer.drawn[renderer.drawn.length - 1], "a");
  }
});

test("two loads of one pane whose uploads finish in one task: the one that lost the slot draws nothing and never names its frame", async () => {
  const VC = load();
  const renderer = slotRenderer();
  renderer.adoptSharedTexture = async () => null;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  renderer.uploadFrameTextureAuto = async (meta) => {
    await gate;
    renderer.slot = meta.key;
    return (renderer.frameMeta = { lossless: true, key: meta.key });
  };
  const pane = slotPane(VC, renderer, { sop: "a" });
  pane.isCurrentImageSelection = () => true; // both are current when they resume (a stepped back and forth)
  const loadA = pane._renderCurrentSeriesImageViaGpu(frameArgs("x"));
  const loadB = pane._renderCurrentSeriesImageViaGpu(frameArgs("y"));
  await new Promise((resolve) => setImmediate(resolve));
  open();
  const results = await Promise.all([loadA, loadB]);
  assert.deepEqual(results, [false, true]);
  assert.deepEqual(renderer.drawn, ["y"], "only the frame the slot holds is drawn");
  assert.equal(pane._gpuFrameTextureKey, "y:0");
});
