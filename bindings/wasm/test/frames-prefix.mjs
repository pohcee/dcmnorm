// indexFrames(source, { availableBytes }): the index of a file that is still arriving is the beginning of the whole
// file's index, for every kind of Pixel Data, at a spread of prefix lengths with every item boundary and the bytes
// next to it. The source fails the test when it is asked for a byte that isn't there.
//
// Needs the built wasm package only (../pkg, ./build.sh). src/dicom_io/frame_index_tests.rs does every length of
// small files, damage and wrong offset tables.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import init, { indexFrames } from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(__dirname, "..", "..", "..", "test", "files");
await init({ module_or_path: fs.readFileSync(path.join(__dirname, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });

// ---- Synthetic files ----

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const even = (text, pad) => Buffer.from(text.length % 2 ? text + pad : text, "latin1");
const short = (group, element, vr, value) =>
  Buffer.concat([u16(group), u16(element), Buffer.from(vr), u16(value.length), value]);
const long = (group, element, vr, value, length = value.length) =>
  Buffer.concat([u16(group), u16(element), Buffer.from(vr), u16(0), u32(length), value]);
const item = (element, value) => Buffer.concat([u16(0xfffe), u16(element), u32(value.length), value]);

function header(transferSyntax, frames) {
  const meta = short(0x0002, 0x0010, "UI", even(transferSyntax, "\0"));
  return Buffer.concat([
    Buffer.alloc(128), Buffer.from("DICM"),
    short(0x0002, 0x0000, "UL", u32(meta.length)), meta,
    short(0x0028, 0x0002, "US", u16(1)),
    short(0x0028, 0x0004, "CS", even("MONOCHROME2", " ")),
    short(0x0028, 0x0008, "IS", even(String(frames), " ")),
    short(0x0028, 0x0010, "US", u16(32)), short(0x0028, 0x0011, "US", u16(32)),
    short(0x0028, 0x0100, "US", u16(8)), short(0x0028, 0x0101, "US", u16(8)),
    short(0x0028, 0x0102, "US", u16(7)), short(0x0028, 0x0103, "US", u16(0)),
  ]);
}

const JPEG = "1.2.840.10008.1.2.4.50";

/** JPEG-like frames of `perFrame` fragments, with `table` "bot", "eot" or none. */
function encapsulated(frames, perFrame, table) {
  const offsets = [], lengths = [], items = [];
  let at = 0;
  for (let frame = 0; frame < frames; frame++) {
    offsets.push(at);
    let length = 0;
    for (let k = 0; k < perFrame; k++) {
      const value = Buffer.alloc(600 + 40 * frame + 10 * k, frame + 1);
      if (k === 0) value.writeUInt16BE(0xffd8, 0);
      items.push(item(0xe000, value));
      length += value.length;
      at += 8 + value.length;
    }
    lengths.push(length);
  }
  const eot = table === "eot"
    ? [long(0x7fe0, 0x0001, "OV", Buffer.concat(offsets.map(u64))), long(0x7fe0, 0x0002, "OV", Buffer.concat(lengths.map(u64)))]
    : [];
  return Buffer.concat([
    header(JPEG, frames), ...eot, long(0x7fe0, 0x0010, "OB", Buffer.alloc(0), 0xffffffff),
    item(0xe000, table === "bot" ? Buffer.concat(offsets.map(u32)) : Buffer.alloc(0)), ...items, item(0xe0dd, Buffer.alloc(0)),
  ]);
}

const native = (frames) =>
  Buffer.concat([header("1.2.840.10008.1.2.1", frames), long(0x7fe0, 0x0010, "OB", Buffer.alloc(1024 * frames, 7))]);

// ---- The checks ----

const pairs = (spans) => Array.from({ length: (spans?.length ?? 0) / 2 }, (_, i) => [spans[2 * i], spans[2 * i + 1]]);

/** `bytes` as a source of which only the first `available` may be read. */
const arriving = (bytes, available) => ({
  size: bytes.length,
  read(offset, length) {
    assert.ok(offset + length <= available, `read [${offset}, ${offset + length}) with ${available} bytes there`);
    return bytes.subarray(offset, offset + length);
  },
});

/** A spread over the file, plus every item boundary, frame end and header edge, each with its neighbours. */
function lengths(bytes, whole) {
  const edges = [0, 132, whole.pixelDataOffset, whole.valueOffset, bytes.length];
  for (const [offset, length] of pairs(whole.spans)) edges.push(offset, offset + length);
  if (whole.pixel.encapsulated) {
    for (let at = whole.valueOffset; at + 8 <= whole.valueOffset + whole.valueLength; at += 8 + bytes.readUInt32LE(at + 4)) {
      edges.push(at, at + 8, at + 16);
    }
  }
  const spread = Array.from({ length: 60 }, (_, i) => Math.round((bytes.length * i) / 59));
  return [...new Set([...spread, ...edges.flatMap((n) => [n - 1, n, n + 1])])]
    .filter((n) => n >= 0 && n <= bytes.length)
    .sort((a, b) => a - b);
}

function check(name, bytes, options = {}) {
  const whole = indexFrames(new Uint8Array(bytes), options);
  assert.ok(!("needBytes" in whole), `${name}: no needBytes without the option`);
  const spans = pairs(whole.spans);
  const tried = lengths(bytes, whole);
  assert.ok(tried.length >= 40, name);
  let previous = 0, resume;
  for (const available of tried) {
    const at = `${name}: ${available} of ${bytes.length} bytes`;
    const index = indexFrames(arriving(bytes, available), { ...options, availableBytes: available });
    // Going on from the result before, as posted or stored, gives the same.
    assert.deepEqual(indexFrames(arriving(bytes, available), { ...options, availableBytes: available, resume }), index, at);
    if (index.resume) resume = structuredClone(index.resume);
    assert.ok(!(index.resume && index.complete), at);
    assert.equal(index.unsupported, null, at);
    if (index.complete) {
      assert.deepEqual(index, whole, at);
      assert.ok(available >= whole.valueOffset + whole.valueLength, at);
    } else {
      assert.ok(index.needBytes > available && index.needBytes <= bytes.length, `${at}: needs ${index.needBytes}`);
      const found = pairs(index.spans);
      assert.deepEqual(found, spans.slice(0, found.length), at);
      assert.ok(found.every(([offset, length]) => offset + length <= available), at);
      assert.ok(found.length >= previous, at);
      previous = found.length;
      if (available < whole.valueOffset) {
        assert.equal(index.pixel, null, at);
        assert.equal(index.spans, null, at);
        assert.equal(index.pixelDataOffset, -1, at);
      } else {
        assert.deepEqual(index.pixel, whole.pixel, at);
        assert.deepEqual(index.header, whole.header, at);
        assert.deepEqual(index.values, whole.values, at);
      }
    }
    // The prefix one byte short of needBytes gives no more.
    if (index.needBytes > available + 1) {
      const before = index.needBytes - 1;
      const same = indexFrames(arriving(bytes, before), { ...options, availableBytes: before });
      assert.deepEqual(same.spans, index.spans, `${at}: needs ${index.needBytes}, not ${before}`);
    }
  }
  // Following needBytes from nothing ends at the whole index.
  let index = { needBytes: 0 }, steps = 0;
  while (index.needBytes !== undefined) {
    index = indexFrames(arriving(bytes, index.needBytes), { ...options, availableBytes: index.needBytes });
    assert.ok(++steps < 2000, `${name}: needBytes ends`);
  }
  assert.deepEqual(index, whole, name);
  return tried.length;
}

let total = 0;
for (const [name, bytes] of [
  ["native", native(6)],
  ["BOT", encapsulated(6, 1, "bot")],
  ["BOT, 3 fragments per frame", encapsulated(6, 3, "bot")],
  ["EOT", encapsulated(6, 1, "eot")],
  ["EOT, 3 fragments per frame", encapsulated(6, 3, "eot")],
  ["no table", encapsulated(6, 1)],
  ["no table, 3 fragments per frame", encapsulated(6, 3)],
]) {
  total += check(name, bytes);
  total += check(`${name}, scanned`, bytes, { useOffsetTables: false, window: 512 });
}
for (const name of [
  "us2.dcm", "rtdose.dcm", "wsi.dcm", "ct.dcm", "mr_rle.dcm", "mr_jpeg2000_lossless.dcm", "explicit_vr_be.dcm",
]) {
  total += check(name, fs.readFileSync(path.join(fixturesDir, name)));
}

// The size or more is the whole file; bytes in memory work too.
const bytes = new Uint8Array(encapsulated(4, 1, "bot"));
const whole = indexFrames(bytes);
for (const availableBytes of [bytes.length, bytes.length + 1, undefined]) {
  assert.deepEqual(indexFrames(bytes, { availableBytes }), whole);
}
assert.equal(pairs(indexFrames(bytes, { availableBytes: pairs(whole.spans)[2][0] + 16 }).spans).length, 2);
for (const availableBytes of [-1, 1.5, NaN, Infinity, "10"]) {
  assert.throws(() => indexFrames(bytes, { availableBytes }), { code: "DV_FRAME_ARGUMENT" });
}

// A resume that isn't one, or is another file's, is ignored.
const cut = { availableBytes: bytes.length - 1 };
const plain = indexFrames(bytes, cut);
const other = indexFrames(encapsulated(5, 1, "bot"), { availableBytes: 3000 }).resume;
assert.ok(plain.resume instanceof Uint32Array && other instanceof Uint32Array);
for (const resume of [null, 1, "junk", {}, [1, 2, 3], new Uint8Array(9), new Uint32Array(0), new Uint32Array(40).fill(7), other]) {
  assert.deepEqual(indexFrames(bytes, { ...cut, resume }), plain);
}
assert.deepEqual(indexFrames(bytes, { resume: plain.resume }), whole);

// Following a growing file reads it about once at most (small fragments, in blocks), not again and again.
{
  const file = encapsulated(400, 3, "bot");
  let read = 0, resume;
  for (let step = 1; step <= 100; step++) {
    const source = arriving(file, Math.floor((file.length * step) / 100));
    const index = indexFrames(
      { size: source.size, read: (offset, length) => { read += length; return source.read(offset, length); } },
      { availableBytes: Math.floor((file.length * step) / 100), resume },
    );
    resume = index.resume;
  }
  assert.ok(read < 1.3 * file.length, `${read} bytes read of a file of ${file.length}`);
}

// Damage inside the prefix is the whole file's error; a source that fails to read is still that.
const broken = bytes.slice();
broken[128] = 0;
assert.throws(() => indexFrames(broken, { availableBytes: 132 }), { code: "DV_FRAMES_INVALID" });
assert.equal(indexFrames(broken, { availableBytes: 131 }).needBytes, 132);
const failing = { size: bytes.length, read() { throw new Error("gone"); } };
assert.throws(() => indexFrames(failing, { availableBytes: 500 }), { code: "DV_FRAMES_IO" });

console.log(`frames prefix: ${total} prefixes`);
