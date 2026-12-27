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
  // A structure set: read, written from its description, and read again.
  {
    const set = await d.readStructureSet(path.join(files, "rtstruct.dcm"));
    const description = JSON.parse(set.json);
    assert.deepStrictEqual(description.contours.roi, [1, 1, 1, 2, 3]);
    assert.strictEqual(set.points.length, 3 * set.offsets[5]);
    const written = await d.writeStructureSet(set.json, [], set.points, set.offsets);
    const out = path.join(os.tmpdir(), `dcmnorm-set-${process.pid}.dcm`);
    fs.writeFileSync(out, written.data);
    const again = await d.readStructureSet(out);
    fs.unlinkSync(out);
    assert.deepStrictEqual(JSON.parse(again.json).contours, description.contours);
    // The file repeats the first point of its three closed lines at their end.
    assert.strictEqual(again.offsets[5], set.offsets[5] - 3);
    await assert.rejects(d.writeStructureSet(set.json, [], set.points.subarray(3), set.offsets), /offsets/);
    await assert.rejects(d.readStructureSet(path.join(files, "ct.dcm")), /not an RT Structure Set/);
  }
  // Slide annotations, of another program and written again.
  for (const name of ["flat.dcm", "space.dcm"]) {
    const expected = JSON.parse(fs.readFileSync(path.join(files, "ann", "expected.json"), "utf8"))[name];
    const found = await d.readAnnotations(path.join(files, "ann", name));
    assert.deepStrictEqual([[...found.points], [...found.offsets]], [expected.points, expected.offsets]);
    const slide = path.join(files, "wsi_synth", "pyramid_l0_jpeg.dcm");
    const out = path.join(os.tmpdir(), `dcmnorm-ann-${process.pid}.dcm`);
    await d.writeAnnotations(found.json, [slide], found.points, found.offsets, out);
    const again = await d.readAnnotations(out);
    fs.unlinkSync(out);
    assert.deepStrictEqual(JSON.parse(again.json).groups, JSON.parse(found.json).groups);
    assert.deepStrictEqual(again.points, found.points);
    await assert.rejects(d.writeAnnotations(found.json, [slide], found.points, found.offsets.subarray(1)), /offsets/);
    await assert.rejects(d.readAnnotations(path.join(files, "ct.dcm")), /not slide annotations/);
  }
  // The surface of a body with four sides.
  {
    const spec = { segments: [{ number: 1, label: "Body" }], surfaces: [{ segment: 1, points: 4, triangles: 4 }] };
    const points = Float32Array.of(0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10);
    const triangles = Uint32Array.of(0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3);
    const out = path.join(os.tmpdir(), `dcmnorm-surface-${process.pid}.dcm`);
    const image = path.join(files, "mr_small.dcm");
    await d.writeSurfaceSegmentation(JSON.stringify(spec), [image], points, triangles, out);
    const found = await d.readSurfaceSegmentation(out);
    fs.unlinkSync(out);
    assert.deepStrictEqual([found.points, found.triangles], [points, triangles]);
    assert.strictEqual(JSON.parse(found.json).surfaces[0].finiteVolume, "YES");
    await assert.rejects(d.writeSurfaceSegmentation(JSON.stringify(spec), [image], points, triangles.subarray(3)), /triangles/);
    await assert.rejects(d.readSurfaceSegmentation(image), /not a surface segmentation/);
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
