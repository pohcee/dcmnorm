// A volume shown while it goes up (gpu-volume-renderer.js uploadVolumeTexture's onFilling): its slabs in order from the
// layer the pane looks at, in short tasks, one upload for every pane of the window that asks for it at the same time, and
// what each pane draws of it meanwhile (gpuFilledLayers). On a stubbed GL context (no WebGL in node).
const test = require("node:test");
const assert = require("node:assert/strict");
const { GpuTextureRegistry, GpuVolumeRenderer, GPU_VOLUME_EDGE, gpuFilledLayers } = require("../src/viewer/gpu-volume-renderer.js");

// A GL stand-in: every call is a no-op, every constant 1 (so a fence is always signalled), and textures are objects.
function fakeGl(overrides = {}) {
  let made = 0;
  const base = { createTexture: () => ({ id: ++made }), getSyncParameter: () => 1, getParameter: () => 2048, ...overrides };
  return new Proxy(base, {
    get: (target, name) => (name in target ? target[name] : typeof name === "string" && /^[A-Z_0-9]+$/.test(name) ? 1 : () => ({})),
  });
}

// A pane's renderer on the window's shared registry (or its own), converting on the "CPU" (`convert` per slab).
function pane(registry, { convert = () => {}, decodes = { n: 0 } } = {}) {
  const r = Object.create(GpuVolumeRenderer.prototype);
  Object.assign(r, {
    gl: fakeGl(),
    canvas: null,
    _registry: registry,
    _shared: null,
    _slotEntries: { volume: null, frame: null, stack: null },
    _lastDraw: null,
    _volumeFloatRenderable: false,
    _assertLive() {},
    _contextEpoch: () => 0,
    async _decodeSamples(meta) {
      decodes.n += 1;
      return { samples: new Uint16Array(meta.width * meta.height * meta.depth), effectiveIntercept: 0, decodeWasFree: true };
    },
    _convertVolumeOnCpu(texture, samples, meta, plan, z0, count) { convert(z0, count); },
  });
  return r;
}

// 16 layers of 1 MB each: 4 slabs of 4 layers (VOLUME_CONVERT_SLAB_BYTES 4 MB, 2 bytes a voxel).
const META = { width: 512, height: 1024, depth: 16, rescaleSlope: 1, rescaleIntercept: 0, lossless: true };
const busy = (ms) => { const until = performance.now() + ms; while (performance.now() < until); };

test("the slabs of a volume go up from the one the pane looks at, outward, so what is in is one run of layers", () => {
  const order = GpuVolumeRenderer.volumeSlabOrder(10, 2, 5);
  assert.deepEqual(order, [[4, 2], [2, 2], [6, 2], [0, 2], [8, 2]]);
  let lo = Infinity;
  let hi = -Infinity;
  for (const [z0, count] of order) {
    // Each one touches the run so far: no gap between what is in.
    if (lo !== Infinity) assert.ok(z0 + count === lo || z0 === hi + 1, `slab ${z0} touches [${lo}, ${hi}]`);
    lo = Math.min(lo, z0);
    hi = Math.max(hi, z0 + count - 1);
  }
  assert.deepEqual([lo, hi], [0, 9]);
  // At either end, or without a layer: from there; a last slab shorter than the others.
  assert.deepEqual(GpuVolumeRenderer.volumeSlabOrder(7, 3, 0), [[0, 3], [3, 3], [6, 1]]);
  assert.deepEqual(GpuVolumeRenderer.volumeSlabOrder(7, 3, 6), [[6, 1], [3, 3], [0, 3]]);
  assert.deepEqual(GpuVolumeRenderer.volumeSlabOrder(7, 3, undefined), GpuVolumeRenderer.volumeSlabOrder(7, 3, 0));
  assert.deepEqual(GpuVolumeRenderer.volumeSlabOrder(7, 3, 99), GpuVolumeRenderer.volumeSlabOrder(7, 3, 6));
});

test("a plane of a volume going up is drawn as far as its layers are in, and a whole one to its edges as before", () => {
  const E = GPU_VOLUME_EDGE;
  assert.deepEqual(gpuFilledLayers({ depth: 10 }), [-E, 9 + E], "whole");
  const [from, to] = gpuFilledLayers({ depth: 10, filled: null });
  assert.ok(from > to, "nothing in: nothing drawn");
  assert.deepEqual(gpuFilledLayers({ depth: 10, filled: [3, 6] }), [3, 6]);
  assert.deepEqual(gpuFilledLayers({ depth: 10, filled: [0, 6] }), [-E, 6], "the first layer's edge as a whole volume's");
  assert.deepEqual(gpuFilledLayers({ depth: 10, filled: [3, 9] }), [3, 9 + E]);
  assert.deepEqual(gpuFilledLayers({ depth: 10, filled: [0, 9] }), gpuFilledLayers({ depth: 10 }));
});

test("three panes asking for one volume at the same time: one decode, one texture, each pane draws it as it fills", async () => {
  const registry = new GpuTextureRegistry();
  const decodes = { n: 0 };
  const panes = [pane(registry, { decodes }), pane(registry, { decodes }), pane(registry, { decodes })];
  const seen = panes.map(() => []);
  const uploads = panes.map((r, i) => r.uploadVolumeTexture(META, new Uint8Array(0), {
    textureKey: "series@1",
    focusLayer: 5,
    onFilling: (meta) => seen[i].push(meta.filled === null ? null : meta.filled && [...meta.filled]),
  }));
  const metas = await Promise.all(uploads);
  assert.equal(decodes.n, 1, "decoded once");
  assert.ok(metas[0] && metas.every((meta) => meta === metas[0]), "the same volume for each");
  assert.ok(!("filled" in metas[0]), "whole");
  const texture = panes[0].volumeTexture;
  assert.ok(texture && panes.every((r) => r.volumeTexture === texture && r.volumeMeta === metas[0]), "one texture in every slot");
  const entry = registry.get("series@1");
  assert.equal(entry.state, "ready");
  assert.equal(entry.owners.size, 3);
  for (const list of seen) {
    // Told at once (nothing in yet, or what is in by the time it took it), then as more came in.
    assert.ok(list.length >= 2, JSON.stringify(list));
    const runs = list.filter(Boolean);
    assert.deepEqual(runs[0], [4, 7], "the slab with the layer the pane looks at, alone, first");
    assert.deepEqual(runs[runs.length - 1], [0, 15]);
  }
});

test("the upload is cut in tasks of VOLUME_UPLOAD_BUDGET_MS between which the page runs", async () => {
  // 16 slabs of 6 ms each: about 4 a task after the first, which is the pane's slab alone.
  const meta = { ...META, depth: 64 };
  const tasks = [];
  let current = null;
  const r = pane(null, { convert: () => { if (!current) tasks.push((current = { slabs: 0, start: performance.now() })); current.slabs += 1; current.ms = performance.now() - current.start; busy(6); } });
  const turn = r._volumeUploadTurn.bind(r);
  r._volumeUploadTurn = async (...args) => { if (current) current.ms = performance.now() - current.start; current = null; return turn(...args); };
  const result = await r._uploadVolumeTexture(meta, new Uint8Array(0), null, null, () => true, { onFilling: () => {}, focusLayer: 0 });
  assert.ok(result);
  assert.equal(tasks.reduce((n, t) => n + t.slabs, 0), 16);
  assert.equal(tasks[0].slabs, 1, "the pane's slab alone first");
  assert.ok(tasks.length >= 4, `${tasks.length} tasks`);
  // A task stops once over its budget: at most one slab past it.
  for (const t of tasks) assert.ok(t.ms < GpuVolumeRenderer.VOLUME_UPLOAD_BUDGET_MS + 6 + 10, `a task of ${t.ms.toFixed(1)} ms`);
});

test("an upload that fails while panes hold its texture: every slot that took it is emptied, and each pane's load gives null", async () => {
  const registry = new GpuTextureRegistry();
  let slabs = 0;
  const uploader = pane(registry, { convert: () => { if (++slabs === 3) throw new Error("lost"); } });
  const other = pane(registry);
  let otherTold = 0;
  const uploading = uploader.uploadVolumeTexture(META, new Uint8Array(0), { textureKey: "k", onFilling: () => {}, focusLayer: 0 });
  // The other pane asks once the texture exists: it takes it as it fills.
  await registry.get("k").started;
  const adopting = other.adoptSharedTexture("volume", "k", { onFilling: () => { otherTold += 1; } });
  await assert.rejects(uploading, /lost/);
  assert.equal(await adopting, null);
  assert.ok(otherTold >= 1);
  for (const r of [uploader, other]) {
    assert.equal(r.volumeTexture, null);
    assert.equal(r._slotEntries.volume, null);
  }
  assert.equal(registry.get("k"), null, "a later ask uploads it again");
});

test("an upload without a key that fails as it fills: the slot is emptied, its entry with it", async () => {
  const deleted = [];
  const registry = new GpuTextureRegistry({ destroy: (texture) => deleted.push(texture) });
  let slabs = 0;
  const r = pane(registry, { convert: () => { if (++slabs === 2) throw new Error("lost"); } });
  r.gl = fakeGl({ deleteTexture: (texture) => deleted.push(texture) });
  await assert.rejects(r.uploadVolumeTexture(META, new Uint8Array(0), { onFilling: () => {}, focusLayer: 0 }), /lost/);
  assert.equal(r.volumeTexture, null);
  assert.equal(r.volumeMeta, null);
  assert.equal(r._slotEntries.volume, null);
  assert.equal(deleted.length, 1, "deleted once");
});

test("an upload nobody holds any more stops between two tasks; a pane that waited without onFilling gets it whole", async () => {
  const registry = new GpuTextureRegistry();
  const uploader = pane(registry);
  const waiter = pane(registry);
  const uploading = uploader.uploadVolumeTexture(META, new Uint8Array(0), { textureKey: "w", onFilling: () => {}, focusLayer: 0 });
  await registry.get("w").started;
  // Whole only: it waits for the end and takes the same texture.
  const whole = await waiter.adoptSharedTexture("volume", "w", {});
  const meta = await uploading;
  assert.equal(whole, meta);
  assert.equal(waiter.volumeTexture, uploader.volumeTexture);

  // The only pane that held it lets it go: the rest isn't uploaded.
  const lone = pane(new GpuTextureRegistry());
  let converted = 0;
  lone._convertVolumeOnCpu = () => { converted += 1; busy(8); if (converted === 2) lone._releaseTexture("volume"); };
  const result = await lone.uploadVolumeTexture({ ...META, depth: 64 }, new Uint8Array(0), { textureKey: "x", onFilling: () => {}, focusLayer: 0 });
  assert.equal(result, null);
  assert.ok(converted < 16, `${converted} of 16 slabs`);
});

test("a volume's texture made ahead is the one its upload takes; another size, or none reserved, makes its own", async () => {
  const deleted = [];
  const home = { lost: false, epoch: 1, volumeSpare: null, gl: null };
  const r = pane(null);
  r.gl = fakeGl({ deleteTexture: (texture) => deleted.push(texture) });
  home.gl = r.gl;
  r._shared = home;
  assert.equal(r.reserveVolumeTexture("k", { width: 512, height: 1024, depth: 16 }), true);
  const reserved = home.volumeSpare.texture;
  assert.equal(r.reserveVolumeTexture("k", { width: 512, height: 1024, depth: 16 }), true, "once");
  assert.equal(home.volumeSpare.texture, reserved);
  r._holdTexture = (kind, texture) => { r.volumeTexture = texture; };
  await r._uploadVolumeTexture(META, new Uint8Array(0), null, null, () => true, { textureKey: "k" });
  assert.equal(r.volumeTexture, reserved);
  assert.equal(home.volumeSpare, null);
  // Another size: dropped, and the upload makes its own.
  r.reserveVolumeTexture("k", { width: 256, height: 256, depth: 8 });
  const wrong = home.volumeSpare.texture;
  await r._uploadVolumeTexture(META, new Uint8Array(0), null, null, () => true, { textureKey: "k" });
  assert.notEqual(r.volumeTexture, wrong);
  assert.ok(deleted.includes(wrong));
  // Another key reserved: the one before goes; a context lost since: its texture is not the upload's.
  r.reserveVolumeTexture("a", { width: 4, height: 4, depth: 4 });
  const a = home.volumeSpare.texture;
  r.reserveVolumeTexture("b", { width: 4, height: 4, depth: 4 });
  assert.ok(deleted.includes(a));
  home.epoch += 1;
  assert.equal(r._takeVolumeSpare("b", { width: 4, height: 4, depth: 4 }), null);
  // Without a shared context there is nothing to reserve.
  assert.equal(pane(null).reserveVolumeTexture("k", { width: 4, height: 4, depth: 4 }), false);
});

test("a reserved texture goes when the renderer that reserved it lets it go or is disposed, not another's", () => {
  const deleted = [];
  const home = { lost: false, epoch: 1, volumeSpare: null, gl: null, detach() {} };
  const [mine, other] = [pane(null), pane(null)];
  mine.gl = other.gl = home.gl = fakeGl({ deleteTexture: (texture) => deleted.push(texture) });
  mine._shared = other._shared = home;
  mine.reserveVolumeTexture("k", { width: 4, height: 4, depth: 4 });
  const reserved = home.volumeSpare.texture;
  other.releaseVolumeSpare();
  mine.releaseVolumeSpare("another key");
  assert.equal(home.volumeSpare && home.volumeSpare.texture, reserved, "not the other pane's, nor another key's");
  mine.releaseVolumeSpare("k");
  assert.equal(home.volumeSpare, null);
  assert.ok(deleted.includes(reserved));
  mine.reserveVolumeTexture("k", { width: 4, height: 4, depth: 4 });
  const again = home.volumeSpare.texture;
  mine._stackLayerWaiters = [];
  mine.dispose();
  assert.equal(home.volumeSpare, null);
  assert.ok(deleted.includes(again));
});

test("a volume's layers are put together in turns of ASSEMBLE_TURN_BYTES, the same bytes as in one go", async () => {
  const { assembleInTurns, assembleStack } = await import("../src/core/decode/frame-texture.js");
  const parts = [new Uint8Array([1, 2, 3, 4, 5]), new Uint8Array([6, 7]), new Uint8Array(0), new Uint8Array([8, 9, 10, 11])];
  let turns = 0;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { turns += 1; return realSetTimeout(fn, ms); };
  try {
    const out = await assembleInTurns(parts, { turnBytes: 3 });
    assert.deepEqual([...out], [...assembleStack(parts.map((dataBytes) => ({ dataBytes })))]);
    assert.equal(turns, 3, "11 bytes in turns of 3: three times the page's turn");
    turns = 0;
    assert.deepEqual([...await assembleInTurns(parts)], [...out]);
    assert.equal(turns, 0, "a small one at once");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("one pane's two loads of a volume going up: the second takes what the first fills, and the upload goes to the end", async () => {
  const registry = new GpuTextureRegistry();
  const decodes = { n: 0 };
  const r = pane(registry, { decodes });
  const first = r.uploadVolumeTexture(META, new Uint8Array(0), { textureKey: "one", onFilling: () => {}, focusLayer: 0 });
  await registry.get("one").started;
  let told = 0;
  const second = r.uploadVolumeTexture(META, new Uint8Array(0), { textureKey: "one", onFilling: () => { told += 1; }, focusLayer: 0 });
  const [a, b] = await Promise.all([first, second]);
  assert.ok(a && a === b, "the same whole volume");
  assert.ok(!("filled" in a));
  assert.equal(decodes.n, 1);
  assert.ok(told >= 1);
  assert.equal(registry.get("one").owners.size, 1);
});

test("the last pane that holds a volume going up lets it go: a pane waiting for it whole gets null and uploads its own", async () => {
  const registry = new GpuTextureRegistry();
  const uploader = pane(registry, { convert: () => busy(8) });
  const uploading = uploader.uploadVolumeTexture({ ...META, depth: 64 }, new Uint8Array(0), { textureKey: "gone", onFilling: () => {}, focusLayer: 0 });
  const entry = registry.get("gone");
  await entry.started;
  const waiting = entry.ready;
  uploader._releaseTexture("volume");
  assert.equal(await waiting, null);
  assert.equal(await uploading, null);
  assert.equal(registry.get("gone"), null);
});
