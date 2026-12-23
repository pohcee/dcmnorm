// The GPU volume renderer's upload bookkeeping, on a stubbed GL context (no WebGL in node).
const test = require("node:test");
const assert = require("node:assert/strict");
const { GpuTextureRegistry, GpuVolumeRenderer, gpuFrameId, gpuPixelChecksum, gpuPlaneSpacing, gpuWindowWidth } = require("../src/viewer/gpu-volume-renderer.js");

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

// Without shared textures: the slot is asked what it holds, by the cache key, the version and the pixels.
for (const sampleFormat of ["uint16", "rgb8"]) {
  test(`a frame the slot already holds is not uploaded again, any other version of it is (${sampleFormat})`, async () => {
    const r = stubRenderer(null);
    let made = 0;
    const deleted = [];
    Object.assign(r.gl, { createTexture: () => ({ n: (made += 1) }), deleteTexture: (t) => deleted.push(t.n) });
    Object.assign(r, { _registry: null, frameTexture: null, frameMeta: null });
    for (const own of ["_decodeSamples", "_holdTexture"]) delete r[own];
    const color = sampleFormat === "rgb8";
    const base = { width: 2, height: 2, sampleFormat, rescaleSlope: 1, rescaleIntercept: 0, lossless: true, defaultWindowCenter: 5, defaultWindowWidth: 9 };
    const upload = (more = {}, fill = 1, textureKey = "k") =>
      r.uploadFrameTextureAuto({ ...base, ...more }, color ? new Uint8Array(12).fill(fill) : new Uint8Array(new Uint16Array(4).fill(fill).buffer), { textureKey });
    const first = await upload();
    assert.equal(await upload(), first, "the slot's own");
    assert.equal(made, 1);
    const versions = [[{ downsampled: true, nativeWidth: 4, nativeHeight: 4 }], [{ lossless: false }], [{}, 2], [{}, 1, "another frame"],
      ...(color ? [] : [[{ rescaleSlope: 2 }], [{ rescaleIntercept: -1024 }], [{ defaultWindowCenter: 6 }], [{ invert: true }]])];
    for (const version of versions) {
      await upload();
      const before = made;
      const meta = await upload(...version);
      assert.equal(made, before + 1, JSON.stringify(version));
      assert.notEqual(meta.frameId, first.frameId);
      assert.equal(r.frameMeta, meta);
    }
    assert.equal(made - deleted.length, 1, "only the slot's texture is left");
    // With shared textures the upload goes through, so that the panes waiting for it get it.
    await upload();
    Object.assign(r, { _registry: new GpuTextureRegistry(), _slotEntries: { volume: null, frame: null, stack: null } });
    await upload();
    assert.equal(r._registry.get("k").state, "ready");
    assert.equal(r._registry.get("k").meta, r.frameMeta);
    assert.equal(r.frameMeta.frameId, null, "no checksum: the registry's entry is the frame's identity");
    r._registry = null;
    r._slotEntries = null;
    // Without a key nothing says which image it is.
    assert.equal((await upload({}, 1, null)).frameId, null);
    const before = made;
    await upload({}, 1, null);
    assert.equal(made, before + 1);
  });
}

test("the pixel checksum: the same for the same bytes wherever they lie, another for any changed byte", () => {
  const bytes = Uint8Array.from({ length: 23 }, (_, i) => i * 11);
  const shifted = new Uint8Array(30);
  shifted.set(bytes, 2);
  const sum = gpuPixelChecksum(bytes);
  assert.equal(gpuPixelChecksum(shifted.subarray(2, 25)), sum);
  for (let i = 0; i < bytes.length; i += 1) {
    for (const bit of [1, 128]) {
      const changed = bytes.slice();
      changed[i] ^= bit;
      assert.notEqual(gpuPixelChecksum(changed), sum, `byte ${i}`);
    }
  }
  assert.equal(gpuFrameId(null, {}, bytes), null);
});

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

test("a plane fills the canvas as an image of its size would, whatever the canvas's pixels are", () => {
  // 100 x 50 px of 2 mm in a canvas with two device pixels a px, then in one that is wider than the picture.
  const picture = { spacingMm: 2, viewWidth: 100, viewHeight: 50 };
  assert.deepEqual(gpuPlaneSpacing({ width: 200, height: 100 }, picture), [1, 1]);
  assert.deepEqual(gpuPlaneSpacing({ width: 900, height: 200 }, picture), [0.5, 0.5]);
  // Pixels that are twice as high as wide stay square on the canvas, as the image's other pictures are.
  assert.deepEqual(gpuPlaneSpacing({ width: 200, height: 100 }, { ...picture, rowSpacingMm: 4 }), [1, 2]);
  // Without a size nothing is drawn: the canvas's own pixels are not a place in the pane.
  assert.throws(() => gpuPlaneSpacing({ width: 200, height: 100 }, { spacingMm: 2 }), /view/);
});

test("the window's context for the next study: every texture of the one before is deleted, its drawing buffer and uploads go", () => {
  const { GpuSharedContext } = require("../src/viewer/gpu-volume-renderer.js");
  const deleted = [];
  const shared = Object.create(GpuSharedContext.prototype);
  const gl = new Proxy({ deleteTexture: (texture) => deleted.push(texture) }, { get: (target, name) => (name in target ? target[name] : () => ({})) });
  Object.assign(shared, { gl, lost: false, epoch: 3, renderers: new Set(), canvas: { width: 1024, height: 768 } });
  shared.registry = new GpuTextureRegistry({ destroy: (texture) => gl.deleteTexture(texture) });
  const pane = {};
  shared.registry.insert("a", { kind: "frame", texture: "ta", meta: {} }, pane);
  shared.registry.insert(null, { kind: "stack", texture: "tb", meta: {} }, pane);
  const pending = shared.registry.beginPending("c", "frame", pane);
  let waited = "waiting";
  pending.ready.then((value) => (waited = value));
  assert.equal(shared.renew(), true);
  assert.deepEqual(deleted.sort(), ["ta", "tb"]);
  assert.equal(shared.registry.get("a"), null);
  assert.deepEqual([shared.canvas.width, shared.canvas.height, shared.epoch], [1, 1, 4]);
  return Promise.resolve().then(() => assert.equal(waited, null));
});

test("a context that is lost, or still drawn into, is not kept for the next study", () => {
  const { GpuSharedContext } = require("../src/viewer/gpu-volume-renderer.js");
  for (const [lost, renderers] of [[true, new Set()], [false, new Set([{}])]]) {
    const shared = Object.assign(Object.create(GpuSharedContext.prototype), { lost, renderers, epoch: 0, canvas: { width: 8, height: 8 }, registry: new GpuTextureRegistry() });
    assert.equal(shared.renew(), false);
  }
});

test("rewriteStackLayers writes a slab's layers again into the current stack whole on the GPU, never into another or a window", () => {
  const writes = [];
  const gl = new Proxy({ texSubImage3D: (...args) => writes.push([args[4], args[10][0]]) }, {
    get: (target, name) => (name in target ? target[name] : typeof name === "string" && /^[A-Z_0-9]+$/.test(name) ? 1 : () => ({})),
  });
  const r = stubRenderer(null);
  r.gl = gl;
  const texture = {};
  const meta = { width: 2, height: 1, depth: 4, sampleFormat: "rgba8" };
  const response = { texture: { width: 2, height: 1, depth: 1, sampleFormat: "rgba8", compression: "none" }, dataBytes: new Uint8Array(8).fill(7) };
  // No stack, or another one current now: nothing.
  assert.equal(r.canRewriteStackLayers(), false);
  r._stackRewrite = { texture, rewrite: (res, range) => ({ layer: (i) => res.dataBytes.subarray(i * 8, (i + 1) * 8) }), format: 1, type: 1, alignment: 1, meta };
  r.stackTexture = {};
  assert.equal(r.rewriteStackLayers({ start: 2, count: 1 }, response), false);
  r.stackTexture = texture;
  assert.equal(r.canRewriteStackLayers(), true);
  assert.equal(r.rewriteStackLayers({ start: 9, count: 1 }, response), false, "outside the stack");
  assert.equal(r.rewriteStackLayers({ start: 2, count: 1 }, response), true);
  assert.deepEqual(writes, [[2, 7]], "layer 2, from the slab's bytes");
});

// ---- Raw samples read back ----

/** A context whose readPixels gives `sample(i)`, by the single-channel read when `single` allows it and by the guaranteed one when `rgba` does. */
function readBackContext({ single, rgba, sample = (i) => 1000 + i }) {
  const gl = { RED_INTEGER: 1, UNSIGNED_SHORT: 2, RGBA_INTEGER: 3, UNSIGNED_INT: 4, NO_ERROR: 0, IMPLEMENTATION_COLOR_READ_FORMAT: 10, IMPLEMENTATION_COLOR_READ_TYPE: 11, PACK_ALIGNMENT: 12, reads: [], error: 0 };
  gl.getParameter = (name) => ({ 10: gl.RED_INTEGER, 11: gl.UNSIGNED_SHORT, 12: 4 })[name];
  gl.pixelStorei = () => {};
  gl.getError = () => { const error = gl.error; gl.error = 0; return error; };
  gl.isContextLost = () => false;
  gl.readPixels = (x, y, w, h, format, type, out) => {
    gl.reads.push(format);
    if (!(format === gl.RED_INTEGER ? single : rgba)) { gl.error = 1282; return; }
    const step = format === gl.RED_INTEGER ? 1 : 4;
    for (let i = 0; i < w * h; i++) out[i * step] = sample(i);
  };
  return gl;
}

const LARGE = 70000; // samples, more than a small read
const readBack = (gl) => Object.assign(Object.create(GpuVolumeRenderer.prototype), { gl });

test("raw samples: a few are read the way every driver has to offer", () => {
  const gl = readBackContext({ single: true, rgba: true });
  assert.deepEqual([...readBack(gl)._readRawSamples(0, 0, 3, 1)], [1000, 1001, 1002]);
  assert.deepEqual(gl.reads, [gl.RGBA_INTEGER]);
});

test("raw samples of a whole image: the single-channel read, or the guaranteed one where that is refused, from then on at once", () => {
  const works = readBackContext({ single: true, rgba: false, sample: (i) => i % 5000 });
  assert.equal(readBack(works)._readRawSamples(0, 0, LARGE, 1)[LARGE - 1], (LARGE - 1) % 5000);
  assert.deepEqual(works.reads, [works.RED_INTEGER]);
  const gl = readBackContext({ single: false, rgba: true, sample: (i) => i % 5000 });
  const renderer = readBack(gl);
  for (let n = 0; n < 2; n++) assert.equal(renderer._readRawSamples(0, 0, LARGE, 1)[LARGE - 1], (LARGE - 1) % 5000);
  assert.deepEqual(gl.reads, [gl.RED_INTEGER, gl.RGBA_INTEGER, gl.RGBA_INTEGER]);
});

test("raw samples: none from a context that is lost over the read, which says so only once", () => {
  const gl = readBackContext({ single: false, rgba: true });
  let lost = false;
  const read = gl.readPixels;
  gl.readPixels = (...args) => {
    if (!lost) read(...args);
    lost = true;
  };
  gl.isContextLost = () => lost;
  assert.equal(readBack(gl)._readRawSamples(0, 0, LARGE, 1), null);
});

test("raw samples: none, never zeros, where nothing can be read", () => {
  for (const width of [1, LARGE]) assert.equal(readBack(readBackContext({ single: false, rgba: false }))._readRawSamples(0, 0, width, 1), null);
});
