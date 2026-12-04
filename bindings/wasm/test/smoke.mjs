import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import init, {
  DicomInstance,
  buildVolumeFromFiles,
  checkDicom,
  editTags,
  listTransferSyntaxes,
  readJson,
  describeWsi,
  readTags,
  renderFrame,
  renderWsi,
  transcode,
  version,
  writeJson,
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

  // 1. Transfer syntax support check: verify pure-Rust codecs are active and FFmpeg is off.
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
  // Bulky native FFmpeg video codecs must NOT be enabled in WASM
  assert.strictEqual(byUid.get("1.2.840.10008.1.2.4.102")?.canDecodePixelData, false);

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

  console.log(
    `dcmnorm-wasm smoke test passed (v${version()}, ${syntaxes.length} transfer syntaxes, wasm ${(wasmBytes.length / 1024 / 1024).toFixed(2)} MiB)`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
