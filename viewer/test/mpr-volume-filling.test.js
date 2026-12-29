// An MPR pane while its volume goes up (MprController._fillingHandler / showsPartialPlane): the plane is drawn as far as
// its layers are in, counts as the pane's content only once all of them are, and the stack's image of the same plane
// stands in meanwhile. On stubs (no WebGL in node).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadMpr(extra = {}) {
  const file = "../src/viewer/mpr-controller.js";
  const context = vm.createContext({
    console, setTimeout, clearTimeout, performance, window: {},
    DV: { purgeLossyFramesForSeries() {}, classifyDisplayQuality: () => ({}), setStatusText() {}, contentMark: () => "@1", volumeSlicesMark: () => "", volumeSlicesPayload: () => ({}), ...extra },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  return context.DV.MprController;
}

// A 100-layer axial volume, 1 mm apart, from z = 0; the pane 200 px at 1 mm a pixel.
function axialPane() {
  const MprController = loadMpr();
  const series = { seriesInstanceUID: "1.2.3", instances: [] };
  const draws = [];
  const renderer = {
    canvas: { width: 200, height: 200 },
    volumeMeta: null,
    resize() {},
    drawPlane(params) { draws.push(params); },
  };
  const awaiting = [];
  const mpr = Object.create(MprController.prototype);
  Object.assign(mpr, {
    active: true,
    currentView: "axial",
    gpuRenderer: renderer,
    vrPreset: null,
    origin: [0, 0, 10],
    rowDir: [1, 0, 0],
    colDir: [0, 1, 0],
    spacingMm: 1,
    slabThicknessMm: 0,
    _coarseVolume: false,
    _filling: null,
    _fillingDrawn: null,
    _stackStandsIn: false,
    controller: {
      selectedSeries: series,
      studyEntry: { studyInstanceUID: "1.2" },
      $root: { find: () => ({ css() {} }), hasClass: () => false },
      showGpuCanvas() {},
      getViewportSize: () => ({ width: 200, height: 200 }),
    },
    _takeVolumeWindow() {},
    _setAwaitingPlane(on) { awaiting.push(on); },
    _refreshOrientation() {},
  });
  const meta = { depth: 100, origin: [0, 0, 0], normalDir: [0, 0, 1], sliceSpacingMm: 1, filled: null };
  return { mpr, renderer, meta, draws, awaiting, series };
}

test("an axial plane is the pane's content once its layer is in; a coronal one only once every layer is", () => {
  const { mpr, renderer, meta, draws, awaiting, series } = axialPane();
  const onFilling = mpr._fillingHandler(series, mpr._volumeId(series), () => true);
  renderer.volumeMeta = meta;
  onFilling(meta);
  assert.equal(draws.length, 0, "nothing in: nothing drawn");
  assert.equal(mpr.showsPartialPlane(), true);
  meta.filled = [8, 15];
  onFilling(meta);
  assert.equal(draws.length, 1, "drawn as soon as some of it is in");
  assert.deepEqual(awaiting, [false]);
  assert.equal(mpr.showsPartialPlane(), false, "the plane at z = 10 is in");
  // Another plane of it: tilted through every layer, partial until all are in.
  mpr.currentView = "coronal";
  mpr.rowDir = [1, 0, 0];
  mpr.colDir = [0, 0, -1];
  mpr.origin = [0, 0, 50];
  assert.equal(mpr.showsPartialPlane(), true);
  meta.filled = [0, 99];
  assert.equal(mpr.showsPartialPlane(), false);
  // Whole: no longer a volume going up.
  delete meta.filled;
  assert.equal(mpr.showsPartialPlane(), false);
});

test("a plane wholly in is not drawn again as more comes in; a partial one at most every MPR_FILLING_REDRAW_MS", () => {
  const { mpr, renderer, meta, draws, series } = axialPane();
  const onFilling = mpr._fillingHandler(series, mpr._volumeId(series), () => true);
  renderer.volumeMeta = meta;
  meta.filled = [8, 15];
  onFilling(meta);
  meta.filled = [0, 40];
  onFilling(meta);
  meta.filled = [0, 99];
  onFilling(meta);
  assert.equal(draws.length, 1, "the axial plane was in from the first slice");
  // A coronal pane: drawn once now, not again at once, again when all of it is in.
  const coronal = axialPane();
  Object.assign(coronal.mpr, { currentView: "coronal", colDir: [0, 0, -1], origin: [0, 0, 50] });
  const told = coronal.mpr._fillingHandler(coronal.series, coronal.mpr._volumeId(coronal.series), () => true);
  coronal.renderer.volumeMeta = coronal.meta;
  coronal.meta.filled = [8, 15];
  told(coronal.meta);
  coronal.meta.filled = [0, 40];
  told(coronal.meta);
  assert.equal(coronal.draws.length, 1);
  coronal.meta.filled = [0, 99];
  told(coronal.meta);
  assert.equal(coronal.draws.length, 2, "once more when it is all in");
});

test("a pane that moved on draws nothing of the volume; the stack's image stands in until a slice of it is drawn", () => {
  const { mpr, renderer, meta, draws, series } = axialPane();
  let wanted = true;
  const onFilling = mpr._fillingHandler(series, mpr._volumeId(series), () => wanted);
  renderer.volumeMeta = meta;
  mpr._stackStandsIn = true;
  onFilling(meta);
  assert.equal(mpr.showsPartialPlane(), false, "the stack's image of the plane is the pane's content meanwhile");
  wanted = false;
  meta.filled = [8, 15];
  onFilling(meta);
  assert.equal(draws.length, 0);
  wanted = true;
  onFilling(meta);
  assert.equal(draws.length, 1);
  assert.equal(mpr._stackStandsIn, false);
  // In 3D nothing is shown while it fills (the ray caster has the downsampled first frame).
  mpr.vrPreset = { id: "p" };
  mpr.currentView = "3d";
  assert.equal(mpr._fillingHandler(series, mpr._volumeId(series), () => true), undefined);
});

test("the volume's size as the series' images give it: the size of the texture reserved for it while it is read", () => {
  const MprController = loadMpr({ getSeriesImageInstances: (series) => series.images, plgFrameCount: (metadata) => Number(metadata.NumberOfFrames) || 1 });
  const metadata = {};
  const mpr = Object.assign(Object.create(MprController.prototype), { controller: { findInstanceMetadataBySop: (series, sop) => metadata[sop] } });
  const seriesOf = (list) => {
    for (const key of Object.keys(metadata)) delete metadata[key];
    list.forEach((m, i) => { metadata[String(i)] = m; });
    return { images: list.map((m, i) => ({ seriesInstanceUID: "s", sopInstanceUID: String(i) })) };
  };
  assert.deepEqual({ ...mpr._expectedVolumeSize(seriesOf([{ Rows: 512, Columns: 256 }, { Rows: 512, Columns: 256 }, { Rows: 512, Columns: 256 }])) }, { width: 256, height: 512, depth: 3 });
  assert.deepEqual({ ...mpr._expectedVolumeSize(seriesOf([{ Rows: 64, Columns: 64, NumberOfFrames: 40 }])) }, { width: 64, height: 64, depth: 40 }, "an enhanced object's frames");
  assert.deepEqual({ ...mpr._expectedVolumeSize(seriesOf([{ Rows: 64, Columns: 64, NumberOfFrames: 40 }, { Rows: 64, Columns: 64, NumberOfFrames: 30 }])) }, { width: 64, height: 64, depth: 70 }, "several enhanced objects: all their frames");
  assert.equal(mpr._expectedVolumeSize(seriesOf([{ Rows: 512, Columns: 512 }, { Rows: 256, Columns: 256 }])), null, "no one size");
  assert.equal(mpr._expectedVolumeSize(seriesOf([{ Rows: 512, Columns: 512 }])), null, "one image is no volume");
});

// A pane in MPR whose volume _reloadSelectedVolume loads (no "building" state of its own); its note recorded, the upload
// left going up until `settle` is called: (meta) resolves it, (null, error) rejects it.
async function reloadingPane() {
  const { mpr, renderer, meta, draws } = axialPane();
  const note = { display: "none", text: "Building MPR volume\u2026" };
  mpr.controller.$root.find = (selector) => {
    if (selector === ".viewer-mpr-building") return { length: 1, css(_, value) { note.display = value; } };
    if (selector === ".viewer-mpr-building-label") return { length: 1, text(value) { if (value === undefined) return note.text; note.text = value; } };
    return { length: 0, css() {}, text() {} };
  };
  Object.assign(mpr.controller, {
    studyStore: { setSeriesVolumeBuilt() {} },
    updateQualityHud() {},
  });
  Object.assign(mpr, {
    buildingVolume: false,
    windowCenter: 40,
    windowWidth: 400,
    _activationToken: 1,
    _volumeReload: null,
    _volumeReloadFailedUid: null,
    _residentVolumeSeriesUid: null,
    _lastPlaneDraw: null,
    ensureGpuRenderer: () => renderer,
    _gpuVolumeCacheKey: () => "volume-key",
    _imageMarks: () => [],
    _findLossySourceTransferSyntax: () => null,
    _forgetCoarseVolume() {},
    adoptSharedGpuTexture: async () => null,
    _getCachedGpuVolumeTexture: async () => ({ meta: { depth: 100 }, dataBytes: new Uint8Array(0) }),
    isVolumeRendering: () => false,
  });
  let settle;
  renderer.uploadVolumeTexture = (texture, bytes, { onFilling }) => {
    renderer.volumeMeta = meta;
    meta.filled = [8, 15];
    onFilling(meta);
    return new Promise((resolve, reject) => { settle = (value, error) => (error ? reject(error) : resolve(value)); });
  };
  mpr._reloadSelectedVolume();
  for (let i = 0; i < 5 && !settle; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(settle, "the upload began");
  assert.equal(note.display, "flex");
  assert.equal(note.text, "Loading planes\u2026");
  const settled = async () => {
    for (let i = 0; i < 5 && mpr._filling; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return { mpr, meta, draws, note, settle: (...args) => settle(...args), settled };
}

// A series put into an MPR pane already open (or a lost context): _reloadSelectedVolume loads the volume with no
// "building" state of its own. While it goes up the pane says so, and its planes stay where they are.
test("a reload's volume going up: the pane says it loads its planes and nothing moves them until it is whole", async () => {
  const { mpr, meta, draws, note, settle, settled } = await reloadingPane();
  assert.equal(draws.length, 1, "the plane is drawn as far as it is in");
  assert.equal(mpr.planesLocked(), true);
  const before = [...mpr.origin];
  mpr.handleWheel(120);
  mpr.setSlabThickness(10);
  assert.deepEqual([...mpr.origin], before, "the wheel moves no plane");
  assert.equal(mpr.slabThicknessMm, 0, "nor the slab");
  delete meta.filled;
  settle(meta);
  await settled();
  assert.equal(mpr._filling, null);
  assert.equal(mpr.planesLocked(), false);
  assert.equal(note.display, "none", "whole: the note goes");
});

test("\"Loading planes\" never outlives its load: not an upload that fails, nor a context lost while it goes up", async () => {
  const failed = await reloadingPane();
  failed.settle(null, new Error("context lost"));
  await failed.settled();
  assert.equal(failed.mpr._filling, null);
  assert.equal(failed.note.display, "none", "the upload failed: the note goes");

  const lost = await reloadingPane();
  lost.mpr.controller._gpuFrameTextureKey = "frame";
  lost.mpr._handleGpuContextLost();
  assert.equal(lost.mpr.fillingPlanes(), false);
  assert.equal(lost.note.display, "none", "the context is lost: the note goes at once");
});

test("an older load that ends late leaves the newer load's volume going up alone", () => {
  const { mpr, renderer, meta, series } = axialPane();
  mpr.buildingVolume = false;
  mpr.isVolumeRendering = () => false;
  const onFilling = mpr._fillingHandler(series, mpr._volumeId(series), () => true);
  renderer.volumeMeta = meta;
  meta.filled = [8, 15];
  onFilling(meta);
  assert.equal(mpr.fillingPlanes(), true);
  mpr._endFilling("another series@1");
  assert.equal(mpr.fillingPlanes(), true, "not that load's");
  mpr._endFilling(mpr._volumeId(series));
  assert.equal(mpr.fillingPlanes(), false);
});
