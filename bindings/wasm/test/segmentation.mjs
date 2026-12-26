// readSegmentation: every file of test/files/seg against expected.json, which is pydicom's reading of
// it (make.py there), from bytes and from a random-access source, and the errors' codes.
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, { readSegmentation } from "../pkg/dcmnorm_wasm.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const here = dirname(fileURLToPath(import.meta.url));
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });

const files = join(here, "..", "..", "..", "test", "files");
const expected = JSON.parse(readFileSync(join(files, "seg", "expected.json"), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const coded = (run, code) => assert.throws(run, (e) => { assert.equal(e.code, code, e.message); return true; });

for (const [name, wanted] of Object.entries(expected)) {
  const bytes = new Uint8Array(readFileSync(join(files, "seg", `${name}.dcm`)));
  const random = { size: bytes.length, read: (offset, length) => bytes.slice(offset, offset + length) };
  for (const source of [bytes, bytes.buffer, random]) {
    const segmentation = readSegmentation(source);
    const description = segmentation.describe();
    assert.equal(description.type, wanted.type, name);
    assert.equal(description.sopInstanceUid, wanted.sopInstanceUid, name);
    assert.equal(description.transferSyntaxUid, wanted.transferSyntaxUid, name);
    assert.equal(description.bytesPerPixel, wanted.bytesPerPixel, name);
    assert.equal(description.numberOfFrames, wanted.frames.length, name);
    const labels = Object.fromEntries(description.segments.map((s) => [s.number, s.label]));
    for (const [number, label] of Object.entries(wanted.segments)) assert.equal(labels[number], label, name);
    wanted.frames.forEach((frame, i) => {
      assert.equal(description.frames.segment[i], frame.segment ?? -1, `${name} frame ${i}`);
      const range = segmentation.frameRange(i);
      assert.equal(range === null, name === "binary_deflated", name);
      const pixels = segmentation.decodeFrame(i, range ? bytes.slice(range[0], range[0] + range[1]) : new Uint8Array());
      assert.equal(sha256(pixels), frame.sha256, `${name} frame ${i}`);
    });
    coded(() => segmentation.frameRange(wanted.frames.length), "DV_SEG_FRAME");
    if (name !== "binary_deflated") coded(() => segmentation.decodeFrame(0, new Uint8Array(1)), "DV_SEG_FRAME");
    segmentation.free();
  }
}

coded(() => readSegmentation(new Uint8Array(readFileSync(join(files, "ct.dcm")))), "DV_SEG_CLASS");
coded(() => readSegmentation(new Uint8Array(readFileSync(join(files, "notdicom.txt")))), "DV_SEG_INVALID");
coded(() => readSegmentation(7), "DV_SEG_INVALID");
const cause = new Error("offline");
assert.throws(() => readSegmentation({ size: 5000, read() { throw cause; } }), (e) => {
  assert.equal(e.code, "DV_SEG_IO");
  assert.equal(e.cause, cause);
  return true;
});

console.log(`segmentation tests passed (${Object.keys(expected).length} files)`);
