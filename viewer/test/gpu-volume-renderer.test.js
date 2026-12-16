// The GPU volume renderer's upload bookkeeping, on a stubbed GL context (no WebGL in node).
const test = require("node:test");
const assert = require("node:assert/strict");
const { GpuTextureRegistry, GpuVolumeRenderer, gpuWindowWidth } = require("../src/viewer/gpu-volume-renderer.js");

// A GL stand-in: every call is a no-op and every constant a number.
function fakeGl() {
  return new Proxy({}, {
    get: (target, name) => (name in target ? target[name] : typeof name === "string" && /^[A-Z_0-9]+$/.test(name) ? 1 : () => ({})),
  });
}

function stubRenderer(lastDraw) {
  const r = Object.create(GpuVolumeRenderer.prototype);
  Object.assign(r, {
    gl: fakeGl(),
    _lastDraw: lastDraw,
    _volumeFloatRenderable: false,
    _assertLive() {},
    _contextEpoch: () => 0,
    _decodeSamples: async (meta) => ({ samples: new Uint16Array(meta.width * meta.height * meta.depth), effectiveIntercept: 0, decodeWasFree: true }),
    _convertVolumeOnCpu() {},
    _holdTexture() {},
  });
  return r;
}

const META = { width: 2, height: 2, depth: 2, rescaleSlope: 1, rescaleIntercept: 0, lossless: true };

// CodeRabbit a08c8df4: a late upload the pane no longer wants keeps the volume it shows redrawable.
test("a refused volume upload keeps the last plane draw, so redraw and snapshot still work", async () => {
  const shown = { method: "drawPlane", params: { shown: "b" } };
  const r = stubRenderer(shown);
  r.volumeMeta = { shown: "b" };
  const result = await r._uploadVolumeTexture(META, new Uint8Array(0), null, null, () => false);
  assert.equal(result, null);
  assert.equal(r._lastDraw, shown, "the shown volume's redraw record stays");
  assert.deepEqual(r.volumeMeta, { shown: "b" });
});

test("a taken volume upload forgets the old plane draw", async () => {
  const r = stubRenderer({ method: "drawPlane", params: {} });
  const result = await r._uploadVolumeTexture(META, new Uint8Array(0), null, null, () => true);
  assert.ok(result);
  assert.equal(r._lastDraw, null);
});

// A frame load whose pane moved on while it decoded: gray and colour, with a registry (shared context) and without.
for (const sampleFormat of ["uint16", "rgb8"]) {
  for (const keyed of [false, true]) {
    test(`a frame upload no longer wanted once decoded leaves the frame slot alone (${sampleFormat}, ${keyed ? "keyed" : "own texture"})`, async () => {
      const shown = { method: "drawFrame", params: {} };
      const r = stubRenderer(shown);
      const meta = { ...META, depth: 1, sampleFormat };
      const held = { texture: {}, meta: { shown: "a" } };
      const registry = keyed ? new GpuTextureRegistry() : null;
      Object.assign(r, { _registry: registry, _slotEntries: { volume: null, frame: null, stack: null }, frameTexture: held.texture, frameMeta: held.meta });
      r._holdTexture = GpuVolumeRenderer.prototype._holdTexture;
      let wanted = true;
      const decoded = () => { wanted = false; };
      r._decodeSamples = async () => { decoded(); return { samples: new Uint16Array(4), effectiveIntercept: 0, decodeWasFree: true }; };
      r._decodeRgbSamples = async () => { decoded(); return new Uint8Array(12); };
      const upload = () => r.uploadFrameTextureAuto(meta, new Uint8Array(0), { textureKey: "b", isWanted: () => wanted });
      assert.equal(await upload(), null);
      assert.equal(r.frameTexture, held.texture);
      assert.equal(r.frameMeta, held.meta);
      assert.equal(r._lastDraw, shown, "the shown frame stays redrawable");
      if (keyed) assert.ok(!registry.get("b"), "a pane waiting for this frame uploads its own");
      // Not wanted before the decode: not decoded either.
      let decodes = 0;
      r._decodeSamples = r._decodeRgbSamples = async () => { decodes += 1; };
      if (keyed) assert.equal(await upload(), null);
      assert.equal(decodes, 0);
      // Wanted: it takes the slot.
      wanted = true;
      r._decodeSamples = async () => ({ samples: new Uint16Array(4), effectiveIntercept: 0, decodeWasFree: true });
      r._decodeRgbSamples = async () => new Uint8Array(12);
      const taken = await upload();
      assert.ok(taken);
      assert.equal(r.frameMeta, taken);
      assert.notEqual(r.frameTexture, held.texture);
    });
  }
}

// A range below 1 has no linear window: exact, a negative uWindowWidth. A window of the file is never turned into one.
test("gpuWindowWidth: exact only below 1 on an image without a window", () => {
  const cases = [[0.25, true, -0.25], [0.25, false, 0.25], [1, true, 1], [400, true, 400], [0, true, 0], [-5, false, 0], [null, true, 1], [0.25, undefined, 0.25]];
  for (const [width, fromRange, expected] of cases) assert.equal(gpuWindowWidth(width, fromRange), expected);
});

test("a fused overlay without a window runs from its smallest to its largest value", () => {
  const { fsnDefaultOverlayWindow } = require("../src/viewer/fusion.js");
  const window = (center, width, fromRange) => fsnDefaultOverlayWindow({ modality: "MR", meta: { defaultWindowCenter: center, defaultWindowWidth: width, defaultWindowFromRange: fromRange } });
  assert.deepEqual(window(1, 2, true), { low: 0, width: 1 }); // values 0 and 1
  assert.deepEqual(window(0.1, 0.2, true), { low: 0, width: 0.2 });
  assert.deepEqual(window(40, 400, false), { low: -160, width: 400 });
});
