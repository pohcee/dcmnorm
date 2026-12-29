// A finer volume arriving while the pane shows MPR or 3D (MprController._applyGpuVolumeTexture). The upload sizes the
// canvas to the pane, which clears it when the pane shrank; the shown view is drawn again in the same task.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadMpr() {
  const file = "../src/viewer/mpr-controller.js";
  const context = vm.createContext({
    console, setTimeout, clearTimeout, performance, window: {},
    DV: {
      purgeLossyFramesForSeries() {},
      classifyDisplayQuality: () => ({}),
      setStatusText() {},
      volumeSlicesMark: () => "",
      volumeSlicesPayload: () => ({}),
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  return context.DV.MprController;
}

// A renderer whose canvas is lit by a draw and cleared by a resize to another size (what a shrunk pane does).
function fakeRenderer(paneSize) {
  const canvas = { size: 100, lit: false };
  return {
    canvas,
    volumeMeta: { lossless: true, downsampled: false },
    resize() { if (canvas.size !== paneSize.size) { canvas.size = paneSize.size; canvas.lit = false; } },
    async uploadVolumeTexture() { return { lossless: true, downsampled: false }; },
    drawVolume() { canvas.lit = true; },
    drawPlane() { canvas.lit = true; },
  };
}

function pane(MprController, { view, paneSize }) {
  const renderer = fakeRenderer(paneSize);
  const series = { seriesInstanceUID: "1.2.3", instances: [] };
  const mpr = Object.create(MprController.prototype);
  Object.assign(mpr, {
    active: true,
    currentView: view,
    gpuRenderer: renderer,
    vrPreset: { id: "p", mode: "dvr" },
    _coarseVolume: true,
    _coarseSeriesUid: series.seriesInstanceUID,
    controller: {
      selectedSeries: series,
      studyStore: { setSeriesVolumeBuilt() {} },
      updateQualityHud() {},
      showGpuCanvas() {},
      getViewportSize: () => ({ width: paneSize.size, height: paneSize.size }),
    },
    ensureGpuRenderer: () => renderer,
    _gpuVolumeCacheKey: () => "k",
    _takeVolumeWindow() {},
    _setAwaitingPlane() {},
    _refreshOrientation() {},
    _findLossySourceTransferSyntax: () => null,
    _volumeDraw: () => ({}),
  });
  return { mpr, renderer, series };
}

// The plain 2D upgrade's own draw (viewport-controller.js _performVolumeUpgrade): nothing once the pane is in MPR or 3D.
const twoDimensionalDraw = () => {};

for (const [name, view] of [["3D", "3d"], ["MPR", "axial"]]) {
  test(`${name}: shrink the viewport and let the finer volume arrive at once, the canvas is still lit`, async () => {
    const MprController = loadMpr();
    const paneSize = { size: 100 };
    const { mpr, renderer } = pane(MprController, { view, paneSize });
    renderer.canvas.lit = true;
    paneSize.size = 60; // the pane shrank before the volume arrived
    const meta = await mpr._applyGpuVolumeTexture(mpr.controller.selectedSeries, { adopted: { lossless: true } }, twoDimensionalDraw, () => true);
    assert.ok(meta);
    assert.equal(renderer.canvas.size, 60);
    assert.equal(renderer.canvas.lit, true, "drawn again after the resize cleared it");
  });
}
