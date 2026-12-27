// readSegmentation and writeSegmentation: every file of test/files/seg against expected.json, which is pydicom's reading of
// it (make.py there), from bytes and from a random-access source, and the errors' codes.
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, { readJson, readParametricMap, readSegmentation, writeParametricMap, writeSegmentation } from "../pkg/dcmnorm_wasm.js";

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

// Every file described, written from that and read again: the same description, the same pixels.
for (const name of Object.keys(expected)) {
  const bytes = new Uint8Array(readFileSync(join(files, "seg", `${name}.dcm`)));
  const from = readSegmentation(bytes);
  const spec = from.describe();
  const size = spec.rows * spec.columns * spec.bytesPerPixel;
  const frame = (reader, source, i) => {
    const range = reader.frameRange(i);
    return reader.decodeFrame(i, range ? source.slice(range[0], range[0] + range[1]) : new Uint8Array());
  };
  const all = new Uint8Array(size * spec.numberOfFrames);
  for (let i = 0; i < spec.numberOfFrames; i++) all.set(frame(from, bytes, i), i * size);
  const written = writeSegmentation(spec, [], all);
  const asked = writeSegmentation(JSON.stringify(spec), null, (i) => frame(from, bytes, i));
  for (const file of [written, asked]) {
    const back = readSegmentation(file);
    const { transferSyntaxUid, seriesDescription, patientId, ...found } = back.describe();
    const { transferSyntaxUid: _, seriesDescription: __, patientId: ___, ...wanted } = spec;
    assert.deepEqual(found, wanted, name);
    for (let i = 0; i < spec.numberOfFrames; i++) assert.deepEqual(frame(back, file, i), frame(from, bytes, i), `${name} ${i}`);
    back.free();
  }
  from.free();
}

// From nothing but the images' headers, as this module's own JSON gives them.
{
  const image = JSON.parse(readJson(new Uint8Array(readFileSync(join(files, "mr_small.dcm")))));
  const { Rows: rows, Columns: columns } = image;
  const spec = {
    type: "labelmap", layout: "planes", sopInstanceUid: "2.25.71", seriesInstanceUid: "2.25.72",
    segments: [{ number: 5, label: "Lesion", color: "#ff8000", laterality: "L" }],
    planes: [{ source: 0 }], frames: { plane: [0] },
    attributes: { "00080201": { vr: "SH", Value: ["+0100"] } },
  };
  const pixels = new Uint8Array(rows * columns).map((_, i) => (i % columns > 20 ? 5 : 0));
  const file = writeSegmentation(spec, [image], pixels);
  assert.equal(JSON.parse(readJson(file)).TimezoneOffsetFromUTC, "+0100");
  const segmentation = readSegmentation(file);
  const found = segmentation.describe();
  assert.equal(found.studyInstanceUid, image.StudyInstanceUID);
  assert.equal(found.references[0].sopInstanceUid, image.SOPInstanceUID);
  const lesion = found.segments.find((s) => s.number === 5);
  assert.deepEqual([lesion.label, lesion.color, lesion.laterality], ["Lesion", "#ff8000", "L"]);
  segmentation.free();

  const wrong = (change, code, words, ...rest) =>
    assert.throws(() => writeSegmentation({ ...spec, ...change }, [image], ...(rest.length ? rest : [pixels])), (e) => {
      assert.equal(e.code, code, e.message);
      assert.match(e.message, words);
      return true;
    });
  wrong({ sopInstanceUid: undefined }, "DV_SEG_INVALID", /sopInstanceUid is missing/);
  wrong({ segments: [{ number: 5 }] }, "DV_SEG_INVALID", /segments\[0\]\.label/);
  wrong({ frames: { plane: [0, 0] } }, "DV_SEG_INVALID", /./, new Uint8Array(3));
  wrong({}, "DV_SEG_FRAME", /value 9/, pixels.map(() => 9));
  wrong({}, "DV_SEG_FRAME", /no luck/, () => { throw new Error("no luck"); });
  wrong({}, "DV_SEG_FRAME", /Uint8Array/, () => 7);
  wrong({}, "DV_SEG_INVALID", /data must be/, 7);
  coded(() => writeSegmentation("{", [image], pixels), "DV_SEG_INVALID");
  coded(() => writeSegmentation(spec, image, pixels), "DV_SEG_INVALID");
  coded(() => writeSegmentation(spec, [7], pixels), "DV_SEG_INVALID");
}

// A parametric map keeps the values that 32 bits can't hold.
{
  const image = { SOPClassUID: "1.2.840.10008.5.1.4.1.1.4", SOPInstanceUID: "1.2.3.1", SeriesInstanceUID: "1.2.3",
    StudyInstanceUID: "1.2", Rows: 1, Columns: 3 };
  const spec = { sopInstanceUid: "1.9.1", seriesInstanceUid: "1.9", layout: "image", stored: "double",
    planes: [{ source: 0 }], frames: { plane: [0] }, maps: [{ name: "Signal" }] };
  const file = writeParametricMap(spec, [image], new Float64Array([1e300, -2, NaN]));
  const map = readParametricMap(file);
  const [offset, length] = map.frameRange(0);
  const bytes = file.subarray(offset, offset + length);
  const values = map.decodeFrameF64(0, 0, bytes);
  assert.ok(values instanceof Float64Array);
  assert.deepEqual([...values], [1e300, -2, NaN]);
  assert.deepEqual([...map.decodeFrame(0, 0, bytes)], [Infinity, -2, NaN]);
  coded(() => map.decodeFrameF64(1, 0, bytes), "DV_PM_FRAME");
  const rewritten = writeParametricMap(spec, [image], values);
  const again = readParametricMap(rewritten);
  const [from, size] = again.frameRange(0);
  assert.deepEqual([...again.decodeFrameF64(0, 0, rewritten.subarray(from, from + size))], [1e300, -2, NaN]);
  // What decodeFrame has no room for isn't written as no value.
  assert.throws(() => writeParametricMap(spec, [image], map.decodeFrame(0, 0, bytes)), (e) => {
    assert.equal(e.code, "DV_PM_FRAME");
    assert.match(e.message, /decodeFrameF64/);
    return true;
  });
  map.free();
  again.free();
}

console.log(`segmentation tests passed (${Object.keys(expected).length} files)`);
