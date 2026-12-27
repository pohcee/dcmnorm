// readStructureSet and writeStructureSet: a file of another program read, written and read again, a new
// one for an image, and the errors' codes.
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, { readJson, readStructureSet, writeStructureSet } from "../pkg/dcmnorm_wasm.js";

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

const bytes = file("rtstruct.dcm");
const random = { size: bytes.length, read: (offset, length) => bytes.slice(offset, offset + length) };
for (const source of [bytes, bytes.buffer, random]) {
  const { description, points, offsets } = readStructureSet(source);
  assert.deepEqual(description.rois.map((roi) => [roi.number, roi.interpretedType, roi.contours]),
    [[1, "EXTERNAL", 3], [2, "ISOCENTER", 1], [3, "ISOCENTER", 1]]);
  assert.deepEqual(description.contours.roi, [1, 1, 1, 2, 3]);
  assert.ok(points instanceof Float64Array && offsets instanceof Uint32Array);
  assert.equal(points.length, 3 * offsets[5]);
  const again = readStructureSet(writeStructureSet(description, [], points, offsets));
  assert.deepEqual(again.description.contours, description.contours);
  // The file repeats the first point of its three closed lines at their end.
  assert.equal(again.offsets[5], offsets[5] - 3);
}

// For an image, whose lines are found to be on it.
const image = JSON.parse(readJson(file("mr_small.dcm")));
const numbers = (text) => text.split("\\").map(Number);
const at = numbers(image.ImagePositionPatient), turn = numbers(image.ImageOrientationPatient);
const on = (x, y) => [0, 1, 2].map((i) => at[i] + x * turn[i] + y * turn[i + 3]);
const points = Float64Array.from([...on(1, 1), ...on(9, 1), ...on(9, 7), ...on(4, 4)]);
const offsets = Uint32Array.of(0, 3, 4);
const spec = {
  sopInstanceUid: "2.25.81", seriesInstanceUid: "2.25.82", contentLabel: "Lesions, both",
  rois: [{ number: 1, label: "Lesion", color: "#ff8000" }, { number: 2, label: "Centre" }],
  contours: { roi: [1, 2], type: ["CLOSED_PLANAR", "POINT"] },
  attributes: { "00080201": { vr: "SH", Value: ["+0100"] } },
};
const written = writeStructureSet(spec, [image], points, offsets);
assert.equal(JSON.parse(readJson(written)).TimezoneOffsetFromUTC, "+0100");
const found = readStructureSet(written);
assert.deepEqual(found.description.contours.source, [0, 0]);
assert.equal(found.description.references[0].sopInstanceUid, image.SOPInstanceUID);
assert.equal(found.description.studyInstanceUid, image.StudyInstanceUID);
assert.equal(found.description.contentLabel, "Lesions, both");
assert.equal(found.description.rois[0].color, "#ff8000");
found.points.forEach((v, i) => assert.ok(Math.abs(v - points[i]) < 1e-4));

coded(() => readStructureSet(file("ct.dcm")), "DV_RTSTRUCT_CLASS", /not an RT Structure Set/);
coded(() => readStructureSet(file("notdicom.txt")), "DV_RTSTRUCT_INVALID");
coded(() => readStructureSet(7), "DV_RTSTRUCT_INVALID");
coded(() => readStructureSet({ size: 5000, read() { throw new Error("offline"); } }), "DV_RTSTRUCT_IO", /offline/);
coded(() => writeStructureSet({ ...spec, sopInstanceUid: null }, [image], points, offsets), "DV_RTSTRUCT_INVALID", /sopInstanceUid is missing/);
coded(() => writeStructureSet(spec, [image], points, offsets.subarray(1)), "DV_RTSTRUCT_INVALID", /offsets/);
coded(() => writeStructureSet("{", [image], points, offsets), "DV_RTSTRUCT_INVALID");

console.log("structure set tests passed");
