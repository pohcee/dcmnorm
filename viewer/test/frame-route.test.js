// The decode worker's route choice (src/core/decode/frame-route.js): which frames the browser's JPEG decoder may take,
// which FrameDecoder takes, and which go to the legacy single-frame texture export.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let R, F, wasm;

test.before(async () => {
  R = await import(path.join(__dirname, "../src/core/decode/frame-route.js"));
  F = await import("./fixtures.mjs");
  wasm = await F.loadWasm();
});

const JPEG_BASELINE = "1.2.840.10008.1.2.4.50";
const JPEG_EXTENDED = "1.2.840.10008.1.2.4.51";
const JPEG_LOSSLESS = "1.2.840.10008.1.2.4.70";
const J2K = "1.2.840.10008.1.2.4.90";
const EXPLICIT_LE = "1.2.840.10008.1.2.1";

const grey8 = (over = {}) => ({
  transferSyntaxUid: JPEG_BASELINE, rows: 64, columns: 48, samplesPerPixel: 1, bitsAllocated: 8, bitsStored: 8, highBit: 7,
  pixelRepresentation: 0, photometricInterpretation: "MONOCHROME2", planarConfiguration: 0, numberOfFrames: 1, encapsulated: true,
  hasIccProfile: false, hasModalityLutSequence: false, ...over,
});
const rgb8 = (over = {}) => grey8({ samplesPerPixel: 3, photometricInterpretation: "RGB", ...over });

// A codestream's marker segments up to SOS (no entropy-coded data: the scan stops there).
function segment(marker, payload) {
  const out = new Uint8Array(4 + payload.length);
  out[0] = 0xff;
  out[1] = marker;
  out[2] = (payload.length + 2) >> 8;
  out[3] = (payload.length + 2) & 255;
  out.set(payload, 4);
  return out;
}
const adobe = (transform) => segment(0xee, new Uint8Array([0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, transform]));
const sof = (marker, precision, components = 3) => segment(marker, new Uint8Array([precision, 0, 8, 0, 8, components, ...Array.from({ length: components }, (_, i) => [i + 1, 0x11, 0]).flat()]));
const sos = () => segment(0xda, new Uint8Array([3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]));
function jpeg(...segments) {
  const parts = [new Uint8Array([0xff, 0xd8]), ...segments, new Uint8Array([0x12, 0x34, 0xff, 0xd9])];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
const item = (bytes) => {
  const out = new Uint8Array(8 + bytes.length);
  out.set([0xfe, 0xff, 0x00, 0xe0]);
  new DataView(out.buffer).setUint32(4, bytes.length, true);
  out.set(bytes, 8);
  return out;
};
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const SUPPORTED = { supported: true, reason: null };
const RGB_PLAIN = jpeg(sof(0xc0, 8), sos());
const RGB_ADOBE0 = jpeg(adobe(0), sof(0xc0, 8), sos());
const RGB_ADOBE1 = jpeg(adobe(1), sof(0xc0, 8), sos());

test("chooseRoute: the routing table", () => {
  const rows = [
    // legacy: FrameDecoder does not cover it
    ["palette", grey8({ photometricInterpretation: "PALETTE COLOR" }), { support: { supported: false, reason: "photometric" } }, "legacy"],
    // legacy: colour with an ICC profile, when the profile is applied
    ["icc apply", rgb8({ hasIccProfile: true }), { icc: "apply", codestream: RGB_ADOBE0 }, "legacy"],
    ["icc default (apply)", rgb8({ hasIccProfile: true }), { codestream: RGB_ADOBE0 }, "legacy"],
    ["icc ignore", rgb8({ hasIccProfile: true }), { icc: "ignore", codestream: RGB_ADOBE0 }, "browser-jpeg"],
    ["icc on grey is not applied", grey8({ hasIccProfile: true }), { icc: "apply" }, "browser-jpeg"],
    // legacy: Modality LUT Sequence
    ["modality LUT", grey8({ transferSyntaxUid: EXPLICIT_LE, bitsAllocated: 16, bitsStored: 12, encapsulated: false, hasModalityLutSequence: true }), {}, "legacy"],
    // legacy: downsampled on decode
    ["targetMaxDim below", grey8(), { targetMaxDim: 32 }, "legacy"],
    ["targetMaxDim equal", grey8(), { targetMaxDim: 64 }, "browser-jpeg"],
    ["targetMaxDim above", grey8(), { targetMaxDim: 4096 }, "browser-jpeg"],
    // browser-jpeg
    ["grey baseline", grey8(), {}, "browser-jpeg"],
    ["grey extended 8-bit", grey8({ transferSyntaxUid: JPEG_EXTENDED }), {}, "browser-jpeg"],
    ["RGB with Adobe transform 0", rgb8(), { codestream: RGB_ADOBE0 }, "browser-jpeg"],
    ["YBR_FULL", rgb8({ photometricInterpretation: "YBR_FULL" }), { codestream: RGB_PLAIN }, "browser-jpeg"],
    ["YBR_FULL_422", rgb8({ photometricInterpretation: "YBR_FULL_422" }), { codestream: RGB_ADOBE1 }, "browser-jpeg"],
    // wasm
    ["RGB without APP14", rgb8(), { codestream: RGB_PLAIN }, "wasm"],
    ["RGB with Adobe transform 1", rgb8(), { codestream: RGB_ADOBE1 }, "wasm"],
    ["YBR_FULL with Adobe transform 0", rgb8({ photometricInterpretation: "YBR_FULL" }), { codestream: RGB_ADOBE0 }, "wasm"],
    ["colour without a codestream", rgb8(), {}, "wasm"],
    ["12-bit extended", grey8({ transferSyntaxUid: JPEG_EXTENDED, bitsAllocated: 16, bitsStored: 12 }), {}, "wasm"],
    ["signed 8-bit", grey8({ pixelRepresentation: 1 }), {}, "wasm"],
    ["lossless", grey8({ transferSyntaxUid: JPEG_LOSSLESS }), {}, "wasm"],
    ["J2K", grey8({ transferSyntaxUid: J2K }), {}, "wasm"],
    ["native", grey8({ transferSyntaxUid: EXPLICIT_LE, encapsulated: false }), {}, "wasm"],
    ["YBR_PARTIAL_420", rgb8({ photometricInterpretation: "YBR_PARTIAL_420" }), { codestream: RGB_PLAIN }, "wasm"],
    ["12-bit SOF in an 8-bit header", rgb8(), { codestream: jpeg(adobe(0), sof(0xc1, 12), sos()) }, "wasm"],
  ];
  for (const [name, pixel, opts, want] of rows) {
    assert.equal(R.chooseRoute(pixel, { support: SUPPORTED, ...opts }), want, name);
  }
  // Without a `support` answer the facts are taken as FrameDecoder's (the worker passes frameDecoderSupport's).
  assert.equal(R.chooseRoute(grey8({ transferSyntaxUid: J2K })), "wasm");
  assert.ok(R.BROWSER_JPEG_TS.has(JPEG_BASELINE) && R.BROWSER_JPEG_TS.has(JPEG_EXTENDED) && R.BROWSER_JPEG_TS.size === 2);
});

test("jpegColourSafe: SOF kind and precision, the Adobe transform", () => {
  assert.equal(R.jpegColourSafe(RGB_PLAIN, "RGB"), false);
  assert.equal(R.jpegColourSafe(RGB_ADOBE0, "RGB"), true);
  assert.equal(R.jpegColourSafe(RGB_ADOBE1, "RGB"), false);
  assert.equal(R.jpegColourSafe(RGB_PLAIN, "YBR_FULL"), true);
  assert.equal(R.jpegColourSafe(RGB_ADOBE1, "YBR_FULL_422"), true);
  assert.equal(R.jpegColourSafe(RGB_ADOBE0, "YBR_FULL"), false);
  assert.equal(R.jpegColourSafe(RGB_PLAIN, "YBR_PARTIAL_420"), false);
  for (const marker of [0xc1, 0xc2]) assert.equal(R.jpegColourSafe(jpeg(adobe(0), sof(marker, 8), sos()), "RGB"), true, marker.toString(16));
  for (const marker of [0xc3, 0xc5, 0xc9, 0xcb]) assert.equal(R.jpegColourSafe(jpeg(adobe(0), sof(marker, 8), sos()), "RGB"), false, marker.toString(16));
  assert.equal(R.jpegColourSafe(jpeg(adobe(0), sof(0xc0, 12), sos()), "RGB"), false);
  assert.equal(R.jpegColourSafe(jpeg(adobe(0), sos()), "RGB"), false, "no SOF");
  assert.equal(R.jpegColourSafe(new Uint8Array([1, 2, 3]), "RGB"), false, "no SOI");
  assert.equal(R.jpegColourSafe(RGB_ADOBE0.subarray(0, 10), "RGB"), false, "cut short");
  // Fill bytes (0xFF runs) before a marker are skipped.
  assert.equal(R.jpegColourSafe(jpeg(new Uint8Array([0xff, 0xff]), adobe(0), sof(0xc0, 8), sos()), "RGB"), true);
});

test("jpegColourSafe on the repo's JPEG fixtures", () => {
  const want = {
    "sc_jpeg_baseline.dcm": false, // RGB, no APP14: the browser would read it as YCbCr
    "sc_jpeg_dcmtk_cr.dcm": true, // RGB, Adobe transform 0
    "sc_jpeg_dcmtk_ybr_n1.dcm": true,
    "sc_jpeg_dcmtk_ybr_n2.dcm": true,
    "sc_jpeg_dcmtk_ybr_np.dcm": true,
    "sc_jpeg_dcmtk_ybr_s2.dcm": true,
    "sc_jpeg_dcmtk_ybr_s4.dcm": true,
  };
  for (const [name, safe] of Object.entries(want)) {
    const bytes = F.repoFile(name);
    const index = wasm.indexFrames(bytes);
    const span = bytes.subarray(index.spans[0], index.spans[0] + index.spans[1]);
    const codestream = R.codestreamOf(span, true);
    assert.equal(codestream[0], 0xff, name);
    assert.equal(codestream[1], 0xd8, name);
    assert.equal(R.jpegColourSafe(codestream, index.pixel.photometricInterpretation), safe, name);
    const route = R.chooseRoute(index.pixel, { codestream, support: wasm.frameDecoderSupport(index.pixel) });
    assert.equal(route, safe ? "browser-jpeg" : "wasm", name);
  }
});

test("codestreamOf: one item is a view, several are joined, a bad span throws FRAME_SPAN_INVALID", () => {
  const a = new Uint8Array([0xff, 0xd8, 1, 2, 3, 4]);
  const b = new Uint8Array([5, 6, 0xff, 0xd9]);
  const one = item(a);
  const got = R.codestreamOf(one, true);
  assert.deepEqual([...got], [...a]);
  assert.equal(got.buffer, one.buffer, "a subarray, not a copy");
  assert.equal(got.byteOffset, one.byteOffset + 8);
  assert.deepEqual([...R.codestreamOf(join(item(a), item(b)), true)], [...a, ...b]);
  // Native: the span is the frame.
  assert.equal(R.codestreamOf(a, false), a);
  const bad = (span) => assert.throws(() => R.codestreamOf(span, true), (e) => e.code === "FRAME_SPAN_INVALID");
  bad(a); // no item tag
  bad(item(a).subarray(0, 10)); // item longer than the span
  bad(join(item(a), new Uint8Array([1, 2, 3]))); // trailing bytes that aren't an item
  bad(new Uint8Array(0));
  const undefinedLength = item(a);
  undefinedLength.set([0xff, 0xff, 0xff, 0xff], 4);
  bad(undefinedLength);
});

test("jpegVerticalChromaSubsampled: 4:2:0 fixtures true, 4:4:4 / 4:2:2 / grey false", () => {
  const want = {
    "sc_jpeg_dcmtk_ybr_n1.dcm": true, // 22 11 11
    "sc_jpeg_dcmtk_ybr_np.dcm": true, // 22 11 11
    "sc_jpeg_baseline.dcm": true, // 22 11 11
    "sc_jpeg_dcmtk_ybr_s4.dcm": false, // 11 11 11
    "sc_jpeg_dcmtk_cr.dcm": false, // 11 11 11
    "sc_jpeg_dcmtk_ybr_n2.dcm": false, // 21 11 11 (4:2:2)
    "sc_jpeg_dcmtk_ybr_s2.dcm": false,
  };
  for (const [name, subsampled] of Object.entries(want)) {
    const bytes = F.repoFile(name);
    const index = wasm.indexFrames(bytes);
    const codestream = R.codestreamOf(bytes.subarray(index.spans[0], index.spans[0] + index.spans[1]), true);
    assert.equal(R.jpegVerticalChromaSubsampled(codestream), subsampled, name);
  }
  const grey = wasm.transcode(F.repoFile("sc.dcm"), "1.2.840.10008.1.2.4.50");
  const gi = wasm.indexFrames(grey);
  assert.equal(R.jpegVerticalChromaSubsampled(R.codestreamOf(grey.subarray(gi.spans[0], gi.spans[0] + gi.spans[1]), true)), false, "grey");
  assert.equal(R.jpegVerticalChromaSubsampled(new Uint8Array([1, 2, 3])), false, "not a JPEG");
});
