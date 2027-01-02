"use strict";
// Run: cd viewer && node --test test/missing-data.test.js   JPEG 2000 images whose files lack part of their data are shown, and
// the source says which they are (frameWarnings; docs/viewer.md "Image data missing"), also those out of prepared assets.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const LOCAL = path.join(__dirname, "../src/core/decode");
const MISSING = "image_data_missing";
let F, W, Worker, A, wasm;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  A = await import("../src/prepare/assets.js");
  wasm = await F.loadWasm();
});

async function open(t, files) {
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm))),
    frameIndexCache: false,
  });
  t.after(() => source.close());
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  return source;
}

test("each frame's own warning, in its texture, its stack and its render", async (t) => {
  const [study, sop] = ["2.25.3001.1", "2.25.3001.3"];
  const source = await open(t, [{ path: "cine.dcm", bytes: F.repoFile("jpeg2000_missing_data.dcm") }]);
  const of = { studyInstanceUID: study, sopInstanceUID: sop };
  assert.equal(source.frameWarnings(study, sop), null, "nothing known before a decode");
  const whole = await source.wsRequest("studies.imageTexture", { ...of, frameIndex: 0 });
  assert.equal(whole.texture.warning, undefined);
  assert.equal(source.frameWarnings(study, sop), null);
  const lacking = await source.wsRequest("studies.imageTexture", { ...of, frameIndex: 1 });
  assert.equal(lacking.texture.warning, MISSING);
  assert.deepEqual(source.frameWarnings(study, sop), [{ frameIndex: 1, warning: MISSING }]);
  const stack = await source.wsRequest("studies.imageStackTexture", of);
  assert.equal(stack.texture.warning, MISSING);
  assert.deepEqual(stack.texture.layerWarnings, [null, MISSING, "end_marker_missing"]);
  assert.deepEqual(source.frameWarnings(study, sop), [{ frameIndex: 1, warning: MISSING }, { frameIndex: 2, warning: "end_marker_missing" }]);

  const rendering = await open(t, [{ path: "cine.dcm", bytes: F.repoFile("jpeg2000_missing_data.dcm") }]);
  await rendering.wsRequest("studies.render", { ...of, frameIndex: 0 });
  assert.equal(rendering.frameWarnings(study, sop), null);
  await rendering.wsRequest("studies.render", { ...of, frameIndex: 1 });
  assert.deepEqual(rendering.frameWarnings(study, sop), [{ frameIndex: 1, warning: MISSING }]);
});

test("a volume names its slices, and the source their images", async (t) => {
  const files = F.missingDataSeries(wasm, { count: 5, lacking: [3] });
  const source = await open(t, files);
  const volume = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: files.study, seriesInstanceUID: files.series });
  assert.equal(volume.texture.depth, 5);
  assert.equal(volume.texture.warning, MISSING);
  assert.deepEqual(volume.texture.sliceWarnings.filter(Boolean), [MISSING]);
  assert.deepEqual(files.map((f) => source.frameWarnings(files.study, f.sop)), [null, null, null, [{ frameIndex: 0, warning: MISSING }], null]);

  const good = F.missingDataSeries(wasm, { count: 3, lacking: [] });
  const other = await open(t, good);
  const { texture } = await other.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: good.study, seriesInstanceUID: good.series });
  assert.equal("warning" in texture || "sliceWarnings" in texture, false);
});

test("prepared frames keep it, and one without has none", async () => {
  const handler = Worker.createDecodeHandler(F.memEnv(wasm));
  const Jobs = await import(path.join(LOCAL, "frame-jobs.js"));
  const readable = { kind: "bytes", bytes: F.repoFile("jpeg2000_missing_data.dcm") };
  const { result: [record] } = await handler.handle("header", { items: [{ id: "0", path: "p", readable }] });
  const frames = [];
  for (let k = 0; k < 3; k += 1) frames.push((await handler.handle("frame", Jobs.frameMessage({ ...record, readable }, k, { output: "pixels", icc: "apply" }))).result);
  const read = ({ meta, bytes }, k) => {
    const stored = JSON.parse(JSON.stringify(meta));
    const [offset, length] = A.frameRange(stored, k, bytes.byteLength);
    return A.decodeFrame(stored, k, bytes.slice(offset, offset + length), { values: record.frameIndex.values });
  };
  const asset = A.encodeFrames(0, frames);
  assert.deepEqual([0, 1, 2].map((k) => read(asset, k).warning), [undefined, MISSING, "end_marker_missing"]);
  assert.equal(read(asset, 1).texture.warning, MISSING);
  assert.equal("warnings" in A.encodeFrames(0, frames.slice(0, 1)).meta, false);
  assert.throws(() => read({ ...asset, meta: { ...asset.meta, warnings: [null] } }, 1), { code: "DV_ASSET_INVALID" });
});

test("colors packed into one number are decoded, and said to be uncertain unless they are all gray", async (t) => {
  for (const [name, study, warnings] of [
    ["sc_rgb_in_one_component.dcm", "2.25.270102992.1", [{ frameIndex: 0, warning: "color_order_uncertain" }]],
    ["sc_grey_rgb_in_one_component.dcm", "2.25.270102991.1", null],
  ]) {
    const source = await open(t, [{ path: name, bytes: F.repoFile(name) }]);
    const sop = study.replace(/1$/, "3");
    const { texture } = await source.wsRequest("studies.imageTexture", { studyInstanceUID: study, sopInstanceUID: sop, frameIndex: 0 });
    assert.equal(texture.warning, warnings ? "color_order_uncertain" : undefined);
    assert.deepEqual(source.frameWarnings(study, sop), warnings);
  }
});
