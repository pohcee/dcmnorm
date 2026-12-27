// readAnnotations and writeAnnotations: files of another program read, written and read again, new ones for
// a slide, and the errors' codes.
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, { readAnnotations, readJson, writeAnnotations } from "../pkg/dcmnorm_wasm.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const here = dirname(fileURLToPath(import.meta.url));
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });

const files = join(here, "..", "..", "..", "test", "files");
const file = (name) => new Uint8Array(readFileSync(join(files, name)));
const coded = (run, code, words = /./) => assert.throws(run, (e) => {
  assert.equal(e.code, code, e.message);
  assert.match(e.message, words);
  return true;
});

const expected = JSON.parse(readFileSync(join(files, "ann", "expected.json"), "utf8"));
for (const name of ["flat.dcm", "space.dcm"]) {
  const bytes = file(`ann/${name}`);
  const random = { size: bytes.length, read: (offset, length) => bytes.slice(offset, offset + length) };
  for (const source of [bytes, bytes.buffer, random]) {
    const { description, points, offsets } = readAnnotations(source);
    assert.ok(points instanceof Float64Array && offsets instanceof Uint32Array);
    assert.deepEqual([...points], expected[name].points);
    assert.deepEqual([...offsets], expected[name].offsets);
    assert.deepEqual(description.warnings, []);
    const again = readAnnotations(writeAnnotations(description, [], points, offsets));
    assert.deepEqual(again.description.groups, description.groups);
    assert.deepEqual(again.points, points);
  }
}

// On a slide: 32 bits are enough, so the points come back as such.
const slide = JSON.parse(readJson(file("wsi_synth/pyramid_l0_jpeg.dcm")));
const points = Float32Array.of(10, 10, 20.5, 10, 15, 22, 3, 4, 5, 6);
const offsets = Uint32Array.of(0, 3, 4, 5);
const spec = {
  sopInstanceUid: "2.25.91", seriesInstanceUid: "2.25.92",
  groups: [
    { label: "Tumour", graphicType: "POLYGON", shapes: 1, color: "#ff8000", algorithmType: "MANUAL" },
    { label: "Mitoses", graphicType: "POINT", shapes: 2 },
  ],
  attributes: { "00080201": { vr: "SH", Value: ["+0100"] } },
};
const written = writeAnnotations(spec, [slide], points, offsets);
assert.equal(JSON.parse(readJson(written)).TimezoneOffsetFromUTC, "+0100");
const found = readAnnotations(written);
assert.ok(found.points instanceof Float32Array);
assert.deepEqual(found.points, points);
assert.deepEqual(found.offsets, offsets);
assert.equal(found.description.pixelOrigin, "VOLUME");
assert.equal(found.description.references[0].sopInstanceUid, slide.SOPInstanceUID);
assert.equal(found.description.references[0].seriesInstanceUid, slide.SeriesInstanceUID);
assert.deepEqual(found.description.groups.map((g) => [g.number, g.label, g.shapes, g.firstShape, g.color]),
  [[1, "Tumour", 1, 0, "#ff8000"], [2, "Mitoses", 2, 1, null]]);

coded(() => readAnnotations(file("ct.dcm")), "DV_ANN_CLASS", /not slide annotations/);
coded(() => readAnnotations(file("notdicom.txt")), "DV_ANN_INVALID");
coded(() => readAnnotations({ size: 5000, read() { throw new Error("offline"); } }), "DV_ANN_IO", /offline/);
coded(() => writeAnnotations(spec, [slide], [...points], offsets), "DV_ANN_INVALID", /Float32Array/);
coded(() => writeAnnotations(spec, [slide], points, offsets.subarray(1)), "DV_ANN_INVALID", /offsets/);
coded(() => writeAnnotations(spec, [slide, slide], points, offsets), "DV_ANN_INVALID");
const bow = Float32Array.of(0, 0, 4, 4, 4, 0, 0, 4);
const one = { ...spec, groups: [spec.groups[0]] };
coded(() => writeAnnotations(one, [slide], bow, Uint32Array.of(0, 4)), "DV_ANN_INVALID", /shape 0 \(groups\[0\]\): .*cross/);

console.log("annotation tests passed");
