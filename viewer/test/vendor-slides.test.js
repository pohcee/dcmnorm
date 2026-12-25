// Vendor whole slide files opened as they are (src/core/index/slide-file.js): a synthetic Aperio-style TIFF
// (test/slide-tiff.mjs) is indexed as one series of the viewer's own SM instances, its layout is the file's, and its tiles
// are read from the file one at a time and decoded by the worker's frame route. The worker runs in-process, as in
// local-wasm-source.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const LOCAL = path.join(__dirname, "../src/core");
let wasm, F, T, W, Worker, SF, VC, SP;

test.before(async () => {
  F = await import("./fixtures.mjs");
  T = await import("./slide-tiff.mjs");
  W = await import(path.join(LOCAL, "decode/wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode/decode-worker.js"));
  SF = await import(path.join(LOCAL, "index/slide-file.js"));
  VC = (await import(path.join(LOCAL, "viewer-core/index.js"))).default;
  SP = await import(path.join(LOCAL, "viewer-core/series-parts.js"));
  wasm = await F.loadWasm();
});

// Counts the reads of each file's bytes, by the file's name.
function countingEnv(reads) {
  const env = F.memEnv(wasm);
  return {
    ...env,
    syncSource(readable) {
      const inner = env.syncSource(readable);
      const name = readable && readable.kind === "file" ? readable.file.name : null;
      if (!name) return inner;
      return {
        size: inner.size,
        read(offset, length) {
          reads.push({ name, offset, length });
          return inner.read(offset, length);
        },
      };
    },
  };
}

function open(files, { reads = [], log } = {}) {
  return W.createWasmSource({
    files: files.map((f) => (Array.isArray(f) ? new F.MemFile(f[1], f[0]) : f)),
    workers: 2,
    frameIndexCache: false,
    createWorker: () => {
      const handler = Worker.createDecodeHandler(countingEnv(reads));
      const handle = handler.handle;
      handler.handle = (op, msg, using) => {
        if (log) log.push({ op, msg });
        return handle(op, msg, using);
      };
      return Worker.createInProcessWorker(handler);
    },
  });
}

async function openOne(files, opts) {
  const source = open(files, opts);
  const ready = await source.ready;
  source.selectPatient(ready.patients[0].patientKey);
  return { source, ready };
}

const seriesOf = async (source, studyUid) => (await source.wsRequest("studies.metadata", { studyInstanceUID: studyUid })).metadata.series;

test("isSlideFile and the header pass: a vendor slide is one SM series of levels and a label; a TIFF picture and an NDPI are listed with why", async () => {
  const svs = T.syntheticSvs();
  const { source, ready } = await openOne([["CASE/slide-a.svs", svs], ["CASE/photo.tif", T.plainTiff()], ["CASE/notes.txt", new TextEncoder().encode("hello")], ["CASE/scan.ndpi", T.plainTiff()]]);
  assert.equal(ready.patients.length, 1);
  assert.equal(ready.patients[0].name, "");
  const [study] = ready.patients[0].studies;
  assert.equal(study.description, "CASE");
  assert.deepEqual(study.modalities, ["SM"]);
  assert.equal(study.date, "20261201");
  assert.deepEqual(ready.unreadable, [{ path: "CASE/photo.tif", reason: "not_a_slide" }, { path: "CASE/scan.ndpi", reason: "slide_unsupported" }]);
  assert.deepEqual(ready.skipped.byKind, { other: 1 });
  const [series] = await seriesOf(source, study.studyUid);
  assert.equal(series.SeriesDescription, "slide-a.svs");
  assert.equal(series.instances.length, 4);
  assert.ok(series.instances.every((i) => i.SOPClassUID === SF.WSI_SOP_CLASS_UID && i.Modality === "SM"));
  assert.ok(series.instances.every((i) => i.SOPInstanceUID.length <= 64 && /^2\.25\.\d+(\.\d+)?$/.test(i.SOPInstanceUID)));
  // The viewer's own grouping takes it as a slide: three levels, the label apart, the smallest level as its thumbnail.
  const records = series.instances.map((i) => ({ sopClassUID: i.SOPClassUID, imageType: i.ImageType, totalPixelMatrixColumns: i.TotalPixelMatrixColumns, totalPixelMatrixRows: i.TotalPixelMatrixRows, columns: i.Columns, rows: i.Rows, sop: i.SOPInstanceUID }));
  const slide = SP.groupSlideSeries(records);
  assert.deepEqual(slide.levels.map((l) => l.totalPixelMatrixColumns), [1024, 512, 256]);
  assert.equal(slide.label.columns, 40);
  assert.equal(slide.thumbnail.totalPixelMatrixColumns, 256);
  source.close();
});

test("the same file opened twice has the same UIDs; two files are two series of one study; a DICOM file stays DICOM", async () => {
  const svs = T.syntheticSvs();
  const other = T.syntheticSvs({ width: 512, height: 384, tile: 128 });
  // The same File (its name, size and time): another open of it.
  const file = new F.MemFile(svs, "CASE/a.svs");
  const first = await openOne([file]);
  const again = await openOne([file]);
  const uids = async ({ source, ready }) => (await seriesOf(source, ready.patients[0].studies[0].studyUid)).flatMap((s) => s.instances.map((i) => i.SOPInstanceUID));
  assert.deepEqual(await uids(first), await uids(again));
  first.source.close();
  again.source.close();
  const slideFixture = F.syntheticSlide(wasm, { columns: 512, rows: 256, tile: 256, levels: [1] });
  const source = open([["CASE/a.svs", svs], ["CASE/b.tiff", other], ...slideFixture.map((f) => [f.name, f.bytes])]);
  const ready = await source.ready;
  assert.equal(ready.patients.length, 2);
  const vendor = ready.patients.find((p) => p.name === "");
  source.selectPatient(vendor.patientKey);
  const series = await seriesOf(source, vendor.studies[0].studyUid);
  assert.deepEqual(series.map((s) => s.SeriesDescription).sort(), ["a.svs", "b.tiff"]);
  const dicom = ready.patients.find((p) => p.name !== "");
  assert.equal(dicom.studies[0].studyUid, F.SLIDE_STUDY);
  source.close();
});

test("studies.wsiLayout is the file's layout, with this series' UIDs; studies.wsiTile reads one tile from the file and decodes it", async () => {
  const reads = [];
  const log = [];
  const svs = T.syntheticSvs();
  const { source, ready } = await openOne([["CASE/slide.svs", svs]], { reads, log });
  const studyUid = ready.patients[0].studies[0].studyUid;
  const [series] = await seriesOf(source, studyUid);
  const { layout, sopByInputIndex } = await source.wsRequest("studies.wsiLayout", { studyInstanceUID: studyUid, seriesInstanceUID: series.SeriesInstanceUID });
  assert.equal(log.filter((j) => j.op === "wsiLayout").length, 0, "no worker job: the layout came with the header");
  assert.deepEqual(layout.levels.map((l) => l.level.totalColumns), [1024, 512, 256]);
  assert.deepEqual(layout.levels[0].tiles, { kind: "full", tilesAcross: 8, tilesDown: 6, frameOrder: layout.levels[0].tiles.frameOrder });
  assert.deepEqual(layout.levels[0].level.pixelSpacingMm, [0.00025, 0.00025]);
  assert.deepEqual(layout.extras.map((e) => e.kind), ["LABEL"]);
  for (const entry of [...layout.levels.map((l) => l.level), ...layout.extras]) assert.equal(sopByInputIndex[entry.inputIndex], entry.sopInstanceUid);
  assert.deepEqual(new Set(sopByInputIndex), new Set(series.instances.map((i) => i.SOPInstanceUID)));
  assert.equal(layout.vendor.format, "aperio-svs");
  assert.equal(layout.vendor.properties, undefined, "the file's own name/value metadata stays in the worker");

  reads.length = 0;
  // Frame 13 of the base: column 5, row 1 (8 tiles across).
  const tile = await source.wsRequest("studies.wsiTile", { studyInstanceUID: studyUid, sopInstanceUID: layout.levels[0].level.sopInstanceUid, frameIndex: 13 });
  assert.equal(tile.frameIndex, 13);
  assert.equal(tile.texture.width, 128);
  assert.equal(tile.texture.height, 128);
  assert.deepEqual(F.tileColour(tile), T.svsPixel(0, 5 * 128, 128));
  // Only the directories (opened once in this worker) and that tile: never the whole file.
  const tileBytes = 128 * 128 * 3;
  const read = reads.reduce((n, r) => n + r.length, 0);
  assert.ok(read < svs.length / 2, `${read} of ${svs.length} bytes read`);
  assert.ok(reads.some((r) => r.length >= tileBytes));
  const coarse = await source.wsRequest("studies.wsiTile", { studyInstanceUID: studyUid, sopInstanceUID: layout.levels[2].level.sopInstanceUid, frameIndex: 3 });
  assert.deepEqual(F.tileColour(coarse), T.svsPixel(2, 128, 128));
  await assert.rejects(source.wsRequest("studies.wsiTile", { studyInstanceUID: studyUid, sopInstanceUID: layout.levels[2].level.sopInstanceUid, frameIndex: 4 }), { code: "LOCAL_FRAME_OUT_OF_RANGE" });
  assert.equal(log.filter((j) => j.op === "slideFrame").length, 2);
  source.close();
});

test("the label is read only when it is asked for (studies.render), and the thumbnail is the smallest level's tile", async () => {
  const reads = [];
  const log = [];
  const svs = T.syntheticSvs();
  const { source, ready } = await openOne([["slide.svs", svs]], { reads, log });
  const studyUid = ready.patients[0].studies[0].studyUid;
  const [series] = await seriesOf(source, studyUid);
  const { layout } = await source.wsRequest("studies.wsiLayout", { studyInstanceUID: studyUid, seriesInstanceUID: series.SeriesInstanceUID });
  assert.equal(log.filter((j) => j.op === "slideRender" || j.op === "slideFrame").length, 0);
  const label = layout.extras[0];
  const rendered = await source.wsRequest("studies.render", { studyInstanceUID: studyUid, sopInstanceUID: label.sopInstanceUid, format: "png", ownSize: true });
  assert.equal(rendered.mimeType, "image/png");
  assert.equal(rendered.width, 40);
  assert.equal(log.filter((j) => j.op === "slideRender").length, 1);
  assert.deepEqual(log.find((j) => j.op === "slideRender").msg.slide.tile, { extra: 0 });
  const texture = await source.wsRequest("studies.imageTexture", { studyInstanceUID: studyUid, sopInstanceUID: label.sopInstanceUid });
  assert.deepEqual(F.tileColour(texture), T.LABEL_RGB);
  const thumb = await source.wsRequest("studies.imageTexture", { studyInstanceUID: studyUid, sopInstanceUID: layout.levels[2].level.sopInstanceUid, frameIndex: 0 });
  assert.equal(thumb.texture.width, 128);
  source.close();
});

test("slideTileOf: TILED_FULL by the frame order (optical paths too), TILED_SPARSE by the frame list, an extra's frame 0", () => {
  const level = { tileColumns: 100, tileRows: 50, focalPlanes: 1, opticalPaths: 2 };
  const layout = {
    levels: [
      { level, tiles: { kind: "full", tilesAcross: 3, tilesDown: 2 } },
      { level: { ...level, opticalPaths: 1 }, tiles: { kind: "sparse", frames: [{ frame: 0, columnPx: 200, rowPx: 50, focalPlane: 0, opticalPath: 0 }, { frame: 1, columnPx: 0, rowPx: 0, focalPlane: 1, opticalPath: 0 }] } },
    ],
    extras: [{}],
  };
  assert.deepEqual(SF.slideTileOf({ level: 0 }, layout, 4), { level: 0, column: 1, row: 1, opticalPath: 0 });
  assert.deepEqual(SF.slideTileOf({ level: 0 }, layout, 6), { level: 0, column: 0, row: 0, opticalPath: 1 });
  assert.equal(SF.slideTileOf({ level: 0 }, layout, 12), null);
  assert.deepEqual(SF.slideTileOf({ level: 1 }, layout, 0), { level: 1, column: 2, row: 1, opticalPath: 0 });
  assert.equal(SF.slideTileOf({ level: 1 }, layout, 1), null, "another focal plane");
  assert.deepEqual(SF.slideTileOf({ extra: 0 }, layout, 0), { extra: 0 });
  assert.equal(SF.slideTileOf({ extra: 0 }, layout, 1), null);
});

test("a slide file that can't be opened is listed with why, and the rest opens", async () => {
  const svs = T.syntheticSvs();
  const cut = svs.subarray(0, 4096);
  const source = open([["cut.svs", cut], ["whole.svs", svs]]);
  const ready = await source.ready;
  assert.equal(ready.unreadable.length, 1);
  assert.equal(ready.unreadable[0].path, "cut.svs");
  assert.ok(["slide_unreadable", "not_a_slide"].includes(ready.unreadable[0].reason));
  assert.equal(ready.patients[0].studies[0].instanceCount, 4);
  source.close();
});

test("readSlideHeader leaves a wasm without slide support, and non-TIFF bytes, to the DICOM path", () => {
  const head = new Uint8Array(200);
  assert.equal(SF.readSlideHeader({ id: "0", path: "x.svs" }, { wasm: {} }, { size: 200, read: () => head }, head), null);
  assert.equal(SF.readSlideHeader({ id: "0", path: "x.svs" }, { wasm }, { size: 200, read: () => head }, head), null);
  assert.ok(VC.isRenderableImageInstance({ metadata: { Rows: 1, Columns: 1 } }));
});

test("a slide of JPEG tiles: each tile is the file's JPEG, decoded as a JPEG frame is", async () => {
  const svs = T.syntheticSvs({ jpeg: wasm });
  const log = [];
  const { source, ready } = await openOne([["jpeg.svs", svs]], { log });
  const studyUid = ready.patients[0].studies[0].studyUid;
  const [series] = await seriesOf(source, studyUid);
  const { layout } = await source.wsRequest("studies.wsiLayout", { studyInstanceUID: studyUid, seriesInstanceUID: series.SeriesInstanceUID });
  assert.equal(layout.levels[0].level.transferSyntaxUid, "1.2.840.10008.1.2.4.50");
  const tile = await source.wsRequest("studies.wsiTile", { studyInstanceUID: studyUid, sopInstanceUID: layout.levels[0].level.sopInstanceUid, frameIndex: 9 });
  assert.equal(tile.texture.width, 128);
  const want = T.svsPixel(0, 128, 128);
  const got = F.tileColour(tile);
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(got[c] - want[c]) <= 6, `channel ${c}: ${got} vs ${want}`);
  source.close();
});
