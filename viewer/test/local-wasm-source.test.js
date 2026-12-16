// WasmSource (src/core/decode/wasm-source.js): the viewer's source actions answered from local files with
// dcmnorm-wasm, in the shapes render-server answers them (ws/study-service.js), with viewer-core's rules. The decode
// worker's logic runs in-process here through the same handler module (decode-worker.js createDecodeHandler) the module
// worker wraps; the pool, priorities and the texture LRU are the browser's own.
//
// dcmnorm-wasm is the vendored copy the decode worker loads (fixtures.mjs loadWasm, from DCMNORM_WASM_MODULE); its
// texture export (pohcee/dcmnorm#87, dcmnorm-wasm >= 0.25.0) answers the texture tests.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, Pool, Lru, VC, files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  Pool = await import(path.join(LOCAL, "decode-pool.js"));
  Lru = await import(path.join(LOCAL, "texture-lru.js"));
  VC = (await import(path.join(__dirname, "../src/core/viewer-core/index.js"))).default;
  wasm = await F.loadWasm();
  files = F.makeLocalFixtures(wasm);
});

// A worker in this process: the same handler the module worker runs, over MemFile bytes.
function inProcessWorker(opts = {}) {
  return () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm), ...opts }));
}

function open(opts = {}) {
  return W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: inProcessWorker({ maxInMemoryBytes: opts.maxInMemoryBytes }),
    ...opts,
  });
}

async function openAlpha(opts) {
  const source = open(opts);
  const { patients } = await source.ready;
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  return source;
}

const bytesOf = (sop) => files.find((f) => f.sop === sop).bytes;
const textureOf = (exported) => {
  const { payload, data, ...texture } = exported;
  return { texture, dataBytes: payload };
};
const A1 = (n) => `${"1.2.826.0.1.3680043.10.1512.1"}.${n}`;
// RGB8 bytes as RGBA8 (alpha 255).
const rgbaOf = (rgb) => {
  const out = Buffer.alloc((rgb.length / 3) * 4, 255);
  for (let p = 0, i = 0; i < rgb.length; p += 4, i += 3) rgb.copy ? rgb.copy(out, p, i, i + 3) : out.set(rgb.subarray(i, i + 3), p);
  return out;
};
// A TextureMeta without its rescale (stored values against the export's rescaled samples).
const withoutRescale = ({ rescaleSlope, rescaleIntercept, ...rest }) => rest;
// A grey texture response's modality values (stored * slope + intercept).
const modalityOf = ({ texture, dataBytes }) => {
  const view = new DataView(dataBytes.buffer, dataBytes.byteOffset, dataBytes.byteLength);
  const signed = texture.sampleFormat === "int16";
  return Array.from({ length: dataBytes.byteLength / 2 }, (_, i) => (signed ? view.getInt16(2 * i, true) : view.getUint16(2 * i, true)) * texture.rescaleSlope + texture.rescaleIntercept);
};

// ---- the source's surface -----------------------------------------------------------------------------------------

test("DVStudySource.wasm: kind 'wasm', the local capabilities, neutral transport members, ready on index", async () => {
  const { DVStudySource } = require("../src/viewer/study-source.js");
  globalThis.DVWasmStudySource = W;
  const source = DVStudySource.wasm({ files: files.map((f) => new F.MemFile(f.bytes, f.path)), createWorker: inProcessWorker() });
  assert.equal(source.kind, "wasm");
  for (const cap of ["metadata", "render", "imageTexture", "imageStackTexture", "mprVolumeTexture", "pdf", "histogram", "textureFirst"]) assert.equal(source.can(cap), true, cap);
  for (const cap of ["mprReformat", "movie", "register", "warm", "server", "nonsense"]) assert.equal(source.can(cap), false, cap);
  assert.equal(DVStudySource.can(source, "server"), false);
  assert.equal(source.wsReady, true);
  assert.equal(source.getAveragePingLatencyMs(), null);
  assert.deepEqual(source.pingLatencySamplesMs, []);
  assert.equal(source.hasPendingInteractive(), false);
  await source.connect();
  source.watchActivity({});
  source.unwatchActivity({});
  source.teardownForUnload();
  assert.equal(source.isInteractiveRequest("studies.render", {}), true);
  assert.equal(source.constructor.isInteractiveRequest("studies.imageTexture", {}), false);
  assert.equal(source.constructor.isInteractiveRequest("studies.render", { priority: "prefetch" }), false);
  let readyFired = 0;
  source.on("ready", () => (readyFired += 1));
  const { patients } = await source.ready;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(readyFired, 1);
  assert.equal(patients.length, 2);
  // Registered after the index finished: still told once.
  let late = 0;
  source.on("ready", () => (late += 1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(late, 1);
  source.close();
  delete globalThis.DVWasmStudySource;
});

test("two patients: nothing answers until one is chosen; then only that patient's studies, the others are its priors", async () => {
  const source = open();
  const { patients, unreadable } = await source.ready;
  assert.equal(patients.length, 2);
  assert.deepEqual(unreadable, [{ path: "DISC/DICOM/B1S1/I3", reason: "truncated" }]);
  await assert.rejects(source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 }), { code: "LOCAL_PATIENT_NOT_SELECTED" });
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 });
  await assert.rejects(source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_B1 }), { code: "LOCAL_STUDY_NOT_FOUND" });
  assert.deepEqual(source.studies().map((s) => s.studyUid), [F.STUDY_A1, F.STUDY_A2]);
  assert.deepEqual(source.priors(F.STUDY_A1).map((s) => s.studyUid), [F.STUDY_A2]);
  assert.throws(() => source.selectPatient("nobody"), { code: "LOCAL_PATIENT_NOT_FOUND" });
  source.close();
});

test("one patient: chosen without asking", async () => {
  const source = W.createWasmSource({ files: files.filter((f) => f.patient === "A").map((f) => new F.MemFile(f.bytes, f.path)), createWorker: inProcessWorker() });
  await source.ready;
  const response = await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A2 });
  assert.equal(response.studyInstanceUID, F.STUDY_A2);
  source.close();
});

// ---- actions ------------------------------------------------------------------------------------------------------

test("studies.metadata deep-equals buildStudyMetadata over the same rows (render-server's order: by file name)", async () => {
  const source = await openAlpha();
  const response = await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 });
  const rows = files
    .filter((f) => f.study === F.STUDY_A1 && f.kind === "dicom")
    .sort((a, b) => (`${a.sop}.dcm` < `${b.sop}.dcm` ? -1 : 1))
    .map((f) => ({ filePath: f.path, metadata: JSON.parse(wasm.readJson(f.bytes)) }));
  assert.deepEqual(response.metadata, VC.buildStudyMetadata(F.STUDY_A1, rows));
  assert.equal(response.studyInstanceUID, F.STUDY_A1);
  assert.equal(response.fromCache, false);
  assert.equal((await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 })).fromCache, true);
  source.close();
});

test("studies.render: the classic tier's response shape", async () => {
  const source = await openAlpha();
  const response = await source.wsRequest("studies.render", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.1"), format: "png", viewportWidth: 256, viewportHeight: 256 });
  assert.equal(response.mimeType, "image/png");
  assert.ok(response.dataBytes instanceof Uint8Array && response.dataBytes.length > 0);
  assert.equal(response.sopInstanceUID, A1("1.1"));
  assert.equal(response.seriesInstanceUID, A1(1));
  assert.equal(response.frameIndex, 0);
  assert.equal(response.numberOfFrames, 1);
  assert.equal(response.windowCenter, 40);
  assert.equal(response.windowWidth, 400);
  assert.equal(response.passthrough, false);
  source.close();
});

test("studies.pdf: the Encapsulated Document's bytes", async () => {
  const source = await openAlpha();
  const response = await source.wsRequest("studies.pdf", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("5.1") });
  assert.equal(response.mimeType, "application/pdf");
  F.assertBytesEqual(Buffer.from(response.dataBytes).subarray(0, F.PDF.length), Buffer.from(F.PDF), "bytes differ");
  await assert.rejects(source.wsRequest("studies.pdf", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.1") }), /not a DICOM PDF/);
  source.close();
});

test("a video that the module can't decode: LOCAL_UNSUPPORTED_VIDEO, and the rest of the study still opens", async () => {
  // Whatever this build decodes: a module that says it decodes no video.
  const without = { ...wasm, listTransferSyntaxes: () => wasm.listTransferSyntaxes().map((ts) => ({ ...ts, canDecodePixelData: false })) };
  // This one has the syntax, but the fixture's stream is no video.
  for (const [module, code] of [[without, "LOCAL_UNSUPPORTED_VIDEO"], [wasm, "LOCAL_VIDEO_UNREADABLE"]]) {
    const source = await openAlpha({ createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(module))) });
    const payload = { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("4.1") };
    for (const action of ["studies.render", "studies.imageTexture", "studies.imageStackTexture", "studies.histogram", "studies.videoInfo"]) {
      await assert.rejects(source.wsRequest(action, payload), (error) => error.code === code && /video \(1\.2\.840\.10008\.1\.2\.4\.100\)/.test(error.message), action);
    }
    const ok = await source.wsRequest("studies.render", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.2") });
    assert.ok(ok.dataBytes.length > 0);
    source.close();
  }
});

test("a file over wholeReadMaxBytes: render and the stack decode frame by frame; a mixed-rescale stack too", async () => {
  const source = await openAlpha({ wholeReadMaxBytes: 1000 });
  assert.ok(bytesOf(A1("2.1")).length > 1000);
  const rendered = await source.wsRequest("studies.render", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1"), frameIndex: 1, format: "png" });
  assert.equal(rendered.mimeType, "image/png");
  assert.ok(rendered.dataBytes.length > 0);
  const stack = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1") });
  assert.equal(stack.frameCount, 3);
  source.close();
  // Two MR images, RescaleSlope 1 and 2: the stack's layers don't share one rescale (the worker packs them: stackPack).
  const mixed = F.mixedSlopeStack(wasm);
  const m = W.createWasmSource({ files: mixed.map((f) => new F.MemFile(f.bytes, f.path)), workers: 1, createWorker: inProcessWorker(), frameIndexCache: false, wholeReadMaxBytes: 1000 });
  await m.ready;
  const pair = await m.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_MIXED, sopInstanceUIDs: mixed.map((f) => f.sop) });
  assert.equal(pair.frameCount, 2);
  m.close();
});

test("unknown and server-only actions are refused; studies.cancel and ping are no-ops; observers see every request", async () => {
  const source = await openAlpha();
  const seen = [];
  source.onRequestComplete((info) => seen.push([info.action, info.ok, info.errorCode || null]));
  await assert.rejects(source.wsRequest("studies.movie", { studyInstanceUID: F.STUDY_A1 }), { code: "LOCAL_UNSUPPORTED_ACTION" });
  await source.wsRequest("studies.cancel", { ids: ["x"] });
  await source.wsRequest("ping", {});
  assert.deepEqual(seen, [
    ["studies.movie", false, "LOCAL_UNSUPPORTED_ACTION"],
    ["studies.cancel", true, null],
    ["ping", true, null],
  ]);
  assert.equal(source.requestCount, 3);
  source.close();
});

test("cancel: a queued request rejects CANCELLED", async () => {
  const source = await openAlpha();
  const promise = source.wsRequest("studies.render", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.3") });
  assert.ok(promise.requestId);
  source.cancel([promise.requestId]);
  await assert.rejects(promise, { code: "CANCELLED" });
  source.close();
});

// ---- textures (dcmnorm-wasm's texture export, pohcee/dcmnorm#87) --------------------------------------------------

test("studies.imageTexture (CT): exactly dcmnorm-wasm's exportFrameTexture, window from the tags (viewer-core)", async () => {
  const source = await openAlpha();
  const response = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.2") });
  const expected = textureOf(wasm.exportFrameTexture(bytesOf(A1("1.2")), { frameIndex: 0, compression: "none", windowCenter: 40, windowWidth: 400 }));
  // Stored values with the rescale in the meta (the export's samples are already rescaled): the same modality values.
  assert.deepEqual(withoutRescale(response.texture), withoutRescale(expected.texture));
  assert.deepEqual(modalityOf(response), modalityOf(expected));
  assert.deepEqual([response.texture.rescaleSlope, response.texture.rescaleIntercept], [1, -1024]);
  assert.equal(response.texture.compression, "none");
  // An invalid window in the tags is none: the texture's, the classic render's.
  const VC = await import(path.join(__dirname, "../src/core/viewer-core/index.js"));
  for (const WindowWidth of ["0", "-1"]) assert.deepEqual(VC.resolveDefaultWindowOptions({}, { WindowCenter: "40", WindowWidth }), {});
  // A window the request asks for.
  const asked = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.2"), windowCenter: 10, windowWidth: 20 });
  assert.deepEqual([asked.texture.defaultWindowCenter, asked.texture.defaultWindowWidth], [10, 20]);
  assert.equal(response.sopInstanceUID, A1("1.2"));
  assert.equal(response.seriesInstanceUID, A1(1));
  assert.equal(response.frameIndex, 0);
  source.close();
});

test("studies.imageTexture (RGB US): exportFrameTextureRgb's colours as RGBA8; frame of a multi-frame MR: that frame", async () => {
  const source = await openAlpha();
  const color = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("3.1") });
  const expectedColor = textureOf(wasm.exportFrameTextureRgb(bytesOf(A1("3.1")), { frameIndex: 0, compression: "none" }));
  assert.equal(color.texture.sampleFormat, "rgba8");
  assert.deepEqual([color.texture.width, color.texture.height, color.texture.compression], [16, 16, "none"]);
  F.assertBytesEqual(Buffer.from(color.dataBytes), rgbaOf(expectedColor.dataBytes), "bytes differ");
  const frame = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1"), frameIndex: 2 });
  const expectedFrame = textureOf(wasm.exportFrameTexture(bytesOf(A1("2.1")), { frameIndex: 2, compression: "none" }));
  assert.equal(frame.frameIndex, 2);
  assert.deepEqual(frame.texture, expectedFrame.texture);
  F.assertBytesEqual(Buffer.from(frame.dataBytes), Buffer.from(expectedFrame.dataBytes), "bytes differ");
  source.close();
});

test("studies.imageStackTexture: a multi-frame instance, a slab of it, and a series by SOP list", async () => {
  const source = await openAlpha();
  const mf = bytesOf(A1("2.1"));
  const whole = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1") });
  const expectedWhole = textureOf(wasm.exportFrameStackTexture([{ source: mf, frameIndices: [0, 1, 2] }], { compression: "none" }));
  assert.equal(whole.frameCount, 3);
  assert.deepEqual(whole.texture, expectedWhole.texture);
  F.assertBytesEqual(Buffer.from(whole.dataBytes), Buffer.from(expectedWhole.dataBytes), "bytes differ");

  const slab = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1"), frameStart: 1, frameCount: 2 });
  const expectedSlab = textureOf(wasm.exportFrameStackTexture([{ source: mf, frameIndices: [1, 2] }], { compression: "none" }));
  assert.deepEqual([slab.frameStart, slab.frameCount, slab.totalFrames], [1, 2, 3]);
  assert.deepEqual(slab.texture, expectedSlab.texture);
  F.assertBytesEqual(Buffer.from(slab.dataBytes), Buffer.from(expectedSlab.dataBytes), "bytes differ");
  await assert.rejects(source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1"), frameStart: 2, frameCount: 2 }), { code: "STACK_SLAB_INVALID" });

  const sops = [A1("1.3"), A1("1.1")];
  const series = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUIDs: sops });
  const expectedSeries = textureOf(wasm.exportFrameStackTexture(sops.map((sop) => ({ source: bytesOf(sop) })), { compression: "none", windowCenter: 40, windowWidth: 400 }));
  assert.equal(series.seriesInstanceUID, A1(1));
  assert.deepEqual(withoutRescale(series.texture), withoutRescale(expectedSeries.texture));
  assert.deepEqual(modalityOf(series), modalityOf(expectedSeries));
  await assert.rejects(source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUIDs: [A1("1.1"), A1("2.1")] }), { code: "FRAME_DIMENSION_MISMATCH" });
  source.close();
});

test("studies.mprVolumeTexture: exportVolumeTexture's modality values over the series' files; one image is VOLUME_UNSUPPORTED", async () => {
  const source = await openAlpha();
  const response = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: F.STUDY_A1, seriesInstanceUID: A1(1) });
  const sops = [A1("1.1"), A1("1.2"), A1("1.3")];
  const expected = textureOf(wasm.exportVolumeTexture(sops.map(bytesOf), { compression: "none", windowCenter: 40, windowWidth: 400 }));
  // Stored values with the slices' shared rescale (intercept -1024), against the export's rescaled samples.
  assert.deepEqual(withoutRescale(response.texture), withoutRescale(expected.texture));
  assert.deepEqual([response.texture.rescaleSlope, response.texture.rescaleIntercept], [1, -1024]);
  assert.deepEqual(modalityOf(response), modalityOf(expected));
  assert.equal(response.seriesInstanceUID, A1(1));
  assert.equal(response.volumeBuilt, true);
  await assert.rejects(source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: F.STUDY_A1, seriesInstanceUID: A1(3) }), { code: "VOLUME_UNSUPPORTED" });
  source.close();
});

test("studies.histogram: render-server's shape over the frame's modality values", async () => {
  const source = await openAlpha();
  const response = await source.wsRequest("studies.histogram", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.1"), frameIndex: 0, binCount: 64 });
  assert.equal(response.histograms.length, 1);
  const h = response.histograms[0];
  assert.equal(h.frameIndex, 0);
  assert.equal(h.channel, null);
  assert.equal(h.binCount, 64);
  assert.equal(h.counts.length, 64);
  assert.equal(h.pixelCount, 32 * 32);
  assert.equal(h.counts.reduce((a, b) => a + b, 0), 32 * 32);
  assert.ok(h.minValue < -1000 && h.maxValue > 0, "rescaled (HU)");
  const color = await source.wsRequest("studies.histogram", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("3.1") });
  assert.deepEqual(color.histograms.map((x) => x.channel), ["red", "green", "blue"]);
  source.close();
});

test("textures are kept in the LRU: the same request twice decodes once", async () => {
  const source = await openAlpha();
  const payload = { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.1") };
  const first = await source.wsRequest("studies.imageTexture", payload);
  const decodes = source.stats.decodes;
  const second = await source.wsRequest("studies.imageTexture", { ...payload, priority: "prefetch" });
  assert.equal(source.stats.decodes, decodes);
  F.assertBytesEqual(Buffer.from(second.dataBytes), Buffer.from(first.dataBytes), "bytes differ");
  source.close();
});

// ---- pool and LRU ---------------------------------------------------------------------------------------------------

test("defaultWorkerCount: min(hardwareConcurrency - 2, 8), at least 1", () => {
  assert.equal(Pool.defaultWorkerCount(22), 8);
  assert.equal(Pool.defaultWorkerCount(4), 2);
  assert.equal(Pool.defaultWorkerCount(2), 1);
  assert.equal(Pool.defaultWorkerCount(undefined), 1);
});

test("pool: interactive jobs first, a multi-frame file's jobs on one worker", async () => {
  const order = [];
  const workerOf = new Map();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let n = 0;
  const pool = Pool.createDecodePool({
    workers: 2,
    createWorker: () => {
      const me = (n += 1);
      return Worker.createInProcessWorker({
        async handle(op, msg) {
          if (op === "capabilities") return { result: {} };
          if (msg.tag === "block") await gate;
          order.push(msg.tag);
          workerOf.set(msg.tag, me);
          return { result: msg.tag };
        },
      });
    },
  });
  const blockers = [pool.run("x", { tag: "block" }, { priority: "texture" }), pool.run("x", { tag: "block" }, { priority: "texture" })];
  const texture = pool.run("x", { tag: "texture" }, { priority: "texture" });
  const interactive = pool.run("x", { tag: "interactive" }, { priority: "interactive" });
  release();
  await Promise.all([...blockers, texture, interactive]);
  assert.ok(order.indexOf("interactive") < order.indexOf("texture"));
  await Promise.all([1, 2, 3, 4].map((i) => pool.run("x", { tag: `f${i}` }, { affinity: "file-7" })));
  assert.equal(new Set([1, 2, 3, 4].map((i) => workerOf.get(`f${i}`))).size, 1);
  pool.terminate();
});

test("texture LRU: bounded by bytes, least recently used out first; the default cap", () => {
  const lru = Lru.createTextureLru({ maxBytes: 100 });
  lru.set("a", { v: "a" }, 40);
  lru.set("b", { v: "b" }, 40);
  assert.equal(lru.get("a").v, "a");
  lru.set("c", { v: "c" }, 40);
  assert.equal(lru.get("b"), undefined);
  assert.equal(lru.get("a").v, "a");
  assert.equal(lru.bytes, 80);
  lru.set("big", {}, 500);
  assert.equal(lru.get("big"), undefined, "larger than the cap: not kept");
  const GiB = 1024 ** 3;
  assert.equal(Lru.defaultCpuCapBytes(16), 2 * GiB);
  assert.equal(Lru.defaultCpuCapBytes(4), 1 * GiB);
  assert.equal(Lru.defaultCpuCapBytes(undefined), 1 * GiB);
});

test("decode worker: one configurable dcmnorm-wasm module path, the vendored copy that exists", async () => {
  assert.match(Worker.DCMNORM_WASM_MODULE, /vendor\/dcmnorm-wasm\/dcmnorm_wasm\.js$/);
  const fs = require("node:fs");
  const dir = await F.vendoredWasmDir();
  for (const f of ["dcmnorm_wasm.js", "dcmnorm_wasm_bg.wasm", "VERSION"]) assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.equal(typeof wasm.exportFrameTexture, "function", "the vendored copy has the texture export");
});

// ---- the frame-index cache (phase 3) --------------------------------------------------------------------------------

const cacheFiles = () => files.filter((f) => f.kind === "dicom" && !f.video);
const IMAGE_COUNT = 9; // every cacheFiles() file but the PDF

async function openCached(memFiles, frameIndexCache) {
  const source = W.createWasmSource({ files: memFiles, workers: 2, createWorker: inProcessWorker(), frameIndexCache });
  await source.ready;
  return source;
}

const metadataOf = (source) => [...source._index.studies.values()].flatMap((s) => s.instances.map((i) => [i.path, i.metadata]));

test("second open hits the cache", async () => {
  const C = await import(path.join(__dirname, "../src/core/index/frame-index-cache.js"));
  const backend = C.memoryBackend();
  const cache = C.createFrameIndexCache({ backend });
  const memFiles = cacheFiles().map((f) => new F.MemFile(f.bytes, f.path));
  const first = await openCached(memFiles, cache);
  assert.deepEqual(first.stats.frameIndex, { cached: 0, scanned: IMAGE_COUNT });
  await cache.idle(); // the open does not wait for the cache's writes
  assert.equal((await backend.keys()).length, IMAGE_COUNT);
  const second = await openCached(memFiles, cache);
  assert.deepEqual(second.stats.frameIndex, { cached: IMAGE_COUNT, scanned: 0 });
  assert.deepEqual(metadataOf(second), metadataOf(first), "identical metadata");
  const frameIndexes = (source) => [...source._index.studies.values()].flatMap((s) => s.instances.map((i) => i.frameIndex));
  assert.deepEqual(frameIndexes(second), frameIndexes(first));
  // Privacy: a stored record is offsets and pixel layout only; nothing about the patient, the study or the path.
  const keys = await backend.keys();
  for (const key of keys) {
    assert.match(key, /^[0-9a-f]{64}$/);
    const record = await backend.get(key);
    assert.deepEqual(Object.keys(record).sort(), ["usedAt", "value"]);
    assert.deepEqual(Object.keys(record.value).sort(), ["complete", "fragments", "method", "pixel", "pixelDataOffset", "spans", "unsupported", "valueLength", "valueOffset", "values", "version", "wasmVersion"]);
    const text = JSON.stringify(record, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v));
    for (const phi of ["SYNTHETIC", "SYN-A", "SYN-B", "ACC-LOCAL", "19700101", "1.2.826.0.1.3680043.10.1512", "DISC", "CT CHEST"]) assert.ok(!text.includes(phi), `${phi} in a stored record`);
  }
  first.close();
  second.close();
});

test("stale cache entry is re-indexed", async () => {
  const C = await import(path.join(__dirname, "../src/core/index/frame-index-cache.js"));
  const backend = C.memoryBackend();
  const cache = C.createFrameIndexCache({ backend });
  const memFiles = cacheFiles().map((f) => new F.MemFile(f.bytes, f.path));
  (await openCached(memFiles, cache)).close();
  await cache.idle();
  const mr = memFiles.find((f) => f.webkitRelativePath === "DISC/DICOM/A1S2/I1");
  const key = await C.frameIndexKey({ path: mr.webkitRelativePath, size: mr.size, lastModified: mr.lastModified }, wasm.version(), await cache.salt());
  const good = await cache.get(key);
  await cache.put(key, { ...good, pixelDataOffset: good.pixelDataOffset + 2 });
  const source = await openCached(memFiles, cache);
  assert.deepEqual(source.stats.frameIndex, { cached: IMAGE_COUNT - 1, scanned: 1 });
  await cache.idle();
  assert.equal((await cache.get(key)).pixelDataOffset, good.pixelDataOffset, "the cache entry is replaced");
  const instance = source._index.studies.get(F.STUDY_A1).instances.find((i) => i.path === "DISC/DICOM/A1S2/I1");
  assert.equal(instance.frameIndex.pixelDataOffset, good.pixelDataOffset);
  source.close();
});

test("header op honours useOffsetTables false", async () => {
  const handler = Worker.createDecodeHandler(F.memEnv(wasm));
  const ht = F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.201");
  const items = [{ id: "0", path: "HT", readable: { kind: "bytes", bytes: ht } }];
  const [withTables] = (await handler.handle("header", { items })).result;
  assert.equal(withTables.frameIndex.method, "bot", "the transcode carries a Basic Offset Table");
  const [scanned] = (await handler.handle("header", { items, useOffsetTables: false, window: 4096 })).result;
  assert.equal(scanned.frameIndex.method, "scan");
  assert.deepEqual(Array.from(scanned.frameIndex.spans), Array.from(withTables.frameIndex.spans));
  // A cached index whose Pixel Data tag is where it says is used as it is; one that is not is scanned again.
  const cachedIndex = withTables.frameIndex;
  const [hit] = (await handler.handle("header", { items: [{ ...items[0], cachedIndex }] })).result;
  assert.equal(hit.frameIndexFrom, "cache");
  assert.deepEqual(hit.metadata, withTables.metadata);
  const [miss] = (await handler.handle("header", { items: [{ ...items[0], cachedIndex: { ...cachedIndex, pixelDataOffset: cachedIndex.pixelDataOffset - 2 } }] })).result;
  assert.equal(miss.frameIndexFrom, "scan");
  // wholeReadMaxBytes bounds the whole-file reads (maxInMemoryBytes is its alias; wholeReadMaxBytes wins).
  const pdf = files.find((f) => f.pdf);
  const pdfItems = [{ id: "1", path: pdf.path, readable: { kind: "bytes", bytes: pdf.bytes } }];
  assert.equal((await handler.handle("header", { items: pdfItems, wholeReadMaxBytes: 100 })).result[0].reason, "too_big");
  assert.equal((await handler.handle("header", { items: pdfItems, maxInMemoryBytes: 100 })).result[0].reason, "too_big");
  assert.equal((await handler.handle("header", { items: pdfItems, maxInMemoryBytes: 100, wholeReadMaxBytes: 1e6 })).result[0].kind, "dicom");
});

test("wholeReadMaxBytes: maxInMemoryBytes stays an alias of it", async () => {
  const source = open({ maxInMemoryBytes: 1234 });
  assert.equal(source.wholeReadMaxBytes, 1234);
  source.maxInMemoryBytes = 99;
  assert.equal(source.wholeReadMaxBytes, 99);
  const both = open({ maxInMemoryBytes: 1234, wholeReadMaxBytes: 5678 });
  assert.equal(both.maxInMemoryBytes, 5678);
  await Promise.all([source.ready, both.ready]);
  const plain = open();
  assert.equal(plain.wholeReadMaxBytes, 1024 ** 3);
  await plain.ready;
  for (const s of [source, both, plain]) s.close();
});

test("a storage-blocked indexedDB (its getter throws) opens without a cache", async () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, get: () => { throw new DOMException("blocked", "SecurityError"); } });
  try {
    const C = await import(path.join(__dirname, "../src/core/index/frame-index-cache.js"));
    assert.equal(C.availableIndexedDB(), null);
    const source = open();
    assert.equal(source._frameIndexCache, null);
    const { patients } = await source.ready;
    assert.equal(patients.length, 2);
    source.close();
    await C.clearDefaultFrameIndexCache();
  } finally {
    if (had) Object.defineProperty(globalThis, "indexedDB", had);
    else delete globalThis.indexedDB;
  }
});

// ---- the decode worker's frame op ---------------------------------------------------------------------------------

// A `frame` job for frame k of `bytes`, from its frame index (what the page sends once it holds the index).
function frameJob(bytes, k, extra = {}) {
  const index = wasm.indexFrames(bytes);
  const values = index.values
    ? { slope: index.values.slope[k], intercept: index.values.intercept[k], windowCenter: index.values.windowCenter[k], windowWidth: index.values.windowWidth[k], invert: index.values.invert }
    : null;
  return {
    index,
    msg: {
      file: { id: "f", readable: { kind: "bytes", bytes }, size: bytes.length },
      frameIndex: k,
      span: [index.spans[2 * k], index.spans[2 * k + 1]],
      pixel: index.pixel,
      values,
      output: "texture",
      icc: "apply",
      pixelDataOffset: index.pixelDataOffset,
      ...extra,
    },
  };
}

function frameHandler(opts = {}) {
  return Worker.createDecodeHandler({ ...F.memEnv(wasm), decodeJpeg: null, ...opts });
}

// A PALETTE COLOR image (8-bit indices, 16-bit LUT entries), written with dcmnorm-wasm.
function paletteFile() {
  const el = (tag, vr, value) => ({ tag, vr, value });
  const lut = (shift) => new Uint8Array(new Uint16Array(256).map((_, i) => ((i * shift) % 256) * 257).buffer);
  const dataset = [
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.7"),
    el(0x00080018, "UI", "1.2.826.0.1.3680043.10.1512.9.1"),
    el(0x0020000d, "UI", "1.2.826.0.1.3680043.10.1512.9"),
    el(0x0020000e, "UI", "1.2.826.0.1.3680043.10.1512.9.2"),
    el(0x00280002, "US", 1),
    el(0x00280004, "CS", "PALETTE COLOR"),
    el(0x00280010, "US", 8),
    el(0x00280011, "US", 8),
    el(0x00280100, "US", 8),
    el(0x00280101, "US", 8),
    el(0x00280102, "US", 7),
    el(0x00280103, "US", 0),
    el(0x00281101, "US", [256, 0, 16]),
    el(0x00281102, "US", [256, 0, 16]),
    el(0x00281103, "US", [256, 0, 16]),
    el(0x00281201, "OW", lut(1)),
    el(0x00281202, "OW", lut(3)),
    el(0x00281203, "OW", lut(7)),
    el(0x7fe00010, "OB", new Uint8Array(64).map((_, i) => i * 4)),
  ];
  return wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset }, {});
}

test("frame op routes JPEG baseline to decodeJpeg", async () => {
  // Colour (YBR_FULL, JFIF): the RGBA as the browser gives it.
  const ybr = F.repoFile("sc_jpeg_dcmtk_ybr_n1.dcm");
  const calls = [];
  const rgba = (w, h) => new Uint8Array(w * h * 4).map((_, i) => (i % 4 === 3 ? 255 : i % 251));
  const handler = frameHandler({
    decodeJpeg: async (codestream, size) => {
      calls.push({ head: [codestream[0], codestream[1]], ...size });
      return { rgba: rgba(size.width, size.height), route: "imagedecoder" };
    },
  });
  const { index, msg } = frameJob(ybr, 0);
  const { result, transfer } = await handler.handle("frame", msg);
  assert.deepEqual(calls, [{ head: [0xff, 0xd8], width: index.pixel.columns, height: index.pixel.rows }]);
  assert.equal(result.route, "imagedecoder");
  assert.equal(result.sampleFormat, "rgba8");
  assert.equal(result.frameIndex, 0);
  assert.deepEqual([result.width, result.height], [index.pixel.columns, index.pixel.rows]);
  F.assertBytesEqual(Buffer.from(result.dataBytes), Buffer.from(rgba(index.pixel.columns, index.pixel.rows)), "bytes differ");
  assert.equal(result.texture.sampleFormat, "rgba8");
  assert.equal(result.texture.contentKind, "image2d");
  assert.ok(result.readMs >= 0 && result.decodeMs >= 0);
  assert.equal(result.wholeRead, undefined);
  assert.deepEqual(transfer, [result.dataBytes.buffer]);

  // Grey: the R channel, as stored u16.
  const grey = wasm.transcode(F.repoFile("sc.dcm"), "1.2.840.10008.1.2.4.50");
  const g = frameJob(grey, 0, { output: "pixels" });
  const greyHandler = frameHandler({ decodeJpeg: async (codestream, { width, height }) => ({ rgba: new Uint8Array(width * height * 4).map((_, i) => (i % 4 === 0 ? (i / 4) % 256 : 9)), route: "bitmap" }) });
  const out = (await greyHandler.handle("frame", g.msg)).result;
  assert.equal(out.route, "bitmap");
  assert.equal(out.sampleFormat, "uint16");
  assert.equal(out.texture, undefined, "output pixels: no texture");
  const samples = new Uint16Array(out.dataBytes.buffer, out.dataBytes.byteOffset, out.dataBytes.length / 2);
  assert.equal(samples.length, 1024 * 1024);
  assert.deepEqual([samples[0], samples[1], samples[255], samples[256], samples[1000]], [0, 1, 255, 0, 1000 % 256]);
});

test("a decodeJpeg failure falls back to wasm", async () => {
  for (const name of ["sc_jpeg_dcmtk_ybr_s2.dcm", "sc_jpeg_dcmtk_cr.dcm"]) {
    const bytes = F.repoFile(name);
    const { msg } = frameJob(bytes, 0);
    let called = 0;
    const failing = frameHandler({ decodeJpeg: async () => { called += 1; throw new Error("EncodingError: decode failed"); } });
    const got = (await failing.handle("frame", msg)).result;
    assert.equal(called, 1, name);
    assert.equal(got.route, "wasm", name);
    const plain = (await frameHandler().handle("frame", frameJob(bytes, 0).msg)).result;
    assert.equal(plain.route, "wasm", name);
    F.assertBytesEqual(Buffer.from(got.dataBytes), Buffer.from(plain.dataBytes), name);
    // A size the header doesn't declare is a failure too.
    const wrongSize = frameHandler({ decodeJpeg: async () => ({ rgba: new Uint8Array(4), route: "imagedecoder" }) });
    assert.equal((await wrongSize.handle("frame", frameJob(bytes, 0).msg)).result.route, "wasm", name);
  }
});

test("frame op on the wasm route: FrameDecoder's stored values, TextureMeta from the frame's values", async () => {
  const ct = files.find((f) => f.path === "DISC/DICOM/A1S1/I1").bytes;
  const { result } = await frameHandler().handle("frame", frameJob(ct, 0).msg);
  assert.equal(result.route, "wasm");
  assert.equal(result.sampleFormat, "int16");
  assert.equal(result.texture.rescaleIntercept, -1024);
  assert.equal(result.texture.defaultWindowCenter, 40);
  assert.equal(result.texture.defaultWindowWidth, 400);
  const legacy = Worker.toTextureResponse(wasm.exportFrameTexture(ct, { frameIndex: 0, compression: "none" }));
  const ours = new Int16Array(result.dataBytes.buffer, result.dataBytes.byteOffset, result.dataBytes.length / 2);
  const theirs = new DataView(legacy.dataBytes.buffer, legacy.dataBytes.byteOffset, legacy.dataBytes.byteLength);
  const read = legacy.texture.sampleFormat === "int16" ? (i) => theirs.getInt16(2 * i, true) : (i) => theirs.getUint16(2 * i, true);
  for (let i = 0; i < ours.length; i += 1) {
    assert.equal(ours[i] * result.texture.rescaleSlope + result.texture.rescaleIntercept, read(i) * legacy.texture.rescaleSlope + legacy.texture.rescaleIntercept);
  }
  // A window the page asks for.
  const asked = (await frameHandler().handle("frame", frameJob(ct, 0, { window: { windowCenter: 1, windowWidth: 2 } }).msg)).result;
  assert.deepEqual([asked.texture.defaultWindowCenter, asked.texture.defaultWindowWidth], [1, 2]);
});

test("frame op: grey results carry their stored min/max (every route); colour results don't", async () => {
  const T = await import(path.join(LOCAL, "frame-texture.js"));
  const check = (result, label) => {
    const expected = T.scanStoredRange(result.dataBytes, result.sampleFormat === "int16");
    assert.deepEqual({ min: result.storedMin, max: result.storedMax }, expected, label);
    assert.ok(Number.isFinite(result.storedMin), label);
  };
  const ct = files.find((f) => f.path === "DISC/DICOM/A1S1/I1").bytes;
  const wasmRoute = (await frameHandler().handle("frame", frameJob(ct, 0, { output: "pixels" }).msg)).result;
  assert.equal(wasmRoute.route, "wasm");
  check(wasmRoute, "wasm int16");
  const grey = wasm.transcode(F.repoFile("sc.dcm"), "1.2.840.10008.1.2.4.50");
  const browser = frameHandler({ decodeJpeg: async (codestream, { width, height }) => ({ rgba: new Uint8Array(width * height * 4).map((_, i) => (i % 4 === 0 ? 3 + ((i / 4) % 200) : 9)), route: "bitmap" }) });
  const bitmap = (await browser.handle("frame", frameJob(grey, 0).msg)).result;
  assert.equal(bitmap.route, "bitmap");
  check(bitmap, "browser grey");
  assert.deepEqual([bitmap.storedMin, bitmap.storedMax], [3, 202]);
  const legacy = (await frameHandler().handle("frame", frameJob(ct, 0, { targetMaxDim: 4 }).msg)).result;
  assert.equal(legacy.route, "legacy");
  check(legacy, "legacy");
  const rgb = (await frameHandler().handle("frame", frameJob(F.repoFile("rgb_interleaved.dcm"), 0).msg)).result;
  assert.equal(rgb.sampleFormat, "rgba8");
  assert.equal(rgb.storedMin, undefined);
});

test("PALETTE / ICC / modality LUT take the legacy route", async () => {
  const cases = [
    ["palette", paletteFile(), "rgb8", (bytes) => wasm.exportFrameTextureRgb(bytes, { frameIndex: 0, compression: "none" })],
    ["icc", F.repoFile("wsi.dcm"), "rgb8", (bytes) => wasm.exportFrameTextureRgb(bytes, { frameIndex: 0, compression: "none" })],
    ["modality LUT", F.repoFile("modality_lut_sequence.dcm"), null, (bytes) => wasm.exportFrameTexture(bytes, { frameIndex: 0, compression: "none" })],
  ];
  for (const [name, bytes, format, legacyOf] of cases) {
    const reads = [];
    const env = F.memEnv(wasm);
    const handler = frameHandler({
      syncSource: (readable) => {
        const source = env.syncSource(readable);
        return { size: source.size, read: (offset, length) => (reads.push([offset, length]), source.read(offset, length)) };
      },
      readWhole: () => assert.fail(`${name}: no whole read`),
    });
    const { index, msg } = frameJob(bytes, 0);
    const { result } = await handler.handle("frame", msg);
    assert.equal(result.route, "legacy", name);
    const want = Worker.toTextureResponse(legacyOf(bytes));
    if (format) assert.equal(result.sampleFormat, format, name);
    assert.deepEqual(result.texture, want.texture, name);
    F.assertBytesEqual(Buffer.from(result.dataBytes), Buffer.from(want.dataBytes), name);
    assert.equal(result.wholeRead, undefined, name);
    // Only the header and the one frame were read.
    assert.ok(reads.every(([offset, length]) => (offset === 0 && length === index.pixelDataOffset) || (offset === index.spans[0] && length === index.spans[1])), `${name}: ${JSON.stringify(reads)}`);
  }
  // icc "ignore": the ICC colour frame is FrameDecoder's (8-bit RGB JPEG without APP14: wasm).
  const wsi = frameJob(F.repoFile("wsi.dcm"), 0, { icc: "ignore" });
  assert.equal((await frameHandler().handle("frame", wsi.msg)).result.route, "wasm");
  // targetMaxDim under the frame's size: the legacy export downsamples.
  const ct = files.find((f) => f.path === "DISC/DICOM/A1S1/I1").bytes;
  const small = (await frameHandler().handle("frame", frameJob(ct, 0, { targetMaxDim: 16 }).msg)).result;
  assert.equal(small.route, "legacy");
  assert.deepEqual([small.width, small.height, small.texture.downsampled], [16, 16, true]);
});

test("frame op without a frame index: the no-span path, wholeRead and LOCAL_FILE_TOO_LARGE", async () => {
  const mr = files.find((f) => f.path === "DISC/DICOM/A1S2/I1").bytes;
  const msg = { file: { id: "m", readable: { kind: "bytes", bytes: mr }, size: mr.length }, frameIndex: 2, span: null, pixel: null, values: null, output: "texture", icc: "apply", pixelDataOffset: -1 };
  const { result } = await frameHandler().handle("frame", msg);
  const want = Worker.toTextureResponse(wasm.exportFrameTexture(mr, { frameIndex: 2, compression: "none" }));
  assert.equal(result.route, "legacy");
  assert.equal(result.frameIndex, 2);
  assert.deepEqual(result.texture, want.texture);
  F.assertBytesEqual(Buffer.from(result.dataBytes), Buffer.from(want.dataBytes), "bytes differ");
  // A file with no File Meta is read whole: counted, and refused past the bound.
  const nometa = F.repoFile("nometa.dcm");
  const whole = { ...msg, file: { id: "n", readable: { kind: "bytes", bytes: nometa }, size: nometa.length }, frameIndex: 0 };
  const read = (await frameHandler().handle("frame", whole)).result;
  assert.equal(read.wholeRead, true);
  assert.equal(read.route, "legacy");
  await assert.rejects(frameHandler().handle("frame", { ...whole, wholeReadMaxBytes: 100 }), { code: "LOCAL_FILE_TOO_LARGE" });
  // PALETTE COLOR without an index: colour, not its indices as grey (the protocol carries no colour hint).
  const palette = paletteFile();
  const pal = (await frameHandler().handle("frame", { ...msg, file: { id: "p", readable: { kind: "bytes", bytes: palette }, size: palette.length }, frameIndex: 0 })).result;
  const palWant = Worker.toTextureResponse(wasm.exportFrameTextureRgb(palette, { frameIndex: 0, compression: "none" }));
  assert.equal(pal.sampleFormat, "rgb8");
  F.assertBytesEqual(Buffer.from(pal.dataBytes), Buffer.from(palWant.dataBytes), "bytes differ");
  // A `color: false` hint still decides it.
  assert.equal((await frameHandler().handle("frame", { ...msg, file: { id: "p", readable: { kind: "bytes", bytes: palette }, size: palette.length }, frameIndex: 0, color: false })).result.sampleFormat, "uint16");
  // Colour without an index.
  const us = files.find((f) => f.path === "DISC/DICOM/A1S3/I1").bytes;
  const rgb = (await frameHandler().handle("frame", { ...msg, file: { id: "u", readable: { kind: "bytes", bytes: us }, size: us.length }, frameIndex: 0 })).result;
  assert.equal(rgb.sampleFormat, "rgb8");
});

test("frame op without a frame index: the file's reads are timed in readMs, not decodeMs", async () => {
  const mr = files.find((f) => f.path === "DISC/DICOM/A1S2/I1").bytes;
  const env = F.memEnv(wasm);
  const SLOW_MS = 40;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let reads = 0;
  const handler = frameHandler({
    syncSource: (readable) => {
      const source = env.syncSource(readable);
      return {
        size: source.size,
        read: (offset, length) => {
          reads += 1;
          if (reads === 1) Atomics.wait(pause, 0, 0, SLOW_MS); // a slow disk: the first read takes SLOW_MS
          return source.read(offset, length);
        },
      };
    },
  });
  const msg = { file: { id: "m", readable: { kind: "bytes", bytes: mr }, size: mr.length }, frameIndex: 1, span: null, pixel: null, values: null, output: "texture", icc: "apply", pixelDataOffset: -1 };
  const { result } = await handler.handle("frame", msg);
  assert.ok(reads > 0);
  assert.ok(result.readMs >= SLOW_MS * 0.9, `readMs ${result.readMs}`);
  // The read time is not counted twice: decodeMs holds the export alone.
  assert.ok(result.decodeMs < SLOW_MS * 0.9, `decodeMs ${result.decodeMs}`);

  // The legacy route with a span: its header read (for singleFrameObject) is timed in readMs too.
  const lut = F.repoFile("modality_lut_sequence.dcm");
  const { msg: legacyMsg } = frameJob(lut, 0);
  const legacyHandler = frameHandler({
    syncSource: (readable) => {
      const source = env.syncSource(readable);
      return {
        size: source.size,
        read: (offset, length) => {
          if (offset === 0) Atomics.wait(pause, 0, 0, SLOW_MS); // the header read is the slow one
          return source.read(offset, length);
        },
      };
    },
  });
  const legacy = (await legacyHandler.handle("frame", legacyMsg)).result;
  assert.equal(legacy.route, "legacy");
  assert.ok(legacy.readMs >= SLOW_MS * 0.9, `legacy readMs ${legacy.readMs}`);
  assert.ok(legacy.decodeMs < SLOW_MS * 0.9, `legacy decodeMs ${legacy.decodeMs}`);
});

test("frame op: a bad span is FRAME_SPAN_INVALID; a codestream mismatch retries on the legacy route", async () => {
  const jls = wasm.transcode(files.find((f) => f.path === "DISC/DICOM/A1S2/I1").bytes, "1.2.840.10008.1.2.4.80");
  const { msg } = frameJob(jls, 1);
  await assert.rejects(frameHandler().handle("frame", { ...msg, span: [msg.span[0] + 2, msg.span[1]] }), { code: "FRAME_SPAN_INVALID" });

  const j2k = wasm.transcode(files.find((f) => f.path === "DISC/DICOM/A1S2/I1").bytes, "1.2.840.10008.1.2.4.90");
  const job = frameJob(j2k, 1);
  // The facts disagree with the codestream's SIZ: FrameDecoder refuses, the legacy route reads the header's own facts.
  const { result } = await frameHandler().handle("frame", { ...job.msg, pixel: { ...job.msg.pixel, bitsStored: 8 } });
  assert.equal(result.route, "legacy");
  const want = Worker.toTextureResponse(wasm.exportFrameTexture(j2k, { frameIndex: 1, compression: "none" }));
  F.assertBytesEqual(Buffer.from(result.dataBytes), Buffer.from(want.dataBytes), "bytes differ");
});

test("frame op: FrameDecoders are kept per pixel facts (at most 32, oldest freed first) and freed on dispose", async () => {
  const freed = [];
  const made = [];
  const fake = {
    ...wasm,
    FrameDecoder: class {
      constructor(pixel) {
        this.inner = new wasm.FrameDecoder(pixel);
        this.key = pixel.rows;
        made.push(this.key);
      }
      get width() { return this.inner.width; }
      get height() { return this.inner.height; }
      get sampleFormat() { return this.inner.sampleFormat; }
      get frameBytes() { return this.inner.frameBytes; }
      decodeInto(span, out) { return this.inner.decodeInto(span, out); }
      free() { freed.push(this.key); this.inner.free(); }
    },
  };
  const handler = frameHandler({ wasm: fake });
  const mr = files.find((f) => f.path === "DISC/DICOM/A1S2/I1").bytes;
  await handler.handle("frame", frameJob(mr, 0).msg);
  await handler.handle("frame", frameJob(mr, 1).msg);
  assert.deepEqual(made, [20], "one decoder for one file's frames");
  // 33 more distinct facts (rows differ: a decoder each; the frame itself fails the size check, which is fine here).
  for (let rows = 101; rows <= 133; rows += 1) {
    const { msg } = frameJob(mr, 0);
    await handler.handle("frame", { ...msg, pixel: { ...msg.pixel, rows } }).catch(() => {});
  }
  assert.equal(made.length, 34);
  assert.deepEqual(freed, [20, 101], "the two oldest freed when the 33rd and 34th came in");
  handler.dispose();
  assert.equal(freed.length, 34, "every cached decoder freed on dispose");
  handler.dispose();
  assert.equal(freed.length, 34, "dispose twice frees nothing twice");
});

test("in-process worker terminate disposes its handler", async () => {
  let disposed = 0;
  const worker = Worker.createInProcessWorker({ handle: async () => ({ result: 1 }), dispose: () => (disposed += 1) });
  worker.terminate();
  assert.equal(disposed, 1);
});

// ---- WasmSource on the frame op (phase 3) ---------------------------------------------------------------------------

// A source over `entries` ([{path, bytes}]) whose in-process workers log every job ({op, msg}) before running it; a frame
// job waits for `gate()` when one is given.
function openLogged(entries, { workers = 1, env = {}, gate, ...opts } = {}) {
  const log = [];
  const createWorker = () => {
    const handler = Worker.createDecodeHandler({ ...F.memEnv(wasm), ...env });
    return Worker.createInProcessWorker({
      async handle(op, msg) {
        if (op !== "capabilities") log.push({ op, msg }); // that one is the pool's own first message
        if (gate && op === "frame") await gate();
        return handler.handle(op, msg);
      },
      dispose: () => handler.dispose(),
    });
  };
  const source = W.createWasmSource({ files: entries.map((f) => new F.MemFile(f.bytes, f.path)), workers, createWorker, frameIndexCache: false, ...opts });
  return { source, log, frames: () => log.filter((j) => j.op === "frame").map((j) => j.msg.frameIndex) };
}

async function openLoggedAlpha(opts) {
  const out = openLogged(files, opts);
  const { patients } = await out.source.ready;
  out.source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  return out;
}

const MR = { studyInstanceUID: "1.2.826.0.1.3680043.10.1512.1", sopInstanceUID: A1("2.1") }; // F.STUDY_A1 (F loads in test.before)
// The 3-frame MR as RLE Lossless (the wasm build has no RLE encoder): literal runs only, one segment per byte plane
// (high bytes, then low), one fragment per frame.
function rleMultiframe() {
  const document = wasm.datasetRead(bytesOf(A1("2.1")));
  const raw = Uint8Array.from(document.dataset.find((e) => e.tag === 0x7fe00010).value);
  const frameBytes = 24 * 20 * 2;
  const literal = (plane) => {
    const out = [];
    for (let at = 0; at < plane.length; at += 128) {
      const run = plane.subarray(at, Math.min(plane.length, at + 128));
      out.push(run.length - 1, ...run);
    }
    if (out.length % 2) out.push(0x80); // pad: a no-op packet
    return out;
  };
  const fragments = [0, 1, 2].map((k) => {
    const frame = raw.subarray(k * frameBytes, (k + 1) * frameBytes);
    const high = literal(frame.filter((_, i) => i % 2 === 1));
    const low = literal(frame.filter((_, i) => i % 2 === 0));
    const header = new Uint32Array(16);
    header[0] = 2;
    header[1] = 64;
    header[2] = 64 + high.length;
    return Uint8Array.from([...new Uint8Array(header.buffer), ...high, ...low]);
  });
  const dataset = document.dataset.map((e) => (e.tag === 0x7fe00010 ? { tag: e.tag, vr: "OB", value: { offsetTable: [], fragments } } : e));
  return wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.5", pixelDataElementOffset: null, fileMeta: [], dataset }, {});
}

const TRANSCODES = [
  ["native", "1.2.840.10008.1.2.1"],
  ["RLE", "1.2.840.10008.1.2.5"],
  ["JPEG-LS", "1.2.840.10008.1.2.4.80"],
  ["J2K", "1.2.840.10008.1.2.4.90"],
  ["HTJ2K", "1.2.840.10008.1.2.4.201"],
];

test("imageTexture equals the old export", async () => {
  for (const [name, ts] of TRANSCODES) {
    const bytes = name === "RLE" ? rleMultiframe() : F.transcodedMultiframe(wasm, ts);
    const { source, log } = openLogged([{ path: "MR/I1", bytes }]);
    await source.ready;
    for (const k of [0, 1, 2]) {
      const response = await source.wsRequest("studies.imageTexture", { ...MR, frameIndex: k });
      const old = textureOf(wasm.exportFrameTexture(bytes, { frameIndex: k, compression: "none" }));
      assert.equal(response.texture.compression, "none", name);
      assert.equal(response.frameIndex, k, name);
      assert.deepEqual(modalityOf(response), modalityOf(old), `${name} frame ${k}`);
    }
    assert.deepEqual(log.filter((j) => j.op === "frame").map((j) => j.msg.wholeReadMaxBytes), [1024 ** 3, 1024 ** 3, 1024 ** 3], name);
    assert.equal(source.stats.routes.wasm, 3, name);
    assert.deepEqual(Object.keys(source.stats.routes), ["imagedecoder", "bitmap", "wasm", "legacy"]);
    source.close();
  }
});

test("stack fans out per frame, requested frame first", async () => {
  const { source, log, frames } = await openLoggedAlpha({ workers: 1 });
  const stack = await source.wsRequest("studies.imageStackTexture", { ...MR, frameIndex: 2 });
  assert.deepEqual(frames(), [2, 1, 0]);
  assert.equal(stack.frameCount, 3);
  assert.equal(stack.dataBytes.length, 3 * 24 * 20 * 2);
  assert.equal(stack.texture.compression, "none");
  assert.ok(log.filter((j) => j.op === "frame").every((j) => j.msg.span && j.msg.pixel), "every layer from its span");
  // A slab: its first layer first.
  log.length = 0;
  await source.wsRequest("studies.imageStackTexture", { ...MR, frameStart: 1, frameCount: 2 });
  assert.deepEqual(frames(), [1, 2]);
  source.close();
});

test("texture cache: a stack or volume miss hands out its assembly uncopied; only a hit copies, from layers nobody holds", async () => {
  const { source } = await openLoggedAlpha({ workers: 1 });
  const requests = [
    ["studies.imageStackTexture", MR, 3 * 24 * 20 * 2],
    ["studies.mprVolumeTexture", { studyInstanceUID: F.STUDY_A1, seriesInstanceUID: A1(1) }, null],
  ];
  const slice = Uint8Array.prototype.slice;
  for (const [action, payload, size] of requests) {
    // Whole-payload copies made while answering (the old cache sliced every uncompressed answer, miss or hit).
    const copies = [];
    Uint8Array.prototype.slice = function (...args) {
      const out = slice.apply(this, args);
      copies.push(out.length);
      return out;
    };
    let first;
    try {
      first = await source.wsRequest(action, payload);
    } finally {
      Uint8Array.prototype.slice = slice;
    }
    const length = first.dataBytes.length;
    if (size != null) assert.equal(length, size, action);
    assert.ok(!copies.includes(length), `${action}: the miss copied its answer (${copies})`);
    const pristine = Buffer.from(first.dataBytes);
    // The viewer rebiases in place (study-store.js rebiasGpuStackTextureResponse): the cache must not see it.
    for (let i = 1; i < length; i += 2) first.dataBytes[i] ^= 0x80;
    const decodes = source.stats.decodes;
    const hit = await source.wsRequest(action, { ...payload, priority: "prefetch" });
    assert.equal(source.stats.decodes, decodes, `${action}: a hit`);
    assert.notEqual(hit.dataBytes.buffer, first.dataBytes.buffer);
    F.assertBytesEqual(Buffer.from(hit.dataBytes), pristine, `${action}: the hit is the original answer`);
    hit.dataBytes.fill(0);
    const again = await source.wsRequest(action, { ...payload, priority: "prefetch" });
    F.assertBytesEqual(Buffer.from(again.dataBytes), pristine, `${action}: each hit a fresh copy`);
    assert.deepEqual(again.texture, first.texture);
  }
  source.close();
});

test("cancelling a stack drops its queued frame jobs", async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { source, log } = await openLoggedAlpha({ workers: 1, gate: () => held });
  const promise = source.wsRequest("studies.imageStackTexture", MR);
  for (let i = 0; !log.some((j) => j.op === "frame"); i += 1) {
    if (i > 200) assert.fail("no frame job was queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(source._pool.pendingCount() >= 3);
  source.cancel([promise.requestId]);
  assert.equal(source._pool.pendingCount(), 0);
  await assert.rejects(promise, { code: "CANCELLED" });
  release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(log.filter((j) => j.op === "frame").length, 1, "the queued frames never ran");
  source.close();
});

test("imageTexture and stack share an in-flight frame", async () => {
  const { source, frames } = await openLoggedAlpha({ workers: 2 });
  const [image, stack] = await Promise.all([
    // A targetMaxDim the frame fits (24x20) is no different job.
    source.wsRequest("studies.imageTexture", { ...MR, frameIndex: 0, targetMaxDim: 512 }),
    source.wsRequest("studies.imageStackTexture", { ...MR, frameIndex: 0 }),
  ]);
  assert.equal(frames().filter((k) => k === 0).length, 1, "one frame job for frame 0");
  assert.deepEqual(frames().sort(), [0, 1, 2]);
  assert.deepEqual(modalityOf(image), modalityOf(textureOf(wasm.exportFrameTexture(bytesOf(A1("2.1")), { frameIndex: 0, compression: "none" }))));
  F.assertBytesEqual(Buffer.from(stack.dataBytes.subarray(0, 24 * 20 * 2)), Buffer.from(image.dataBytes), "bytes differ");
  // Cancelling one of two requests sharing a job leaves the other's answer coming.
  const a = source.wsRequest("studies.histogram", { ...MR, frameIndex: 1, binCount: 4 });
  const b = source.wsRequest("studies.histogram", { ...MR, frameIndex: 1, binCount: 4 });
  await Promise.resolve();
  await Promise.resolve();
  source.cancel([a.requestId]);
  await assert.rejects(a, { code: "CANCELLED" });
  assert.equal((await b).histograms[0].pixelCount, 24 * 20);
  source.close();
});

test("histogram unchanged", async () => {
  // Recorded from the whole-file histogram op before the frame op took it over.
  const MR_FRAME_1 = [{ frameIndex: 1, channel: null, binCount: 32, rangeMin: 9, rangeMax: 2999, binWidth: 93.4375, counts: [15, 15, 18, 21, 22, 15, 14, 14, 14, 15, 15, 14, 14, 14, 15, 14, 15, 14, 14, 14, 15, 15, 14, 14, 14, 15, 15, 14, 14, 14, 15, 15], pixelCount: 480, minValue: 9, maxValue: 2999, mean: 1459.75, stdDev: 877.6548889892123 }];
  const CT_1 = [{ frameIndex: 0, channel: null, binCount: 8, rangeMin: -1224, rangeMax: 1174, binWidth: 299.75, counts: [128, 129, 130, 129, 130, 129, 127, 122], pixelCount: 1024, minValue: -1224, maxValue: 1174, mean: -33.4375, stdDev: 687.2334000132342 }];
  const US = [
    { frameIndex: 0, channel: "red", binCount: 8, rangeMin: 0, rangeMax: 255, binWidth: 31.875, counts: [34, 34, 33, 32, 32, 32, 32, 27], pixelCount: 256, minValue: 0, maxValue: 250, mean: 123.37890625, stdDev: 72.77781486348509 },
    { frameIndex: 0, channel: "green", binCount: 8, rangeMin: 0, rangeMax: 255, binWidth: 31.875, counts: [34, 33, 34, 32, 32, 32, 32, 27], pixelCount: 256, minValue: 0, maxValue: 250, mean: 123.515625, stdDev: 72.63123729401403 },
    { frameIndex: 0, channel: "blue", binCount: 8, rangeMin: 0, rangeMax: 255, binWidth: 31.875, counts: [33, 34, 33, 33, 32, 32, 32, 27], pixelCount: 256, minValue: 0, maxValue: 250, mean: 123.65234375, stdDev: 72.49730756298358 },
  ];
  const { source, log } = await openLoggedAlpha();
  assert.deepEqual((await source.wsRequest("studies.histogram", { ...MR, frameIndex: 1, binCount: 32 })).histograms, MR_FRAME_1);
  assert.deepEqual((await source.wsRequest("studies.histogram", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.1"), binCount: 8 })).histograms, CT_1);
  assert.deepEqual((await source.wsRequest("studies.histogram", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("3.1"), binCount: 8 })).histograms, US);
  assert.ok(log.filter((j) => j.op !== "header").every((j) => j.op === "frame" && j.msg.output === "pixels"));
  source.close();
});

test("no whole read for a multi-frame encapsulated file", async () => {
  const bytes = F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.201");
  const { source, log } = openLogged([{ path: "MR/I1", bytes }], { workers: 2, env: { readWhole: () => assert.fail("a whole-file read") }, wholeReadMaxBytes: 1000 });
  await source.ready;
  const image = await source.wsRequest("studies.imageTexture", { ...MR, frameIndex: 1 });
  assert.deepEqual(modalityOf(image), modalityOf(textureOf(wasm.exportFrameTexture(bytes, { frameIndex: 1, compression: "none" }))));
  const stack = await source.wsRequest("studies.imageStackTexture", MR);
  assert.equal(stack.frameCount, 3);
  const histogram = await source.wsRequest("studies.histogram", MR);
  assert.equal(histogram.histograms.length, 3);
  const rendered = await source.wsRequest("studies.render", { ...MR, frameIndex: 2, format: "png" });
  assert.equal(rendered.mimeType, "image/png");
  const render = log.find((j) => j.op === "render").msg;
  assert.deepEqual([render.frameIndex, render.span.length, render.wholeReadMaxBytes], [2, 2, 1000]);
  // The render of the frame as its own object is the whole file's render of that frame.
  const whole = wasm.renderFrame(bytes, { ...render.options, frameIndex: 2 });
  F.assertBytesEqual(Buffer.from(rendered.dataBytes), Buffer.from(whole.data), "bytes differ");
  source.close();
});

test("a stale span is re-indexed once", async () => {
  const C = await import(path.join(__dirname, "../src/core/index/frame-index-cache.js"));
  const backend = C.memoryBackend();
  const cache = C.createFrameIndexCache({ backend });
  const bytes = F.transcodedMultiframe(wasm, "1.2.840.10008.1.2.4.201");
  const { source, log } = openLogged([{ path: "MR/I1", bytes }], { frameIndexCache: cache });
  await source.ready;
  await cache.idle();
  const [key] = await backend.keys();
  assert.equal((await cache.get(key)).method, "bot");
  const instance = source._index.studies.get(F.STUDY_A1).instances[0];
  const good = instance.frameIndex;
  const shifted = (index) => ({ ...index, spans: Float64Array.from(index.spans, (v, i) => (i % 2 === 0 ? v + 2 : v)) });
  instance.frameIndex = shifted(good);
  const headers = () => log.filter((j) => j.op === "header");
  const before = headers().length;
  const response = await source.wsRequest("studies.imageTexture", { ...MR, frameIndex: 1 });
  assert.deepEqual(modalityOf(response), modalityOf(textureOf(wasm.exportFrameTexture(bytes, { frameIndex: 1, compression: "none" }))));
  assert.equal(headers().length, before + 1, "the header op ran once more");
  const again = headers()[before].msg;
  assert.deepEqual([again.useOffsetTables, again.ignoreCache, again.items.length, again.items[0].cachedIndex], [false, true, 1, undefined]);
  assert.equal(instance.frameIndex.method, "scan");
  assert.deepEqual(Array.from(instance.frameIndex.spans), Array.from(good.spans));
  await cache.idle();
  assert.equal((await cache.get(key)).method, "scan", "the cache entry is replaced");
  // Once per file: a span gone stale again is not re-indexed a second time.
  instance.frameIndex = shifted(instance.frameIndex);
  await assert.rejects(source.wsRequest("studies.imageTexture", { ...MR, frameIndex: 2 }), { code: "FRAME_SPAN_INVALID" });
  assert.equal(headers().length, before + 1);
  source.close();
});

// ---- volumes and mixed-rescale stacks, frame by frame (phase 3, Task 8) ---------------------------------------------

const HTJ2K = "1.2.840.10008.1.2.4.201";
const noWholeRead = { readWhole: () => assert.fail("a whole-file read") };
const ops = (log) => log.map((j) => j.op).filter((op) => op !== "header" && op !== "version");
const enhancedPayload = (e, extra = {}) => ({ studyInstanceUID: e.study, seriesInstanceUID: e.series, ...extra });

test("volume from an HTJ2K multi-frame without a whole read", async () => {
  const e = F.enhancedVolume(wasm, { frames: 32, rows: 64, cols: 64, ts: HTJ2K });
  const { source, log } = openLogged([e], { workers: 2, env: noWholeRead });
  await source.ready;
  const response = await source.wsRequest("studies.mprVolumeTexture", enhancedPayload(e));
  const expected = textureOf(wasm.exportVolumeTexture([e.bytes], { compression: "none" }));
  assert.deepEqual(modalityOf(response), modalityOf(expected));
  assert.deepEqual(response.texture, expected.texture);
  assert.equal(response.volumeBuilt, true);
  assert.equal(source.stats.wholeReads, 0);
  // The plan, then one frame job per slice (stored values, no targetMaxDim); assembled on the page.
  assert.deepEqual(ops(log), ["volumePlan", ...Array(32).fill("frame")]);
  const plan = log.find((j) => j.op === "volumePlan").msg;
  assert.ok(plan.files[0].pixelDataOffset > 0);
  assert.ok(log.filter((j) => j.op === "frame").every((j) => j.msg.output === "pixels" && j.msg.span && j.msg.targetMaxDim === undefined));
  assert.equal(source.stats.routes.wasm, 32);
  source.close();
});

test("mixed-rescale volume and stack", async () => {
  const e = F.enhancedVolume(wasm, { frames: 12, rows: 32, cols: 32, ts: HTJ2K, slopes: [1, 2] });
  const { source, log } = openLogged([e], { workers: 2, env: noWholeRead });
  await source.ready;
  const volume = await source.wsRequest("studies.mprVolumeTexture", enhancedPayload(e));
  const expectedVolume = textureOf(wasm.exportVolumeTexture([e.bytes], { compression: "none" }));
  assert.deepEqual(volume.texture, expectedVolume.texture);
  F.assertBytesEqual(Buffer.from(volume.dataBytes), Buffer.from(expectedVolume.dataBytes), "bytes differ");
  assert.ok(ops(log).includes("stackPack"));
  assert.equal(log.find((j) => j.op === "stackPack").msg.contentKind, "volume");
  log.length = 0;
  const stack = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: e.study, sopInstanceUID: e.sop });
  const expectedStack = textureOf(wasm.exportFrameStackTexture([{ source: e.bytes, frameIndices: Array.from({ length: 12 }, (_, k) => k) }], { compression: "none" }));
  assert.equal(stack.frameCount, 12);
  assert.deepEqual(stack.texture, expectedStack.texture);
  F.assertBytesEqual(Buffer.from(stack.dataBytes), Buffer.from(expectedStack.dataBytes), "bytes differ");
  assert.equal(log.find((j) => j.op === "stackPack").msg.contentKind, "framestack");
  assert.equal(source.stats.wholeReads, 0);
  source.close();
  // Two single-frame MR images, RescaleSlope 1 and 2: the stack too.
  const mixed = F.mixedSlopeStack(wasm);
  const m = W.createWasmSource({ files: mixed.map((f) => new F.MemFile(f.bytes, f.path)), workers: 1, createWorker: inProcessWorker(), frameIndexCache: false, wholeReadMaxBytes: 1000 });
  await m.ready;
  const pair = await m.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_MIXED, sopInstanceUIDs: mixed.map((f) => f.sop) });
  const expectedPair = textureOf(wasm.exportFrameStackTexture(mixed.map((f) => ({ source: f.bytes })), { compression: "none" }));
  assert.deepEqual(pair.texture, expectedPair.texture);
  F.assertBytesEqual(Buffer.from(pair.dataBytes), Buffer.from(expectedPair.dataBytes), "bytes differ");
  m.close();
});

test("downsampled volume", async () => {
  const e = F.enhancedVolume(wasm, { frames: 32, rows: 64, cols: 64, ts: HTJ2K });
  const { source, log } = openLogged([e], { workers: 2, env: noWholeRead });
  await source.ready;
  const response = await source.wsRequest("studies.mprVolumeTexture", enhancedPayload(e, { targetMaxDim: 32 }));
  const expected = textureOf(wasm.exportVolumeTexture([e.bytes], { compression: "none", targetMaxDim: 32 }));
  assert.deepEqual(response.texture, expected.texture);
  F.assertBytesEqual(Buffer.from(response.dataBytes), Buffer.from(expected.dataBytes), "bytes differ");
  assert.equal(response.texture.downsampled, true);
  const finish = log.find((j) => j.op === "volumeFinish").msg;
  assert.equal(finish.targetMaxDim, 32);
  // A gantry tilt is desheared the same way.
  const tilted = F.enhancedVolume(wasm, { frames: 12, rows: 32, cols: 32, tilt: 20 });
  const t = openLogged([tilted], { env: noWholeRead });
  await t.source.ready;
  const desheared = await t.source.wsRequest("studies.mprVolumeTexture", enhancedPayload(tilted));
  const expectedTilt = textureOf(wasm.exportVolumeTexture([tilted.bytes], { compression: "none" }));
  assert.deepEqual(desheared.texture, expectedTilt.texture);
  F.assertBytesEqual(Buffer.from(desheared.dataBytes), Buffer.from(expectedTilt.dataBytes), "bytes differ");
  assert.ok(ops(t.log).includes("volumeFinish"));
  t.source.close();
  source.close();
});

test("volume over maxVolumeBytes", async () => {
  const e = F.enhancedVolume(wasm, { frames: 12, rows: 32, cols: 32 });
  // Stored samples: 24 KiB; under that is too small.
  const { source, log } = openLogged([e], { maxVolumeBytes: 12 * 32 * 32 * 2 - 1 });
  await source.ready;
  await assert.rejects(source.wsRequest("studies.mprVolumeTexture", enhancedPayload(e)), { code: "VOLUME_UNSUPPORTED" });
  assert.deepEqual(ops(log), [], "refused before any decode");
  source.close();
  // Enough for the stored samples, not for the f32 volume a downsample needs.
  const f = openLogged([e], { maxVolumeBytes: 12 * 32 * 32 * 2 });
  await f.source.ready;
  assert.equal((await f.source.wsRequest("studies.mprVolumeTexture", enhancedPayload(e))).texture.depth, 12);
  await assert.rejects(f.source.wsRequest("studies.mprVolumeTexture", enhancedPayload(e, { targetMaxDim: 16 })), { code: "VOLUME_UNSUPPORTED" });
  f.source.close();
});

test("a no-meta series still builds a volume", async () => {
  // Study A1's three CT slices (positions z = 2.5 k), each without its File Meta: no frame index.
  const cts = [1, 2, 3].map((i) => files.find((f) => f.sop === A1(`1.${i}`)));
  const { source, log } = openLogged(cts.map((f) => ({ path: f.path, bytes: F.stripMeta(f.bytes) })));
  const { patients } = await source.ready;
  if (!source.selectedPatientKey) source.selectPatient(patients[0].patientKey);
  const response = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: F.STUDY_A1, seriesInstanceUID: A1(1) });
  const expected = textureOf(wasm.exportVolumeTexture(cts.map((f) => f.bytes), { compression: "none", windowCenter: 40, windowWidth: 400 }));
  assert.deepEqual(modalityOf(response), modalityOf(expected));
  assert.deepEqual(withoutRescale(response.texture), withoutRescale(expected.texture));
  assert.ok(log.find((j) => j.op === "volumePlan").msg.files.every((f) => f.pixelDataOffset === null));
  assert.equal(source.stats.routes.legacy, 3);
  // Each slice's file is read whole twice: once for its header (volumePlan), once for its pixels (the no-span frame op).
  assert.equal(source.stats.wholeReads, 2 * 3);
  source.close();
});

// ---- carried from Task 7's review ------------------------------------------------------------------------------------

test("colour stacks are counted at RGBA8: the source's estimate and the page's slab planner", async () => {
  const ss = require("../src/viewer/study-store.js");
  const source = await openAlpha();
  assert.equal(source.colorTextureBytesPerPixel, 4);
  // One 16x16 RGB US layer: 768 bytes at RGB8, 1024 as the frame op gives it.
  const US = { studyInstanceUID: F.STUDY_A1, sopInstanceUIDs: [A1("3.1")] };
  await assert.rejects(source.wsRequest("studies.imageStackTexture", { ...US, maxStackBytes: 16 * 16 * 3 }), { code: "GPU_VOLUME_TOO_LARGE" });
  const stack = await source.wsRequest("studies.imageStackTexture", { ...US, maxStackBytes: 16 * 16 * 4 });
  assert.equal(stack.dataBytes.length, 16 * 16 * 4);
  source.close();
  // The page's planner counts what its source says (render-server's RGB8 otherwise).
  const settings = { slabBytes: 4000, minStackBytes: 0 };
  const store = (src) => new ss.StudyStore({ wsReady: true, wsRequest: async () => ({}), ...src }, { headless: true });
  store({ colorTextureBytesPerPixel: 4 });
  assert.equal(ss.stackColorBytesPerPixel(), 4);
  assert.deepEqual([ss.planFrameStackSlabs(10, 10, 30, true, settings, 1e9).frameBytes, ss.planFrameStackSlabs(10, 10, 30, true, settings, 1e9).slabFrames], [400, 10]);
  assert.equal(ss.planFrameStackSlabs(10, 10, 30, false, settings, 1e9).frameBytes, 200);
  store({});
  assert.equal(ss.stackColorBytesPerPixel(), 3);
  assert.equal(ss.planFrameStackSlabs(10, 10, 30, true, settings, 1e9).frameBytes, 300);
});

test("a stack of uint16 and int16 layers is packed, not refused", async () => {
  const mixed = F.mixedSlopeStack(wasm, { slopes: [1, 1], signed: [false, true] });
  const { source, log } = openLogged(mixed);
  await source.ready;
  const stack = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_MIXED, sopInstanceUIDs: mixed.map((f) => f.sop) });
  const expected = textureOf(wasm.exportFrameStackTexture(mixed.map((f) => ({ source: f.bytes })), { compression: "none" }));
  assert.deepEqual(stack.texture, expected.texture);
  F.assertBytesEqual(Buffer.from(stack.dataBytes), Buffer.from(expected.dataBytes), "bytes differ");
  assert.deepEqual(ops(log), ["frame", "frame", "stackPack"]);
  assert.equal(log.find((j) => j.op === "stackPack").msg.layers.signed.join(), "false,true");
  source.close();
});

test("a legacy layer joins the stack's per-frame path: no second pass", async () => {
  // Study A1's CT series with its middle slice stripped of File Meta (no frame index: the no-span, legacy route).
  const cts = [1, 2, 3].map((i) => files.find((f) => f.sop === A1(`1.${i}`)));
  const { source, log } = openLogged(cts.map((f, i) => ({ path: f.path, bytes: i === 1 ? F.stripMeta(f.bytes) : f.bytes })));
  const { patients } = await source.ready;
  if (!source.selectedPatientKey) source.selectPatient(patients[0].patientKey);
  const sops = cts.map((f) => f.sop);
  const stack = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUIDs: sops });
  const expected = textureOf(wasm.exportFrameStackTexture(cts.map((f) => ({ source: f.bytes })), { compression: "none", windowCenter: 40, windowWidth: 400 }));
  assert.deepEqual(modalityOf(stack), modalityOf(expected));
  assert.deepEqual(ops(log), ["frame", "frame", "frame", "stackPack"], "one frame job per layer, then the pack (the legacy layer's samples are its export's)");
  assert.deepEqual([source.stats.routes.legacy, source.stats.routes.wasm, source.stats.wholeReads], [1, 2, 1]);
  source.close();
});

test("pool: a queued job's priority can be raised", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const order = [];
  const pool = Pool.createDecodePool({
    workers: 1,
    createWorker: () =>
      Worker.createInProcessWorker({
        async handle(op, msg) {
          if (op === "capabilities") return { result: {} };
          if (msg.tag === "block") await gate;
          order.push(msg.tag);
          return { result: msg.tag };
        },
      }),
  });
  await pool.started;
  const block = pool.run("x", { tag: "block" }, { priority: "texture" });
  const background = pool.run("x", { tag: "background" }, { priority: "background" });
  const texture = pool.run("x", { tag: "texture" }, { priority: "texture" });
  assert.equal(pool.raise(background.jobId, "interactive"), true);
  assert.equal(pool.raise(background.jobId, "prefetch"), false, "never lowered");
  assert.equal(pool.raise(block.jobId, "interactive"), false, "a running job stays as it is");
  assert.equal(pool.raise(9999, "interactive"), false);
  assert.equal(pool.pendingCount((job) => job.priority === "interactive"), 1);
  release();
  await Promise.all([block, background, texture]);
  assert.deepEqual(order, ["block", "background", "texture"]);
  pool.terminate();
});

test("the displayed frame joining a background stack layer raises its job", async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { source, log } = await openLoggedAlpha({ workers: 1, gate: () => held });
  const stack = source.wsRequest("studies.imageStackTexture", { ...MR, frameIndex: 0, priority: "background" });
  for (let i = 0; !log.some((j) => j.op === "frame"); i += 1) {
    if (i > 200) assert.fail("no frame job was queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(source._pool.pendingCount((job) => job.priority === "background"), 3);
  const image = source.wsRequest("studies.imageTexture", { ...MR, frameIndex: 2, priority: "interactive" });
  for (let i = 0; source._pool.pendingCount((job) => job.priority === "interactive") === 0; i += 1) {
    if (i > 200) assert.fail("the shared job was not raised");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(source._pool.pendingCount((job) => job.priority === "background"), 2);
  release();
  await Promise.all([stack, image]);
  // Frame 0 was running; frame 2 (raised) ran before frame 1.
  assert.deepEqual(log.filter((j) => j.op === "frame").map((j) => j.msg.frameIndex), [0, 2, 1]);
  source.close();
});

test("histogram: the legacy route's grey values and its RGB8 colour", async () => {
  // Study A1's CT and RGB US without File Meta: no frame index, so the no-span legacy route (exportFrameTexture /
  // exportFrameTextureRgb, RGB8). Their histograms equal the with-meta files' (the wasm route's).
  const pick = (sop) => files.find((f) => f.sop === sop);
  const { source: withMeta } = await openLoggedAlpha();
  const asked = [
    { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.1"), binCount: 8 },
    { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("3.1"), binCount: 8 },
    { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("3.1"), binCount: 4, minValue: 10, maxValue: 200 },
  ];
  const expected = [];
  for (const payload of asked) expected.push((await withMeta.wsRequest("studies.histogram", payload)).histograms);
  withMeta.close();
  const { source, log } = openLogged([A1("1.1"), A1("3.1")].map((sop) => ({ path: pick(sop).path, bytes: F.stripMeta(pick(sop).bytes) })));
  const { patients } = await source.ready;
  if (!source.selectedPatientKey) source.selectPatient(patients[0].patientKey);
  for (let i = 0; i < asked.length; i += 1) assert.deepEqual((await source.wsRequest("studies.histogram", asked[i])).histograms, expected[i], JSON.stringify(asked[i]));
  assert.equal(source.stats.routes.legacy, 3);
  const results = log.filter((j) => j.op === "frame");
  assert.ok(results.every((j) => j.msg.span === null && j.msg.output === "pixels"));
  source.close();
});

// ---- slides: studies.wsiLayout and studies.wsiTile ----------------------------------------------------------------------------

// A source over the in-memory slide files (patient selected), as the viewer opens a slide folder.
async function openSlide(slideFiles) {
  const source = open({ files: slideFiles.map((f) => new F.MemFile(f.bytes, f.name)) });
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  return source;
}
const slideSeriesOf = async (source, studyUid) => (await source.wsRequest("studies.metadata", { studyInstanceUID: studyUid })).metadata.series[0];
const slideLayoutOf = async (source) => {
  const series = await slideSeriesOf(source, F.SLIDE_STUDY);
  return { series, ...(await source.wsRequest("studies.wsiLayout", { studyInstanceUID: F.SLIDE_STUDY, seriesInstanceUID: series.SeriesInstanceUID })) };
};

test("studies.wsiLayout describes a slide series from headers and studies.wsiTile decodes one tile", async () => {
  const slide = F.syntheticSlide(wasm, { columns: 1024, rows: 768, tile: 256, levels: [1, 4], extras: ["LABEL", "OVERVIEW"] });
  const source = await openSlide(slide);
  assert.ok(source.capabilities.includes("wsi"));
  assert.ok(source.can("wsi"));
  const { layout, sopByInputIndex } = await slideLayoutOf(source);
  assert.deepEqual(layout.levels.map((l) => l.level.totalColumns), [1024, 256]);
  assert.deepEqual(layout.levels[0].tiles, { kind: "full", tilesAcross: 4, tilesDown: 3, frameOrder: layout.levels[0].tiles.frameOrder });
  assert.deepEqual(layout.extras.map((e) => e.kind), ["LABEL", "OVERVIEW"]);
  // inputIndex says which instance a level or extra is: sopByInputIndex maps it back.
  for (const entry of [...layout.levels.map((l) => l.level), ...layout.extras]) assert.equal(sopByInputIndex[entry.inputIndex], entry.sopInstanceUid);
  const base = layout.levels[0].level.sopInstanceUid;
  const tile = await source.wsRequest("studies.wsiTile", { studyInstanceUID: F.SLIDE_STUDY, sopInstanceUID: base, frameIndex: 5 });
  assert.equal(tile.texture.width, 256);
  assert.equal(tile.frameIndex, 5);
  assert.deepEqual(F.tileColour(tile), F.slideTileColour(0, 1, 1)); // frame 5 = column 1, row 1
  const coarse = layout.levels[1].level.sopInstanceUid;
  assert.deepEqual(F.tileColour(await source.wsRequest("studies.wsiTile", { studyInstanceUID: F.SLIDE_STUDY, sopInstanceUID: coarse, frameIndex: 0 })), F.slideTileColour(1, 0, 0));
  source.close();
});

test("studies.wsiLayout is cached per series (one worker op, also for concurrent first calls) and refused for a series or tile that is not there", async () => {
  const slide = F.syntheticSlide(wasm, { columns: 512, rows: 512, tile: 256, levels: [1, 2] });
  const { source, log } = openLogged(slide.map((f) => ({ path: f.name, bytes: f.bytes })));
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  const layoutOps = () => log.filter((j) => j.op === "wsiLayout").length;
  const series = await slideSeriesOf(source, F.SLIDE_STUDY);
  const ask = () => source.wsRequest("studies.wsiLayout", { studyInstanceUID: F.SLIDE_STUDY, seriesInstanceUID: series.SeriesInstanceUID });
  const [first, joined] = await Promise.all([ask(), ask()]);
  assert.equal(layoutOps(), 1, "concurrent first calls share one op");
  assert.equal(joined.layout, first.layout);
  assert.equal((await ask()).layout, first.layout);
  assert.equal(layoutOps(), 1, "the later call is answered from the cache");
  // A cancelled first caller leaves the other one its answer.
  const other = openLogged(slide.map((f) => ({ path: f.name, bytes: f.bytes })));
  const o = other.source;
  o.selectPatient((await o.ready).patients[0].patientKey);
  const askOther = () => o.wsRequest("studies.wsiLayout", { studyInstanceUID: F.SLIDE_STUDY, seriesInstanceUID: series.SeriesInstanceUID });
  const a = askOther();
  const b = askOther();
  const aRejected = assert.rejects(a, { code: "CANCELLED" });
  o.cancel([a.requestId]);
  await aRejected;
  assert.equal((await b).layout.levels.length, 2);
  o.close();
  await assert.rejects(source.wsRequest("studies.wsiLayout", { studyInstanceUID: F.SLIDE_STUDY, seriesInstanceUID: "9.9.9" }), /series is not present/);
  await assert.rejects(source.wsRequest("studies.wsiLayout", { studyInstanceUID: F.SLIDE_STUDY }), /Missing/);
  const base = first.layout.levels[0].level.sopInstanceUid;
  for (const frameIndex of [-1, 4, 1.5, "x"]) {
    await assert.rejects(source.wsRequest("studies.wsiTile", { studyInstanceUID: F.SLIDE_STUDY, sopInstanceUID: base, frameIndex }), { code: "LOCAL_FRAME_OUT_OF_RANGE" }, String(frameIndex));
  }
  source.close();
});

test("an interactive studies.wsiLayout joining a queued background one raises its job", async () => {
  const slide = F.syntheticSlide(wasm, { columns: 512, rows: 512, tile: 256, levels: [1, 2] });
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { source, log } = openLogged(slide.map((f) => ({ path: f.name, bytes: f.bytes })), { gate: () => held });
  source.selectPatient((await source.ready).patients[0].patientKey);
  const series = await slideSeriesOf(source, F.SLIDE_STUDY);
  // The one worker is busy with a tile (frame jobs wait on the gate), so the layout job stays queued.
  const busy = source.wsRequest("studies.wsiTile", { studyInstanceUID: F.SLIDE_STUDY, sopInstanceUID: series.instances[0].SOPInstanceUID, frameIndex: 0 });
  for (let i = 0; !log.some((j) => j.op === "frame"); i += 1) {
    if (i > 200) assert.fail("no frame job started");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const ask = (extra) => source.wsRequest("studies.wsiLayout", { studyInstanceUID: F.SLIDE_STUDY, seriesInstanceUID: series.SeriesInstanceUID, ...extra });
  const background = ask({ priority: "background" });
  for (let i = 0; source._pool.pendingCount((job) => job.priority === "background") === 0; i += 1) {
    if (i > 200) assert.fail("the background layout job was not queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const interactive = ask();
  for (let i = 0; source._pool.pendingCount((job) => job.priority === "interactive") === 0; i += 1) {
    if (i > 200) assert.fail("the joined layout job was not raised");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(source._pool.pendingCount((job) => job.priority === "background"), 0);
  release();
  const [, a, b] = await Promise.all([busy, background, interactive]);
  assert.equal(a.layout, b.layout, "one layout job, shared");
  assert.equal(log.filter((j) => j.op === "wsiLayout").length, 1);
  source.close();
});

test("the worker's wsiLayout refuses files it can't describe as one slide with WSI_LAYOUT_INVALID", async () => {
  const files = ["wsi.dcm", "wsi_synth/pyramid_l0_jpeg.dcm"].map((name, i) => ({ id: `f${i}`, readable: { kind: "bytes", bytes: F.repoFile(name) }, pixelDataOffset: null }));
  await assert.rejects(frameHandler().handle("wsiLayout", { files }), { code: "WSI_LAYOUT_INVALID" });
  // A thrown value that isn't an Error (a string) still comes back as WSI_LAYOUT_INVALID with its text, not as a
  // TypeError from setting a code on a primitive.
  const primitive = frameHandler({ wasm: { ...wasm, describeWsiLayout() { throw "no slide here"; } } });
  await assert.rejects(primitive.handle("wsiLayout", { files: [files[0]] }), { code: "WSI_LAYOUT_INVALID", message: "no slide here" });
  const one = await frameHandler().handle("wsiLayout", { files: [files[0]] });
  assert.equal(one.result.wholeRead, true);
  assert.ok(one.result.levels.length >= 1);
});

test("studies.wsiLayout and studies.wsiTile of a sparse, two-path, two-plane slide with a THUMBNAIL and a skewed level", async () => {
  const slide = F.syntheticSlide(wasm, { columns: 768, rows: 512, tile: 256, levels: [1, 2, 4], thumbnail: true, opticalPaths: 2, focalPlanes: 2, sparseHoles: [[1, 0]], aspectSkew: { level: 2, rows: 100 }, objectiveLensPower: 20, pixelSpacingMm: 0.00025 });
  const source = await openSlide(slide);
  const { layout, sopByInputIndex } = await slideLayoutOf(source);
  assert.deepEqual(layout.opticalPaths.map((p) => [p.identifier, p.objectiveLensPower ?? null]), [["1", 20], ["2", 20]]);
  assert.equal(layout.opticalPaths[1].description, "Second path");
  const [base, half, quarter, thumb] = layout.levels;
  assert.equal(base.level.dimensionOrganization, "TILED_SPARSE");
  assert.equal(base.tiles.kind, "sparse");
  // 3 x 2 cells less the hole, for 2 planes and 2 paths.
  assert.equal(base.tiles.frames.length, 5 * 2 * 2);
  assert.ok(!base.tiles.frames.some((f) => f.columnPx === 256 && f.rowPx === 0));
  assert.deepEqual(base.level.pixelSpacingMm, [0.00025, 0.00025]);
  assert.deepEqual(half.level.pixelSpacingMm, [0.0005, 0.0005]);
  assert.equal(half.tiles.kind, "full");
  assert.equal(half.level.focalPlanes, 2);
  assert.equal(half.level.opticalPaths, 2);
  assert.equal(quarter.level.totalRows, 100);
  assert.ok(Math.abs(quarter.level.pixelSpacingMm[0] / quarter.level.pixelSpacingMm[1] - 512 / 100 / 4) < 1e-6, "per-axis spacing");
  assert.equal(thumb.level.imageType[2], "THUMBNAIL");
  assert.equal(thumb.level.numberOfFrames, 1);
  const tileOf = async (level, frameIndex) => F.tileColour(await source.wsRequest("studies.wsiTile", { studyInstanceUID: F.SLIDE_STUDY, sopInstanceUID: level.level.sopInstanceUid, frameIndex }));
  // Sparse: the frame says which tile it is (path 2, plane 1, cell (2, 1)).
  const frame = base.tiles.frames.find((f) => f.opticalPath === 1 && f.focalPlane === 1 && f.columnPx === 512 && f.rowPx === 256);
  assert.deepEqual(await tileOf(base, frame.frame), F.slideTileColour(0, 2, 1, 1, 1));
  // Full: ((path * planes + plane) * down + row) * across + column.
  assert.deepEqual(await tileOf(half, ((1 * 2 + 1) * 1 + 0) * 2 + 1), F.slideTileColour(1, 1, 0, 1, 1));
  assert.deepEqual(await tileOf(thumb, 0), F.slideTileColour(3, 0, 0));
  assert.equal(sopByInputIndex.length, 4);
  source.close();
});

test("a cancelled studies.wsiTile rejects with the cancelled error and drops its decode job", async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const slide = F.syntheticSlide(wasm, { columns: 1024, rows: 768, tile: 256, levels: [1] });
  const { source, log, frames } = openLogged(slide.map((f) => ({ path: f.name, bytes: f.bytes })), { gate: () => held });
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  const { series } = await slideLayoutOf(source);
  const sop = series.instances[0].SOPInstanceUID;
  const ask = (frameIndex) => source.wsRequest("studies.wsiTile", { studyInstanceUID: F.SLIDE_STUDY, sopInstanceUID: sop, frameIndex });
  // The pool's one worker holds tile 0; tile 1 waits in the queue and is cancelled there.
  const running = ask(0);
  const queued = ask(1);
  const rejected = assert.rejects(queued, { code: "CANCELLED" });
  for (let i = 0; i < 100 && frames().length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  source.cancel([queued.requestId]);
  await rejected;
  release();
  assert.deepEqual(F.tileColour(await running), F.slideTileColour(0, 0, 0));
  assert.deepEqual(frames(), [0], "the cancelled tile never reached the worker");
  assert.equal(source._frameJobs.size, 0);
  assert.equal(source._inflight.size, 0);
  // Cancelled before it started: nothing is queued at all.
  const early = ask(2);
  source.cancel([early.requestId]);
  await assert.rejects(early, { code: "CANCELLED" });
  assert.deepEqual(F.tileColour(await ask(3)), F.slideTileColour(0, 3, 0));
  assert.deepEqual(frames(), [0, 3]);
  assert.ok(log.every((j) => j.op !== "frame" || j.msg.icc === "apply"));
  source.close();
});

test("studies.wsiTile applies the optical path's ICC profile exactly once: it equals the lone-frame route's bytes", async () => {
  const bytes = F.repoFile("wsi.dcm");
  const source = await openSlide([{ name: "wsi.dcm", bytes }]);
  const [study] = source.studies();
  const series = await slideSeriesOf(source, study.studyUid);
  const sop = series.instances[0].SOPInstanceUID;
  const tile = await source.wsRequest("studies.wsiTile", { studyInstanceUID: study.studyUid, sopInstanceUID: sop, frameIndex: 0 });
  // The whole-file texture export of the same frame: the optical path's profile applied in one pass.
  const want = Worker.toTextureResponse(wasm.exportFrameTextureRgb(bytes, { frameIndex: 0, compression: "none" }));
  assert.deepEqual(tile.texture, want.texture);
  F.assertBytesEqual(tile.dataBytes, want.dataBytes, "wsiTile vs exportFrameTextureRgb");
  // (studies.imageTexture refuses this JPEG colour slide for the passthrough route; wsiTile has no such refusal.)
  await assert.rejects(source.wsRequest("studies.imageTexture", { studyInstanceUID: study.studyUid, sopInstanceUID: sop, frameIndex: 0 }), { code: "COLOR_PASSTHROUGH_ELIGIBLE" });
  // The profile does something here (else equality proves nothing): the frame with icc "ignore" is another picture, and a second
  // pass of the profile over the applied one would be a third.
  const ignored = (await frameHandler().handle("frame", frameJob(bytes, 0, { icc: "ignore" }).msg)).result;
  assert.ok(Buffer.compare(Buffer.from(ignored.dataBytes), Buffer.from(tile.dataBytes)) !== 0, "the profile changes this frame's colours");
  source.close();
});

test("frame jobs for the same frame with another icc mode are not shared", async () => {
  const bytes = F.repoFile("wsi.dcm");
  const source = await openSlide([{ name: "wsi.dcm", bytes }]);
  const record = [...source._index.studies.values()][0].instances[0];
  const entry = () => ({ id: "t", priority: "texture", jobs: [], cancelled: false });
  const [applied, ignored] = await Promise.all([source._frame(entry(), { id: record.id }, 0, { icc: "apply" }), source._frame(entry(), { id: record.id }, 0, { icc: "ignore" })]);
  assert.equal(source.stats.decodes, 2, "two jobs, not one shared");
  assert.notEqual(applied, ignored);
  source.close();
});

test("concurrent studies.wsiTile requests for one tile share a decode but each gets its own bytes; one cancel leaves the other, both drop the job", async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const slide = F.syntheticSlide(wasm, { columns: 1024, rows: 768, tile: 256, levels: [1] });
  const { source, frames } = openLogged(slide.map((f) => ({ path: f.name, bytes: f.bytes })), { gate: () => held });
  source.selectPatient((await source.ready).patients[0].patientKey);
  const { series } = await slideLayoutOf(source);
  const sop = series.instances[0].SOPInstanceUID;
  const ask = (frameIndex) => source.wsRequest("studies.wsiTile", { studyInstanceUID: F.SLIDE_STUDY, sopInstanceUID: sop, frameIndex });
  const waitFor = async (n) => {
    for (let i = 0; i < 100 && frames().length < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const blocker = ask(0); // the pool's one worker holds it
  await waitFor(1);
  // Tile 5 twice: one job, queued. Cancel one holder; the other still gets its tile.
  const x = ask(5);
  const y = ask(5);
  const xRejected = assert.rejects(x, { code: "CANCELLED" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  source.cancel([x.requestId]);
  await xRejected;
  // Tile 6 twice, both cancelled: the job is dropped before it reaches the worker.
  const p = ask(6);
  const q = ask(6);
  const rejected = [assert.rejects(p, { code: "CANCELLED" }), assert.rejects(q, { code: "CANCELLED" })];
  await new Promise((resolve) => setTimeout(resolve, 5));
  source.cancel([p.requestId, q.requestId]);
  await Promise.all(rejected);
  release();
  await blocker;
  assert.deepEqual(F.tileColour(await y), F.slideTileColour(0, 1, 1));
  assert.deepEqual(frames(), [0, 5]);
  assert.equal(source._frameJobs.size, 0);
  assert.equal(source._inflight.size, 0);
  // Two live holders: one decode, two separate buffers with the same bytes.
  const [m, n] = await Promise.all([ask(7), ask(7)]);
  assert.deepEqual(frames(), [0, 5, 7]);
  assert.equal(m.texture.compression, "none");
  assert.notEqual(m.dataBytes, n.dataBytes);
  assert.notEqual(m.dataBytes.buffer, n.dataBytes.buffer);
  F.assertBytesEqual(m.dataBytes, n.dataBytes, "same tile");
  m.dataBytes.fill(0);
  assert.deepEqual(F.tileColour(n), F.slideTileColour(0, 3, 1));
  source.close();
});

test("a cached slide layout is not answered once another patient is selected", async () => {
  const slide = F.syntheticSlide(wasm, { columns: 512, rows: 512, tile: 256, levels: [1, 2] });
  const source = open({ files: [...files.map((f) => new F.MemFile(f.bytes, f.path)), ...slide.map((f) => new F.MemFile(f.bytes, f.name))] });
  const { patients } = await source.ready;
  source.selectPatient(patients.find((p) => p.id === "SYN-SLIDE").patientKey);
  const series = await slideSeriesOf(source, F.SLIDE_STUDY);
  const ask = () => source.wsRequest("studies.wsiLayout", { studyInstanceUID: F.SLIDE_STUDY, seriesInstanceUID: series.SeriesInstanceUID });
  assert.equal((await ask()).layout.levels.length, 2);
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  await assert.rejects(ask(), { code: "LOCAL_STUDY_NOT_FOUND" });
  source.close();
});
