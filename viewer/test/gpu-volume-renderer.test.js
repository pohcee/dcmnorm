// The GPU volume renderer's upload bookkeeping, on a stubbed GL context (no WebGL in node).
const test = require("node:test");
const assert = require("node:assert/strict");
const { GpuVolumeRenderer } = require("../src/viewer/gpu-volume-renderer.js");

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
