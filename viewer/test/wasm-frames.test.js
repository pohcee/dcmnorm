// The wasm frame APIs (indexFrames, FrameDecoder, singleFrameObject) against the vendored dcmnorm-wasm.
const test = require("node:test");
const assert = require("node:assert/strict");

const MIB = 1024 * 1024;
const fixtures = () => import("./fixtures.mjs");

function counting(source) {
  const reads = [];
  return {
    reads,
    size: source.size,
    read(offset, length) {
      const out = source.read(offset, length);
      reads.push({ offset, length: out.length });
      return out;
    },
  };
}

function frameSpan(bytes, index, k) {
  const offset = index.spans[2 * k];
  const length = index.spans[2 * k + 1];
  return bytes.subarray(offset, offset + length);
}

test("indexFrames reads the header and windows only", async () => {
  const F = await fixtures();
  const wasm = await F.loadWasm();
  const virtual = F.virtualEncapsulated({ fragments: 20000, fragmentBytes: 2000, frames: 20000 });
  const source = counting(virtual);
  const index = wasm.indexFrames(source);
  assert.equal(index.method, "scan");
  assert.equal(index.complete, true);
  assert.equal(index.spans.length, 2 * 20000);
  assert.ok(index.spans instanceof Float64Array);
  assert.equal(index.fragments, 20000);
  assert.equal(index.pixel.numberOfFrames, 20000);
  assert.equal(index.pixelDataOffset, virtual.prefix.length - 8 - 12);
  assert.deepEqual([...index.header], [...virtual.prefix.subarray(0, index.pixelDataOffset)]);
  const afterHeader = source.reads.filter((r) => r.offset >= index.valueOffset);
  assert.ok(afterHeader.length <= Math.ceil(index.valueLength / (4 * MIB)) + 4, `${afterHeader.length} reads`);
  const bytes = afterHeader.reduce((n, r) => n + r.length, 0);
  assert.ok(bytes <= index.valueLength + 4 * MIB, `${bytes} bytes`);
  assert.equal(index.spans[0], index.valueOffset + 8);

  const whole = counting(virtual);
  assert.equal(wasm.indexFrames(whole, { window: MIB, useOffsetTables: false }).method, "scan");
});

test("indexFrames: header equals the source prefix; no Pixel Data; error codes", async () => {
  const F = await fixtures();
  const wasm = await F.loadWasm();
  const bytes = F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.201");
  const index = wasm.indexFrames(bytes);
  assert.equal(index.version, 1);
  assert.ok(["eot", "bot"].includes(index.method), index.method);
  assert.deepEqual([...index.header], [...bytes.subarray(0, index.pixelDataOffset)]);
  assert.equal(index.values.slope.length, 3);
  assert.equal(index.pixel.transferSyntaxUid, "1.2.840.10008.1.2.4.201");

  const pdf = wasm.indexFrames(F.repoFile("pdf.dcm"));
  assert.equal(pdf.pixel, null);
  assert.equal(pdf.pixelDataOffset, -1);
  assert.equal(pdf.spans, null);
  assert.equal(pdf.unsupported, "no_pixel_data");

  const lying = F.virtualEncapsulated({ fragments: 2, fragmentBytes: 100, frames: 5000 });
  assert.throws(() => wasm.indexFrames(lying), (e) => e.code === "DV_FRAMES_IMPOSSIBLE" && /frames/i.test(e.message));
  assert.throws(() => wasm.indexFrames(new Uint8Array(10)), (e) => e.code === "DV_FRAMES_INVALID");
  const broken = { size: 1000, read() { throw new Error("boom"); } };
  assert.throws(() => wasm.indexFrames(broken), (e) => e.code === "DV_FRAMES_IO" && /boom/.test(e.message) && e.cause instanceof Error && e.cause.message === "boom");
  // Every read fails, each with its own error: the cause is the one the message names (the first).
  let n = 0;
  const failing = { size: bytes.length, read() { n += 1; throw new Error(`boom ${n}`); } };
  assert.throws(() => wasm.indexFrames(failing), (e) => e.code === "DV_FRAMES_IO" && e.cause instanceof Error && e.message.includes(e.cause.message));
  // A later failure of another kind carries no stale cause.
  assert.throws(() => wasm.indexFrames(new Uint8Array(10)), (e) => e.cause === undefined);
  // A read that answers with a Promise (an async read) can't be awaited inside the synchronous index: refused, as I/O.
  const later = { size: bytes.length, read: async (o, n) => bytes.subarray(o, o + n) };
  assert.throws(() => wasm.indexFrames(later), (e) => e.code === "DV_FRAMES_IO" && /synchronously/.test(e.message));
  // useOffsetTables: false on a file with a Basic Offset Table: scanned, the same frames.
  const scanned = wasm.indexFrames(bytes, { useOffsetTables: false });
  assert.equal(index.method, "bot");
  assert.equal(scanned.method, "scan");
  assert.deepEqual([...scanned.spans], [...index.spans]);
  assert.throws(() => wasm.indexFrames(bytes, { window: -1 }), (e) => e.code === "DV_FRAME_ARGUMENT");
  // "1 to 16 MiB", both ends inclusive.
  assert.equal(wasm.indexFrames(bytes, { window: 1 }).method, index.method);
  assert.equal(wasm.indexFrames(bytes, { window: 16 * MIB }).method, index.method);
  assert.throws(
    () => wasm.indexFrames(bytes, { window: 16 * MIB + 1 }),
    (e) => e.code === "DV_FRAME_ARGUMENT" && /1 to 16 MiB/.test(e.message),
  );
});

// The wasm build has no RLE encoder, so RLE is checked on the repo's one-frame RLE file.
const STORED = [
  ["1.2.840.10008.1.2.1", (F, wasm) => F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.1")],
  ["1.2.840.10008.1.2.5", (F) => F.repoFile("mr_rle.dcm")],
  ["1.2.840.10008.1.2.4.80", (F, wasm) => F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.80")],
  ["1.2.840.10008.1.2.4.90", (F, wasm) => F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.90")],
  ["1.2.840.10008.1.2.4.201", (F, wasm) => F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.201")],
];

for (const [ts, load] of STORED) {
  test(`FrameDecoder equals exportFrameTexture (${ts})`, async () => {
    const F = await fixtures();
    const wasm = await F.loadWasm();
    const bytes = load(F, wasm);
    const index = wasm.indexFrames(bytes);
    assert.ok(index.spans, "spans");
    assert.equal(index.pixel.transferSyntaxUid, ts);
    const decoder = new wasm.FrameDecoder(index.pixel);
    try {
      assert.equal(decoder.width, index.pixel.columns);
      assert.equal(decoder.height, index.pixel.rows);
      assert.equal(decoder.sampleFormat, index.pixel.pixelRepresentation ? "int16" : "uint16");
      assert.equal(decoder.frameBytes, decoder.width * decoder.height * 2);
      for (let k = 0; k < index.pixel.numberOfFrames; k += 1) {
        const out = new Uint8Array(decoder.frameBytes);
        decoder.decodeInto(frameSpan(bytes, index, k), out);
        const stored = index.pixel.pixelRepresentation ? new Int16Array(out.buffer) : new Uint16Array(out.buffer);
        const texture = wasm.exportFrameTexture(bytes, { frameIndex: k, compression: "none" });
        const payload = texture.payload;
        const expected = index.pixel.pixelRepresentation
          ? new Int16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2)
          : new Uint16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2);
        assert.equal(stored.length, expected.length);
        for (let i = 0; i < stored.length; i += 1) {
          const got = stored[i] * index.values.slope[k] + index.values.intercept[k];
          const want = expected[i] * texture.rescaleSlope + texture.rescaleIntercept;
          assert.ok(Math.abs(got - want) <= 1e-9, `${ts} frame ${k} sample ${i}: ${got} vs ${want}`);
        }
      }
    } finally {
      decoder.free();
    }
  });
}

for (const name of ["sc_jpeg_baseline.dcm"]) {
  test(`colour equals exportFrameTextureRgb (${name})`, async () => {
    const F = await fixtures();
    const wasm = await F.loadWasm();
    const bytes = F.repoFile(name);
    const index = wasm.indexFrames(bytes);
    assert.equal(index.values, null);
    const decoder = new wasm.FrameDecoder(index.pixel);
    assert.equal(decoder.sampleFormat, "rgba8");
    const out = new Uint8Array(decoder.frameBytes);
    decoder.decodeInto(frameSpan(bytes, index, 0), out);
    const texture = wasm.exportFrameTextureRgb(bytes, { frameIndex: 0, compression: "none" });
    assert.equal(out.length / 4 * 3, texture.payload.length);
    for (let p = 0; p < out.length / 4; p += 1) {
      for (let c = 0; c < 3; c += 1) assert.equal(out[4 * p + c], texture.payload[3 * p + c], `${name} pixel ${p}`);
      assert.equal(out[4 * p + 3], 255);
    }
    decoder.free();
  });
}

test("a slide with an optical-path ICC profile: the export applies it, equals the lone-frame route, and differs from the raw decoder", async () => {
  const F = await fixtures();
  const wasm = await F.loadWasm();
  const bytes = F.repoFile("wsi.dcm");
  const index = wasm.indexFrames(bytes);
  assert.equal(index.pixel.hasIccProfile, true);
  const span = frameSpan(bytes, index, 0);
  const whole = wasm.exportFrameTextureRgb(bytes, { frameIndex: 0, compression: "none" });
  // The legacy route: the frame as its own object, its optical path's profile promoted to the top level.
  const lone = wasm.singleFrameObject(index.header, 0, span, index.pixel);
  const viaLone = wasm.exportFrameTextureRgb(lone, { frameIndex: 0, compression: "none" });
  F.assertBytesEqual(whole.payload, viaLone.payload, "whole-file export vs lone frame");
  // The raw decoder skips ICC (the worker routes an ICC file to the legacy route), so its colours differ.
  const decoder = new wasm.FrameDecoder(index.pixel);
  const out = new Uint8Array(decoder.frameBytes);
  decoder.decodeInto(span, out);
  decoder.free();
  let differing = 0;
  for (let p = 0; p < out.length / 4; p += 1) if (out[4 * p] !== whole.payload[3 * p]) differing += 1;
  assert.ok(differing > 0, "the profile changes colour");
});

test("constructor and decodeInto errors carry stable codes", async () => {
  const F = await fixtures();
  const wasm = await F.loadWasm();
  const bytes = F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.80");
  const index = wasm.indexFrames(bytes);

  const palette = { ...index.pixel, photometricInterpretation: "PALETTE COLOR" };
  assert.deepEqual({ ...wasm.frameDecoderSupport(palette) }, { supported: false, reason: "photometric" });
  assert.equal(wasm.frameDecoderSupport(index.pixel).supported, true);
  assert.throws(() => new wasm.FrameDecoder(palette), (e) => /^unsupported: photometric/.test(e.message) && e.code === "unsupported:photometric");
  assert.throws(() => new wasm.FrameDecoder({ ...index.pixel, rows: "x" }), (e) => e.code === "DV_FRAME_ARGUMENT");

  const decoder = new wasm.FrameDecoder(index.pixel);
  const span = frameSpan(bytes, index, 0);
  const out = new Uint8Array(decoder.frameBytes);
  const shifted = bytes.subarray(index.spans[0] + 2, index.spans[0] + 2 + index.spans[1]);
  assert.throws(() => decoder.decodeInto(shifted, out), (e) => /^bad frame span/.test(e.message) && e.code === "bad_span");
  assert.throws(() => decoder.decodeInto(span, new Uint8Array(out.length - 1)), (e) => /^output size/.test(e.message) && e.code === "output_size");

  // a span that is well-formed items but not a JPEG-LS stream: a codec failure, terminal
  const junk = new Uint8Array(8 + 16);
  junk.set([0xfe, 0xff, 0x00, 0xe0, 16, 0, 0, 0]);
  assert.throws(() => decoder.decodeInto(junk, out), (e) => e.code === "codec" && /^decode failed/.test(e.message));

  // a J2K codestream whose SIZ disagrees with the facts: use the legacy route
  const j2k = F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.90");
  const j2kIndex = wasm.indexFrames(j2k);
  const deeper = new wasm.FrameDecoder({ ...j2kIndex.pixel, bitsStored: 8 });
  const right = new wasm.FrameDecoder(j2kIndex.pixel);
  const [got, want] = [deeper, right].map((d) => {
    const samples = new Uint8Array(d.frameBytes);
    d.decodeInto(frameSpan(j2k, j2kIndex, 0), samples);
    return samples;
  });
  assert.deepEqual(got, want, "a codestream deeper than BitsStored: the samples as they are stored");
  assert.deepEqual([deeper.warning, right.warning], ["bit_depth_uncertain", undefined]);
  const wrong = new wasm.FrameDecoder({ ...j2kIndex.pixel, samplesPerPixel: 3, bitsAllocated: 8, bitsStored: 8, photometricInterpretation: "RGB" });
  assert.throws(() => wrong.decodeInto(frameSpan(j2k, j2kIndex, 0), new Uint8Array(wrong.frameBytes)), (e) => e.code === "unsupported:codestream_mismatch");
});

test("singleFrameObject renders frame k", async () => {
  const F = await fixtures();
  const wasm = await F.loadWasm();
  for (const bytes of [F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.1"), F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.90")]) {
    const index = wasm.indexFrames(bytes);
    const one = wasm.singleFrameObject(index.header, 1, frameSpan(bytes, index, 1), index.pixel);
    const got = wasm.renderFrame(one, { frameIndex: 0 });
    const want = wasm.renderFrame(bytes, { frameIndex: 1 });
    F.assertBytesEqual(Buffer.from(got.data), Buffer.from(want.data), "bytes differ");
  }
  const index = wasm.indexFrames(F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.1"));
  assert.throws(() => wasm.singleFrameObject(new Uint8Array(20), 0, new Uint8Array(4), index.pixel), (e) => e.code === "bad_span");
});

// Stored layers of a multi-frame, in `order`, from FrameDecoder: {samples, layers (StoredLayers)}.
function storedLayersOf(wasm, bytes, index, order) {
  const decoder = new wasm.FrameDecoder(index.pixel);
  const samples = new Uint8Array(order.length * decoder.frameBytes);
  order.forEach((k, i) => {
    const out = new Uint8Array(decoder.frameBytes);
    decoder.decodeInto(frameSpan(bytes, index, k), out);
    samples.set(out, i * decoder.frameBytes);
  });
  const layers = {
    width: decoder.width,
    height: decoder.height,
    depth: order.length,
    signed: decoder.sampleFormat === "int16",
    slopes: Float64Array.from(order, (k) => index.values.slope[k]),
    intercepts: Float64Array.from(order, (k) => index.values.intercept[k]),
  };
  decoder.free();
  return { samples, layers };
}

const withoutPayload = ({ payload, data, ...meta }) => meta;

test("planVolume / packStoredLayers / finishVolume equal exportVolumeTexture and exportFrameStackTexture", async () => {
  const F = await fixtures();
  const wasm = await F.loadWasm();
  const e = F.enhancedVolume(wasm, { frames: 10, rows: 24, cols: 20, ts: "1.2.840.10008.1.2.4.201", slopes: [1, 2] });
  const index = wasm.indexFrames(e.bytes);
  const plan = wasm.planVolume([index.header]);
  assert.deepEqual([plan.width, plan.height, plan.depth], [20, 24, 10]);
  assert.deepEqual(plan.slices.map((s) => s.file), Array(10).fill(0));
  assert.equal(plan.positions.length, 30);
  assert.equal(plan.needsDeshear, false);
  assert.equal(plan.irregularSpacing, false);
  const order = plan.slices.map((s) => s.frame);
  const { samples, layers } = storedLayersOf(wasm, e.bytes, index, order);

  const volume = wasm.exportVolumeTexture([e.bytes], { compression: "none" });
  const finished = wasm.finishVolume(samples, plan, layers, {});
  assert.deepEqual(withoutPayload(finished), withoutPayload(volume));
  F.assertBytesEqual(Buffer.from(finished.payload), Buffer.from(volume.payload), "bytes differ");
  const small = wasm.finishVolume(samples, plan, layers, { targetMaxDim: 8, windowCenter: 10, windowWidth: 100 });
  for (const [texture, targetMaxDim] of [[finished], [small, 8]]) {
    const { width, height, depth } = texture;
    assert.deepEqual(wasm.finishedVolumeSize(plan, targetMaxDim), { width, height, depth }, "the size is known without the samples");
  }
  const smallExport = wasm.exportVolumeTexture([e.bytes], { compression: "none", targetMaxDim: 8, windowCenter: 10, windowWidth: 100 });
  assert.deepEqual(withoutPayload(small), withoutPayload(smallExport));
  F.assertBytesEqual(Buffer.from(small.payload), Buffer.from(smallExport.payload), "bytes differ");

  // The stack in file order, and as a volume (identity geometry: the caller copies the plan's in).
  const fileOrder = Array.from({ length: 10 }, (_, k) => k);
  const stack = storedLayersOf(wasm, e.bytes, index, fileOrder);
  const packed = wasm.packStoredLayers(stack.samples, stack.layers, { contentKind: "framestack" });
  const stackExport = wasm.exportFrameStackTexture([{ source: e.bytes, frameIndices: fileOrder }], { compression: "none" });
  F.assertBytesEqual(Buffer.from(packed.payload), Buffer.from(stackExport.payload), "bytes differ");
  for (const key of ["sampleFormat", "rescaleSlope", "rescaleIntercept", "lossless", "width", "height", "depth", "defaultWindowCenter", "defaultWindowWidth"]) assert.equal(packed[key], stackExport[key], key);
  const asVolume = wasm.packStoredLayers(samples, layers, { contentKind: "volume" });
  assert.equal(asVolume.contentKind, "volume");
  F.assertBytesEqual(Buffer.from(asVolume.payload), Buffer.from(volume.payload), "bytes differ");
  // Per-layer signedness: a u16 layer and an i16 layer.
  const mixed = new Uint8Array([...new Uint8Array(new Uint16Array([7, 65000]).buffer), ...new Uint8Array(new Int16Array([-5, 12]).buffer)]);
  const both = wasm.packStoredLayers(mixed, { width: 2, height: 1, depth: 2, signed: [false, true], slopes: [1, 1], intercepts: [0, 0] }, { contentKind: "framestack" });
  assert.equal(both.lossless, true);

  // The plan's errors are the export's own messages; an unknown contentKind is refused.
  assert.throws(() => wasm.planVolume([index.header.subarray(0, 0)]), /./);
  assert.throws(() => wasm.planVolume([]), /no files given to build a volume/);
  assert.throws(() => wasm.packStoredLayers(samples, layers, { contentKind: "cube" }), /contentKind/);
});

test("DV_WASM_DIR points the wasm tests at another bundle", async () => {
  const F = await fixtures();
  const path = require("node:path");
  const saved = process.env.DV_WASM_DIR;
  try {
    process.env.DV_WASM_DIR = "/abs/pkg-simd";
    assert.equal(await F.vendoredWasmDir(), "/abs/pkg-simd");
    process.env.DV_WASM_DIR = "bindings/wasm/pkg-simd"; // not under viewer/: taken from the repo root
    assert.equal(await F.vendoredWasmDir(), path.resolve(__dirname, "../../bindings/wasm/pkg-simd"));
    delete process.env.DV_WASM_DIR;
    assert.equal(await F.vendoredWasmDir(), path.resolve(__dirname, "../app/vendor/dcmnorm-wasm"));
  } finally {
    if (saved === undefined) delete process.env.DV_WASM_DIR;
    else process.env.DV_WASM_DIR = saved;
  }
});

// CodeRabbit 6f130c0a: a nested wasm call made from inside a source's read keeps the outer call's read cause.
test("a wasm call made inside a failing read does not clear the outer call's cause", async () => {
  const F = await fixtures();
  const wasm = await F.loadWasm();
  let n = 0;
  const source = {
    size: 1000,
    read(offset, length) {
      n += 1;
      if (n === 1) return new Uint8Array(Math.min(128, length));
      if (n === 2) return new Uint8Array(Math.min(4, length));
      if (n === 3) throw new Error("outer");
      try {
        wasm.indexFrames(new Uint8Array(10));
      } catch {
        // the nested call's own failure
      }
      throw new Error(`outer${n - 2}`);
    },
  };
  assert.throws(() => wasm.datasetRead(source), (e) => {
    assert.ok(n >= 4, `the source was read ${n} times`);
    assert.match(e.message, /outer/);
    assert.ok(e.cause instanceof Error, "the outer error keeps a cause");
    assert.ok(e.message.includes(e.cause.message), `cause ${e.cause && e.cause.message} matches ${e.message}`);
    return true;
  });
});
