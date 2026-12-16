// Movie parity: renderMovie gives the same bytes from the wasm build and from the Node addon, which
// encodes on many threads, and MovieWriter the same as renderMovie for the same frames. So does
// converting a DICOM file to H.264.
//
// Needs the built wasm package (../pkg, ./build.sh) and the Node addon that video-parity.mjs needs.

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadNodeAddon } from "./node-addon.mjs";
import init, { DicomInstance, MovieWriter, editTags, transcode, videoConversionNote } from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const filesDir = path.join(__dirname, "..", "..", "..", "test", "files");
const wasmPath = path.join(__dirname, "..", "pkg", "dcmnorm_wasm_bg.wasm");

const node = loadNodeAddon();
await init({ module_or_path: fs.readFileSync(wasmPath) });

const ascii = (bytes, from, to) => Buffer.from(bytes.subarray(from, to)).toString("latin1");

const cases = [
  ["video/mpeg2/ipb_closed.dcm", {}],
  ["video/mpeg2/ipb_closed.dcm", { fps: 10, region: { x: 5, y: 7, width: 101, height: 75 } }],
  ["video/mpeg2/grey.dcm", { fps: 29.97, outputWidth: 200 }],
  ["us.dcm", { fps: 0.5 }],
  ["video/mpeg2/grey.dcm", { windowCenter: 100, windowWidth: 60 }],
];
for (const [name, options] of cases) {
  const file = path.join(filesDir, name);
  const instance = new DicomInstance(new Uint8Array(fs.readFileSync(file)));
  const wasm = instance.renderMovie(options);
  const native = await node.renderMovie(file, options);
  assert.strictEqual(wasm.mimeType, "video/mp4");
  assert.strictEqual(native.mimeType, "video/mp4");
  assert.strictEqual(ascii(wasm.data, 4, 8), "ftyp");
  assert.ok(Buffer.from(wasm.data).equals(native.data), `${name}: wasm and Node differ`);
}

// Frames drawn by the page, as RGB and as a canvas gives them.
{
  const clip = new Uint8Array(fs.readFileSync(path.join(filesDir, "video/mpeg2/ipb_closed.dcm")));
  const instance = new DicomInstance(clip);
  const whole = instance.renderMovie({ fps: 30 });
  const { numberOfFrames, columns, rows } = instance.metadata();
  const [rgb, rgba] = [0, 1].map(() => new MovieWriter(columns, rows, 30));
  for (let frameIndex = 0; frameIndex < numberOfFrames; frameIndex += 1) {
    rgb.addRgb(instance.renderFrame({ format: "raw", frameIndex }).data);
    const pixels = instance.renderFrameRgba({ frameIndex }).data;
    rgba.addRgba(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.length));
  }
  for (const writer of [rgb, rgba]) {
    const movie = writer.finish();
    assert.strictEqual(movie.mimeType, "video/mp4");
    assert.ok(Buffer.from(movie.data).equals(Buffer.from(whole.data)), "MovieWriter and renderMovie differ");
  }
}

// Grey and colour DICOM to H.264.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-h264-"));
  try {
    for (const name of ["video/mpeg2/ipb_closed.dcm", "video/mpeg2/grey.dcm"]) {
      const file = path.join(filesDir, name);
      const out = path.join(dir, "out.dcm");
      const uid = "1.2.840.10008.1.2.4.102";
      await node.transcode(file, out, uid);
      const wasm = Buffer.from(transcode(new Uint8Array(fs.readFileSync(file)), uid));
      assert.ok(wasm.includes("ftyp"), `${name}: no MP4 in the pixel data`);
      assert.ok(wasm.equals(fs.readFileSync(out)), `${name}: wasm and Node encode H.264 differently`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Where level 4.1 limits the bits of .102, what is encoded again and how must not depend on threads:
// one second of noise, which is encoded as a whole.
{
  const [columns, rows, frames] = [1920, 1080, 12];
  const element = (group, number, vr, value) => {
    const long = ["OB", "SQ", "UN"].includes(vr);
    const head = Buffer.alloc(long ? 12 : 8);
    head.writeUInt16LE(group, 0);
    head.writeUInt16LE(number, 2);
    head.write(vr, 4, "latin1");
    if (long) head.writeUInt32LE(value.length, 8);
    else head.writeUInt16LE(value.length, 6);
    return Buffer.concat([head, value]);
  };
  const text = (value) => Buffer.from(value.length % 2 ? `${value}${/^[\d.]+$/.test(value) ? "\0" : " "}` : value);
  const us = (value) => Buffer.from([value & 255, value >> 8]);
  const noise = Buffer.alloc(columns * rows * frames * 3);
  for (let n = 0, state = 1; n < noise.length; n += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    noise[n] = state >>> 11;
  }
  const meta = element(2, 0x10, "UI", text("1.2.840.10008.1.2.1"));
  const source = Buffer.concat([
    Buffer.alloc(128), Buffer.from("DICM"),
    element(2, 0, "UL", Buffer.from([meta.length, 0, 0, 0])), meta,
    element(8, 0x16, "UI", text("1.2.840.10008.5.1.4.1.1.7.4")), element(8, 0x18, "UI", text("2.25.1")),
    element(0x18, 0x40, "IS", text("12")),
    element(0x28, 2, "US", us(3)), element(0x28, 4, "CS", text("RGB")), element(0x28, 6, "US", us(0)),
    element(0x28, 8, "IS", text("12")), element(0x28, 0x10, "US", us(rows)), element(0x28, 0x11, "US", us(columns)),
    element(0x28, 0x100, "US", us(8)), element(0x28, 0x101, "US", us(8)), element(0x28, 0x102, "US", us(7)),
    element(0x28, 0x103, "US", us(0)), element(0x7fe0, 0x10, "OB", noise),
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-level-"));
  try {
    const [file, out] = ["noise.dcm", "out.dcm"].map((name) => path.join(dir, name));
    fs.writeFileSync(file, source);
    const uid = "1.2.840.10008.1.2.4.102";
    await node.transcode(file, out, uid);
    const native = fs.readFileSync(out);
    // 62.5 Mbit a second and a buffer of 78 Mbit, most of which is used.
    const allowed = (62.5e6 + 78.125e6) / 8;
    assert.ok(native.length < allowed && native.length > 0.75 * allowed, `${native.length} bytes`);
    const free = (await node.renderMovie(file, { fps: 12 })).data.length;
    assert.ok(free > allowed, `${free} bytes without a limit`);
    assert.ok(Buffer.from(transcode(new Uint8Array(source), uid)).equals(native), "wasm and Node differ at the limit of a level");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The note on what H.264 makes of grey video, whose window is judged by its pixels.
{
  const uid = "1.2.840.10008.1.2.4.102";
  const bytes = new Uint8Array(fs.readFileSync(path.join(filesDir, "us2.dcm")));
  const windows = [["128", "256", /window of the file fixed in/], ["240", "20", /window of the file was ignored/]];
  for (const [WindowCenter, WindowWidth, expected] of windows) {
    const edited = editTags(bytes, { set: { WindowCenter, WindowWidth } });
    const note = videoConversionNote(edited, uid);
    assert.match(note, expected);
    assert.strictEqual(new DicomInstance(edited).videoConversionNote(uid), note);
  }
  assert.strictEqual(videoConversionNote(bytes, "1.2.840.10008.1.2.4.100"), undefined, "MPEG-2 keeps grey");
}

// QuickTime, and what is refused.
{
  const writer = new MovieWriter(3, 2, 25, "mov");
  assert.throws(() => writer.addRgba(new Uint8ClampedArray(23)), /24 bytes/);
  assert.throws(() => writer.addRgb(new Uint8Array(17)));
  writer.addRgb(new Uint8Array(18));
  const movie = writer.finish();
  assert.strictEqual(movie.mimeType, "video/quicktime");
  assert.strictEqual(ascii(movie.data, 4, 12), "ftypqt  ");
  assert.throws(() => writer.finish(), /already finished/);
  assert.throws(() => writer.addRgb(new Uint8Array(18)), /already finished/);
  assert.throws(() => writer.addRgba(new Uint8ClampedArray(24)), /already finished/);
  assert.throws(() => new MovieWriter(9000, 9000, 25), /9000x9000 .* up to 8192 columns/);
  writer.free();
  assert.throws(() => new MovieWriter(16, 16, 25, "avi"), /'mp4' or 'mov'/);
  assert.throws(() => new MovieWriter(16, 16, 0), /frame rate/);
  assert.throws(() => new MovieWriter(0, 16, 25));
  assert.throws(() => new MovieWriter(16, 16, 25).finish(), /at least one frame/);
}

console.log(`movie parity: ${cases.length} movies and 3 H.264 files, wasm == Node, and MovieWriter == renderMovie`);
