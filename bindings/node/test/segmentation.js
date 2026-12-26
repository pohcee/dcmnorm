// readSegmentation / readSegmentationFrames against test/files/seg/expected.json, which is pydicom's
// reading of the files there (make.py).
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const d = require("../dcmnorm.js");

const files = path.join(__dirname, "..", "..", "..", "test", "files");
const expected = JSON.parse(fs.readFileSync(path.join(files, "seg", "expected.json"), "utf8"));
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

(async () => {
  for (const [name, wanted] of Object.entries(expected)) {
    const file = path.join(files, "seg", `${name}.dcm`);
    const description = JSON.parse(await d.readSegmentation(file));
    assert.strictEqual(description.type, wanted.type, name);
    assert.strictEqual(description.sopInstanceUid, wanted.sopInstanceUid, name);
    assert.strictEqual(description.numberOfFrames, wanted.frames.length, name);
    assert.deepStrictEqual(description.frames.segment, wanted.frames.map((f) => f.segment ?? -1), name);
    // All at once, in the opposite order.
    const order = wanted.frames.map((_, i) => i).reverse();
    const pixels = await d.readSegmentationFrames(file, order);
    const size = description.rows * description.columns * description.bytesPerPixel;
    assert.strictEqual(pixels.length, size * order.length, name);
    order.forEach((frame, at) => {
      assert.strictEqual(sha256(pixels.subarray(at * size, (at + 1) * size)), wanted.frames[frame].sha256, `${name} ${frame}`);
    });
  }
  const binary = path.join(files, "seg", "binary.dcm");
  await assert.rejects(d.readSegmentationFrames(binary, [99]), /there is no frame 99/);
  await assert.rejects(d.readSegmentation(path.join(files, "ct.dcm")), /not a segmentation/);
  await assert.rejects(d.readSegmentation(path.join(files, "missing.dcm")));
  console.log("segmentation tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
