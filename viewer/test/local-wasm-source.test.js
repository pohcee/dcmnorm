// WasmSource (#1512, js/viewer/local/wasm-source.js): the viewer's source actions answered from local files with
// dcmnorm-wasm, in the shapes render-server answers them (ws/study-service.js), with viewer-core's rules. The decode
// worker's logic runs in-process here through the same handler module (decode-worker.js createDecodeHandler) the module
// worker wraps; the pool, priorities and the texture LRU are the browser's own.
//
// dcmnorm-wasm is the vendored copy the decode worker loads (fixtures.mjs loadWasm, from DCMNORM_WASM_MODULE); its
// texture export (pohcee/dcmnorm#87, dcmnorm-wasm >= 0.25.0) answers the texture tests.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const LOCAL = path.join(__dirname, "../app/js/viewer/local");
let wasm, F, W, Worker, Pool, Lru, VC, files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  Pool = await import(path.join(LOCAL, "decode-pool.js"));
  Lru = await import(path.join(LOCAL, "texture-lru.js"));
  VC = (await import(path.join(__dirname, "../app/js/vendor/viewer-core/index.js"))).default;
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

// ---- the source's surface -----------------------------------------------------------------------------------------

test("SBStudySource.wasm: kind 'wasm', the local capabilities, neutral transport members, ready on index", async () => {
  const { SBStudySource } = require("../app/js/viewer/study-source.js");
  globalThis.SBWasmStudySource = W;
  const source = SBStudySource.wasm({ files: files.map((f) => new F.MemFile(f.bytes, f.path)), createWorker: inProcessWorker() });
  assert.equal(source.kind, "wasm");
  for (const cap of ["metadata", "render", "imageTexture", "imageStackTexture", "mprVolumeTexture", "pdf", "histogram", "textureFirst"]) assert.equal(source.can(cap), true, cap);
  for (const cap of ["mprReformat", "movie", "register", "warm", "server", "nonsense"]) assert.equal(source.can(cap), false, cap);
  assert.equal(SBStudySource.can(source, "server"), false);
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
  delete globalThis.SBWasmStudySource;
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
  assert.deepEqual(Buffer.from(response.dataBytes).subarray(0, F.PDF.length), Buffer.from(F.PDF));
  await assert.rejects(source.wsRequest("studies.pdf", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.1") }), /not a DICOM PDF/);
  source.close();
});

test("a video instance: LOCAL_UNSUPPORTED_VIDEO, and the rest of the study still opens", async () => {
  const source = await openAlpha();
  const payload = { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("4.1") };
  for (const action of ["studies.render", "studies.imageTexture", "studies.imageStackTexture", "studies.histogram"]) {
    await assert.rejects(source.wsRequest(action, payload), { code: "LOCAL_UNSUPPORTED_VIDEO" }, action);
  }
  const ok = await source.wsRequest("studies.render", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.2") });
  assert.ok(ok.dataBytes.length > 0);
  source.close();
});

test("a file over maxInMemoryBytes for an action that reads it whole: LOCAL_FILE_TOO_LARGE", async () => {
  const source = await openAlpha({ maxInMemoryBytes: 1000 });
  await assert.rejects(source.wsRequest("studies.render", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("1.1") }), { code: "LOCAL_FILE_TOO_LARGE" });
  await assert.rejects(source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1") }), { code: "LOCAL_FILE_TOO_LARGE" });
  source.close();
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
  const expected = textureOf(wasm.exportFrameTexture(bytesOf(A1("1.2")), { frameIndex: 0, compression: "gzip", windowCenter: 40, windowWidth: 400 }));
  assert.deepEqual(response.texture, expected.texture);
  assert.deepEqual(Buffer.from(response.dataBytes), Buffer.from(expected.dataBytes));
  assert.equal(response.texture.compression, "gzip");
  assert.equal(response.sopInstanceUID, A1("1.2"));
  assert.equal(response.seriesInstanceUID, A1(1));
  assert.equal(response.frameIndex, 0);
  source.close();
});

test("studies.imageTexture (RGB US): exportFrameTextureRgb; frame of a multi-frame MR: that frame", async () => {
  const source = await openAlpha();
  const color = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("3.1") });
  const expectedColor = textureOf(wasm.exportFrameTextureRgb(bytesOf(A1("3.1")), { frameIndex: 0, compression: "gzip" }));
  assert.deepEqual(color.texture, expectedColor.texture);
  assert.deepEqual(Buffer.from(color.dataBytes), Buffer.from(expectedColor.dataBytes));
  const frame = await source.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1"), frameIndex: 2 });
  const expectedFrame = textureOf(wasm.exportFrameTexture(bytesOf(A1("2.1")), { frameIndex: 2, compression: "gzip" }));
  assert.equal(frame.frameIndex, 2);
  assert.deepEqual(frame.texture, expectedFrame.texture);
  assert.deepEqual(Buffer.from(frame.dataBytes), Buffer.from(expectedFrame.dataBytes));
  source.close();
});

test("studies.imageStackTexture: a multi-frame instance, a slab of it, and a series by SOP list", async () => {
  const source = await openAlpha();
  const mf = bytesOf(A1("2.1"));
  const whole = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1") });
  const expectedWhole = textureOf(wasm.exportFrameStackTexture([{ source: mf, frameIndices: [0, 1, 2] }], { compression: "gzip" }));
  assert.equal(whole.frameCount, 3);
  assert.deepEqual(whole.texture, expectedWhole.texture);
  assert.deepEqual(Buffer.from(whole.dataBytes), Buffer.from(expectedWhole.dataBytes));

  const slab = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1"), frameStart: 1, frameCount: 2 });
  const expectedSlab = textureOf(wasm.exportFrameStackTexture([{ source: mf, frameIndices: [1, 2] }], { compression: "gzip" }));
  assert.deepEqual([slab.frameStart, slab.frameCount, slab.totalFrames], [1, 2, 3]);
  assert.deepEqual(slab.texture, expectedSlab.texture);
  await assert.rejects(source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUID: A1("2.1"), frameStart: 2, frameCount: 2 }), { code: "STACK_SLAB_INVALID" });

  const sops = [A1("1.3"), A1("1.1")];
  const series = await source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUIDs: sops });
  const expectedSeries = textureOf(wasm.exportFrameStackTexture(sops.map((sop) => ({ source: bytesOf(sop) })), { compression: "gzip", windowCenter: 40, windowWidth: 400 }));
  assert.equal(series.seriesInstanceUID, A1(1));
  assert.deepEqual(series.texture, expectedSeries.texture);
  assert.deepEqual(Buffer.from(series.dataBytes), Buffer.from(expectedSeries.dataBytes));
  await assert.rejects(source.wsRequest("studies.imageStackTexture", { studyInstanceUID: F.STUDY_A1, sopInstanceUIDs: [A1("1.1"), A1("2.1")] }), { code: "FRAME_DIMENSION_MISMATCH" });
  source.close();
});

test("studies.mprVolumeTexture: exactly exportVolumeTexture over the series' files; one image is VOLUME_UNSUPPORTED", async () => {
  const source = await openAlpha();
  const response = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: F.STUDY_A1, seriesInstanceUID: A1(1) });
  const sops = [A1("1.1"), A1("1.2"), A1("1.3")];
  const expected = textureOf(wasm.exportVolumeTexture(sops.map(bytesOf), { compression: "gzip", windowCenter: 40, windowWidth: 400 }));
  assert.deepEqual(response.texture, expected.texture);
  assert.deepEqual(Buffer.from(response.dataBytes), Buffer.from(expected.dataBytes));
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
  assert.deepEqual(Buffer.from(second.dataBytes), Buffer.from(first.dataBytes));
  source.close();
});

// ---- pool and LRU ---------------------------------------------------------------------------------------------------

test("pool size: min(hardwareConcurrency - 1, 4), at least 1", () => {
  assert.equal(Pool.defaultWorkerCount(8), 4);
  assert.equal(Pool.defaultWorkerCount(3), 2);
  assert.equal(Pool.defaultWorkerCount(1), 1);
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
