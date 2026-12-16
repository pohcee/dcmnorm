// Texture export parity: the wasm exports (exportFrameTexture, exportFrameTextureRgb,
// exportFrameStackTexture, exportFrameStackTextureRgb, exportVolumeTexture) must return exactly
// what the Node binding returns for the same files: the same metadata and the same payload bytes.
//
// Needs the built wasm package (../pkg, ./build.sh) and a Node addon built with the same codec
// features as the wasm build (no FFmpeg, with the built-in video codecs):
//   cargo build --release -p dcmnorm-node --no-default-features \
//     --features jpeg-ls-codec,jpeg-xl-codec,jpeg2000-openjpeg-encode,video-codec,video-h264
// The addon is DCMNORM_NODE_ADDON if set, else that build's output under target/release.

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import init, {
  datasetWrite,
  exportFrameStackTexture,
  exportFrameStackTextureRgb,
  exportFrameTexture,
  exportFrameTextureRgb,
  exportVolumeTexture,
  transcode,
} from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..", "..");
const fixturesDir = path.join(repoRoot, "test", "files");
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
        "--features jpeg-ls-codec,jpeg-xl-codec,jpeg2000-openjpeg-encode,video-codec,video-h264, or set DCMNORM_NODE_ADDON",
    );
  }
  const module = { exports: {} };
  process.dlopen(module, found);
  return module.exports;
}

const node = loadNodeAddon();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-texture-parity-"));
let tmpCount = 0;

/** A fixture or generated file: its bytes for wasm, a path for the Node binding. */
function fixture(name) {
  const file = path.join(fixturesDir, name);
  return { name, file, bytes: new Uint8Array(fs.readFileSync(file)) };
}

function generated(name, bytes) {
  const file = path.join(tmpDir, `${tmpCount++}-${name}.dcm`);
  fs.writeFileSync(file, bytes);
  return { name, file, bytes };
}

/** A random-access source over `bytes` that records what was asked of it. */
function randomAccess(bytes, stats = { calls: 0, bytes: 0 }) {
  return {
    size: bytes.length,
    read(offset, length) {
      stats.calls += 1;
      stats.bytes += length;
      return bytes.subarray(offset, offset + length);
    },
  };
}

function split(result) {
  const { data, payload, ...meta } = result;
  return { meta, data, payload };
}

/** Marks a case both bindings must reject (with the same message). */
const ERROR = true;

/** Runs the Node call and the wasm call and asserts the same result, or the same error. */
async function assertParity(label, expectError, nodeCall, wasmCall) {
  let expected;
  let expectedError;
  try {
    expected = await nodeCall();
  } catch (error) {
    expectedError = error;
  }
  assert.strictEqual(Boolean(expectedError), Boolean(expectError), `${label}: ${expectedError?.message ?? "no error"}`);
  if (expectedError) {
    assert.throws(wasmCall, (error) => error.message === expectedError.message, `${label}: same error`);
    return { error: expectedError.message };
  }
  const actual = wasmCall();
  const node = split(expected);
  const wasm = split(actual);
  assert.deepStrictEqual(wasm.meta, node.meta, `${label}: metadata`);
  assert.ok(wasm.payload instanceof Uint8Array, `${label}: payload is a Uint8Array`);
  assert.strictEqual(wasm.data, wasm.payload, `${label}: data and payload are the same bytes`);
  assert.ok(Buffer.from(wasm.payload).equals(node.data), `${label}: payload bytes`);
  return actual;
}

// -------------------------------------------------------------------------------------------
// Generated files (categories the fixtures don't have), written with datasetWrite
// -------------------------------------------------------------------------------------------

const EXPLICIT_LE = "1.2.840.10008.1.2.1";

const el = (tag, vr, value) => ({ tag, vr, value });

function u16Bytes(values) {
  const out = new Uint8Array(values.length * 2);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint16(i * 2, v & 0xffff, true));
  return out;
}

function imageElements({ sopClass, sopInstance, rows, columns, frames, signed, bitsStored = 16, photometric = "MONOCHROME2" }) {
  return [
    el(0x00080016, "UI", sopClass),
    el(0x00080018, "UI", sopInstance),
    el(0x00080060, "CS", "MR"),
    el(0x00280002, "US", [1]),
    el(0x00280004, "CS", photometric),
    ...(frames ? [el(0x00280008, "IS", String(frames))] : []),
    el(0x00280010, "US", [rows]),
    el(0x00280011, "US", [columns]),
    el(0x00280100, "US", [16]),
    el(0x00280101, "US", [bitsStored]),
    el(0x00280102, "US", [bitsStored - 1]),
    el(0x00280103, "US", [signed ? 1 : 0]),
  ];
}

function sortElements(elements) {
  return elements.sort((a, b) => a.tag - b.tag);
}

/** Enhanced MR: 3 frames, per-frame rescale, window and position; signed 12-bit samples. */
function enhancedMultiFrame() {
  const rows = 6;
  const columns = 5;
  const frames = 3;
  const samples = [];
  for (let i = 0; i < rows * columns * frames; i++) samples.push(((i * 37) % 2000) - 900);
  const perFrame = [0, 1, 2].map((frame) => [
    el(0x00209113, "SQ", [[el(0x00200032, "DS", ["-10", "-12", String(frame * 2.5)])]]),
    el(0x00289132, "SQ", [[el(0x00281050, "DS", [String(100 + frame * 50)]), el(0x00281051, "DS", [String(400 + frame * 100)])]]),
    el(0x00289145, "SQ", [[
      el(0x00281052, "DS", [String(-frame * 10)]),
      el(0x00281053, "DS", [String(1 + frame * 0.5)]),
      el(0x00281054, "LO", "US"),
    ]]),
  ]);
  const shared = [
    el(0x00289110, "SQ", [[el(0x00180050, "DS", ["2.5"]), el(0x00280030, "DS", ["0.8", "0.7"])]]),
    el(0x00209116, "SQ", [[el(0x00200037, "DS", ["1", "0", "0", "0", "1", "0"])]]),
  ];
  const dataset = sortElements([
    ...imageElements({ sopClass: "1.2.840.10008.5.1.4.1.1.4.1", sopInstance: "1.2.3.4.87.1", rows, columns, frames, signed: true, bitsStored: 12 }),
    el(0x00200052, "UI", "1.2.3.4.87.2"),
    el(0x52009229, "SQ", [shared]),
    el(0x52009230, "SQ", perFrame),
    el(0x7fe00010, "OW", u16Bytes(samples)),
  ]);
  return generated("enhanced_mr", datasetWrite({ transferSyntaxUid: EXPLICIT_LE, dataset }));
}

/** 4 frames without a window: three with a larger range than the one before, and one of a single value. */
function windowless(slope = "1") {
  const [rows, columns, frames] = [4, 5, 4];
  const samples = Array.from({ length: frames }, (_, frame) => Array.from({ length: rows * columns }, (_, i) => (frame < 3 ? i * 10 * (frame + 1) : 70))).flat();
  const dataset = sortElements([
    ...imageElements({ sopClass: "1.2.840.10008.5.1.4.1.1.4", sopInstance: "1.2.3.4.87.9", rows, columns, frames, signed: false }),
    el(0x00281052, "DS", "0"),
    el(0x00281053, "DS", slope),
    el(0x7fe00010, "OW", u16Bytes(samples)),
  ]);
  return generated(`windowless_${slope}`, datasetWrite({ transferSyntaxUid: EXPLICIT_LE, dataset }));
}

/** 8-bit PALETTE COLOR with 16-bit LUTs of 256 entries. */
function paletteColor() {
  const rows = 4;
  const columns = 8;
  const pixels = new Uint8Array(rows * columns).map((_, i) => (i * 9) % 256);
  const lut = (scale, offset) => u16Bytes(Array.from({ length: 256 }, (_, i) => ((i * scale + offset) * 257) % 65536));
  const dataset = sortElements([
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.7"),
    el(0x00080018, "UI", "1.2.3.4.87.3"),
    el(0x00080060, "CS", "OT"),
    el(0x00280002, "US", [1]),
    el(0x00280004, "CS", "PALETTE COLOR"),
    el(0x00280010, "US", [rows]),
    el(0x00280011, "US", [columns]),
    el(0x00280100, "US", [8]),
    el(0x00280101, "US", [8]),
    el(0x00280102, "US", [7]),
    el(0x00280103, "US", [0]),
    el(0x00281101, "US", [256, 0, 16]),
    el(0x00281102, "US", [256, 0, 16]),
    el(0x00281103, "US", [256, 0, 16]),
    el(0x00281201, "OW", lut(1, 0)),
    el(0x00281202, "OW", lut(3, 17)),
    el(0x00281203, "OW", lut(255, 255)),
    el(0x7fe00010, "OB", pixels),
  ]);
  return generated("palette_color", datasetWrite({ transferSyntaxUid: EXPLICIT_LE, dataset }));
}

/** A CT series of `count` signed 16-bit slices with rescale, irregular order on purpose. */
function ctSeries(count = 5) {
  const rows = 8;
  const columns = 7;
  const order = [3, 0, 4, 1, 2, 5, 6, 7].filter((i) => i < count);
  return order.map((slice) => {
    const samples = [];
    for (let i = 0; i < rows * columns; i++) samples.push(((i * 53 + slice * 211) % 3000) - 1000);
    const dataset = sortElements([
      el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.2"),
      el(0x00080018, "UI", `1.2.3.4.87.10.${slice}`),
      el(0x00080060, "CS", "CT"),
      el(0x0020000d, "UI", "1.2.3.4.87.11"),
      el(0x0020000e, "UI", "1.2.3.4.87.12"),
      el(0x00200032, "DS", ["-20", "-30", String(slice * 3)]),
      el(0x00200037, "DS", ["1", "0", "0", "0", "1", "0"]),
      el(0x00200052, "UI", "1.2.3.4.87.13"),
      el(0x00280002, "US", [1]),
      el(0x00280004, "CS", "MONOCHROME2"),
      el(0x00280010, "US", [rows]),
      el(0x00280011, "US", [columns]),
      el(0x00280030, "DS", ["0.75", "0.75"]),
      el(0x00280100, "US", [16]),
      el(0x00280101, "US", [16]),
      el(0x00280102, "US", [15]),
      el(0x00280103, "US", [1]),
      el(0x00281050, "DS", ["40"]),
      el(0x00281051, "DS", ["400"]),
      el(0x00281052, "DS", ["-1024"]),
      el(0x00281053, "DS", ["1"]),
      el(0x7fe00010, "OW", u16Bytes(samples)),
    ]);
    return generated(`ct_slice_${slice}`, datasetWrite({ transferSyntaxUid: EXPLICIT_LE, dataset }));
  });
}

/** MONOCHROME1 (inverted) unsigned 16-bit. */
function monochrome1() {
  const rows = 5;
  const columns = 6;
  const samples = Array.from({ length: rows * columns }, (_, i) => (i * 131) % 4096);
  const dataset = sortElements([
    ...imageElements({ sopClass: "1.2.840.10008.5.1.4.1.1.1.1", sopInstance: "1.2.3.4.87.20", rows, columns, signed: false, bitsStored: 12, photometric: "MONOCHROME1" }),
    el(0x7fe00010, "OW", u16Bytes(samples)),
  ]);
  return generated("monochrome1", datasetWrite({ transferSyntaxUid: EXPLICIT_LE, dataset }));
}

// -------------------------------------------------------------------------------------------

async function main() {
  await init({ module_or_path: fs.readFileSync(wasmPath) });

  const htj2k = (() => {
    const source = fixture("mr_small.dcm");
    return generated("mr_small_htj2k", transcode(source.bytes, "1.2.840.10008.1.2.4.201"));
  })();
  const htj2kLossy = (() => {
    const source = fixture("mr.dcm");
    return generated("mr_htj2k_rpcl", transcode(source.bytes, "1.2.840.10008.1.2.4.203"));
  })();
  const enhanced = enhancedMultiFrame();
  const noWindow = windowless();
  const smallRange = windowless("0.001");
  const palette = paletteColor();
  const mono1 = monochrome1();
  const series = ctSeries();
  const rgbJpegLs = generated("rgb_jpegls", transcode(fixture("rgb_interleaved.dcm").bytes, "1.2.840.10008.1.2.4.80"));

  // ------------------------------------------------------------------ grayscale single frame
  const grayscaleCases = [
    // MONOCHROME2 unsigned
    [fixture("mr.dcm"), {}],
    [fixture("dx.dcm"), {}],
    [fixture("dx.dcm"), { targetMaxDim: 97 }],
    [fixture("overlay_embedded.dcm"), {}],
    [fixture("sc.dcm"), {}],
    [fixture("nometa.dcm"), {}],
    [fixture("deflated.dcm"), {}],
    // signed, rescale, modality LUT, VOI
    [fixture("mr_small.dcm"), {}],
    [fixture("mr_small.dcm"), { windowCenter: 600, windowWidth: 1200 }],
    [fixture("modality_lut_sequence.dcm"), {}],
    [fixture("voi_lut_sequence.dcm"), {}],
    [fixture("issues/voi_lut_unsigned_after_rescale.dcm"), {}],
    [mono1, {}],
    // native multi-frame
    [fixture("us2.dcm"), { frameIndex: 0 }],
    [fixture("us2.dcm"), { frameIndex: 113 }],
    [fixture("issues/mono12_3x4_2frames.dcm"), { frameIndex: 1 }],
    [fixture("wsi_synth/full_mono_2planes.dcm"), { frameIndex: 21 }],
    // per-frame functional groups (Enhanced MR)
    [enhanced, { frameIndex: 0 }],
    [enhanced, { frameIndex: 2 }],
    // compressed: J2K (lossless and lossy), HTJ2K, JPEG-LS, RLE, JPEG extended, JPEG lossless
    [fixture("ct.dcm"), {}],
    [fixture("ct.dcm"), { targetMaxDim: 64 }],
    [fixture("mr_jpeg2000_lossless.dcm"), {}],
    [fixture("dx2.dcm"), {}],
    [fixture("jpeg2000_tiny.dcm"), {}],
    [fixture("issues/j2k_codestream_precision_above_bits_stored.dcm"), {}],
    [htj2k, {}],
    [htj2kLossy, {}],
    [fixture("mr_jpegls_lossless.dcm"), {}],
    [fixture("mr_rle.dcm"), {}],
    [fixture("jpeg_extended_12bit.dcm"), {}],
    // the same error from both: RGB, 32-bit, an out-of-range frame
    [fixture("explicit_vr_be.dcm"), {}, ERROR],
    [fixture("rtdose.dcm"), {}, ERROR],
    [fixture("us2.dcm"), { frameIndex: 227 }, ERROR],
  ];
  for (const [file, options, expectError] of grayscaleCases) {
    const label = `exportFrameTexture ${file.name} ${JSON.stringify(options)}`;
    const opts = { ...options, compression: "none" };
    const result = await assertParity(label, expectError, () => node.exportFrameTexture(file.file, opts), () => exportFrameTexture(file.bytes, opts));
    if (result.error) continue;
    // a random-access source gives the same result
    const fromSource = exportFrameTexture(randomAccess(file.bytes), opts);
    assert.deepStrictEqual(split(fromSource).meta, split(result).meta, `${label}: DatasetSource metadata`);
    assert.deepStrictEqual(fromSource.payload, result.payload, `${label}: DatasetSource payload`);
  }

  // ------------------------------------------------------------------ color single frame
  const colorCases = [
    [fixture("rgb_interleaved.dcm"), {}],
    [fixture("rgb_planar.dcm"), {}],
    [fixture("rgb_planar.dcm"), { targetMaxDim: 50 }],
    [fixture("us.dcm"), {}],
    [fixture("explicit_vr_be.dcm"), {}],
    [fixture("sc_odd_length.dcm"), {}],
    [fixture("issues/rgb_interleaved_1x2_2frames.dcm"), { frameIndex: 1 }],
    [fixture("issues/rgb_planar_2x2.dcm"), {}],
    [fixture("wsi_synth/pyramid_l2_native.dcm"), { frameIndex: 3 }],
    // JPEG baseline RGB / YBR_FULL / YBR_FULL_422, JPEG lossless
    [fixture("sc_jpeg_baseline.dcm"), {}],
    [fixture("sc_jpeg_dcmtk_cr.dcm"), {}],
    [fixture("sc_jpeg_dcmtk_ybr_n1.dcm"), {}],
    [fixture("sc_jpeg_dcmtk_ybr_np.dcm"), {}],
    [fixture("sc_jpeg_dcmtk_ybr_s2.dcm"), {}],
    [fixture("sc_jpeg_dcmtk_ybr_s4.dcm"), {}],
    [fixture("sc_odd_length_jpeg.dcm"), {}],
    [fixture("issues/jpeg_rgb_adobe_transform0.dcm"), {}],
    [fixture("issues/jpeg_rgb_no_color_marker.dcm"), {}],
    [fixture("sc_jpeg_lossless.dcm"), {}],
    [fixture("wsi.dcm"), { frameIndex: 5 }],
    [fixture("wsi_synth/pyramid_l0_jpeg.dcm"), { frameIndex: 7 }],
    // J2K YBR_RCT / YBR_ICT, JPEG-LS RGB
    [fixture("issues/jp2_ybr_rct_icc_marker_bytes.dcm"), {}],
    [fixture("wsi_ybr.dcm"), { frameIndex: 3 }],
    [rgbJpegLs, {}],
    // PALETTE COLOR
    [palette, {}],
    [palette, { targetMaxDim: 3 }],
    // grayscale: the same error from both
    [fixture("mr.dcm"), {}, ERROR],
  ];
  for (const [file, options, expectError] of colorCases) {
    const label = `exportFrameTextureRgb ${file.name} ${JSON.stringify(options)}`;
    const opts = { ...options, compression: "none" };
    const result = await assertParity(label, expectError, () => node.exportFrameTextureRgb(file.file, opts), () => exportFrameTextureRgb(file.bytes, opts));
    if (result.error) continue;
    const fromSource = exportFrameTextureRgb(randomAccess(file.bytes), opts);
    assert.deepStrictEqual(split(fromSource).meta, split(result).meta, `${label}: DatasetSource metadata`);
    assert.deepStrictEqual(fromSource.payload, result.payload, `${label}: DatasetSource payload`);
  }

  // ------------------------------------------------------------------ frame stacks
  const us2 = fixture("us2.dcm");
  const stackCases = [
    [[{ file: us2, frameIndices: [0, 5, 226] }], {}],
    [series.map((file) => ({ file })), {}],
    [series.map((file) => ({ file })), { windowCenter: 50, windowWidth: 350 }],
    [[{ file: enhanced, frameIndices: [2, 0, 1] }], {}],
    [[{ file: noWindow, frameIndices: [0, 1, 2] }], {}],
    [[{ file: noWindow, frameIndices: [1, 2] }], {}],
    [[{ file: noWindow, frameIndices: [3, 0] }], {}],
    [[{ file: smallRange, frameIndices: [0, 1, 2, 3] }], {}],
    [[{ file: fixture("issues/mono12_3x4_2frames.dcm"), frameIndices: [1, 0] }, { file: fixture("issues/mono12_3x4_2frames.dcm") }], {}],
    [[{ file: fixture("mr.dcm") }, { file: fixture("mr_small.dcm") }], {}, ERROR], // mismatched sizes
  ];
  for (const [sources, options, expectError] of stackCases) {
    const label = `exportFrameStackTexture ${sources.map((s) => s.file.name).join(",")} ${JSON.stringify(options)}`;
    const opts = { ...options, compression: "none" };
    const nodeSources = sources.map((s) => ({ filePath: s.file.file, ...(s.frameIndices ? { frameIndices: s.frameIndices } : {}) }));
    const wasmSources = sources.map((s) => ({ source: s.file.bytes, ...(s.frameIndices ? { frameIndices: s.frameIndices } : {}) }));
    const result = await assertParity(label, expectError, () => node.exportFrameStackTexture(nodeSources, opts), () => exportFrameStackTexture(wasmSources, opts));
    if (result.error) continue;
    const viaSources = exportFrameStackTexture(
      sources.map((s) => ({ source: randomAccess(s.file.bytes), frameIndices: s.frameIndices })),
      opts,
    );
    assert.deepStrictEqual(viaSources.payload, result.payload, `${label}: DatasetSource payload`);
    // A layer has the window that its frame has alone, whichever frames are beside it.
    const alone = wasmSources.flatMap((s) => (s.frameIndices ?? [0]).map((frameIndex) => exportFrameTexture(s.source, { frameIndex, compression: "none" })));
    assert.deepStrictEqual(result.layerWindowCenters, alone.map((t) => t.defaultWindowCenter), `${label}: layer windows`);
    assert.deepStrictEqual(result.layerWindowWidths, alone.map((t) => t.defaultWindowWidth), `${label}: layer windows`);
    assert.deepStrictEqual(result.layerWindowFromRange, alone.map((t) => t.defaultWindowFromRange), `${label}: layer windows`);
  }

  const rgbStackCases = [
    [[{ file: fixture("issues/rgb_interleaved_1x2_2frames.dcm"), frameIndices: [1, 0, 1] }], {}],
    [[{ file: fixture("wsi.dcm"), frameIndices: [0, 1, 2] }], {}],
    [[{ file: fixture("rgb_interleaved.dcm") }, { file: fixture("rgb_planar.dcm") }, { file: rgbJpegLs }], {}],
    [[{ file: palette }, { file: palette }], {}],
  ];
  for (const [sources, options, expectError] of rgbStackCases) {
    const label = `exportFrameStackTextureRgb ${sources.map((s) => s.file.name).join(",")}`;
    const opts = { ...options, compression: "none" };
    const nodeSources = sources.map((s) => ({ filePath: s.file.file, ...(s.frameIndices ? { frameIndices: s.frameIndices } : {}) }));
    const wasmSources = sources.map((s) => ({ source: s.file.bytes, ...(s.frameIndices ? { frameIndices: s.frameIndices } : {}) }));
    await assertParity(label, expectError, () => node.exportFrameStackTextureRgb(nodeSources, opts), () => exportFrameStackTextureRgb(wasmSources, opts));
  }

  // ------------------------------------------------------------------ volumes
  const volumeCases = [
    [series, {}],
    [series, { targetMaxDim: 4 }],
    [series, { windowCenter: 40, windowWidth: 400 }],
    [[enhanced], {}],
    [[fixture("mr.dcm")], {}, ERROR], // one slice
  ];
  for (const [files, options, expectError] of volumeCases) {
    const label = `exportVolumeTexture ${files.map((f) => f.name).join(",")} ${JSON.stringify(options)}`;
    const opts = { ...options, compression: "none" };
    await assertParity(
      label,
      expectError,
      async () => (await node.buildVolume(files.map((f) => f.file))).exportTexture(opts),
      () => exportVolumeTexture(files.map((f) => f.bytes), opts),
    );
  }

  // ------------------------------------------------------------------ gzip
  const mr = fixture("mr.dcm");
  const raw = exportFrameTexture(mr.bytes, { compression: "none" });
  for (const gz of [exportFrameTexture(mr.bytes), exportFrameTexture(mr.bytes, { compression: "gzip" })]) {
    assert.strictEqual(gz.compression, "gzip");
    assert.deepStrictEqual(Array.from(gz.payload.subarray(0, 2)), [0x1f, 0x8b], "gzip magic");
    assert.ok(zlib.gunzipSync(gz.payload).equals(Buffer.from(raw.payload)), "gzip of the same bytes");
    assert.strictEqual(gz.payloadBytesStored, gz.payload.length);
    assert.strictEqual(gz.payloadBytesRaw, raw.payload.length);
  }
  const gzVolume = exportVolumeTexture(series.map((f) => f.bytes));
  const rawVolume = exportVolumeTexture(series.map((f) => f.bytes), { compression: "none" });
  assert.ok(zlib.gunzipSync(gzVolume.payload).equals(Buffer.from(rawVolume.payload)), "volume gzip");
  const gzStack = exportFrameStackTextureRgb([{ source: fixture("wsi.dcm").bytes, frameIndices: [0, 1] }]);
  const rawStack = exportFrameStackTextureRgb([{ source: fixture("wsi.dcm").bytes, frameIndices: [0, 1] }], { compression: "none" });
  assert.ok(zlib.gunzipSync(gzStack.payload).equals(Buffer.from(rawStack.payload)), "stack gzip");

  // ------------------------------------------------------------------ argument errors
  assert.throws(() => exportFrameTexture(mr.bytes, { compression: "zstd" }), /invalid compression 'zstd'; expected 'gzip' or 'none'/);
  assert.throws(() => exportFrameTexture(42), /Uint8Array/);
  assert.throws(() => exportFrameStackTexture([{ frameIndices: [0] }]), /source/);
  assert.throws(() => exportFrameStackTexture([]), /./);
  assert.throws(() => exportVolumeTexture(["nope"]), /Uint8Array/);
  assert.throws(() => exportFrameTexture(randomAccess(mr.bytes), { frameIndex: -1 }), /frameIndex/);

  // a source that has to be read whole but can't fit in wasm memory is an error, not an abort
  const huge = { size: 5 * 2 ** 30, read: (offset, length) => new Uint8Array(length) };
  const tooLarge = (error) => error.kind === "Io" && /too large to read whole/.test(error.message);
  assert.throws(() => exportFrameTexture(huge), tooLarge);
  assert.throws(() => exportFrameStackTexture([{ source: huge }]), tooLarge);
  assert.throws(() => exportVolumeTexture([huge, huge]), tooLarge);
  // and a large whole read (us2.dcm, ~29 MB: two 16 MiB source reads) still works
  const us2Whole = { calls: 0, bytes: 0 };
  const us2Stack = exportFrameStackTexture([{ source: randomAccess(us2.bytes, us2Whole), frameIndices: [7] }], { compression: "none" });
  assert.deepStrictEqual(us2Stack.payload, exportFrameStackTexture([{ source: us2.bytes, frameIndices: [7] }], { compression: "none" }).payload);
  assert.ok(us2Whole.calls >= 2, `us2 whole read in bounded calls (${us2Whole.calls})`);

  // ------------------------------------------------------------------ a random-access source reads one frame
  // us2.dcm: 227 native frames, ~29 MB; one frame is ~130 KB.
  const us2Stats = { calls: 0, bytes: 0 };
  const us2Frame = exportFrameTexture(randomAccess(us2.bytes, us2Stats), { frameIndex: 200, compression: "none" });
  assert.deepStrictEqual(us2Frame.payload, exportFrameTexture(us2.bytes, { frameIndex: 200, compression: "none" }).payload);
  assert.ok(us2Stats.bytes < 512 * 1024, `us2 frame 200: read ${us2Stats.bytes} of ${us2.bytes.length} bytes`);
  const rgbStats = { calls: 0, bytes: 0 };
  const sparse = fixture("wsi_synth/sparse_native.dcm");
  exportFrameTextureRgb(randomAccess(sparse.bytes, rgbStats), { frameIndex: 12, compression: "none" });
  assert.ok(rgbStats.bytes < sparse.bytes.length, `sparse_native frame 12: read ${rgbStats.bytes} of ${sparse.bytes.length}`);

  // A 1.2 GB native multi-frame file that is never in memory: only its header and one frame are
  // read, and the export still runs.
  const bigRows = 1024;
  const bigColumns = 1024;
  const bigFrames = 1150; // 1,205,862,400 bytes of 8-bit pixels
  const bigHeader = datasetWrite({
    transferSyntaxUid: EXPLICIT_LE,
    dataset: sortElements([
      el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.6.1"),
      el(0x00080018, "UI", "1.2.3.4.87.30"),
      el(0x00080060, "CS", "US"),
      el(0x00280002, "US", [1]),
      el(0x00280004, "CS", "MONOCHROME2"),
      el(0x00280008, "IS", String(bigFrames)),
      el(0x00280010, "US", [bigRows]),
      el(0x00280011, "US", [bigColumns]),
      el(0x00280100, "US", [8]),
      el(0x00280101, "US", [8]),
      el(0x00280102, "US", [7]),
      el(0x00280103, "US", [0]),
    ]),
  });
  const frameLength = bigRows * bigColumns;
  const pixelLength = frameLength * bigFrames;
  const pixelHeader = new Uint8Array(12);
  pixelHeader.set([0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x42, 0, 0]);
  new DataView(pixelHeader.buffer).setUint32(8, pixelLength, true);
  const prefix = new Uint8Array(bigHeader.length + 12);
  prefix.set(bigHeader);
  prefix.set(pixelHeader, bigHeader.length);
  const wantedFrame = 1003;
  const frameStart = prefix.length + wantedFrame * frameLength;
  const bigStats = { calls: 0, bytes: 0 };
  const bigFile = {
    size: prefix.length + pixelLength,
    read(offset, length) {
      bigStats.calls += 1;
      bigStats.bytes += length;
      const out = new Uint8Array(Math.min(length, this.size - offset));
      for (let i = 0; i < out.length; i++) {
        const at = offset + i;
        if (at < prefix.length) out[i] = prefix[at];
        else if (at >= frameStart && at < frameStart + frameLength) out[i] = (at - frameStart) % 251;
        else out[i] = 255;
      }
      return out;
    },
  };
  const bigResult = exportFrameTexture(bigFile, { frameIndex: wantedFrame, compression: "none" });
  assert.strictEqual(bigResult.width, bigColumns);
  assert.strictEqual(bigResult.height, bigRows);
  const expectedBig = new Uint8Array(frameLength * 2);
  for (let i = 0; i < frameLength; i++) expectedBig[i * 2] = i % 251;
  assert.deepStrictEqual(bigResult.payload, expectedBig, "the wanted frame's samples");
  assert.ok(bigStats.bytes <= frameLength + 256 * 1024, `1.2 GB file: read ${bigStats.bytes} bytes`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(
    `texture parity OK: ${grayscaleCases.length} grayscale, ${colorCases.length} color, ` +
      `${stackCases.length + rgbStackCases.length} stack, ${volumeCases.length} volume cases`,
  );
}

main().catch((error) => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.error(error);
  process.exit(1);
});
