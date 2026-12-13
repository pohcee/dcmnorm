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
];

for (const [name, edit, voi] of VARIANTS) {
  test(`image2dMeta equals the legacy export's meta for MR frame 1, ${name}`, () => {
    const bytes = wasm.editTags(mr, edit);
    const { index, result } = decodeFrame(bytes, 1);
    const meta = T.image2dMeta(result, { values: index.values, frameIndex: 1 });
    const legacy = W.toTextureResponse(wasm.exportFrameTexture(bytes, { frameIndex: 1, compression: "none" }));
    assert.deepEqual(Object.keys(meta).sort(), Object.keys(legacy.texture).sort());
    for (const key of ["contentKind", "width", "height", "depth", "invert", "compression", "lossless", "defaultWindowCenter", "defaultWindowWidth",
      "rowSpacingMm", "colSpacingMm", "sliceSpacingMm", "origin", "rowDir", "colDir", "normalDir", "layerWindowCenters", "layerWindowWidths",
      "layerInvert", "nativeWidth", "nativeHeight", "nativeDepth", "downsampled"]) {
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
      assert.equal(index.values.slope[1], 2);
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
  assert.equal(meta.defaultWindowCenter, 13.75);
  assert.equal(meta.defaultWindowWidth, 12.5);
  // A flat frame still gets a width of 1.
  const flat = T.image2dMeta({ ...result, dataBytes: new Uint8Array(4) }, { values: null, frameIndex: 0 });
  assert.equal(flat.defaultWindowCenter, 0);
  assert.equal(flat.defaultWindowWidth, 1);
  assert.equal(flat.rescaleSlope, 1);
  assert.equal(flat.rescaleIntercept, 0);

  const colour = T.image2dMeta({ frameIndex: 0, width: 2, height: 2, sampleFormat: "rgba8", dataBytes: new Uint8Array(16) }, { values: null, frameIndex: 0 });
  assert.equal(colour.sampleFormat, "rgba8");
  assert.equal("defaultWindowCenter" in colour, false);
  assert.equal(colour.invert, false);
  assert.equal(colour.payloadBytesRaw, 16);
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
  // The first layer's own window speaks for the stack; a layer without one takes the span of every layer.
  assert.equal(meta.defaultWindowCenter, 50);
  assert.equal(meta.defaultWindowWidth, 60);
  assert.deepEqual(meta.layerWindowCenters, [50, 21.5, 21.5]);
  assert.deepEqual(meta.layerWindowWidths, [60, 23, 23]);
  const asked = T.stackMeta(results, { values, frameIndices: [1, 2, 3], window: { windowCenter: 1, windowWidth: 2 } });
  assert.equal(asked.defaultWindowCenter, 1);
  assert.equal(asked.defaultWindowWidth, 2);
  assert.throws(() => T.stackMeta(results, { values: { ...values, slope: new Float64Array([1, 1, 2, 1]) }, frameIndices: [1, 2, 3] }), /rescale/);
});
