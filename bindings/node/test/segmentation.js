// readSegmentation / readSegmentationFrames / writeSegmentation against test/files/seg/expected.json, which is pydicom's
// reading of the files there (make.py).
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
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
    // Written from its description, and read again.
    const all = await d.readSegmentationFrames(file, order.toReversed());
    const written = await d.writeSegmentation(JSON.stringify(description), [], all);
    assert.strictEqual(written.sopInstanceUid, wanted.sopInstanceUid, name);
    const out = path.join(os.tmpdir(), `dcmnorm-seg-${process.pid}.dcm`);
    fs.writeFileSync(out, written.data);
    assert.ok(all.equals(await d.readSegmentationFrames(out, order.toReversed())), name);
    assert.deepStrictEqual(JSON.parse(await d.readSegmentation(out)).planes, description.planes, name);
    fs.unlinkSync(out);
  }
  // Of an image, to a file, with UIDs of its own.
  {
    const image = path.join(files, "mr_small.dcm");
    const out = path.join(os.tmpdir(), `dcmnorm-seg-${process.pid}.dcm`);
    const spec = {
      type: "binary", layout: "planes", segments: [{ number: 1, label: "Lesion" }],
      planes: [{ source: 0 }], frames: { segment: [1], plane: [0] },
    };
    const pixels = Buffer.alloc(64 * 64, 1);
    const written = await d.writeSegmentation(JSON.stringify(spec), [image], pixels, out);
    assert.strictEqual(written.data ?? null, null);
    const description = JSON.parse(await d.readSegmentation(out));
    assert.strictEqual(description.sopInstanceUid, written.sopInstanceUid);
    assert.match(written.seriesInstanceUid, /^2\.25\./);
    assert.strictEqual(description.studyInstanceUid, JSON.parse(await d.readTags(image, ["StudyInstanceUID"]))["0020000D"]);
    fs.unlinkSync(out);
    const wrong = (change, words) => assert.rejects(d.writeSegmentation(JSON.stringify({ ...spec, ...change }), [image], pixels), words);
    await wrong({ segments: [] }, /at least one segment/);
    await assert.rejects(d.writeSegmentation("{", [image], pixels), /not valid JSON/);
    await assert.rejects(d.writeSegmentation(JSON.stringify(spec), ["missing.dcm"], pixels), /missing\.dcm/);
    await assert.rejects(d.writeSegmentation(JSON.stringify(spec), [image], pixels.subarray(1)), /4095 bytes/);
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
