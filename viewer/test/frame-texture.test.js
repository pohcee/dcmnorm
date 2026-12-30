// TextureMeta built on the page side from a raw frame (src/core/decode/frame-texture.js), against the legacy texture
// export's own meta for the same frame.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let T, F, W, wasm, mr;

test.before(async () => {
  T = await import(path.join(__dirname, "../src/core/decode/frame-texture.js"));
  W = await import(path.join(__dirname, "../src/core/decode/decode-worker.js"));
  F = await import("./fixtures.mjs");
  wasm = await F.loadWasm();
  mr = F.makeLocalFixtures(wasm).find((f) => f.path === "DISC/DICOM/A1S2/I1").bytes;
});

// Frame k through FrameDecoder, as the worker's wasm route answers it.
function decodeFrame(bytes, k) {
  const index = wasm.indexFrames(bytes);
  const decoder = new wasm.FrameDecoder(index.pixel);
  try {
    const out = new Uint8Array(decoder.frameBytes);
    decoder.decodeInto(bytes.subarray(index.spans[2 * k], index.spans[2 * k] + index.spans[2 * k + 1]), out);
    return { index, result: { frameIndex: k, width: decoder.width, height: decoder.height, sampleFormat: decoder.sampleFormat, dataBytes: out } };
  } finally {
    decoder.free();
  }
}

function modalityValues(meta, bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  for (let i = 0; i < bytes.byteLength / 2; i += 1) {
    const stored = meta.sampleFormat === "int16" ? view.getInt16(2 * i, true) : view.getUint16(2 * i, true);
    out.push(stored * meta.rescaleSlope + meta.rescaleIntercept);
  }
  return out;
}

const VARIANTS = [
  ["with the fixture's WindowCenter/Width", { set: { WindowCenter: "1000", WindowWidth: "800" } }, { center: 1000, width: 800 }],
  ["without WindowCenter/Width (derived window)", { set: { RescaleSlope: "2", RescaleIntercept: "-100" }, remove: ["WindowCenter", "WindowWidth"] }, null],
  ["with an invalid window (WindowWidth 0)", { set: { WindowWidth: "0" } }, null],
];

for (const [name, edit, voi] of VARIANTS) {
  test(`image2dMeta equals the legacy export's meta for MR frame 1, ${name}`, () => {
    const bytes = wasm.editTags(mr, edit);
    const { index, result } = decodeFrame(bytes, 1);
    const meta = T.image2dMeta(result, { values: index.values, frameIndex: 1 });
    const legacy = W.toTextureResponse(wasm.exportFrameTexture(bytes, { frameIndex: 1, compression: "none" }));
    assert.deepEqual(Object.keys(meta).sort(), Object.keys(legacy.texture).sort());
    for (const key of ["contentKind", "width", "height", "depth", "invert", "compression", "lossless", "defaultWindowCenter", "defaultWindowWidth",
      "defaultWindowFromRange", "rowSpacingMm", "colSpacingMm", "sliceSpacingMm", "origin", "rowDir", "colDir", "normalDir", "layerWindowCenters", "layerWindowWidths",
      "layerWindowFromRange", "layerInvert", "warning", "layerWarnings", "nativeWidth", "nativeHeight", "nativeDepth", "downsampled"]) {
      assert.deepEqual(meta[key], legacy.texture[key], key);
    }
    assert.equal(meta.compression, "none");
    assert.equal(meta.lossless, true);
    assert.equal(meta.sampleFormat, "uint16");
    assert.equal(meta.rescaleSlope, index.values.slope[1]);
    assert.equal(meta.rescaleIntercept, index.values.intercept[1]);
    assert.equal(meta.payloadBytesRaw, result.dataBytes.length);
    assert.equal(meta.payloadBytesStored, result.dataBytes.length);
    if (voi) {
      assert.equal(meta.defaultWindowCenter, voi.center);
      assert.equal(meta.defaultWindowWidth, voi.width);
    } else {
      assert.ok(Number.isNaN(index.values.windowCenter[1]));
      assert.equal(index.values.slope[1], Number(edit.set.RescaleSlope ?? 1));
      assert.equal(meta.defaultWindowFromRange, true);
    }
    // The same modality values as the legacy texture.
    assert.deepEqual(modalityValues(meta, result.dataBytes), modalityValues(legacy.texture, legacy.dataBytes));

    // A window the caller asks for wins over both.
    const asked = T.image2dMeta(result, { values: index.values, frameIndex: 1, window: { windowCenter: 7, windowWidth: 9 } });
    assert.equal(asked.defaultWindowCenter, 7);
    assert.equal(asked.defaultWindowWidth, 9);
  });
}

test("image2dMeta: a frame's values as scalars, and colour", () => {
  const result = { frameIndex: 0, width: 2, height: 1, sampleFormat: "int16", dataBytes: new Uint8Array(new Int16Array([-5, 20]).buffer) };
  const meta = T.image2dMeta(result, { values: { slope: 0.5, intercept: 10, windowCenter: NaN, windowWidth: NaN, invert: true }, frameIndex: 0 });
  assert.equal(meta.sampleFormat, "int16");
  assert.equal(meta.rescaleSlope, 0.5);
  assert.equal(meta.rescaleIntercept, 10);
  assert.equal(meta.invert, true);
  // modality values 7.5 and 20: window_from_stats
  assert.equal(meta.defaultWindowCenter, 14.25);
  assert.equal(meta.defaultWindowWidth, 13.5);
  // A flat frame still gets a width of 1, above its value: black, as the renderer draws it.
  const flat = T.image2dMeta({ ...result, dataBytes: new Uint8Array(4) }, { values: null, frameIndex: 0 });
  assert.equal(flat.defaultWindowCenter, 1);
  assert.equal(flat.defaultWindowWidth, 1);
  assert.equal(flat.rescaleSlope, 1);
  assert.equal(flat.rescaleIntercept, 0);

  const colour = T.image2dMeta({ frameIndex: 0, width: 2, height: 2, sampleFormat: "rgba8", dataBytes: new Uint8Array(16) }, { values: null, frameIndex: 0 });
  assert.equal(colour.sampleFormat, "rgba8");
  assert.equal("defaultWindowCenter" in colour, false);
  assert.equal(colour.invert, false);
  assert.equal(colour.payloadBytesRaw, 16);
});

test("a window of the file with a width of 0 or less, or with one half missing, is none", () => {
  const result = { frameIndex: 0, width: 2, height: 1, sampleFormat: "uint16", dataBytes: new Uint8Array(new Uint16Array([0, 99]).buffer) };
  for (const [windowCenter, windowWidth] of [[40, 0], [40, -5], [40, NaN], [NaN, 400]]) {
    const values = { slope: 1, intercept: 0, windowCenter, windowWidth, invert: false };
    const meta = T.image2dMeta(result, { values });
    assert.deepEqual([meta.defaultWindowCenter, meta.defaultWindowWidth, meta.defaultWindowFromRange], [50, 100, true]);
    assert.deepEqual(T.stackMeta([result], { values: [values], frameIndices: [0] }).layerWindowWidths, [100]);
  }
});

test("a range below 1 keeps its own width, also under a window that was asked for", () => {
  const result = { frameIndex: 0, width: 2, height: 1, sampleFormat: "uint16", dataBytes: new Uint8Array(new Uint16Array([0, 254]).buffer) };
  const values = { slope: 0.001, intercept: 0, windowCenter: NaN, windowWidth: NaN, invert: false };
  const meta = T.image2dMeta(result, { values });
  assert.ok(Math.abs(meta.defaultWindowWidth - 0.254) < 1e-6);
  assert.ok(Math.abs(meta.defaultWindowCenter - 0.127) < 1e-6);
  // As the export's: the fixture with a slope that leaves a range below 1.
  const bytes = wasm.editTags(mr, { set: { RescaleSlope: "0.0001", RescaleIntercept: "0" }, remove: ["WindowCenter", "WindowWidth"] });
  const decoded = decodeFrame(bytes, 1);
  const ours = T.image2dMeta(decoded.result, { values: decoded.index.values, frameIndex: 1 });
  const { texture } = W.toTextureResponse(wasm.exportFrameTexture(bytes, { frameIndex: 1, compression: "none" }));
  for (const key of ["defaultWindowCenter", "defaultWindowWidth", "defaultWindowFromRange"]) assert.equal(ours[key], texture[key], key);
  assert.ok(ours.defaultWindowWidth < 1);
  const window = { windowCenter: 0.1, windowWidth: 0.2 };
  for (const asked of [T.image2dMeta(result, { values, window }), T.withAskedWindow(meta, window)]) {
    assert.deepEqual([asked.defaultWindowCenter, asked.defaultWindowWidth, asked.defaultWindowFromRange], [0.1, 0.2, true]);
  }
});

test("sharedRescale: one slope/intercept for every layer, or null", () => {
  const values = { slope: new Float64Array([1, 2, 1]), intercept: new Float64Array([0, 0, 0]), windowCenter: new Float64Array(3).fill(NaN), windowWidth: new Float64Array(3).fill(NaN), invert: false };
  assert.equal(T.sharedRescale(values, [0, 1]), null);
  assert.deepEqual(T.sharedRescale(values, [0, 2]), { slope: 1, intercept: 0 });
  assert.deepEqual(T.sharedRescale({ ...values, slope: new Float64Array([NaN, 1, 1]), intercept: new Float64Array([NaN, 0, 0]) }, [0, 1]), { slope: 1, intercept: 0 });
  assert.deepEqual(T.sharedRescale(null, [0, 1]), { slope: 1, intercept: 0 });
});

test("assembleStack: layers in order; stackMeta: per-layer windows and invert", () => {
  const layer = (n, fill) => ({ width: 2, height: 1, sampleFormat: "uint16", dataBytes: new Uint8Array(new Uint16Array([fill, fill + n]).buffer) });
  const results = [layer(1, 10), layer(2, 20), layer(3, 30)];
  const stack = T.assembleStack(results);
  assert.deepEqual([...new Uint16Array(stack.buffer, stack.byteOffset, stack.length / 2)], [10, 11, 20, 22, 30, 33]);
  const values = {
    slope: new Float64Array([1, 1, 1, 1]),
    intercept: new Float64Array([0, 0, 0, 0]),
    windowCenter: new Float64Array([NaN, 50, NaN, NaN]),
    windowWidth: new Float64Array([NaN, 60, NaN, NaN]),
    invert: true,
  };
  const meta = T.stackMeta(results, { values, frameIndices: [1, 2, 3] });
  assert.equal(meta.contentKind, "framestack");
  assert.equal(meta.depth, 3);
  assert.equal(meta.nativeDepth, 3);
  assert.equal(meta.payloadBytesRaw, stack.length);
  assert.equal(meta.invert, true);
  assert.deepEqual(meta.layerInvert, [true, true, true]);
  // The first layer's own window speaks for the stack; a layer without one takes its own span, as image2dMeta gives it.
  assert.equal(meta.defaultWindowCenter, 50);
  assert.equal(meta.defaultWindowWidth, 60);
  assert.deepEqual(meta.layerWindowCenters, [50, 21.5, 32]);
  assert.deepEqual(meta.layerWindowWidths, [60, 3, 4]);
  assert.deepEqual(meta.layerWindowFromRange, [false, true, true]);
  assert.equal(meta.defaultWindowFromRange, false);
  results.forEach((result, i) => {
    const alone = T.image2dMeta(result, { values, frameIndex: i + 1 });
    assert.deepEqual([meta.layerWindowCenters[i], meta.layerWindowWidths[i], meta.layerWindowFromRange[i]], [alone.defaultWindowCenter, alone.defaultWindowWidth, alone.defaultWindowFromRange]);
  });
  const asked = T.stackMeta(results, { values, frameIndices: [1, 2, 3], window: { windowCenter: 1, windowWidth: 2 } });
  assert.equal(asked.defaultWindowCenter, 1);
  assert.equal(asked.defaultWindowWidth, 2);
  assert.throws(() => T.stackMeta(results, { values: { ...values, slope: new Float64Array([1, 1, 2, 1]) }, frameIndices: [1, 2, 3] }), /rescale/);
});

// A result whose samples can't be read: any scan of them throws. Its byteLength still sizes the meta.
const unreadable = (result) => {
  const byteLength = result.dataBytes.byteLength;
  const dataBytes = {
    byteLength,
    length: byteLength,
    byteOffset: 0,
    get buffer() {
      throw new Error("the page rescanned a frame's samples");
    },
  };
  return { ...result, dataBytes };
};

test("stackMeta / volumeMeta take the worker's storedMin/storedMax: the same meta, no rescan of the samples", () => {
  const layer = (samples, signed = false) => ({ width: 2, height: 2, sampleFormat: signed ? "int16" : "uint16", dataBytes: new Uint8Array((signed ? new Int16Array(samples) : new Uint16Array(samples)).buffer) });
  const grey = [layer([10, 400, 3, 7]), layer([9, 12, 800, 5]), layer([0, 1, 2, 65535])];
  const signed = [layer([-5, 400, 3, -700], true), layer([9, -12, 800, 5], true)];
  const values = { slope: new Float64Array([2, 2, 2]), intercept: new Float64Array([-100, -100, -100]), windowCenter: new Float64Array([NaN, NaN, NaN]), windowWidth: new Float64Array([NaN, NaN, NaN]), invert: false };
  const plan = { rowSpacingMm: 1, colSpacingMm: 1, sliceSpacingMm: 2, origin: [0, 0, 0], rowDir: [1, 0, 0], colDir: [0, 1, 0], normalDir: [0, 0, 1] };
  for (const results of [grey, signed]) {
    const frameIndices = results.map((_, i) => i);
    const scanned = T.stackMeta(results, { values, frameIndices });
    const fromWorker = results.map((r) => unreadable(T.withStoredRange({ ...r })));
    assert.equal(typeof fromWorker[0].storedMin, "number");
    assert.deepEqual(T.stackMeta(fromWorker, { values, frameIndices }), scanned);
    const rescale = { slope: 2, intercept: -100 };
    assert.deepEqual(T.volumeMeta(fromWorker, { plan, rescale }), T.volumeMeta(results, { plan, rescale }));
    // Without the worker's numbers the page still scans (a result from elsewhere).
    assert.throws(() => T.stackMeta(results.map(unreadable), { values, frameIndices }), /rescanned/);
  }
  // Layers with their own VOI and an asked window need no span at all.
  const voi = { ...values, windowCenter: new Float64Array([40, 40, 40]), windowWidth: new Float64Array([80, 80, 80]) };
  const meta = T.stackMeta(grey.map(unreadable), { values: voi, frameIndices: [0, 1, 2] });
  assert.deepEqual(meta.layerWindowCenters, [40, 40, 40]);
  assert.equal(meta.defaultWindowCenter, 40);
  assert.equal(T.volumeMeta(grey.map(unreadable), { plan, rescale: { slope: 1, intercept: 0 }, window: { windowCenter: 5, windowWidth: 6 } }).defaultWindowWidth, 6);
});

test("scanStoredRange: typed-array and unaligned (DataView) scans agree; empty is Infinity/-Infinity", () => {
  const samples = new Int16Array([5, -300, 32767, -32768, 0]);
  const aligned = new Uint8Array(samples.buffer);
  const shifted = new Uint8Array(aligned.length + 1);
  shifted.set(aligned, 1);
  for (const signed of [true, false]) {
    assert.deepEqual(T.scanStoredRange(shifted.subarray(1), signed), T.scanStoredRange(aligned, signed));
  }
  assert.deepEqual(T.scanStoredRange(aligned, true), { min: -32768, max: 32767 });
  assert.deepEqual(T.scanStoredRange(aligned, false), { min: 0, max: 65236 }); // -300 as u16
  assert.deepEqual(T.scanStoredRange(new Uint8Array(0), false), { min: Infinity, max: -Infinity });
});
