// readCadReport / writeCadReport: a report of an image, written from JSON and read again.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const d = require("../dcmnorm.js");

const image = path.join(__dirname, "..", "..", "..", "test", "files", "dx.dcm");
const out = path.join(os.tmpdir(), `dcmnorm-cad-${process.pid}.dcm`);
const density = { codeValue: "129793001", codingSchemeDesignator: "SCT", codeMeaning: "Mammography breast density" };
const spec = {
  algorithm: { name: "Finder", version: "1.0" },
  detections: [{ finding: density }],
  findings: [{ finding: density, image: 0, center: [10, 20], certainty: 75 }],
};

(async () => {
  const written = await d.writeCadReport(JSON.stringify(spec), [image], out);
  assert.strictEqual(written.data ?? null, null);
  const text = await d.readCadReport(out);
  fs.unlinkSync(out);
  const report = JSON.parse(text);
  assert.strictEqual(report.sopInstanceUid, written.sopInstanceUid);
  assert.deepStrictEqual(report.findings[0].center, [10, 20]);
  assert.strictEqual(report.findings[0].algorithm.name, "Finder");
  assert.strictEqual(report.detectionStatus, "succeeded");
  // What was read is a description to write.
  const { data } = await d.writeCadReport(text, []);
  assert.strictEqual(data.subarray(128, 132).toString(), "DICM");
  await assert.rejects(d.writeCadReport(JSON.stringify({ ...spec, detections: [] }), [image]), /detections is missing/);
  await assert.rejects(d.readCadReport(image), /not a Mammography CAD SR/);
  console.log("CAD report tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
