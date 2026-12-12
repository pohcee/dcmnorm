"use strict";
// The StudySource seam (docs/superpowers/specs/2026-12-11-browser-viewer-design.md sections 5.1 and 13): the viewer keeps
// the source contract and its capability-gated remote paths, so a host can register a remote source
// (DVStudySource.register("remote", factory)) from its own repo. test/fake-remote-source.js is such a source, over the
// local files' WasmStudySource: with it (no `textureFirst`) a pane renders first and fetches the lossless texture after,
// and MPR is painted by studies.mprReformat; with the WasmSource itself, the texture comes first and no render.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ss = require("../app/js/viewer/study-store.js");
const { DVStudySource } = require("../app/js/viewer/study-source.js");
const { FakeRemoteSource, createFakeRemoteSource, REMOTE_CAPABILITIES } = require("./fake-remote-source.js");

const LOCAL = path.join(__dirname, "../app/js/viewer/local");
const STUDY_A1 = "1.2.826.0.1.3680043.10.1512.1";
const tick = () => new Promise((resolve) => setImmediate(resolve));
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

// A ViewportController over `source` (study-store.js and viewport-controller.js, and mpr-controller.js with `mpr`), the
// GPU draw stubbed: drawing an image's texture fetches it from the source (studies.imageTexture) as the GPU tier does.
async function loadPane(source, { seriesNumber, mpr = false }) {
  const store = new ss.StudyStore(source, { headless: true });
  const entry = await store.getOrLoadStudy(STUDY_A1);
  const seriesIndex = entry.seriesList.findIndex((s) => String(s.seriesNumber) === String(seriesNumber));
  assert.ok(seriesIndex >= 0, `series ${seriesNumber}`);
  const context = vm.createContext({
    DVPrivateTags: require("../app/js/viewer/private-tags.js"),
    console, setTimeout, clearTimeout, setImmediate, performance, Blob, Uint8Array, Float32Array,
    URL: { createObjectURL: () => "blob:frame", revokeObjectURL() {} },
    resolveGpuRenderMode: () => true,
    getGpuRenderModeOverride: () => null,
    probeGpuTextureCapabilities: () => ({ webgl2: true, maxTextureSize: 16384, max3DTextureSize: 2048, eligible: true }),
    vcColorPassthroughEligible: () => false,
    vcGetWindowLevelPresets: () => [],
    VC_WINDOW_LEVEL_AUTO_INDEX: -2,
    classifyDisplayQuality: (q) => q,
    isLossyTransferSyntax: () => false,
    setStatusText: () => {},
    opfsCache: { get: async () => null, set: async () => {} },
    ...(mpr ? {} : { MprController: { isSeriesEligible: () => false } }),
  });
  context.window = context;
  const scripts = ["../app/js/viewer/study-store.js", ...(mpr ? ["../app/js/viewer/mpr-controller.js"] : []), "../app/js/viewer/viewport-controller.js"];
  for (const file of scripts) vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context, { filename: file });
  const VC = vm.runInContext("ViewportController", context);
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
    $root: { find: () => ({ css() {} }) },
    _freshSeriesSelection: true,
    _textureFirstAttempt: null,
    _autoWindowCache: new Map(),
    _gpuFrameTextureKey: null,
    _stackTextureKey: null,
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
    updateQualityHud() {},
  });
  if (mpr) {
    const MprController = vm.runInContext("MprController", context);
    pane.mprController = new MprController(pane);
  } else {
    pane.mprController = { isResidentVolumeFor: () => false, gpuRenderer: null };
  }
  return { pane, store, entry };
}

// Waits for the fire-and-forget upgrade after the first render.
async function settle(asked, until) {
  for (let i = 0; i < 200 && !until(asked()); i += 1) await tick();
}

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

// The save hooks (js/viewer/hooks.js): measurement-save.js and key-images.js hand every change to DVHooks, no-ops by
// default, which a host or a later phase replaces.
test("save hooks: DVHooks.onMeasurementsChanged gets the user's records on every change; both hooks are no-ops by default", () => {
  const hooks = require("../app/js/viewer/hooks.js");
  assert.equal(globalThis.DVHooks, hooks);
  assert.equal(typeof hooks.onMeasurementsChanged, "function");
  assert.equal(typeof hooks.onKeyImagesChanged, "function");
  assert.equal(hooks.onMeasurementsChanged([]), undefined);
  assert.equal(hooks.onKeyImagesChanged([]), undefined);

  const Measurements = require("../app/js/viewer/measurements.js");
  const MeasurementSave = require("../app/js/viewer/measurement-save.js");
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
