import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import init, {
  DicomInstance,
  buildVolumeFromFiles,
  checkDicom,
  datasetRead,
  datasetToJson,
  datasetWrite,
  datasetWriteHeader,
  editTags,
  frameWarnings,
  listTransferSyntaxes,
  readJson,
  describeWsi,
  readTags,
  renderFrame,
  renderWsi,
  transcode,
  version,
  indexVideo,
  VideoSegmentDecoder,
  videoFrameCountNote,
  writeJson,
  writeSpatialRegistration,
} from "../pkg/dcmnorm_wasm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(__dirname, "..", "..", "..", "test", "files");
const demoSamplesDir = path.join(__dirname, "..", "demo", "samples");
const wasmPath = path.join(__dirname, "..", "pkg", "dcmnorm_wasm_bg.wasm");

function readFixture(name) {
  return new Uint8Array(fs.readFileSync(path.join(fixturesDir, name)));
}

function readDemoSample(name) {
  return new Uint8Array(fs.readFileSync(path.join(demoSamplesDir, name)));
}

async function main() {
  const wasmBytes = fs.readFileSync(wasmPath);
  await init({ module_or_path: wasmBytes });

  assert.ok(typeof version() === "string" && version().length > 0, "version() should return non-empty string");

  // 1. Transfer syntax support check: verify that the codecs, video included, are there.
  const syntaxes = listTransferSyntaxes();
  assert.ok(Array.isArray(syntaxes) && syntaxes.length > 0, "listTransferSyntaxes should return a non-empty array");
  const byUid = new Map(syntaxes.map((ts) => [ts.uid, ts]));

  // Native uncompressed & Deflated
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.1")?.canReadDataset, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.1")?.canWriteDataset, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.1.99")?.canReadDataset, true);
  // JPEG Baseline (decode + encode) & JPEG Lossless SV1 (decode)
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.50")?.canDecodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.50")?.canEncodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.70")?.canDecodePixelData, true);
  // Pure-Rust JPEG-LS (decode + encode via dcmnorm-jpegls!)
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.80")?.canDecodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.80")?.canEncodePixelData, true);
  // Pure-Rust JPEG 2000 & HTJ2K (decode + encode via j2k / dcmnorm-jpeg2000)
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.90")?.canDecodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.90")?.canEncodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.91")?.canDecodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.91")?.canEncodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.201")?.canDecodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.201")?.canEncodePixelData, true);
  // RLE Lossless (decode)
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.5")?.canDecodePixelData, true);
  // Pure-Rust JPEG-XL (decode + lossless encode)
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.110")?.canDecodePixelData, true);
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.110")?.canEncodePixelData, true);
  // MPEG-2 video is built in (the dcmnorm-video crate), so it decodes and encodes here too
  for (const uid of ["1.2.840.10008.1.2.4.100", "1.2.840.10008.1.2.4.101"]) {
    assert.strictEqual(byUid.get(uid)?.canDecodePixelData, true, `${uid} decode`);
    assert.strictEqual(byUid.get(uid)?.canEncodePixelData, true, `${uid} encode`);
  }
  // H.264 and HEVC are built in too, but .103, .105, .106 and HEVC are only read
  for (const [uid, decodes, encodes] of [
    ["1.2.840.10008.1.2.4.102", true, true],
    ["1.2.840.10008.1.2.4.103", true, false],
    ["1.2.840.10008.1.2.4.104", true, true],
    ["1.2.840.10008.1.2.4.105", true, false],
    ["1.2.840.10008.1.2.4.106", true, false],
    ["1.2.840.10008.1.2.4.107", true, false],
    ["1.2.840.10008.1.2.4.108", true, false],
  ]) {
    assert.strictEqual(byUid.get(uid)?.canDecodePixelData, decodes, `${uid} decode`);
    assert.strictEqual(byUid.get(uid)?.canEncodePixelData, encodes, `${uid} encode`);
  }

  // 2. checkDicom
  const usBytes = readFixture("us.dcm");
  const notDicom = readFixture("notdicom.txt");
  const noMeta = readFixture("nometa.dcm");
  assert.strictEqual(checkDicom(usBytes), true, "checkDicom should be true for us.dcm");
  assert.strictEqual(checkDicom(noMeta), true, "checkDicom should be true for preamble-less nometa.dcm");
  assert.strictEqual(checkDicom(notDicom), false, "checkDicom should be false for notdicom.txt");

  // 3. readTags
  const tagsJson = readTags(usBytes, ["StudyInstanceUID", "SOPInstanceUID"]);
  const tags = JSON.parse(tagsJson);
  assert.ok(tags["0020000D"], "expected StudyInstanceUID (0020000D)");
  assert.ok(tags["00080018"], "expected SOPInstanceUID (00080018)");
  assert.ok(!("00080060" in tags), "Modality (00080060) should be filtered out");

  // 4. readJson (default uri vs inline, flat vs standard)
  const fullJson = readJson(usBytes);
  const full = JSON.parse(fullJson);
  assert.ok(Object.keys(full).length > Object.keys(tags).length);
  assert.ok(
    full.PixelData && typeof full.PixelData.BulkDataURI === "string" && !("InlineBinary" in full.PixelData),
    "readJson default bulkData should be 'uri'",
  );
  assert.ok(fullJson.length < 5000, `URI-mode readJson should stay small (got ${fullJson.length} bytes)`);

  const inlineJson = readJson(usBytes, { bulkData: "inline" });
  const inline = JSON.parse(inlineJson);
  assert.ok(typeof inline.PixelData.InlineBinary === "string" && inline.PixelData.InlineBinary.length > 1000);

  const stdJson = readJson(usBytes, { format: "standard", keyStyle: "hex", bulkData: "uri" });
  const stdParsed = JSON.parse(stdJson);
  assert.ok(stdParsed["00080018"]?.vr === "UI", "standard JSON should include vr/Value structure");

  // 5. writeJson round-trip (resolving URI bulkDataSource)
  const roundTripped = writeJson(fullJson, { format: "flat", bulkDataSource: usBytes });
  assert.ok(roundTripped instanceof Uint8Array && roundTripped.length > 0);
  assert.strictEqual(checkDicom(roundTripped), true, "writeJson output should be valid DICOM");
  const rtTags = JSON.parse(readTags(roundTripped, ["SOPInstanceUID"]));
  assert.strictEqual(rtTags["00080018"], tags["00080018"], "SOPInstanceUID should survive JSON round-trip");

  // 6. editTags
  const edited = editTags(usBytes, {
    set: { PatientName: "WASM^SMOKE" },
    remove: ["StudyDescription"],
    removePrivateTags: true,
  });
  assert.strictEqual(checkDicom(edited), true);
  const editedTags = JSON.parse(readTags(edited, ["PatientName"]));
  assert.strictEqual(editedTags["00100010"], "WASM^SMOKE");
  const numbers = editTags(usBytes, { set: { SamplesPerPixel: "3" } });
  assert.strictEqual(JSON.parse(readTags(numbers, ["SamplesPerPixel"]))["00280002"], 3);
  assert.throws(() => editTags(usBytes, { set: { Rows: "abc" } }), /Rows \(0028,0010\).*"abc".*US/);
  assert.throws(() => editTags(usBytes, { set: { "IconImageSequence[0].Rows": "1" } }), /IconImageSequence is not in/);

  // 7. transcode round-trips: Explicit VR LE, Deflated, JPEG Baseline, JPEG-LS, and JPEG-XL
  const transcodedLe = transcode(usBytes, "1.2.840.10008.1.2.1");
  assert.strictEqual(checkDicom(transcodedLe), true);
  assert.strictEqual(JSON.parse(readJson(transcodedLe)).TransferSyntaxUID, "1.2.840.10008.1.2.1");

  const transcodedDeflate = transcode(usBytes, "1.2.840.10008.1.2.1.99");
  const deflateMeta = JSON.parse(readJson(transcodedDeflate));
  assert.strictEqual(deflateMeta.TransferSyntaxUID, "1.2.840.10008.1.2.1.99");
  assert.strictEqual(deflateMeta.SOPInstanceUID, tags["00080018"]);

  const transcodedJpeg = transcode(transcodedLe, "1.2.840.10008.1.2.4.50");
  assert.strictEqual(checkDicom(transcodedJpeg), true);
  assert.strictEqual(JSON.parse(readJson(transcodedJpeg)).TransferSyntaxUID, "1.2.840.10008.1.2.4.50");
  const jpegPng = renderFrame(transcodedJpeg, { format: "png", scaleMaxSize: 128 });
  assert.deepStrictEqual(Array.from(jpegPng.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

  const transcodedRle = transcode(transcodedLe, "1.2.840.10008.1.2.5");
  assert.strictEqual(JSON.parse(readJson(transcodedRle)).TransferSyntaxUID, "1.2.840.10008.1.2.5");
  assert.deepStrictEqual(
    renderFrame(transcodedRle, { format: "png", scaleMaxSize: 128 }),
    renderFrame(transcodedLe, { format: "png", scaleMaxSize: 128 }),
  );

  const transcodedJpegLs = transcode(transcodedLe, "1.2.840.10008.1.2.4.80");
  assert.strictEqual(checkDicom(transcodedJpegLs), true);
  assert.strictEqual(JSON.parse(readJson(transcodedJpegLs)).TransferSyntaxUID, "1.2.840.10008.1.2.4.80");
  const jpeglsPng = renderFrame(transcodedJpegLs, { format: "png", scaleMaxSize: 128 });
  assert.deepStrictEqual(Array.from(jpeglsPng.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

  const transcodedJxl = transcode(transcodedLe, "1.2.840.10008.1.2.4.110");
  assert.strictEqual(checkDicom(transcodedJxl), true);
  assert.strictEqual(JSON.parse(readJson(transcodedJxl)).TransferSyntaxUID, "1.2.840.10008.1.2.4.110");
  const jxlPng = renderFrame(transcodedJxl, { format: "png", scaleMaxSize: 128 });
  assert.deepStrictEqual(Array.from(jxlPng.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

  // Pure-Rust JPEG 2000 Lossless (.90) and HTJ2K Lossless (.201) encode + decode round-trips via j2k
  for (const tsUid of ["1.2.840.10008.1.2.4.90", "1.2.840.10008.1.2.4.201"]) {
    const transcodedJ2k = transcode(transcodedLe, tsUid);
    assert.strictEqual(checkDicom(transcodedJ2k), true, `transcode to ${tsUid} should be valid DICOM`);
    assert.strictEqual(JSON.parse(readJson(transcodedJ2k)).TransferSyntaxUID, tsUid);
    const rendered = renderFrame(transcodedJ2k, { format: "png", scaleMaxSize: 128 });
    assert.deepStrictEqual(Array.from(rendered.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  }

  // 8. renderFrame across fixtures including JPEG 2000 WSI (pure-Rust j2k in WASM!)
  const dxBytes = readFixture("dx.dcm");
  const dxPng = renderFrame(dxBytes, { format: "png", scaleMaxSize: 256 });
  assert.strictEqual(dxPng.mimeType, "image/png");
  assert.ok(dxPng.width > 0 && dxPng.width <= 256 && dxPng.height > 0 && dxPng.height <= 256);
  assert.deepStrictEqual(Array.from(dxPng.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

  const ctBytes = readFixture("ct.dcm");
  const ctJpeg = renderFrame(ctBytes, { format: "jpeg", jpegQuality: 85, windowCenter: 40, windowWidth: 400 });
  assert.strictEqual(ctJpeg.mimeType, "image/jpeg");
  assert.deepStrictEqual(Array.from(ctJpeg.data.slice(0, 2)), [0xff, 0xd8]);

  const ctRaw = renderFrame(ctBytes, { format: "raw" });
  assert.strictEqual(ctRaw.mimeType, "application/octet-stream");
  assert.ok(ctRaw.data.length > 0);

  // Raw output is redacted too: the top row is black, and the rest is as it was.
  const box = { x: 0, y: 0, width: "100%", height: 1 };
  const ctBoxed = renderFrame(ctBytes, { format: "raw", boundingBoxes: [box] });
  const ctRow = ctRaw.width * 2;
  const isBlack = (data) => new Set(new Uint16Array(data.slice(0, ctRow).buffer)).size === 1;
  assert.ok(!isBlack(ctRaw.data) && isBlack(ctBoxed.data));
  assert.deepStrictEqual(ctBoxed.data.slice(ctRow), ctRaw.data.slice(ctRow));
  // Boxes lie on the whole slide, also for one of its tiles: the frame at column 64 and row 0.
  const slideBytes = readFixture("wsi_synth/full_mono_2planes.dcm");
  const slideBox = { boundingBoxes: [{ x: 70, y: 5, width: 10, height: 3 }], format: "raw" };
  const slidePlain = renderWsi([slideBytes], { format: "raw" }).data;
  const slideBoxed = renderWsi([slideBytes], slideBox).data;
  const slideTiles = [0, 1].map((frameIndex) => renderFrame(slideBytes, { ...slideBox, frameIndex }).data);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 128; x++) {
      const inside = x >= 70 && x < 80 && y >= 5 && y < 8;
      const wanted = inside ? 0 : slidePlain[y * 300 + x];
      assert.strictEqual(slideBoxed[y * 300 + x], wanted);
      assert.strictEqual(slideTiles[x >> 6][y * 64 + (x % 64)], wanted);
    }
  }
  // A movie takes the same boxes: what they cover makes no difference to it.
  const ctNative = transcode(ctBytes, "1.2.840.10008.1.2.1");
  const ctOther = ctNative.slice();
  const ctStart = Buffer.from(ctNative).indexOf(Buffer.from(ctRaw.data.slice(0, ctRow)));
  assert.ok(ctStart > 0);
  ctOther.subarray(ctStart, ctStart + ctRow).fill(4);
  const ctMovies = [{}, { boundingBoxes: [box] }].map((options) =>
    [ctNative, ctOther].map((bytes) => {
      const instance = new DicomInstance(bytes);
      const movie = instance.renderMovie({ windowCenter: 40, windowWidth: 400, ...options });
      instance.free();
      return Buffer.from(movie.data);
    }),
  );
  assert.ok(!ctMovies[0][0].equals(ctMovies[0][1]) && ctMovies[1][0].equals(ctMovies[1][1]));

  for (const j2kName of ["wsi.dcm", "wsi_ybr.dcm"]) {
    const j2kBytes = readFixture(j2kName);
    const j2kPng = renderFrame(j2kBytes, { format: "png", scaleMaxSize: 256 });
    assert.strictEqual(j2kPng.mimeType, "image/png", `${j2kName} should render to PNG`);
    assert.ok(j2kPng.width > 0 && j2kPng.height > 0);
    assert.deepStrictEqual(Array.from(j2kPng.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

    const j2kTranscoded = transcode(j2kBytes, "1.2.840.10008.1.2.1");
    assert.strictEqual(checkDicom(j2kTranscoded), true, `${j2kName} should transcode to Explicit VR LE`);
  }

  // 9. DicomInstance: Cine detection + RGBA rendering, WSI layout + tile rendering, and 3D Volumetric MPR
  const deflatedBytes = readFixture("deflated.dcm");
  assert.strictEqual(checkDicom(deflatedBytes), true, "checkDicom should accept Deflated Explicit VR LE");

  const cineBytes = readDemoSample("cine_demo.dcm");
  assert.strictEqual(checkDicom(cineBytes), true, "checkDicom should accept cine_demo.dcm");
  const cineInst = new DicomInstance(cineBytes);
  const cineMeta = cineInst.metadata();
  assert.strictEqual(cineMeta.recommendedRenderer, "cine", "cine_demo.dcm should recommend 'cine'");
  assert.strictEqual(cineMeta.modality, "US");
  assert.strictEqual(cineMeta.columns, 360);
  assert.strictEqual(cineMeta.rows, 360);
  assert.strictEqual(cineMeta.numberOfFrames, 48);
  assert.ok(cineMeta.frameRateFps && Math.abs(cineMeta.frameRateFps - 15) < 0.1, "expected ~15 fps");
  const cineFrame0 = cineInst.renderFrameRgba({ frameIndex: 0 });
  const cineFrame12 = cineInst.renderFrameRgba({ frameIndex: 12 });
  assert.strictEqual(cineFrame0.width, 360);
  assert.strictEqual(cineFrame0.height, 360);
  assert.strictEqual(cineFrame0.data.length, cineFrame0.width * cineFrame0.height * 4);
  assert.strictEqual(cineFrame12.data.length, cineFrame12.width * cineFrame12.height * 4);
  cineInst.free();

  const wsiInst = new DicomInstance(readFixture("wsi_ybr.dcm"));
  const wsiMeta = wsiInst.metadata();
  assert.strictEqual(wsiMeta.recommendedRenderer, "wsi", "wsi_ybr.dcm should recommend 'wsi'");
  assert.strictEqual(wsiMeta.isWsi, true);
  assert.strictEqual(wsiMeta.wsiLayout.tiles.length, 104);
  assert.strictEqual(wsiMeta.wsiLayout.totalWidth, 3120);
  assert.strictEqual(wsiMeta.wsiLayout.totalHeight, 1951);
  const wsiTile0 = wsiInst.renderFrameRgba({ frameIndex: 0 });
  const wsiTileLast = wsiInst.renderFrameRgba({ frameIndex: 103 });
  assert.strictEqual(wsiTile0.data.length, 256 * 256 * 4);
  assert.strictEqual(wsiTileLast.data.length, 256 * 256 * 4);
  wsiInst.free();

  const mprBytes = readDemoSample("mpr_volume_demo.dcm");
  assert.strictEqual(checkDicom(mprBytes), true, "checkDicom should accept mpr_volume_demo.dcm");
  const mprInst = new DicomInstance(mprBytes);
  const mprMeta = mprInst.metadata();
  assert.strictEqual(mprMeta.recommendedRenderer, "mpr", "mpr_volume_demo.dcm should recommend 'mpr'");
  assert.strictEqual(mprMeta.modality, "CT");
  assert.strictEqual(mprMeta.canBuildVolume, true);
  const vol = mprInst.buildVolume();
  const volInfo = vol.info();
  assert.strictEqual(volInfo.cols, 512);
  assert.strictEqual(volInfo.rows, 512);
  assert.strictEqual(volInfo.numSlices, 64);
  for (const view of ["axial", "sagittal", "coronal"]) {
    const pInfo = vol.planeInfo(view, 512);
    assert.ok(pInfo.width > 0 && pInfo.height > 0 && pInfo.sliceCount > 1, `${view} planeInfo invalid`);
    const rgba = vol.reformatPlaneRgba(view, { depthMm: 0, maxDim: 512 });
    assert.strictEqual(rgba.data.length, rgba.width * rgba.height * 4);
    const png = vol.reformatPlane(view, { format: "png", depthMm: 0, maxDim: 256 });
    assert.deepStrictEqual(Array.from(png.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  }

  // Volume rendering (3D ray casting) on the same volume.
  const vrPng = vol.renderVolume({ mode: "mip", format: "png", maxDim: 128 });
  assert.deepStrictEqual(Array.from(vrPng.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  assert.ok(vrPng.width <= 128 && vrPng.height <= 128);
  const vrRgba = vol.renderVolumeRgba({ preset: "ct-bone", rotationDeg: [30, 0, 0], maxDim: 96 });
  assert.strictEqual(vrRgba.data.length, vrRgba.width * vrRgba.height * 4);
  let vrOpaque = 0;
  for (let index = 3; index < vrRgba.data.length; index += 4) if (vrRgba.data[index] > 200) vrOpaque += 1;
  assert.ok(vrOpaque > 0, "the bone preset should render opaque bone");
  const vrRaw = vol.renderVolume({
    view: "left",
    transferFunction: "-1000:0,0,0,0;150:0,0,0,0;400:255,240,220,0.8",
    shading: false,
    background: [0, 0, 64],
    format: "raw",
    maxDim: 64,
  });
  assert.strictEqual(vrRaw.data.length, vrRaw.width * vrRaw.height * 3);
  assert.throws(() => vol.renderVolume({ mode: "mip", preset: "ct-bone" }), /only applies to composite/);
  assert.throws(() => vol.renderVolume({ transferFunction: "100:1,2,3" }), /invalid transfer function point/);
  vol.free();
  mprInst.free();

  const volFromArr = buildVolumeFromFiles([mprBytes]);
  assert.strictEqual(volFromArr.info().numSlices, 64);
  volFromArr.free();

  // 9b. Regions: crop before scaling, on frames and MPR planes
  const usRegion = renderFrame(usBytes, { format: "raw", region: { x: 10, y: 20, width: 100, height: 50 } });
  assert.strictEqual(usRegion.width, 100);
  assert.strictEqual(usRegion.height, 50);
  const dxRegion = renderFrame(dxBytes, { format: "png", region: { x: 0, y: 0, width: 400, height: 200 }, scaleMaxSize: 100 });
  assert.strictEqual(dxRegion.width, 100);
  assert.strictEqual(dxRegion.height, 50);
  assert.throws(() => renderFrame(usBytes, { region: { x: 5000, y: 0, width: 10, height: 10 } }), /outside/);
  const mprRegionVol = buildVolumeFromFiles([mprBytes]);
  const mprRoi = mprRegionVol.reformatPlaneRgba("axial", { maxDim: 256, region: { x: 10, y: 20, width: 64, height: 32 } });
  assert.strictEqual(mprRoi.width, 64);
  assert.strictEqual(mprRoi.height, 32);
  mprRegionVol.free();

  // 9c. Whole slide images: stitching TILED_SPARSE / TILED_FULL and pyramid level selection
  const wsiSynth = (name) => readFixture(path.join("wsi_synth", name));
  const sparseBytes = wsiSynth("sparse_native.dcm");
  const sparseLevels = describeWsi([sparseBytes]);
  assert.strictEqual(sparseLevels.length, 1);
  assert.strictEqual(sparseLevels[0].dimensionOrganization, "TILED_SPARSE");
  assert.strictEqual(sparseLevels[0].totalColumns, 520);
  const sparse = renderWsi([sparseBytes], { format: "raw" });
  assert.strictEqual(sparse.width, 520);
  assert.strictEqual(sparse.height, 330);
  assert.strictEqual(sparse.tilesDecoded, 13);
  const px = (frame, x, y) => Array.from(frame.data.slice((y * frame.width + x) * 3, (y * frame.width + x) * 3 + 3));
  assert.deepStrictEqual(px(sparse, 200, 200), [255, 255, 255], "missing tile (1,1) is background");
  assert.deepStrictEqual(px(sparse, 10, 20), [10, 20, 3], "position-coded pixel (10,20)");
  const pyramid = ["pyramid_l2_native.dcm", "pyramid_l0_jpeg.dcm", "pyramid_l1_jpeg.dcm"].map(wsiSynth);
  assert.deepStrictEqual(describeWsi(pyramid).map((l) => l.totalColumns), [1000, 500, 250]);
  const thumb = renderWsi(pyramid, { format: "png", scaleMaxSize: 300 });
  assert.strictEqual(thumb.level.index, 1);
  assert.strictEqual(thumb.width, 300);
  assert.strictEqual(thumb.height, 225);
  assert.deepStrictEqual(Array.from(thumb.data.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  const roi = renderWsi(pyramid, { format: "jpeg", region: { x: 600, y: 450, width: 400, height: 300 }, scaleMaxSize: 200 });
  assert.deepStrictEqual(roi.region, { x: 600, y: 450, width: 400, height: 300 });
  assert.strictEqual(roi.level.index, 1);
  const sparseInst = new DicomInstance(sparseBytes);
  const sparseRoi = sparseInst.renderWsi({ format: "raw", region: { x: 128, y: 128, width: 4, height: 4 }, backgroundColor: [1, 2, 3] });
  assert.deepStrictEqual(px(sparseRoi, 0, 0), [1, 2, 3]);
  sparseInst.free();

  // 10. Error handling: invalid tag keyword throws a JS Error cleanly
  assert.throws(
    () => readTags(usBytes, ["NotARealKeyword"]),
    /invalid --filter key/,
    "invalid filter key should throw a descriptive Error",
  );

  // 11. Typed dataset API: random-access (callback) sources, header-only writes and splicing
  {
    const callbackSource = (bytes, stats = { calls: 0, bytes: 0 }) => ({
      size: bytes.length,
      read(offset, length) {
        stats.calls += 1;
        stats.bytes += length;
        return bytes.subarray(offset, offset + length);
      },
    });
    for (const name of ["mr_small.dcm", "rtdose.dcm", "explicit_vr_be.dcm", "mr_rle.dcm", "ct.dcm", "us2.dcm", "sr.dcm", "deflated.dcm"]) {
      const bytes = readFixture(name);
      for (const options of [{ untilPixelData: true }, {}, { loadBulkData: true }]) {
        assert.deepStrictEqual(datasetRead(callbackSource(bytes), options), datasetRead(bytes, options), `${name} ${JSON.stringify(options)}`);
      }
    }
    const mrBytes = readFixture("mr_small.dcm");
    const mrStats = { calls: 0, bytes: 0 };
    const mrDoc = datasetRead(callbackSource(mrBytes, mrStats), { untilPixelData: true });
    assert.strictEqual(mrDoc.transferSyntaxUid, "1.2.840.10008.1.2.1");
    assert.strictEqual(mrDoc.pixelDataElementOffset, 1488);
    assert.ok(mrStats.calls <= 3, `a small header is a couple of reads (${mrStats.calls})`);
    const pixelElement = mrDoc.dataset.at(-1);
    assert.deepStrictEqual(
      { tag: pixelElement.tag, type: pixelElement.type, offset: pixelElement.value.offset, length: pixelElement.value.length },
      { tag: 0x7fe00010, type: "bulkData", offset: 1500, length: 8192 },
    );
    const patientName = mrDoc.dataset.find((e) => e.tag === 0x00100010);
    assert.deepStrictEqual(patientName, { tag: 0x00100010, vr: "PN", type: "strings", value: ["CompressedSamples^MR1"] });
    assert.strictEqual(datasetRead(readFixture("deflated.dcm"), { untilPixelData: true }).pixelDataElementOffset, null);

    // edit the header (PatientName, a new OtherPatientIDsSequence and an OriginalAttributesSequence
    // with a nested ModifiedAttributesSequence, given without `type`) and splice the original
    // PixelData back on
    const setElement = (doc, element) => {
      doc.dataset = doc.dataset.filter((e) => e.tag !== element.tag).concat([element]);
    };
    const edited = structuredClone(mrDoc);
    setElement(edited, { tag: 0x00100010, vr: "PN", value: "Edited^Name" });
    setElement(edited, {
      tag: 0x00101002,
      vr: "SQ",
      value: [[{ tag: 0x00100020, vr: "LO", value: "OLD-ID" }, { tag: 0x00100021, vr: "LO", value: "ISSUER-A" }]],
    });
    setElement(edited, {
      tag: 0x04000561,
      vr: "SQ",
      value: [[
        { tag: 0x04000550, vr: "SQ", value: [[{ tag: 0x00100010, vr: "PN", value: ["CompressedSamples^MR1"] }]] },
        { tag: 0x04000563, vr: "LO", value: "header editor" },
        { tag: 0x04000565, vr: "CS", value: "COERCE" },
      ]],
    });
    const header = datasetWriteHeader(edited);
    assert.deepStrictEqual(Array.from(header.subarray(128, 132)), [0x44, 0x49, 0x43, 0x4d]);
    assert.ok(header.subarray(0, 128).every((b) => b === 0), "zero preamble");
    assert.strictEqual(datasetWriteHeader(edited, { zeroPreamble: false }).length, header.length - 128);
    const spliced = new Uint8Array(header.length + mrBytes.length - edited.pixelDataElementOffset);
    spliced.set(header);
    spliced.set(mrBytes.subarray(edited.pixelDataElementOffset), header.length);
    const splicedDoc = datasetRead(spliced, { loadBulkData: true });
    const get = (elements, tag) => elements.find((e) => e.tag === tag);
    assert.deepStrictEqual(get(splicedDoc.dataset, 0x00100010).value, ["Edited^Name"]);
    assert.deepStrictEqual(get(get(splicedDoc.dataset, 0x00101002).value[0], 0x00100021).value, ["ISSUER-A"]);
    const originalAttributes = get(splicedDoc.dataset, 0x04000561).value[0];
    assert.deepStrictEqual(get(get(originalAttributes, 0x04000550).value[0], 0x00100010).value, ["CompressedSamples^MR1"]);
    assert.deepStrictEqual(get(splicedDoc.dataset, 0x7fe00010).value, mrBytes.subarray(1500, 1500 + 8192), "PixelData unchanged");
    // the full write of the same edits reads back the same (the splice also keeps what follows
    // PixelData in the source: here DataSetTrailingPadding, which an until-PixelData document
    // doesn't hold)
    const fullWrite = datasetWrite(edited, { bulkDataSource: callbackSource(mrBytes) });
    assert.deepStrictEqual(
      datasetRead(fullWrite, { loadBulkData: true }).dataset,
      splicedDoc.dataset.filter((e) => e.tag <= 0x7fe00010),
    );
    assert.deepStrictEqual(splicedDoc.dataset.at(-1).tag, 0xfffcfffc);
    assert.deepStrictEqual(fullWrite, datasetWrite(edited, { bulkDataSource: mrBytes }));
    assert.deepStrictEqual(fullWrite.subarray(0, header.length), header, "the header is the full write's prefix");
    assert.throws(() => datasetWrite(mrDoc), (e) => e.kind === "InvalidArgument", "references need a bulkDataSource");

    // a 2 GiB+ multi-frame file, never in memory: reading its header touches only the header
    const bigDoc = structuredClone(mrDoc);
    const rows = 1024, columns = 1024, frames = 1100; // 2,306,867,200 bytes of 16-bit pixels
    setElement(bigDoc, { tag: 0x00280010, vr: "US", value: rows });
    setElement(bigDoc, { tag: 0x00280011, vr: "US", value: columns });
    setElement(bigDoc, { tag: 0x00280008, vr: "IS", value: String(frames) });
    const bigHeader = datasetWriteHeader(bigDoc);
    const pixelLength = rows * columns * 2 * frames;
    const pixelHeader = new Uint8Array(12);
    pixelHeader.set([0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x57, 0, 0]);
    new DataView(pixelHeader.buffer).setUint32(8, pixelLength, true);
    const prefix = new Uint8Array(bigHeader.length + 12);
    prefix.set(bigHeader);
    prefix.set(pixelHeader, bigHeader.length);
    const bigStats = { calls: 0, bytes: 0, furthest: 0 };
    const virtualFile = {
      size: prefix.length + pixelLength,
      read(offset, length) {
        bigStats.calls += 1;
        bigStats.bytes += length;
        bigStats.furthest = Math.max(bigStats.furthest, offset + length);
        const out = new Uint8Array(Math.min(length, this.size - offset));
        if (offset < prefix.length) out.set(prefix.subarray(offset, offset + out.length));
        return out;
      },
    };
    assert.ok(virtualFile.size > 2 ** 31);
    const bigRead = datasetRead(virtualFile, { untilPixelData: true });
    assert.strictEqual(bigRead.pixelDataElementOffset, bigHeader.length);
    assert.deepStrictEqual(get(bigRead.dataset, 0x7fe00010).value, { tag: 0x7fe00010, vr: "OW", offset: prefix.length, length: pixelLength });
    assert.ok(bigStats.bytes <= 128 * 1024 && bigStats.furthest <= 128 * 1024, `read ${bigStats.bytes} bytes up to ${bigStats.furthest}`);

    // errors from the callback, and bad arguments, are clean JS errors
    const failing = { size: mrBytes.length, read() { throw new Error("disk on fire"); } };
    assert.throws(() => datasetRead(failing), (e) => e.kind === "Io" && /disk on fire/.test(e.message));
    const asyncRead = { size: mrBytes.length, read: async () => mrBytes };
    assert.throws(() => datasetRead(asyncRead), /synchronously/);
    assert.throws(() => datasetRead({ size: 10 }), (e) => e.kind === "InvalidArgument");
    assert.throws(() => datasetWriteHeader({ dataset: [{ tag: 0x00100010, vr: "XX", value: "a" }] }), /unknown VR/);

    // a getter that throws is the call's error, not a missing option
    const throwingOptions = { get untilPixelData() { throw new Error("getter failed"); } };
    assert.throws(() => datasetRead(mrBytes, throwingOptions), /getter failed/);

    // 64-bit integers beyond 2^53 come back as bigint and round-trip exactly
    const bigInts = structuredClone(mrDoc);
    const uv = 2n ** 63n + 5n;
    const sv = -(2n ** 60n) - 3n;
    setElement(bigInts, { tag: 0x00091011, vr: "UV", value: [uv, 7] });
    setElement(bigInts, { tag: 0x00091012, vr: "SV", value: [sv] });
    setElement(bigInts, { tag: 0x00091010, vr: "LO", value: "PRIVATE TEST" });
    const bigBack = datasetRead(datasetWriteHeader(bigInts));
    assert.deepStrictEqual(get(bigBack.dataset, 0x00091011).value, [uv, 7]);
    assert.deepStrictEqual(get(bigBack.dataset, 0x00091012).value, [sv]);
    assert.deepStrictEqual(datasetRead(datasetWriteHeader(bigBack)).dataset, bigBack.dataset);

    // the header must stay in the source's transfer syntax
    const otherSyntax = structuredClone(mrDoc);
    otherSyntax.transferSyntaxUid = "1.2.840.10008.1.2";
    assert.throws(() => datasetWriteHeader(otherSyntax), (e) => e.kind === "InvalidArgument" && /transfer syntax/.test(e.message));
    // a reference past the source's end is refused (before anything that size is allocated)
    const outOfRange = structuredClone(mrDoc);
    setElement(outOfRange, { tag: 0x00091010, vr: "OB", type: "bulkData", value: { offset: 0, length: 2 ** 40 } });
    assert.throws(() => datasetWriteHeader(outOfRange, { bulkDataSource: callbackSource(mrBytes) }), /outside the source/);
    // a truncated Part 10 source is an error, not a read of the whole source
    const truncatedStats = { calls: 0, bytes: 0 };
    assert.throws(() => datasetRead(callbackSource(mrBytes.subarray(0, 1600), truncatedStats), { untilPixelData: true }), (e) => e.kind === "InvalidDicom");

    // DICOM JSON of a document, BulkDataURIs from a callback
    const json = JSON.parse(
      datasetToJson(mrDoc, { bulkDataUriBuilder: (ref) => `bulk/${ref.tag.toString(16)}/${ref.offset}/${ref.length}` }),
    );
    assert.strictEqual(json["7FE00010"].BulkDataURI, "bulk/7fe00010/1500/8192");
    assert.strictEqual(json["00100010"].Value[0].Alphabetic, "CompressedSamples^MR1");
    const inline = JSON.parse(datasetToJson(mrDoc, { bulkData: "inline", bulkDataSource: callbackSource(mrBytes) }));
    assert.ok(typeof inline["7FE00010"].InlineBinary === "string");
  }

  // Spatial Registration: built from a spec (UIDs supplied), returned as standard DICOM JSON.
  {
    const ct = "1.2.840.10008.5.1.4.1.1.2";
    const regSpec = {
      sopInstanceUid: "2.25.7001",
      seriesInstanceUid: "2.25.7002",
      matrix: [1, 0, 0, 12.5, 0, 1, 0, -3.25, 0, 0, 1, 7, 0, 0, 0, 1],
      registrationType: "manual",
      fixed: { frameOfReferenceUid: "2.25.1111", studyInstanceUid: "2.25.3001", seriesInstanceUid: "2.25.5001",
        instances: [{ sopClassUid: ct, sopInstanceUid: "2.25.5001001" }] },
      moving: { frameOfReferenceUid: "2.25.2222", studyInstanceUid: "2.25.3001", seriesInstanceUid: "2.25.6001",
        instances: [{ sopClassUid: ct, sopInstanceUid: "2.25.6001001" }] },
      patient: { patientName: "SYNTHETIC^PATIENT", patientId: "SYN-REG-W" },
    };
    const written = writeSpatialRegistration(JSON.stringify(regSpec));
    assert.deepStrictEqual(Object.keys(written).sort(), ["dataset", "seriesInstanceUid", "sopInstanceUid"]);
    assert.strictEqual(written.sopInstanceUid, "2.25.7001");
    assert.strictEqual(written.seriesInstanceUid, "2.25.7002");
    const regBytes = writeJson(written.dataset, { format: "standard" });
    const regJson = JSON.parse(readJson(regBytes, { format: "standard", keyStyle: "hex" }));
    assert.strictEqual(regJson["00080016"].Value[0], "1.2.840.10008.5.1.4.1.1.66.1");
    assert.strictEqual(regJson["00080060"].Value[0], "REG");
    assert.match(regJson["00080023"].Value[0], /^\d{8}$/);
    const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    assert.ok(Math.abs(Number(regJson["00080023"].Value[0]) - Number(today)) <= 1, "ContentDate is today (UTC)");
    assert.ok(!Object.keys(regJson).some((k) => parseInt(k.slice(0, 4), 16) % 2 === 1), "no private elements");
    // The caller's date and time: every DA/TM the builder writes.
    const dated = JSON.parse(writeSpatialRegistration(JSON.stringify(regSpec), undefined, "20260102", "030405").dataset);
    for (const [da, tm] of [["00080012", "00080013"], ["00080021", "00080031"], ["00080023", "00080033"]]) {
      assert.deepStrictEqual([dated[da].Value[0], dated[tm].Value[0]], ["20260102", "030405"]);
    }
    assert.throws(() => writeSpatialRegistration(JSON.stringify(regSpec), undefined, "2026-01-02", "030405"));
    const sameFrame = structuredClone(regSpec);
    sameFrame.moving.frameOfReferenceUid = sameFrame.fixed.frameOfReferenceUid;
    assert.throws(() => writeSpatialRegistration(JSON.stringify(sameFrame)), (e) => e instanceof Error && /already registered/.test(e.message));
    const noUid = structuredClone(regSpec);
    delete noUid.sopInstanceUid;
    assert.throws(() => writeSpatialRegistration(JSON.stringify(noUid)), /sopInstanceUid is required here \(no UID generator\)/);
    assert.throws(() => writeSpatialRegistration(JSON.stringify(regSpec), new TextEncoder().encode("not dicom")), /copyFrom/);
    // copyFrom: patient and study attributes from an instance of the fixed study.
    const usJson = JSON.parse(readJson(usBytes, { format: "standard", keyStyle: "hex" }));
    const copied = structuredClone(regSpec);
    delete copied.patient;
    copied.fixed.studyInstanceUid = usJson["0020000D"].Value[0];
    const fromUs = JSON.parse(writeSpatialRegistration(JSON.stringify(copied), usBytes).dataset);
    assert.deepStrictEqual(fromUs["00080020"].Value, ["19000101"]);
    assert.deepStrictEqual(fromUs["00100040"].Value, ["M"]);
    assert.strictEqual(fromUs["0020000D"].Value[0], usJson["0020000D"].Value[0]);
  }

  // Frames of which part isn't there: rendered, and said so.
  const damaged = readFixture("jpeg2000_missing_data.dcm");
  const damagedFrames = [{ frameIndex: 1, warning: "image_data_missing" }, { frameIndex: 2, warning: "end_marker_missing" }];
  assert.deepStrictEqual(frameWarnings(damaged), damagedFrames);
  assert.deepStrictEqual(
    [0, 1, 2].map((frameIndex) => renderFrame(damaged, { frameIndex }).warning),
    [undefined, "image_data_missing", "end_marker_missing"],
  );
  assert.deepStrictEqual(frameWarnings(transcode(damaged, "1.2.840.10008.1.2.1")), [], "a new file looks whole");
  assert.deepStrictEqual(frameWarnings(ctBytes), []);
  assert.throws(() => frameWarnings(notDicom), /preamble/);

  // videoFrameCountNote: nothing for a healthy video or a file that
  // is no video, the numbers for a wrong NumberOfFrames (made by editing it).
  assert.strictEqual(videoFrameCountNote(usBytes), undefined, "a file that is no video has no note");
  assert.strictEqual(videoFrameCountNote(ctBytes), undefined);
  for (const file of ["video/mpeg2/ipb_closed.dcm", "video/h264/h264_small.dcm", "video/hevc/hevc_small.dcm"]) {
    const clip = readFixture(file);
    assert.strictEqual(videoFrameCountNote(clip), undefined, "a healthy video has no note");
    assert.strictEqual(new DicomInstance(clip).videoFrameCountNote(), undefined);
    const held = JSON.parse(readTags(clip, ["NumberOfFrames"]))["00280008"];
    const wrong = editTags(clip, { set: { NumberOfFrames: "999" } });
    const note = videoFrameCountNote(wrong);
    assert.strictEqual(typeof note, "string", "a wrong NumberOfFrames should give a note");
    assert.ok(note.includes("999") && note.includes(String(held)), `the note should name both counts: ${note}`);
    assert.strictEqual(new DicomInstance(wrong).videoFrameCountNote(), note);
  }
  assert.throws(() => videoFrameCountNote(notDicom), /preamble/, "bytes that can't be read as DICOM throw");

  // indexVideo and VideoSegmentDecoder: one read of the file, then segments from their bytes alone.
  {
    const segmentBytes = (from, spans) => {
      const parts = [];
      for (let i = 0; i < spans.length; i += 2) parts.push(from.subarray(spans[i], spans[i] + spans[i + 1]));
      return new Uint8Array(Buffer.concat(parts));
    };
    for (const name of ["ipb_open", "grey", "ipb_closed_ts", "flipped", "h264_open_gop", "h264_grey", "h264_open_gop_mp4", "h264_flipped", "hevc_open_gop", "hevc_main10"]) {
      const [folder, codec] = name.startsWith("h264") ? ["h264", "H.264"] : name.startsWith("hevc") ? ["hevc", "HEVC"] : ["mpeg2", "MPEG-2"];
      const clip = readFixture(`video/${folder}/${name}.dcm`);
      const reads = [];
      const source = { size: clip.length, read: (at, length) => (reads.push(length), clip.slice(at, at + length)) };
      // As it would reach another worker.
      const index = structuredClone(indexVideo(source));
      assert.deepStrictEqual(
        [index.codec, index.frames, index.declaredFrames, index.frameRate, index.incomplete],
        [codec, 36, 36, 25, null],
      );
      assert.strictEqual(index.stream !== null, /_(ts|mp4)$/.test(name));
      assert.ok(reads.reduce((sum, n) => sum + n) < 2.5 * clip.length, "the file is read about once");
      let next = 0;
      for (const segment of index.segments) {
        assert.strictEqual(segment.firstFrame, next);
        const bytes = segmentBytes(index.stream ?? clip, segment.spans);
        const decoder = new VideoSegmentDecoder(bytes, segment.index, index, segment.firstFrame, segment.frameCount);
        for (let frame = decoder.next(); frame; frame = decoder.next()) {
          assert.strictEqual(frame.frame, next++);
          const channels = index.samplesPerPixel === 1 ? 1 : 4;
          assert.strictEqual(frame.data.length, index.rows * index.columns * channels);
          if (frame.frame === { flipped: 11, h264_flipped: 13 }[name]) {
            assert.ok(frame.damage, "a damaged frame says why");
            assert.throws(() => renderFrame(clip, { frameIndex: frame.frame, format: "png" }));
          } else {
            assert.strictEqual(frame.damage, null);
          }
        }
        assert.strictEqual(decoder.next(), undefined);
        decoder.free();
      }
      assert.strictEqual(next, 36);
      // One frame from the middle of a segment.
      const last = index.segments.at(-1);
      const bytes = segmentBytes(index.stream ?? clip, last.spans);
      const one = new VideoSegmentDecoder(bytes, last.index, index, 35, 1);
      assert.strictEqual(one.next().frame, 35);
      assert.strictEqual(one.next(), undefined);
      one.free();
      const code = (run) => {
        try {
          run();
        } catch (error) {
          return error.code;
        }
      };
      assert.strictEqual(code(() => new VideoSegmentDecoder(bytes, "{}", index, 35, 1)), "DV_VIDEO_ARGUMENT");
      assert.strictEqual(code(() => new VideoSegmentDecoder(bytes, last.index, index, 35, 2)), "DV_VIDEO_ARGUMENT");
      assert.strictEqual(code(() => new VideoSegmentDecoder(bytes, 5, index, 35, 1)), "DV_VIDEO_ARGUMENT");
      // With the segments before it, as after DV_VIDEO_NEEDS_EARLIER.
      assert.ok(index.segments.every((segment, n) => segment.earlier <= n));
      if (folder === "h264") {
        const all = new Uint8Array(Buffer.concat(index.segments.map((segment) => segmentBytes(index.stream ?? clip, segment.spans))));
        const joined = new VideoSegmentDecoder(all, index.segments.map((segment) => segment.index), index, 35, 1);
        const alone = new VideoSegmentDecoder(bytes, last.index, index, 35, 1);
        assert.deepStrictEqual(joined.next(), alone.next());
        joined.free();
        alone.free();
      }
    }
    const unsupported = (bytes) => {
      try {
        indexVideo(bytes);
      } catch (error) {
        return error.code;
      }
    };
    assert.strictEqual(unsupported(ctBytes), "DV_VIDEO_UNSUPPORTED");
    assert.strictEqual(unsupported(notDicom), "DV_VIDEO_INVALID");
    // indexVideo takes exactly the video syntaxes that the module says it decodes.
    const decodes = (uid) => syntaxes.find((syntax) => syntax.uid === uid)?.canDecodePixelData ?? false;
    for (const [name, uid] of [["h264/h264_small", "1.2.840.10008.1.2.4.102"], ["hevc/hevc_small", "1.2.840.10008.1.2.4.107"]]) {
      const refused = unsupported(readFixture(`video/${name}.dcm`));
      assert.strictEqual(refused, decodes(uid) ? undefined : "DV_VIDEO_UNSUPPORTED", name);
    }
    const failing = { size: 1000, read: () => { throw new Error("gone"); } };
    assert.strictEqual(unsupported(failing), "DV_VIDEO_IO");
  }

  // Sequences inside each other: 64 at most, and more are an error after which the module still works.
  {
    const small = Buffer.from(datasetWriteHeader(datasetRead(readFixture("mr_small.dcm"), { untilPixelData: true })));
    const deepFile = (depth) => {
      const open = Buffer.concat([
        Buffer.from([0x40, 0x00, 0x30, 0xa7]), Buffer.from("SQ\0\0"), Buffer.alloc(4, 0xff),
        Buffer.from([0xfe, 0xff, 0x00, 0xe0]), Buffer.alloc(4, 0xff),
      ]);
      const close = Buffer.from([0xfe, 0xff, 0x0d, 0xe0, 0, 0, 0, 0, 0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0]);
      return new Uint8Array(Buffer.concat([small, ...Array(depth).fill(open), ...Array(depth).fill(close)]));
    };
    const depthOf = (document) => {
      let [elements, depth] = [document.dataset, 0];
      for (;;) {
        const sequence = elements.find((element) => element.tag === 0x0040a730);
        if (!sequence) return depth;
        [elements, depth] = [sequence.value[0], depth + 1];
      }
    };
    const tooDeep = (error) => /nest too deeply/.test(error.message);
    const fine = deepFile(64);
    const document = datasetRead(fine);
    assert.strictEqual(depthOf(document), 64);
    assert.strictEqual(depthOf(datasetRead(datasetWrite(document))), 64);
    assert.ok(datasetWriteHeader(document).length > 64 * 36);
    assert.ok(datasetToJson(document).includes("0040A730"));
    for (const format of ["flat", "standard"]) {
      const json = readJson(fine, { format, keyStyle: "hex" });
      assert.strictEqual(depthOf(datasetRead(writeJson(json, { format }))), 64);
    }
    assert.ok(editTags(fine, { set: { PatientName: "A" } }).length > 0);
    assert.ok(transcode(fine, "1.2.840.10008.1.2").length > 0);
    for (const levels of [65]) {
      const deep = deepFile(levels);
      assert.throws(() => datasetRead(deep), tooDeep);
      assert.throws(() => datasetRead(deep, { untilPixelData: true }), tooDeep);
      assert.throws(() => readJson(deep), tooDeep);
      assert.throws(() => readTags(deep, ["ContentSequence"]), tooDeep);
      assert.throws(() => editTags(deep, { set: { PatientName: "A" } }), tooDeep);
      assert.throws(() => transcode(deep, "1.2.840.10008.1.2"), tooDeep);
      const text = '{"ContentSequence":['.repeat(levels) + "{}" + "]}".repeat(levels);
      assert.throws(() => writeJson(text), tooDeep);
      let nested = [];
      for (let level = 0; level < levels; level++) nested = [{ tag: 0x0040a730, vr: "SQ", value: [nested] }];
      const built = { transferSyntaxUid: "1.2.840.10008.1.2.1", dataset: nested };
      assert.throws(() => datasetWrite(built), tooDeep);
      assert.throws(() => datasetToJson(built), tooDeep);
    }
    assert.strictEqual(depthOf(datasetRead(fine)), 64);
  }

  console.log(
    `dcmnorm-wasm smoke test passed (v${version()}, ${syntaxes.length} transfer syntaxes, wasm ${(wasmBytes.length / 1024 / 1024).toFixed(2)} MiB)`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
