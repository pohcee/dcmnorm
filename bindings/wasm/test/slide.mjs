// Vendor slide files through the wasm API, as a browser worker uses it: isSlideFile, slideOpen over
// a readAt callback, layout / readTile / readExtra, and convertSlide into a sink whose output
// describeWsiLayout reads back. The slide is a small tiled TIFF written here (uncompressed RGB, two
// levels, a label strip), described as an Aperio file.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { webcrypto } from "node:crypto";
import init, * as wasm from "../pkg/dcmnorm_wasm.js";

// Node 18 has no global Web Crypto without a flag; new UIDs come from crypto.getRandomValues.
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const here = dirname(fileURLToPath(import.meta.url));
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });

/** A classic little-endian TIFF; each image is { width, height, tile?, rgb: (x, y) => [r, g, b], description }. */
function writeTiff(images) {
  const out = [];
  const push = (bytes) => { for (const b of bytes) out.push(b); };
  const u16 = (v) => [v & 255, (v >> 8) & 255];
  const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  push([0x49, 0x49, 42, 0, 0, 0, 0, 0]);
  let pointer = 4;
  for (const image of images) {
    const tile = image.tile;
    const [bw, bh] = tile ? [tile, tile] : [image.width, image.height];
    const across = Math.ceil(image.width / bw), down = Math.ceil(image.height / bh);
    const offsets = [], counts = [];
    for (let row = 0; row < down; row++) for (let col = 0; col < across; col++) {
      offsets.push(out.length);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        const px = Math.min(col * bw + x, image.width - 1), py = Math.min(row * bh + y, image.height - 1);
        push(image.rgb(px, py));
      }
      counts.push(bw * bh * 3);
    }
    const desc = [...new TextEncoder().encode(image.description), 0];
    const entries = [
      [256, 4, [u32(image.width)]], [257, 4, [u32(image.height)]], [258, 3, [u16(8), u16(8), u16(8)]],
      [259, 3, [u16(1)]], [262, 3, [u16(2)]], [270, 2, [desc]], [277, 3, [u16(3)]],
      ...(tile
        ? [[322, 4, [u32(tile)]], [323, 4, [u32(tile)]], [324, 4, offsets.map(u32)], [325, 4, counts.map(u32)]]
        : [[273, 4, offsets.map(u32)], [278, 4, [u32(image.height)]], [279, 4, counts.map(u32)]]),
    ].sort((a, b) => a[0] - b[0]);
    const fields = entries.map(([, , parts]) => {
      const bytes = parts.flat();
      if (bytes.length <= 4) return [...bytes, 0, 0, 0, 0].slice(0, 4);
      if (out.length % 2) out.push(0);
      const at = out.length;
      push(bytes);
      return u32(at);
    });
    if (out.length % 2) out.push(0);
    const ifd = out.length;
    out.splice(pointer, 4, ...u32(ifd));
    push(u16(entries.length));
    entries.forEach(([tag, type, parts], i) => {
      const count = type === 2 ? parts[0].length : parts.length;
      push([...u16(tag), ...u16(type), ...u32(count), ...fields[i]]);
    });
    pointer = out.length;
    push([0, 0, 0, 0]);
  }
  return new Uint8Array(out);
}

const rgb = (x, y) => [x & 255, y & 255, (x + y) & 255];
const head = "Aperio Image Library v12.0.0\r\n";
const file = writeTiff([
  { width: 96, height: 64, tile: 32, rgb, description: `${head}96x64 (32x32) RAW|AppMag = 40|MPP = 0.25|ScanScope ID = TEST` },
  { width: 48, height: 32, tile: 32, rgb: (x, y) => rgb(2 * x, 2 * y), description: `${head}96x64 -> 48x32` },
  { width: 20, height: 10, rgb: () => [9, 8, 7], description: `${head}label 20x10` },
]);
let reads = 0;
const readAt = (offset, length) => { reads++; return file.subarray(offset, offset + length); };

assert.equal(wasm.isSlideFile(file.subarray(0, 16), "slide.svs"), "aperio-svs");
assert.equal(wasm.isSlideFile(file, "slide.tif"), "aperio-svs");
assert.equal(wasm.isSlideFile(file.subarray(0, 16), "slide.ndpi"), "hamamatsu-ndpi");
assert.equal(wasm.isSlideFile(file.subarray(0, 16), "slide.mrxs"), null);
assert.equal(wasm.isSlideFile(new Uint8Array(132), "x.dcm"), null);

const handle = wasm.slideOpen(readAt, file.length, "slide.svs");
assert.equal(handle.format, "aperio-svs");
const layout = handle.layout();
assert.deepEqual(layout, JSON.parse(JSON.stringify(layout)), "layout is plain JSON data");
assert.equal(layout.levels.length, 2);
assert.equal(layout.levels[0].tiles.kind, "full");
assert.equal(layout.levels[0].tiles.tilesAcross, 3);
assert.deepEqual(layout.levels[0].level.pixelSpacingMm, [0.00025, 0.00025]);
assert.equal(layout.vendor.format, "aperio-svs");
assert.equal(layout.vendor.objectivePower, 40);
assert.equal(layout.vendor.scanner, "TEST");
assert.deepEqual(layout.extras.map((e) => e.kind), ["LABEL"]);

const tile = handle.readTile(0, 2, 1);
assert.equal(tile.transferSyntax, "1.2.840.10008.1.2.1");
assert.equal(tile.data.length, 32 * 32 * 3);
assert.deepEqual([...tile.data.subarray(0, 3)], rgb(64, 32));
assert.ok(handle.hasTile(1, 1, 0));
assert.throws(() => handle.readTile(0, 3, 0), /outside/);
const label = handle.readExtra(0);
assert.equal(label.columns, 20);
assert.equal(label.photometricInterpretation, "RGB");
assert.deepEqual([...label.data.subarray(0, 3)], [9, 8, 7]);
handle.free();

// convertSlide into a sink, then read the instances back
const instances = [];
const sink = {
  begin(info) { instances.push({ info, chunks: [] }); },
  write(chunk) { instances.at(-1).chunks.push(chunk.slice()); },
  end() { instances.at(-1).done = true; },
};
const written = wasm.convertSlide(readAt, file.length, "slide.svs", JSON.stringify({ PatientID: "P1", AccessionNumber: "A1" }), sink, { rawEncoding: "htj2k" });
assert.deepEqual(written.map((w) => w.kind), ["VOLUME", "VOLUME", "LABEL"]);
assert.ok(instances.every((i) => i.done));
assert.equal(written[0].transferSyntaxUid, "1.2.840.10008.1.2.4.201");
const files = instances.map(({ chunks }) => {
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  return bytes;
});
files.forEach((bytes, i) => assert.equal(bytes.length, written[i].bytesWritten));
const described = wasm.describeWsiLayout(files);
assert.equal(described.levels.length, 2);
assert.equal(described.levels[0].level.numberOfFrames, 6);
assert.deepEqual(described.extras.map((e) => e.kind), ["LABEL"]);
assert.match(wasm.readJson(files[0]), /"P1"/);
// the base level renders back to the source pixels (lossless HTJ2K)
const rendered = wasm.renderWsi(files.slice(0, 2), { format: "raw", level: 0 });
assert.equal(rendered.width, 96);
assert.deepEqual([...rendered.data.subarray((10 * 96 + 50) * 3, (10 * 96 + 50) * 3 + 3)], rgb(50, 10));
// a sink without patch: a level of 6 frames gets no Extended Offset Table (its frames are found by a walk)
assert.equal(wasm.indexFrames(files[0]).method, "scan");
// a sink with patch(offset, bytes): the table is written after the frames, and indexFrames uses it
const patched = [];
let patches = 0;
wasm.convertSlide(readAt, file.length, "slide.svs", JSON.stringify({ PatientID: "P1" }), {
  begin() { patched.push([]); },
  write(chunk) { for (const b of chunk) patched.at(-1).push(b); },
  patch(offset, bytes) {
    patches += 1;
    assert.ok(offset + bytes.length <= patched.at(-1).length);
    bytes.forEach((b, i) => { patched.at(-1)[offset + i] = b; });
  },
  end() {},
}, { rawEncoding: "htj2k" });
assert.equal(patches, 2 * 2); // offsets and lengths of each of the two levels
const level0 = new Uint8Array(patched[0]);
const index = wasm.indexFrames(level0);
assert.equal(index.method, "eot");
assert.equal(index.spans.length, 2 * 6);
assert.match(wasm.readJson(level0), /ExtendedOffsetTable/);
assert.throws(() => wasm.convertSlide(readAt, file.length, "slide.svs", "", { begin() {} }), /sink.write/);

// editWsi: the converted slide again, without its label and with a region painted over on both levels
const edited = wasm.editWsi(files, {
  redact: [{ x: 40, y: 8, width: 8, height: 8 }],
  redactColor: "#00C828",
  drop: ["LABEL"],
  set: { ContainerIdentifier: "C1", "SpecimenDescriptionSequence.SpecimenIdentifier": "S1" },
  remove: ["AccessionNumber"],
});
assert.deepEqual(edited.map((f) => [f.kind, f.dropped, f.tilesRedacted]), [["LEVEL", false, 1], ["LEVEL", false, 1], ["LABEL", true, 0]]);
assert.equal(edited[2].bytes, null);
const cleaned = edited.slice(0, 2).map((f) => f.bytes);
assert.ok(cleaned.every((bytes) => bytes instanceof Uint8Array));
assert.match(wasm.readJson(cleaned[0]), /"C1"/);
assert.match(wasm.readJson(cleaned[0]), /"S1"/);
assert.doesNotMatch(wasm.readJson(cleaned[0]), /"A1"/);
for (const [level, scale] of [[0, 1], [1, 2]]) {
  const image = wasm.renderWsi(cleaned, { format: "raw", level });
  const at = (x, y) => [...image.data.subarray((y * image.width + x) * 3, (y * image.width + x) * 3 + 3)];
  assert.deepEqual(at(44 / scale, 12 / scale), [0, 200, 40]);
  assert.deepEqual(at(80 / scale, 12 / scale), rgb(80, 12));
}
assert.match(wasm.readJson(files[0]), /"A1"/, "the inputs stay as they are");
assert.throws(() => wasm.editWsi(files, { redact: [{ x: 5000, y: 0, width: 1, height: 1 }] }), /covers no pixel/);
assert.throws(() => wasm.editWsi(files, { redactBoxes: [] }), /unknown slide edit option/);
console.log(`slide: ok (${reads} reads)`);
