// The frame APIs: indexFrames / decodeFrame (dcmnorm.js), FrameDecoder, frameDecoderSupport and
// singleFrameObject (the addon). Checked against test/frames/expected.json, the wasm build's
// result for the same fixtures (bindings/wasm/test/frames-parity.mjs keeps it honest), from a
// path and from bytes, plus the error codes and the frame size limit. expected.json is a
// regression snapshot of dcmnorm's own output (consistency across bindings, not correctness
// against another reader; see frames-parity.mjs).
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const d = require("../dcmnorm.js");

const repoRoot = path.join(__dirname, "..", "..", "..");
const fixture = (name) => path.join(repoRoot, "test", "files", name);
const expected = JSON.parse(fs.readFileSync(path.join(repoRoot, "test", "frames", "expected.json"), "utf8"));
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function plainIndex(index) {
  return {
    method: index.method,
    complete: index.complete,
    fragments: index.fragments,
    unsupported: index.unsupported,
    pixelDataOffset: index.pixelDataOffset,
    valueOffset: index.valueOffset,
    valueLength: index.valueLength,
    pixel: index.pixel && { ...index.pixel },
    spans: index.spans && Array.from(index.spans),
  };
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (e) => {
    assert.strictEqual(e.code, code, e.message);
    return true;
  });
}

function throwsWithCode(fn, code) {
  assert.throws(fn, (e) => {
    assert.strictEqual(e.code, code, e.message);
    return true;
  });
}

async function expectedFiles() {
  for (const entry of expected.files) {
    const { file, frames, decoder: expectedDecoder, headerSha256, ...index } = entry;
    const bytes = fs.readFileSync(fixture(file));
    for (const source of [fixture(file), bytes]) {
      const got = await d.indexFrames(source);
      assert.strictEqual(got.version, 1);
      assert.deepStrictEqual(plainIndex(got), index, `${file}: index`);
      assert.strictEqual(sha256(got.header), headerSha256, `${file}: header`);
      assert.ok(got.spans instanceof Float64Array);
    }
    const index0 = await d.indexFrames(fixture(file));
    if (!frames) {
      assert.strictEqual(d.frameDecoderSupport(index0.pixel).supported, false);
      throwsWithCode(() => new d.FrameDecoder(index0.pixel), expectedDecoder);
      await rejectsWithCode(d.decodeFrame(fixture(file), 0), expectedDecoder);
      continue;
    }
    assert.deepStrictEqual({ ...d.frameDecoderSupport(index0.pixel) }, { supported: true, reason: null });
    const decoder = new d.FrameDecoder(index0.pixel);
    assert.strictEqual(decoder.sampleFormat, entry.decoder);
    assert.strictEqual(decoder.width, index0.pixel.columns);
    assert.strictEqual(decoder.height, index0.pixel.rows);
    assert.strictEqual(decoder.frameBytes, decoder.width * decoder.height * (decoder.sampleFormat === "rgba8" ? 4 : 2));
    for (const { frame, sha256: hash } of frames) {
      const [offset, length] = [index0.spans[frame * 2], index0.spans[frame * 2 + 1]];
      const span = bytes.subarray(offset, offset + length);
      assert.strictEqual(sha256(decoder.decode(span)), hash, `${file}: FrameDecoder.decode ${frame}`);
      const out = new Uint8Array(decoder.frameBytes);
      decoder.decodeInto(span, out);
      assert.strictEqual(sha256(out), hash, `${file}: decodeInto ${frame}`);
      const fromPath = await d.decodeFrame(fixture(file), frame, { index: index0 });
      assert.strictEqual(sha256(fromPath.data), hash, `${file}: decodeFrame(path) ${frame}`);
      assert.strictEqual(fromPath.sampleFormat, entry.decoder);
      assert.strictEqual(fromPath.width, decoder.width);
      const fromBytes = await d.decodeFrame(bytes, frame);
      assert.strictEqual(sha256(fromBytes.data), hash, `${file}: decodeFrame(bytes) ${frame}`);
    }
  }
}

async function options() {
  // The scan finds the same spans the Basic Offset Table gave.
  const bot = await d.indexFrames(fixture("ct.dcm"));
  const scan = await d.indexFrames(fixture("ct.dcm"), { useOffsetTables: false, window: 4096 });
  assert.strictEqual(bot.method, "bot");
  assert.strictEqual(scan.method, "scan");
  assert.deepStrictEqual(Array.from(scan.spans), Array.from(bot.spans));
  await rejectsWithCode(d.indexFrames(fixture("ct.dcm"), { window: 0 }), "DV_FRAME_ARGUMENT");
  await rejectsWithCode(d.indexFrames(fixture("ct.dcm"), { window: 1.5 }), "DV_FRAME_ARGUMENT");
  // Grey values per frame.
  const us2 = await d.indexFrames(fixture("us2.dcm"));
  assert.strictEqual(us2.values.slope.length, 227);
  assert.ok(us2.values.slope instanceof Float64Array);
  // Colour has no grey values; a file without Pixel Data has no spans.
  assert.strictEqual((await d.indexFrames(fixture("sc_jpeg_baseline.dcm"))).values, null);
  const sr = await d.indexFrames(fixture("sr.dcm"));
  assert.strictEqual(sr.pixel, null);
  assert.strictEqual(sr.spans, null);
  assert.strictEqual(sr.pixelDataOffset, -1);
  assert.strictEqual(sr.unsupported, "no_pixel_data");
  await rejectsWithCode(d.decodeFrame(fixture("sr.dcm")), "unsupported:no_pixel_data");
}

async function errors() {
  await rejectsWithCode(d.indexFrames(fixture("notdicom.txt")), "DV_FRAMES_INVALID");
  await rejectsWithCode(d.indexFrames(fixture("deflated.dcm")), "DV_FRAMES_INVALID");
  await rejectsWithCode(d.indexFrames(fixture("nested_private_sq.dcm")), "DV_FRAMES_IMPOSSIBLE");
  await rejectsWithCode(d.indexFrames(fixture("does-not-exist.dcm")), "DV_FRAMES_IO");
  await rejectsWithCode(d.decodeFrame(fixture("us2.dcm"), 227), "DV_FRAME_ARGUMENT");
  await rejectsWithCode(d.decodeFrame(fixture("us2.dcm"), -1), "DV_FRAME_ARGUMENT");

  const index = await d.indexFrames(fixture("sc_jpeg_baseline.dcm"));
  const decoder = new d.FrameDecoder(index.pixel);
  const bytes = fs.readFileSync(fixture("sc_jpeg_baseline.dcm"));
  const span = bytes.subarray(index.spans[0], index.spans[0] + index.spans[1]);
  throwsWithCode(() => decoder.decodeInto(span, new Uint8Array(decoder.frameBytes - 1)), "output_size");
  throwsWithCode(() => decoder.decode(Buffer.from("not a fragment item")), "bad_span");
  // A broken JPEG inside a well-formed item.
  const broken = Buffer.from(span);
  broken.fill(0x55, 8 + 2);
  throwsWithCode(() => decoder.decode(broken), "codec");
  throwsWithCode(() => new d.FrameDecoder({ ...index.pixel, transferSyntaxUid: "1.2.3.4" }), "unsupported:transfer_syntax");
  throwsWithCode(() => new d.FrameDecoder({ ...index.pixel, rows: 70000 }), "DV_FRAME_ARGUMENT");
  assert.deepStrictEqual({ ...d.frameDecoderSupport({ ...index.pixel, bitsAllocated: 32 }) }, { supported: false, reason: "bits_allocated" });
}

async function limits() {
  // A header can claim 65535 x 65535 RGB (17 GB of RGBA): refused before allocating.
  const index = await d.indexFrames(fixture("sc_jpeg_baseline.dcm"));
  const huge = { ...index.pixel, rows: 65535, columns: 65535 };
  assert.throws(() => new d.FrameDecoder(huge), (e) => {
    assert.strictEqual(e.code, "codec", e.message);
    assert.match(e.message, /frame too large/);
    return true;
  });
  await rejectsWithCode(d.decodeFrame(fixture("sc_jpeg_baseline.dcm"), 0, { index: { ...index, pixel: huge } }), "codec");
  const bytes = fs.readFileSync(fixture("sc_jpeg_baseline.dcm"));
  await rejectsWithCode(d.decodeFrame(bytes, 0, { index: { ...index, pixel: huge } }), "codec");
  // `null` options read as none.
  const viaNull = await d.decodeFrame(bytes, 0, null);
  const viaIndex = await d.decodeFrame(bytes, 0, { index });
  assert.ok(viaNull.data.equals(viaIndex.data));
  // A span past the end of the bytes is still `bad_span`.
  const spans = Float64Array.from(index.spans);
  spans[1] = bytes.length;
  await rejectsWithCode(d.decodeFrame(bytes, 0, { index: { ...index, spans } }), "bad_span");
}

async function singleFrame() {
  const file = fixture("us2.dcm");
  const index = await d.indexFrames(file);
  const bytes = fs.readFileSync(file);
  const frame = 100;
  const span = bytes.subarray(index.spans[frame * 2], index.spans[frame * 2] + index.spans[frame * 2 + 1]);
  const object = d.singleFrameObject(index.header, frame, span, index.pixel);
  const dataset = await d.read(object);
  assert.strictEqual(dataset.numberOfFrames, 1);
  const alone = await d.decodeFrame(object, 0);
  const inPlace = await d.decodeFrame(file, frame, { index });
  assert.ok(alone.data.equals(inPlace.data));
  throwsWithCode(() => d.singleFrameObject(Buffer.from("junk"), 0, span, index.pixel), "bad_span");
}

// describeWsiLayout against test/wsi_layout/expected.json (the wasm build's result for the same
// cases, which bindings/wasm/test/wsi-layout-parity.mjs keeps honest). Parsed JSON, not text.
async function wsiLayout() {
  const layoutCases = JSON.parse(fs.readFileSync(path.join(repoRoot, "test", "wsi_layout", "expected.json"), "utf8")).cases;
  assert.ok(layoutCases.length >= 8);
  for (const c of layoutCases) {
    const got = await d.describeWsiLayout(c.files.map((f) => fixture(f)));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(got)), c.layout, `describeWsiLayout ${c.name}`);
  }
  await assert.rejects(d.describeWsiLayout([fixture("does-not-exist.dcm")]));
  return layoutCases.length;
}

// Frames that are decoded although something is wrong with them: a whole one, one without most of its image data, and
// one that lacks only its end marker.
async function warnings() {
  const file = fixture("jpeg2000_missing_data.dcm");
  const wanted = [null, "image_data_missing", "end_marker_missing"];
  const index = await d.indexFrames(file);
  const decoder = new d.FrameDecoder(index.pixel);
  assert.strictEqual(decoder.warning, null);
  const bytes = fs.readFileSync(file);
  const decoded = [];
  for (const [frame, warning] of wanted.entries()) {
    const [offset, length] = [index.spans[frame * 2], index.spans[frame * 2 + 1]];
    decoded.push(sha256(decoder.decode(bytes.subarray(offset, offset + length))));
    assert.strictEqual(decoder.warning, warning, `frame ${frame}`);
    assert.strictEqual((await d.decodeFrame(file, frame, { index })).warning, warning, `decodeFrame ${frame}`);
    const texture = await d.exportFrameTexture(file, { frameIndex: frame });
    assert.strictEqual(texture.warning ?? null, warning, `texture ${frame}`);
  }
  assert.strictEqual(decoded[2], decoded[0]);
  assert.notStrictEqual(decoded[1], decoded[0]);
  const stack = await d.exportFrameStackTexture([{ filePath: file, frameIndices: [0, 1, 2] }]);
  assert.strictEqual(stack.warning, "image_data_missing");
  assert.deepStrictEqual(stack.layerWarnings.map((warning) => warning ?? null), wanted);
  for (const [frameIndex, warning] of wanted.entries()) {
    assert.strictEqual((await d.renderFrame(file, { frameIndex })).warning ?? null, warning, `renderFrame ${frameIndex}`);
    assert.strictEqual((await d.renderPixels(file, frameIndex)).warning ?? null, warning, `renderPixels ${frameIndex}`);
  }
  const listed = [{ frameIndex: 1, warning: "image_data_missing" }, { frameIndex: 2, warning: "end_marker_missing" }];
  assert.deepStrictEqual(await d.frameWarnings(file), listed);
  assert.deepStrictEqual(await d.frameWarnings(bytes), listed);
  assert.deepStrictEqual(await d.frameWarnings(await d.transcodeTo(file, "1.2.840.10008.1.2.1")), []);
}

(async () => {
  await warnings();
  await expectedFiles();
  await options();
  await errors();
  await limits();
  await singleFrame();
  const layouts = await wsiLayout();
  console.log(`frames: ${expected.files.length} expected files, options, errors, limits, singleFrameObject and ${layouts} WSI layouts OK`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
