const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");
const binding = require("../index.js");

const fixture = path.join(__dirname, "..", "..", "..", "test", "files", "us.dcm");
const overlayFixture = path.join(__dirname, "..", "..", "..", "test", "files", "overlay.dcm");
const overlayMultiFixture = path.join(__dirname, "..", "..", "..", "test", "files", "overlay_multi.dcm");
const overlayEmbeddedFixture = path.join(__dirname, "..", "..", "..", "test", "files", "overlay_embedded.dcm");
const ctFixture = path.join(__dirname, "..", "..", "..", "test", "files", "ct.dcm");
const wsiFixture = path.join(__dirname, "..", "..", "..", "test", "files", "wsi.dcm");
const us2Fixture = path.join(__dirname, "..", "..", "..", "test", "files", "us2.dcm");

// The addon must run on the oldest glibc among its consumers: the native Linux edge install
// (Ubuntu 20.04 / Debian 11, glibc 2.31, libstdc++ GLIBCXX 3.4.28) as well as the bookworm-based
// service images (2.36). build-in-docker.sh builds inside node:22-bullseye-slim for exactly this
// reason, but a plain host `npm run build` would silently link the host's (newer) glibc. Catch
// that here (this file runs from inside build-in-docker.sh; build-in-docker.sh also repeats the
// check with objdump as a hard gate).
const MAX_ALLOWED_GLIBC = "2.31";
const MAX_ALLOWED_GLIBCXX = "3.4.28";

// What the boxes of an MP4 file say about its one track.
function movieFacts(file) {
  const at = (box, offset) => file.readUInt32BE(file.indexOf(box, 0, "latin1") + offset);
  return {
    frames: at("stsz", 12),
    width: at("tkhd", 80) / 65536,
    height: at("tkhd", 84) / 65536,
    rate: at("mdhd", 16) / at("stts", 16),
  };
}

function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function maxVersion(output, re) {
  return [...output.matchAll(re)].map((m) => m[1]).reduce((max, v) => (compareVersions(v, max) > 0 ? v : max), "0");
}

function checkGlibcCompatibility() {
  // Actual filename varies by target (e.g. dcmnorm-node.linux-x64-gnu.node) - glob for whatever
  // .node file is actually present rather than hardcoding one.
  const dir = path.join(__dirname, "..");
  const nodeFiles = fs.readdirSync(dir).filter((f) => f.endsWith(".node"));
  if (nodeFiles.length === 0) return; // nothing built yet (e.g. WASI-only environment) - nothing to check

  for (const file of nodeFiles) {
    if (!file.includes("linux")) continue; // GLIBC only applies to Linux gnu targets
    let output;
    try {
      output = execFileSync("objdump", ["-T", path.join(dir, file)], { encoding: "utf8" });
    } catch (error) {
      console.warn(`Skipping GLIBC compatibility check for ${file}: objdump unavailable (${error.message})`);
      continue;
    }
    const maxRequired = maxVersion(output, /GLIBC_([0-9]+(?:\.[0-9]+)+)/g);
    const maxCxx = maxVersion(output, /GLIBCXX_([0-9]+(?:\.[0-9]+)+)/g);
    assert.ok(
      compareVersions(maxRequired, MAX_ALLOWED_GLIBC) <= 0,
      `${file} requires GLIBC_${maxRequired}, but the supported floor is GLIBC_${MAX_ALLOWED_GLIBC} ` +
        `(Ubuntu 20.04 / Debian 11) - it was likely built on the host instead of via ` +
        `'npm run build:docker' (build-in-docker.sh, node:22-bullseye-slim). Rebuild before committing.`,
    );
    assert.ok(
      compareVersions(maxCxx, MAX_ALLOWED_GLIBCXX) <= 0,
      `${file} requires GLIBCXX_${maxCxx}, but the supported floor is GLIBCXX_${MAX_ALLOWED_GLIBCXX} ` +
        `(Ubuntu 20.04 libstdc++). Rebuild via 'npm run build:docker'.`,
    );
  }
}

async function main() {
  checkGlibcCompatibility();
  assert.strictEqual(await binding.checkDicom(fixture), true, "checkDicom should be true for a real DICOM file");
  assert.strictEqual(await binding.checkDicom(__filename), false, "checkDicom should be false for a non-DICOM file");

const tagsJson = await binding.readTags(fixture, ["StudyInstanceUID", "SOPInstanceUID"]);
  const tags = JSON.parse(tagsJson);
  assert.ok(tags["0020000D"], "expected StudyInstanceUID (0020000D) in filtered readTags output");
  assert.ok(tags["00080018"], "expected SOPInstanceUID (00080018) in filtered readTags output");
  // File meta header elements (0002,eeee) always ride along regardless of
  // --filter (they live outside the dataset apply_filter_to_object prunes),
  // so assert absence of an unrequested *dataset* tag rather than an exact
  // key set.
  assert.ok(!("00080060" in tags), "Modality (00080060) was not requested and should be filtered out");

  const fullJson = await binding.readJson(fixture);
  const full = JSON.parse(fullJson);
  assert.ok(Object.keys(full).length > Object.keys(tags).length, "full readJson should have more keys than the filtered readTags");
  assert.ok(full.PixelData && typeof full.PixelData.BulkDataURI === "string" && !("InlineBinary" in full.PixelData),
    "readJson's default bulkData mode should be 'uri' (matching the CLI), not inline-embed PixelData");
  assert.ok(fullJson.length < 5000,
    `readJson output for a filtered non-bulk fixture should stay small (was ${fullJson.length} bytes) - a huge payload means PixelData got inlined instead of referenced`);

  const inlineJson = await binding.readJson(fixture, { bulkData: "inline" });
  const inline = JSON.parse(inlineJson);
  assert.ok(typeof inline.PixelData.InlineBinary === "string" && inline.PixelData.InlineBinary.length > 1000,
    "readJson with bulkData: 'inline' should base64-embed PixelData");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-node-smoke-"));
  const standard = JSON.parse(await binding.readJson(fixture, { format: "standard", keyStyle: "hex" }));
  assert.ok(standard["00080018"].Keyword && standard["00080018"].VM, "standard readJson should keep Keyword/VM by default");
  const bare = JSON.parse(await binding.readJson(fixture, { format: "standard", keyStyle: "hex", omitKeywordVm: true }));
  assert.deepStrictEqual(Object.keys(bare["00080018"]).sort(), ["Value", "vr"], "omitKeywordVm should leave only vr and Value");

  const edited = path.join(tmpDir, "edited.dcm");
  await binding.editTags(fixture, {
    outputPath: edited,
    set: { PatientName: "SMOKE^TEST" },
    removePrivateTags: true,
  });
  const editedTags = JSON.parse(await binding.readTags(edited, ["PatientName"]));
  assert.strictEqual(editedTags["00100010"], "SMOKE^TEST", "editTags should have set PatientName");
  await binding.editTags(fixture, { outputPath: edited, set: { SamplesPerPixel: "3", FrameIncrementPointer: "(0018,1063)" } });
  const editedNumbers = JSON.parse(await binding.readTags(edited, ["SamplesPerPixel", "FrameIncrementPointer"]));
  assert.strictEqual(editedNumbers["00280002"], 3, "editTags should write a US value as a number");
  assert.strictEqual(editedNumbers["00280009"], "(0018,1063)", "editTags should write an AT value as a tag");
  const refused = path.join(tmpDir, "refused.dcm");
  await assert.rejects(() => binding.editTags(fixture, { outputPath: refused, set: { Rows: "abc" } }), /Rows \(0028,0010\).*"abc".*US/);
  await assert.rejects(() => binding.editTags(fixture, { outputPath: refused, set: { "IconImageSequence[0].Rows": "1" } }), /IconImageSequence is not in/);
  assert.ok(!fs.existsSync(refused), "a refused edit should write nothing");

  const transcoded = path.join(tmpDir, "transcoded.dcm");
  await binding.transcode(fixture, transcoded, "1.2.840.10008.1.2.1");
  assert.strictEqual(await binding.checkDicom(transcoded), true, "transcoded output should still be valid DICOM");

  let panicked = false;
  try {
    await binding.readTags(fixture, ["NotARealKeyword"]);
  } catch (error) {
    panicked = true;
    assert.ok(error.message.includes("invalid --filter key"), `unexpected error message: ${error.message}`);
  }
  assert.ok(panicked, "readTags with an invalid tag keyword should reject, not throw synchronously or crash");

  const withOverlay = await binding.renderFrame(overlayFixture, { format: "png" });
  assert.strictEqual(withOverlay.overlays.length, 1, "overlay.dcm should report exactly one overlay plane");
  assert.strictEqual(withOverlay.selectedOverlayIndex, 0, "the first overlay should render by default");

  const withoutOverlay = await binding.renderFrame(overlayFixture, { format: "png", showOverlays: false });
  assert.strictEqual(withoutOverlay.selectedOverlayIndex, undefined, "showOverlays: false should render no overlay");
  assert.ok(
    !withOverlay.data.equals(withoutOverlay.data),
    "rendering with and without the overlay should produce different image bytes",
  );

  const redOverlay = await binding.renderFrame(overlayFixture, { format: "png", overlayColor: "255,0,0" });
  assert.ok(
    !withOverlay.data.equals(redOverlay.data),
    "a different overlayColor should change the rendered bytes",
  );

  let overlayIndexRejected = false;
  try {
    await binding.renderFrame(overlayFixture, { format: "png", overlayIndex: 5 });
  } catch (error) {
    overlayIndexRejected = true;
    assert.ok(error.message.includes("overlay index"), `unexpected error message: ${error.message}`);
  }
  assert.ok(overlayIndexRejected, "an out-of-range overlayIndex should reject");

  const multiOverlayFirst = await binding.renderFrame(overlayMultiFixture, { format: "png" });
  assert.strictEqual(multiOverlayFirst.overlays.length, 2, "overlay_multi.dcm should report two overlay planes");
  assert.strictEqual(multiOverlayFirst.selectedOverlayIndex, 0);
  const multiOverlaySecond = await binding.renderFrame(overlayMultiFixture, { format: "png", overlayIndex: 1 });
  assert.strictEqual(multiOverlaySecond.selectedOverlayIndex, 1);
  assert.ok(
    !multiOverlayFirst.data.equals(multiOverlaySecond.data),
    "selecting a different overlay index should change the rendered bytes",
  );

  const embeddedOverlay = await binding.renderFrame(overlayEmbeddedFixture, { format: "png" });
  assert.strictEqual(embeddedOverlay.overlays.length, 1, "overlay_embedded.dcm should report one overlay plane");
  assert.strictEqual(embeddedOverlay.selectedOverlayIndex, 0);

  // wsi.dcm is JPEG Baseline (transfer syntax 1.2.840.10008.1.2.4.50) - the one fixture in this
  // suite that actually exercises the in-house dcmnorm-jpeg decoder (crates/dcmnorm-jpeg) rather
  // than an uncompressed or JPEG2000/openjpeg-sys path. Every other renderFrame/exportTexture
  // call above uses us.dcm/overlay*.dcm (uncompressed) or ct.dcm (JPEG2000), so without this the
  // node binding's own test suite would never actually prove the JPEG decode path works when
  // called through this binding, not just through the Rust test suite directly.
  const wsiFrame = await binding.renderFrame(wsiFixture, { format: "png" });
  assert.strictEqual(wsiFrame.width, 240, "wsi.dcm (JPEG Baseline) should decode to 240x240");
  assert.strictEqual(wsiFrame.height, 240, "wsi.dcm (JPEG Baseline) should decode to 240x240");
  assert.ok(wsiFrame.data.length > 0, "JPEG-decoded frame should produce non-empty PNG bytes");

  // --- Regions and whole slide stitching (renderFrame/renderMovie region, renderWsi, describeWsi)
  const roi = await binding.renderFrame(fixture, { format: "png", region: { x: 10, y: 20, width: 100, height: 50 } });
  assert.deepStrictEqual([roi.width, roi.height], [100, 50], "region should crop the frame");
  const roiScaled = await binding.renderFrame(fixture, {
    format: "png",
    region: { x: -20, y: 0, width: 120, height: 50 },
    outputWidth: 200,
  });
  assert.deepStrictEqual([roiScaled.width, roiScaled.height], [200, 100], "region is clamped, then scaled");
  await assert.rejects(
    binding.renderFrame(fixture, { region: { x: 5000, y: 0, width: 10, height: 10 } }),
    /outside/,
    "a region entirely outside the frame should reject",
  );
  const roiPixels = await require("../dcmnorm.js").renderPixels(fixture, 0, { region: { x: 1, y: 2, width: 3, height: 4 } });
  assert.deepStrictEqual([roiPixels.width, roiPixels.height], [3, 4], "renderPixels honors region");

  const movie = await binding.renderMovie(fixture, { fps: 10, region: { x: 0, y: 0, width: 101, height: 51 } });
  assert.strictEqual(movie.mimeType, "video/mp4");
  assert.strictEqual(movie.data.toString("latin1", 4, 8), "ftyp", "renderMovie makes an MP4 file");
  // An odd size gets one more column or row.
  assert.deepStrictEqual(movieFacts(movie.data), { frames: 1, width: 102, height: 52, rate: 10 });
  const cine = path.join(__dirname, "..", "..", "..", "test", "files", "video", "mpeg2", "ipb_closed.dcm");
  const ntsc = await binding.renderMovie(cine, { fps: 29.97, outputWidth: 176 });
  assert.deepStrictEqual(movieFacts(ntsc.data), { frames: 36, width: 176, height: 144, rate: 30000 / 1001 });
  await assert.rejects(binding.renderMovie(fixture, { fps: 0 }), /frame rate/);

  const wsiSynth = (name) => path.join(__dirname, "..", "..", "..", "test", "files", "wsi_synth", name);
  const pyramid = ["pyramid_l2_native.dcm", "pyramid_l0_jpeg.dcm", "pyramid_l1_jpeg.dcm"].map(wsiSynth);
  const levels = await binding.describeWsi(pyramid);
  assert.deepStrictEqual(
    levels.map((level) => [level.totalColumns, level.totalRows, level.inputIndex]),
    [[1000, 750, 1], [500, 375, 2], [250, 188, 0]],
    "describeWsi should list the pyramid base first",
  );
  assert.strictEqual(levels[0].dimensionOrganization, "TILED_FULL");
  const slide = await binding.renderWsi(pyramid, { format: "png", scaleMaxSize: 300 });
  assert.deepStrictEqual([slide.width, slide.height, slide.level.index], [300, 225, 1], "300px picks level 1");
  assert.strictEqual(slide.mimeType, "image/png");
  const slideRoi = await binding.renderWsi(pyramid, {
    format: "png",
    region: { x: 800, y: 600, width: 400, height: 400 },
    outputWidth: 50,
  });
  assert.deepStrictEqual(slideRoi.region, { x: 800, y: 600, width: 200, height: 150 }, "region clamped to the slide");
  assert.strictEqual(slideRoi.level.index, 2);
  const sparse = await binding.renderWsi([wsiSynth("sparse_native.dcm")], { format: "png" });
  assert.deepStrictEqual([sparse.width, sparse.height, sparse.tilesDecoded], [520, 330, 13], "sparse slide stitched whole");
  await assert.rejects(binding.renderWsi([wsiSynth("full_mono_2planes.dcm")], { focalPlane: 2 }), /focal plane/);

  // --- MPR volume + GPU texture export (buildVolume / DicomVolumeHandle.exportTexture /
  // exportFrameTexture) --------------------------------------------------------------------
  //
  // Every synthetic "slice" below reuses ct.dcm's own pixel content unchanged - only
  // ImagePositionPatient differs (same recipe the dcmnorm-cli Rust tests use) - so the built
  // volume's slices must be byte-identical to each other, and to a standalone exportFrameTexture
  // of the same base file, once decompressed. That gives a real, meaningful correctness check
  // without needing to reimplement DICOM pixel decoding here in JS.
  const sliceCount = 4;
  const slicePaths = [];
  for (let index = 0; index < sliceCount; index += 1) {
    const slicePath = path.join(tmpDir, `ct-slice-${index}.dcm`);
    await binding.editTags(ctFixture, {
      outputPath: slicePath,
      set: { ImagePositionPatient: `-151.493508\\-36.6564417\\${1115.0 + index}` },
    });
    slicePaths.push(slicePath);
  }

  const volumeHandle = await binding.buildVolume(slicePaths);
  assert.strictEqual(volumeHandle.rows, 512, "ct.dcm fixture should be 512 rows");
  assert.strictEqual(volumeHandle.cols, 512, "ct.dcm fixture should be 512 cols");
  const reformatRoi = await volumeHandle.reformat({
    origin: [-151.493508 + 128, -36.6564417 + 128, 1116.5],
    rowDir: [1, 0, 0],
    colDir: [0, 1, 0],
    outputWidth: 256,
    outputHeight: 256,
    spacingMm: 1,
    format: "png",
    region: { x: 200, y: 10, width: 100, height: 30 },
  });
  assert.deepStrictEqual([reformatRoi.width, reformatRoi.height], [56, 30], "reformat region is clamped to the plane grid");
  assert.strictEqual(volumeHandle.numSlices, sliceCount);

  const volumeTexture = await volumeHandle.exportTexture({ compression: "gzip", windowCenter: 40, windowWidth: 400 });
  assert.strictEqual(volumeTexture.contentKind, "volume");
  assert.strictEqual(volumeTexture.sampleFormat, "int16");
  assert.strictEqual(volumeTexture.compression, "gzip");
  assert.strictEqual(volumeTexture.lossless, true);
  assert.strictEqual(volumeTexture.width, 512);
  assert.strictEqual(volumeTexture.height, 512);
  assert.strictEqual(volumeTexture.depth, sliceCount);
  assert.deepStrictEqual([volumeTexture.nativeWidth, volumeTexture.nativeHeight, volumeTexture.nativeDepth], [512, 512, sliceCount]);
  assert.strictEqual(volumeTexture.downsampled, false);
  assert.strictEqual(volumeTexture.defaultWindowCenter, 40);
  assert.strictEqual(volumeTexture.defaultWindowWidth, 400);
  assert.strictEqual(volumeTexture.payloadBytesRaw, 512 * 512 * sliceCount * 2);
  assert.strictEqual(volumeTexture.payloadBytesStored, volumeTexture.data.length);

  const decompressedVolume = zlib.gunzipSync(volumeTexture.data);
  assert.strictEqual(decompressedVolume.length, volumeTexture.payloadBytesRaw);

  const bytesPerSlice = 512 * 512 * 2;
  const firstSlice = decompressedVolume.subarray(0, bytesPerSlice);
  for (let index = 1; index < sliceCount; index += 1) {
    const slice = decompressedVolume.subarray(index * bytesPerSlice, (index + 1) * bytesPerSlice);
    assert.ok(firstSlice.equals(slice), `slice ${index} should be byte-identical to slice 0 - every synthetic slice shares the same source pixel content`);
  }

  const frameTexture = await binding.exportFrameTexture(ctFixture, { compression: "none" });
  assert.strictEqual(frameTexture.contentKind, "image2d");
  assert.strictEqual(frameTexture.depth, 1);
  assert.strictEqual(frameTexture.width, 512);
  assert.strictEqual(frameTexture.height, 512);
  assert.ok(
    frameTexture.data.equals(firstSlice),
    "exportFrameTexture on the unedited base file should byte-match the volume texture's first slice - both decode the same source pixel data",
  );

  const downsampledVolumeTexture = await volumeHandle.exportTexture({ targetMaxDim: 2, compression: "none" });
  assert.strictEqual(downsampledVolumeTexture.downsampled, true);
  assert.ok(downsampledVolumeTexture.width <= 2 && downsampledVolumeTexture.height <= 2 && downsampledVolumeTexture.depth <= 2);
  assert.deepStrictEqual(
    [downsampledVolumeTexture.nativeWidth, downsampledVolumeTexture.nativeHeight, downsampledVolumeTexture.nativeDepth],
    [512, 512, sliceCount],
  );

  // --- Volume rendering (DicomVolumeHandle.renderVolume / renderVolumePixels) -----------------
  const vrMip = await volumeHandle.renderVolume({ mode: "mip", view: "inferior", format: "png", maxDim: 128 });
  assert.strictEqual(vrMip.mimeType, "image/png");
  assert.deepStrictEqual(Array.from(vrMip.data.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  assert.ok(vrMip.width <= 128 && vrMip.height <= 128);
  const vrComposite = await volumeHandle.renderVolume({
    preset: "ct-bone",
    view: "axial",
    maxDim: 64,
    background: "#102030",
    format: "raw",
  });
  assert.strictEqual(vrComposite.data.length, vrComposite.width * vrComposite.height * 3, "composite raw output is RGB over the background");
  assert.deepStrictEqual(Array.from(vrComposite.data.subarray(0, 3)), [0x10, 0x20, 0x30]);
  const vrPixels = await volumeHandle.renderVolumePixels({
    view: "axial",
    transferFunction: "-1000:0,0,0,0;200:0,0,0,0;400:255,255,255,1",
    shading: false,
    maxDim: 64,
  });
  assert.strictEqual(vrPixels.samplesPerPixel, 4);
  assert.strictEqual(vrPixels.data.length, vrPixels.width * vrPixels.height * 4);
  let opaque = 0;
  for (let index = 3; index < vrPixels.data.length; index += 4) if (vrPixels.data[index] === 255) opaque += 1;
  assert.ok(opaque > 0, "bone seen through the stack should be opaque somewhere");
  const vrGray = await volumeHandle.renderVolumePixels({ mode: "average", windowCenter: 40, windowWidth: 400, maxDim: 32 });
  assert.strictEqual(vrGray.samplesPerPixel, 1);
  assert.strictEqual(vrGray.data.length, vrGray.width * vrGray.height);
  for (const [options, message] of [
    [{ mode: "mip", preset: "ct-bone" }, "only applies to composite"],
    [{ transferFunction: "100:1,2,3" }, "invalid transfer function point"],
    [{ rotationDeg: [1, 2] }, "rotationDeg must have exactly 3 numbers"],
    [{ view: "sideways" }, "unknown volume render view"],
  ]) {
    await assert.rejects(volumeHandle.renderVolume(options), (error) => error.message.includes(message));
  }

  let compressionRejected = false;
  try {
    await volumeHandle.exportTexture({ compression: "bogus" });
  } catch (error) {
    compressionRejected = true;
    assert.ok(error.message.includes("compression"), `unexpected error message: ${error.message}`);
  }
  assert.ok(compressionRejected, "an invalid compression value should reject");

  // --- writeDicomdir: one entry from a file, one from readJson's JSON (its PixelData is a
  // BulkDataURI, which the DICOMDIR writer ignores) ---------------------------------------------
  const dicomdirPath = path.join(tmpDir, "DICOMDIR");
  const dicomdir = await binding.writeDicomdir(
    [
      { fileId: ["DICOM", "IM000001"], path: ctFixture },
      { fileId: ["DICOM", "IM000002"], json: fullJson },
    ],
    dicomdirPath,
    { fileSetId: "SMOKE_TEST", sopInstanceUid: "2.25.42" },
  );
  assert.ok(dicomdir.records >= 8, `expected PATIENT/STUDY/SERIES/IMAGE records for two files, got ${dicomdir.records}`);
  assert.strictEqual(dicomdir.recordTypes.find((t) => t.recordType === "IMAGE").count, 2);
  assert.ok(Array.isArray(dicomdir.synthesized) && Array.isArray(dicomdir.warnings));
  const dicomdirMeta = JSON.parse(await binding.readTags(dicomdirPath, ["FileSetID"]));
  assert.strictEqual(dicomdirMeta["00020002"], "1.2.840.10008.1.3.10", "Media Storage Directory Storage");
  assert.strictEqual(dicomdirMeta["00041130"], "SMOKE_TEST");
  let badFileIdRejected = false;
  try {
    await binding.writeDicomdir([{ fileId: ["dicom", "im1.dcm"], path: ctFixture }], dicomdirPath);
  } catch (error) {
    badFileIdRejected = true;
    assert.ok(error.message.includes("File ID"), `unexpected error message: ${error.message}`);
  }
  assert.ok(badFileIdRejected, "a lower-case File ID with an extension should reject");

  // computeHistogram with frameIndex reads only that frame of a native multi-frame file (like
  // renderFrame/exportFrameTexture); the result must equal that frame's entry of the
  // whole-instance histograms.
  const allHistograms = await binding.computeHistogram(us2Fixture);
  assert.strictEqual(allHistograms.length, 227, "us2.dcm is a 227-frame grayscale cine");
  for (const frameIndex of [0, 113, 226]) {
    const single = await binding.computeHistogram(us2Fixture, { frameIndex });
    assert.strictEqual(single.length, 1);
    assert.deepStrictEqual(single[0], allHistograms[frameIndex], `frame ${frameIndex} histogram differs`);
  }
  let histogramRangeRejected = false;
  try {
    await binding.computeHistogram(us2Fixture, { frameIndex: 227 });
  } catch (error) {
    histogramRangeRejected = true;
  }
  assert.ok(histogramRangeRejected, "an out-of-range frameIndex should reject");

  // --- videoFrameCountNote: nothing for a healthy video or a still image, the numbers for a video
  // whose NumberOfFrames is wrong (made here by editing it)
  const clip = path.join(__dirname, "..", "..", "..", "test", "files", "video", "mpeg2", "ipb_closed.dcm");
  assert.strictEqual(await binding.videoFrameCountNote(clip), null, "a healthy video has no note");
  assert.strictEqual(await binding.videoFrameCountNote(fixture), null, "a DICOM file that is no video has no note");
  assert.strictEqual(await binding.videoFrameCountNote(ctFixture), null, "a CT image has no note");
  const held = JSON.parse(await binding.readTags(clip, ["NumberOfFrames"]))["00280008"];
  const wrongCount = path.join(tmpDir, "wrong_count.dcm");
  await binding.editTags(clip, { outputPath: wrongCount, set: { NumberOfFrames: "999" } });
  const note = await binding.videoFrameCountNote(wrongCount);
  assert.strictEqual(typeof note, "string", "a wrong NumberOfFrames should give a note");
  assert.ok(note.includes("999") && note.includes(String(held)), `the note should name both counts: ${note}`);
  // H.264 is counted without decoding; HEVC by decoding it with FFmpeg, which this addon links.
  for (const codec of ["h264", "hevc"]) {
    const small = path.join(__dirname, "..", "..", "..", "test", "files", "video", codec, `${codec}_small.dcm`);
    assert.strictEqual(await binding.videoFrameCountNote(small), null, `a healthy ${codec} video has no note`);
    const smallHeld = JSON.parse(await binding.readTags(small, ["NumberOfFrames"]))["00280008"];
    const smallWrong = path.join(tmpDir, `${codec}_wrong_count.dcm`);
    await binding.editTags(small, { outputPath: smallWrong, set: { NumberOfFrames: "999" } });
    const smallNote = await binding.videoFrameCountNote(smallWrong);
    assert.ok(typeof smallNote === "string" && smallNote.includes("999") && smallNote.includes(String(smallHeld)), `${codec} note: ${smallNote}`);
  }
  await assert.rejects(binding.videoFrameCountNote(path.join(tmpDir, "missing.dcm")), "an unreadable file rejects");

  // --- videoConversionNote: what H.264 makes of grey video
  const grey = path.join(__dirname, "..", "..", "..", "test", "files", "us2.dcm");
  const h264Uid = "1.2.840.10008.1.2.4.102";
  assert.match(await binding.videoConversionNote(grey, h264Uid), /in colour for good.*window of the file fixed in/);
  const badWindow = path.join(tmpDir, "bad_window.dcm");
  await binding.editTags(grey, { outputPath: badWindow, set: { WindowCenter: "240", WindowWidth: "20" } });
  assert.match(await binding.videoConversionNote(badWindow, h264Uid), /window of the file was ignored/);
  assert.strictEqual(await binding.videoConversionNote(grey, "1.2.840.10008.1.2.4.100"), null, "MPEG-2 keeps grey");
  assert.strictEqual(await binding.videoConversionNote(fixture, h264Uid), null, "colour of even size stays as it is");
  await assert.rejects(binding.videoConversionNote(path.join(tmpDir, "missing.dcm"), h264Uid));

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log("smoke test passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
