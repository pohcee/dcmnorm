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
    uploadFrameTextureAuto: async () => ({ lossless: true }),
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
  renderer.uploadFrameTextureAuto = async () => { late.mprController.active = true; return { lossless: true }; };
  assert.equal(await late._renderCurrentSeriesImageViaGpu(args), false);
  assert.deepEqual(drawn, []);
  // and the plain case still draws
  renderer.uploadFrameTextureAuto = async () => ({ lossless: true });
  assert.equal(await make()._renderCurrentSeriesImageViaGpu(args), true);
  assert.deepEqual(drawn, ["resize", "drawFrame"]);
});
