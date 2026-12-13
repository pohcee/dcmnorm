// Frame API parity: the Node binding's indexFrames / FrameDecoder / frameDecoderSupport must
// return exactly what the wasm package returns for the same files (the same index, the same
// decoded bytes), and both must match test/frames/expected.json, the reference the Python and
// Java bindings and the CLI are checked against.
//
// Needs the built wasm package (../pkg, ./build.sh) and a Node addon built with the same codec
// features as the wasm build (no FFmpeg):
//   cargo build --release -p dcmnorm-node --no-default-features \
//     --features jpeg-ls-codec,jpeg-xl-codec,jpeg2000-openjpeg-encode
// The addon is DCMNORM_NODE_ADDON if set, else that build's output under target/release.
//
// DCMNORM_UPDATE_FRAMES_EXPECTED=1 rewrites test/frames/expected.json from the wasm results
// (after wasm and Node agree), for a deliberate change of the index or the decoders.
//
// What this proves: every binding returns the same index and the same decoded bytes as the
// wasm build, and none of them changes without a deliberate update. expected.json is a
// regression snapshot of dcmnorm's own output, not an independent reference: no other DICOM
// reader (pydicom, dcmtk) produced its hashes. That the decoded samples are right is checked in
// Rust, by src/dicom_io/frame_decoder_tests.rs against the whole-object render path.

import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import init, { FrameDecoder, frameDecoderSupport, indexFrames } from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..", "..");
const fixturesDir = path.join(repoRoot, "test", "files");
const expectedPath = path.join(repoRoot, "test", "frames", "expected.json");
const wasmPath = path.join(__dirname, "..", "pkg", "dcmnorm_wasm_bg.wasm");

function loadNodeAddon() {
  const candidates = process.env.DCMNORM_NODE_ADDON
    ? [process.env.DCMNORM_NODE_ADDON]
    : ["libdcmnorm_node.so", "libdcmnorm_node.dylib", "dcmnorm_node.dll"].map((name) =>
        path.join(repoRoot, "target", "release", name),
      );
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(
      `Node addon not found (tried ${candidates.join(", ")}): build it with ` +
        "cargo build --release -p dcmnorm-node --no-default-features " +
        "--features jpeg-ls-codec,jpeg-xl-codec,jpeg2000-openjpeg-encode, or set DCMNORM_NODE_ADDON",
    );
  }
  const module = { exports: {} };
  process.dlopen(module, found);
  return module.exports;
}

const node = loadNodeAddon();
await init({ module_or_path: fs.readFileSync(wasmPath) });

// JPEG baseline (RGB, YBR 4:2:2), JPEG-LS, J2K (scanned and BOT), raw (LE and BE, planar), RLE,
// multi-frame (native, JPEG, J2K YBR_ICT), 12-bit JPEG, JPEG lossless; rtdose is indexed only
// (32-bit, which the decoder leaves to the render route).
const FILES = [
  "sc_jpeg_baseline.dcm",
  "sc_jpeg_dcmtk_ybr_s2.dcm",
  "sc_jpeg_lossless.dcm",
  "jpeg_extended_12bit.dcm",
  "mr_jpegls_lossless.dcm",
  "mr_jpeg2000_lossless.dcm",
  "ct.dcm",
  "mr.dcm",
  "explicit_vr_be.dcm",
  "rgb_planar.dcm",
  "mr_rle.dcm",
  "us2.dcm",
  "wsi.dcm",
  "wsi_ybr.dcm",
  "rtdose.dcm",
];

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

/** First, middle and last frame. */
function sampleFrames(count) {
  return [...new Set([0, Math.floor(count / 2), count - 1])];
}

/** The index without its header bytes, as plain JSON (the header is compared separately). */
function plainIndex(index) {
  return {
    method: index.method,
    complete: index.complete,
    fragments: index.fragments,
    unsupported: index.unsupported,
    pixelDataOffset: index.pixelDataOffset,
    valueOffset: index.valueOffset,
    valueLength: index.valueLength,
    pixel: index.pixel && { ...index.pixel, byteSwapped: index.pixel.byteSwapped ?? false },
    spans: index.spans && Array.from(index.spans),
  };
}

/** Errors only through their code: the messages may differ in where they say they came from. */
function attempt(fn) {
  try {
    return { ok: fn() };
  } catch (error) {
    return { code: error.code };
  }
}

const results = [];
for (const name of FILES) {
  const file = path.join(fixturesDir, name);
  const bytes = new Uint8Array(fs.readFileSync(file));
  const wasmIndex = indexFrames(bytes);
  const nodeResult = await node.framesIndex(file, null, null);
  assert.ifError(nodeResult.error);
  const nodeIndex = nodeResult.index;
  assert.deepStrictEqual(plainIndex(nodeIndex), plainIndex(wasmIndex), `${name}: index`);
  assert.ok(Buffer.from(wasmIndex.header).equals(nodeIndex.header), `${name}: header`);
  for (const key of ["slope", "intercept", "windowCenter", "windowWidth"]) {
    assert.deepStrictEqual(
      Array.from(nodeIndex.values?.[key] ?? []),
      Array.from(wasmIndex.values?.[key] ?? []),
      `${name}: values.${key}`,
    );
  }
  assert.strictEqual(nodeIndex.values?.invert, wasmIndex.values?.invert, `${name}: values.invert`);

  const wasmSupport = frameDecoderSupport(wasmIndex.pixel);
  assert.deepStrictEqual({ ...node.frameDecoderSupport(nodeIndex.pixel) }, { ...wasmSupport }, `${name}: support`);

  const entry = { file: name, ...plainIndex(wasmIndex), headerSha256: sha256(wasmIndex.header) };
  if (!wasmSupport.supported) {
    entry.decoder = `unsupported:${wasmSupport.reason}`;
    const nodeError = attempt(() => new node.FrameDecoder(nodeIndex.pixel));
    assert.strictEqual(nodeError.code, entry.decoder, `${name}: unsupported code`);
  } else {
    const wasmDecoder = new FrameDecoder(wasmIndex.pixel);
    const nodeDecoder = new node.FrameDecoder(nodeIndex.pixel);
    assert.strictEqual(nodeDecoder.sampleFormat, wasmDecoder.sampleFormat, `${name}: sampleFormat`);
    assert.strictEqual(nodeDecoder.frameBytes, wasmDecoder.frameBytes, `${name}: frameBytes`);
    entry.decoder = wasmDecoder.sampleFormat;
    entry.frames = [];
    const spans = wasmIndex.spans;
    for (const frame of sampleFrames(spans.length / 2)) {
      const span = bytes.subarray(spans[frame * 2], spans[frame * 2] + spans[frame * 2 + 1]);
      const wasmOut = new Uint8Array(wasmDecoder.frameBytes);
      wasmDecoder.decodeInto(span, wasmOut);
      const nodeOut = nodeDecoder.decode(span);
      assert.ok(Buffer.from(wasmOut).equals(nodeOut), `${name}: frame ${frame} decoded bytes`);
      const viaFile = await node.framesDecode(file, null, nodeIndex.pixel, spans[frame * 2], spans[frame * 2 + 1]);
      assert.ifError(viaFile.error);
      assert.ok(viaFile.data.equals(nodeOut), `${name}: frame ${frame} framesDecode`);
      entry.frames.push({ frame, sha256: sha256(wasmOut) });
    }
    wasmDecoder.free();
  }
  results.push(entry);
}

const expected = {
  comment:
    "Frame index and decoded-frame SHA-256 of test/files fixtures, from the wasm build (bindings/wasm/test/frames-parity.mjs, DCMNORM_UPDATE_FRAMES_EXPECTED=1). spans: [offset0, length0, ...]; frames: first, middle and last decoded frame.",
  files: results,
};

if (process.env.DCMNORM_UPDATE_FRAMES_EXPECTED === "1") {
  fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
  // Number arrays on one line each.
  const text = JSON.stringify(expected, null, 1).replace(/\[\n\s*([-\d.,\s]+?)\n\s*\]/g, (_, inner) => `[${inner.replace(/\s+/g, "")}]`);
  fs.writeFileSync(expectedPath, text + "\n");
  console.log(`wrote ${path.relative(repoRoot, expectedPath)}`);
} else {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(expected)), JSON.parse(fs.readFileSync(expectedPath, "utf8")), "test/frames/expected.json");
}

console.log(`frames parity: ${FILES.length} files, wasm == Node == test/frames/expected.json`);
