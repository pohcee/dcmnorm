// readParametricMap / readParametricMapFrames / writeParametricMap against test/files/pm/expected.json, which is
// pydicom's reading of the files there (make.py).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const d = require("../dcmnorm.js");

const files = path.join(__dirname, "..", "..", "..", "test", "files");
const expected = JSON.parse(fs.readFileSync(path.join(files, "pm", "expected.json"), "utf8"));
const out = path.join(os.tmpdir(), `dcmnorm-pm-${process.pid}.dcm`);

(async () => {
  for (const name of ["integer", "table"]) {
    const file = path.join(files, "pm", `${name}.dcm`);
    const frames = expected[name].frames.map((frame) => frame[0]);
    const description = JSON.parse(await d.readParametricMap(file));
    assert.strictEqual(description.numberOfFrames, frames.length, name);
    // All at once, in the opposite order.
    const order = frames.map((_, i) => i).reverse();
    const values = await d.readParametricMapFrames(file, 0, order);
    assert.deepStrictEqual(values, Float32Array.from(order.flatMap((at) => frames[at].map((v) => v ?? NaN))), name);
  }
  assert.strictEqual(JSON.parse(await d.readParametricMap(path.join(files, "pm", "two.dcm"))).maps[1].name, "T1 Map");

  // Of an image, in 32 and in 64 bits.
  const image = path.join(files, "mr_small.dcm");
  const percent = { codeValue: "%", codingSchemeDesignator: "UCUM", codeMeaning: "percent" };
  const spec = {
    layout: "planes", planes: [{ source: 0 }], frames: { plane: [0] }, maps: [{ name: "Fat fraction", unit: percent }],
  };
  const numbers = Array.from({ length: 64 * 64 }, (_, i) => (i === 7 ? NaN : i / 8 - 3));
  for (const values of [Float32Array.from(numbers), Float64Array.from(numbers)]) {
    const written = await d.writeParametricMap(JSON.stringify(spec), [image], values, out);
    assert.strictEqual(written.data ?? null, null);
    const description = JSON.parse(await d.readParametricMap(out));
    assert.strictEqual(description.sopInstanceUid, written.sopInstanceUid);
    assert.deepStrictEqual(description.maps[0].unit, percent);
    assert.deepStrictEqual(await d.readParametricMapFrames(out, 0, [0]), Float32Array.from(numbers));
    fs.unlinkSync(out);
  }
  const { data } = await d.writeParametricMap(JSON.stringify({ ...spec, stored: "double" }), [image], Float64Array.from(numbers));
  assert.strictEqual(data.subarray(128, 132).toString(), "DICM");

  await assert.rejects(d.writeParametricMap(JSON.stringify(spec), [image], new Float32Array(5)), /5 values/);
  await assert.rejects(d.readParametricMap(image), /not a parametric map/);
  const two = path.join(files, "pm", "two.dcm");
  await assert.rejects(d.readParametricMapFrames(two, 2, [0]), /no map 2/);
  await assert.rejects(d.readParametricMapFrames(two, 0, [99]), /no frame 99/);
  // Not frame 0, nor map 0: numbers aren't cut to 32 bits.
  for (const wrong of [2 ** 32, -1, 0.5, NaN]) {
    await assert.rejects(d.readParametricMapFrames(two, 0, [wrong]), /no frame/);
    await assert.rejects(d.readParametricMapFrames(two, wrong, [0]), /no map/);
    await assert.rejects(d.readSegmentationFrames(path.join(files, "seg", "binary.dcm"), [wrong]), /no frame/);
  }
  console.log("parametric map tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
