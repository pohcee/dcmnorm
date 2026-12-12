// WasmSource (docs/local-viewer.md section 2): the viewer's StudySource over local files. It answers the source actions
// the local viewer offers from files the user opened, with dcmnorm-wasm in decode workers, in the shapes render-server answers
// them (render-server ws/study-service.js + studies-handler.js), so the viewer's decoders take them unchanged:
//   studies.metadata           {studyInstanceUID, metadata, fromCache, generatedAt}  (viewer-core buildStudyMetadata)
//   studies.render             {mimeType, dataBytes, ..., width, height, windowCenter, windowWidth, passthrough: false}
//   studies.pdf                {mimeType: "application/pdf", dataBytes, ...}
//   studies.imageTexture       {texture: TextureMeta, dataBytes, sopInstanceUID, seriesInstanceUID, frameIndex}
//   studies.imageStackTexture  {texture, dataBytes, frameCount, frameStart?, totalFrames?, seriesInstanceUID?}  (slabs as today)
//   studies.mprVolumeTexture   {texture, dataBytes, seriesInstanceUID, volumeBuilt, volumeBuildMs}
//   studies.histogram          {histograms: [dcmnorm FrameHistogram]}
//   studies.cancel, ping       no-ops (cancel drops the named requests)
// Which instance goes to which tier (colour passthrough, overlays, frame-stack limits, slabs, default window, texture size)
// is viewer-core's rule (src/core/viewer-core, the same module render-server requires); the pixels are dcmnorm's texture
// export (no JS texture packing). Texture payloads are gzip (TextureMeta.compression), as render-server sends them.
//
// Local errors (error.code): LOCAL_UNSUPPORTED_VIDEO (an MPEG-2/4 or HEVC instance: no decode in the browser),
// LOCAL_FILE_TOO_LARGE (a file over maxInMemoryBytes, default 1 GiB, for an action that reads it whole; a single-frame
// texture reads only the header and the frame), LOCAL_PATIENT_NOT_SELECTED / LOCAL_STUDY_NOT_FOUND / LOCAL_PATIENT_NOT_FOUND,
// LOCAL_UNSUPPORTED_ACTION; and render-server's own (GPU_VOLUME_TOO_LARGE, STACK_SLAB_INVALID, VOLUME_UNSUPPORTED,
// FRAME_DIMENSION_MISMATCH, FRAME_STACK_MIXED, COLOR_PASSTHROUGH_ELIGIBLE, CANCELLED).
//
// Memory only: decoded textures live in an LRU (texture-lru.js); nothing is written to OPFS, IndexedDB or a cache.
// A volume too large for one wasm heap (maxVolumeBytes of f32 voxels, default 1 GiB) is VOLUME_UNSUPPORTED, as render-server
// does over DV_VOLUME_MAX_MB: the viewer then uses its frame-stack / per-image tiers.
//
// Loaded as a module script; registers globalThis.DVWasmStudySource, which DVStudySource.wasm(opts) (study-source.js) uses.

import viewerCore from "../viewer-core/index.js";
import { FileListProvider } from "../providers/index.js";
import { indexFiles, summarize, studySummary, DEFAULT_MAX_IN_MEMORY_BYTES } from "../index/file-index.js";
import { createDecodePool } from "./decode-pool.js";
import { createTextureLru } from "./texture-lru.js";
import { readRange } from "../providers/worker-readable.js";

const VC = viewerCore;

// textureFirst: the files are here, so the viewer draws each stored image from its texture first and only (no
// lossy render before it, no lossy prefetch); a remote source never has it (study-source.js DV_LOCAL_ONLY_CAPABILITIES).
export const LOCAL_CAPABILITIES = Object.freeze(["metadata", "render", "imageTexture", "imageStackTexture", "mprVolumeTexture", "pdf", "histogram", "textureFirst", "addObjects"]);

// The interactive actions (render-server's RenderSocket.INTERACTIVE_ACTIONS).
const INTERACTIVE_ACTIONS = Object.freeze(["studies.render", "studies.pdf", "studies.histogram", "studies.mprReformat"]);
// render-server studies-handler.js DEFAULT_PRIORITY.
const DEFAULT_PRIORITY = Object.freeze({
  "studies.render": "interactive",
  "studies.pdf": "interactive",
  "studies.histogram": "interactive",
  "studies.imageTexture": "texture",
  "studies.imageStackTexture": "texture",
  "studies.mprVolumeTexture": "texture",
});

// MPEG-2, MPEG-4 AVC/H.264 and HEVC/H.265: dcmnorm decodes them with ffmpeg, which the browser has not.
export const VIDEO_TRANSFER_SYNTAXES = Object.freeze(
  new Set([
    "1.2.840.10008.1.2.4.100", "1.2.840.10008.1.2.4.100.1", "1.2.840.10008.1.2.4.101", "1.2.840.10008.1.2.4.101.1",
    "1.2.840.10008.1.2.4.102", "1.2.840.10008.1.2.4.102.1", "1.2.840.10008.1.2.4.103", "1.2.840.10008.1.2.4.103.1",
    "1.2.840.10008.1.2.4.104", "1.2.840.10008.1.2.4.104.1", "1.2.840.10008.1.2.4.105", "1.2.840.10008.1.2.4.105.1",
    "1.2.840.10008.1.2.4.106", "1.2.840.10008.1.2.4.106.1", "1.2.840.10008.1.2.4.107", "1.2.840.10008.1.2.4.108",
  ])
);

// What the ready frame says about slabs (render-server's defaults, DV_STACK_SLAB_MB / DV_STACK_SLAB_MIN_MB).
const STACK_SLAB_MIN_STACK_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_VOLUME_BYTES = 1024 ** 3;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// render-server study-service.js's request helpers (transport, not rendering rules).
function clampDimension(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.max(64, Math.min(Math.round(numeric), 4096));
}

function clampFrameIndex(value, frameCount) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  const rounded = Math.floor(numeric);
  if (rounded < 0) return 0;
  if (rounded >= frameCount) return Math.max(0, frameCount - 1);
  return rounded;
}

function fitDimensionsToViewport(sourceWidth, sourceHeight, viewportWidth, viewportHeight) {
  const sw = Math.max(1, Math.round(Number(sourceWidth) || 0));
  const sh = Math.max(1, Math.round(Number(sourceHeight) || 0));
  const vw = Math.max(64, Math.round(Number(viewportWidth) || 0));
  const vh = Math.max(64, Math.round(Number(viewportHeight) || 0));
  const scale = Math.min(vw / sw, vh / sh);
  return { width: Math.max(64, Math.min(vw, Math.round(sw * scale))), height: Math.max(64, Math.min(vh, Math.round(sh * scale))) };
}

function parseBulkDataUri(uri) {
  if (typeof uri !== "string" || !uri.length) return null;
  const params = new URLSearchParams(uri.includes("?") ? uri.slice(uri.indexOf("?") + 1) : uri);
  const offset = Number(params.get("offset"));
  const length = Number(params.get("length"));
  return Number.isFinite(offset) && Number.isFinite(length) && offset >= 0 && length > 0 ? { offset, length } : null;
}

// render-server's sliceFrameStackSources: the sources of layers start .. start+count-1.
function sliceFrameStackSources(sources, start, count) {
  const out = [];
  let layer = 0;
  const end = start + count;
  for (const source of sources) {
    const indices = source.frameIndices || null;
    const layers = indices ? indices.length : 1;
    const from = Math.max(start, layer);
    const to = Math.min(end, layer + layers);
    if (from < to) out.push(indices ? { file: source.file, frameIndices: indices.slice(from - layer, to - layer) } : { file: source.file });
    layer += layers;
    if (layer >= end) break;
  }
  return out;
}

const frameCountOf = (metadata) => Math.max(1, Math.floor(Number(metadata && metadata.NumberOfFrames) || 1));
const studyUidOf = (payload) => String(payload.studyInstanceUID || payload.studyUid || "").trim();

function moduleWorkerFactory(opts) {
  return () => {
    const worker = new Worker(new URL("./decode-worker.js", import.meta.url), { type: "module" });
    worker.postMessage({ op: "init", ...(opts.wasmModuleUrl ? { wasmModuleUrl: opts.wasmModuleUrl } : {}), ...(opts.wasmModule ? { wasmModule: opts.wasmModule } : {}) });
    return worker;
  };
}

export class WasmStudySource {
  static isInteractiveRequest(action, payload) {
    if (!INTERACTIVE_ACTIONS.includes(action)) return false;
    const priority = payload && typeof payload === "object" ? payload.priority : undefined;
    return priority == null || priority === "interactive";
  }

  /**
   * opts: provider (a StudyFileProvider, spec section 5.1: src/core/providers/), or files (File[] with webkitRelativePath |
   * FileSystemDirectoryHandle | one .zip/.tar/.tgz File, wrapped by providerFor) with paths? (a dropped folder's paths);
   * signal? (aborts the listing); workers?, maxInMemoryBytes? (1 GiB), maxVolumeBytes? (1 GiB of f32 voxels), textureCacheBytes?,
   * compression? ("gzip"), createWorker? (tests), wasmModuleUrl? / wasmModule? (the worker's dcmnorm-wasm).
   */
  constructor(opts = {}) {
    this.kind = "wasm";
    this.capabilities = LOCAL_CAPABILITIES;
    this.wsReady = true;
    this.requestCount = 0;
    this.lastRequestId = null;
    this.bytesReceived = 0;
    this.pingLatencySamplesMs = [];
    this.stackSlabBytes = VC.DEFAULT_STACK_SLAB_TARGET_BYTES;
    this.stackSlabMinBytes = STACK_SLAB_MIN_STACK_BYTES;
    this.stats = { decodes: 0 };
    this.maxInMemoryBytes = Number(opts.maxInMemoryBytes) > 0 ? Number(opts.maxInMemoryBytes) : DEFAULT_MAX_IN_MEMORY_BYTES;
    this.maxVolumeBytes = Number(opts.maxVolumeBytes) > 0 ? Number(opts.maxVolumeBytes) : DEFAULT_MAX_VOLUME_BYTES;
    this.compression = opts.compression === "none" ? "none" : "gzip";
    this._listeners = new Map();
    this._observers = [];
    this._pending = new Map();
    this._seq = 0;
    this._index = null;
    this._patient = null;
    this._loaded = new Map();
    this._readyFired = false;
    this._lru = createTextureLru({ maxBytes: opts.textureCacheBytes });
    // close() stops a listing still running (and a caller's own signal does too).
    this._abort = new AbortController();
    if (opts.signal) {
      if (opts.signal.aborted) this._abort.abort();
      else opts.signal.addEventListener("abort", () => this._abort.abort(), { once: true });
    }
    this._pool = createDecodePool({ workers: opts.workers, createWorker: opts.createWorker || moduleWorkerFactory(opts) });
    this.ready = this._build(opts);
    this.ready.then(
      () => {
        this._readyFired = true;
        this._emit("ready");
      },
      () => {}
    );
  }

  async _readHeaders(items) {
    const chunks = [];
    for (let i = 0; i < items.length; i += 32) chunks.push(items.slice(i, i + 32));
    const results = await Promise.all(chunks.map((chunk) => this._pool.run("header", { items: chunk, maxInMemoryBytes: this.maxInMemoryBytes }, { priority: "interactive" })));
    return results.flat();
  }

  async _build(opts) {
    this._index = await indexFiles(opts.provider || opts.files, { readHeaders: (items) => this._readHeaders(items), paths: opts.paths, signal: this._abort.signal, progress: (event) => this._emit("progress", event) });
    if (this._index.patients.length === 1) this._patient = this._index.patients[0];
    return summarize(this._index);
  }

  /**
   * Adds saved objects (StoredObject: {bytes, suggestedPath, sopInstanceUid}) to the open patient's studies, indexed by the
   * same header pass as the opened files. A SOP already present, or an object of another patient or study, is skipped.
   * -> {added: [sopInstanceUid], skipped: [{sopInstanceUid, reason: "present" | "other_study" | "duplicate"}], failed: [{sopInstanceUid, reason}]}
   * (failed: an object the header pass could not index: truncated | unparseable | missing_uids | not_dicom ...).
   */
  async addObjects(objects) {
    const index = this._requireIndex();
    const list = (objects || []).filter((o) => o && o.bytes);
    if (!list.length) return { added: [], skipped: [], failed: [] };
    const run = (this._addRun = (this._addRun || 0) + 1);
    const paths = list.map((o, i) => `added-${run}-${i}/${o.suggestedPath || `${o.sopInstanceUid || i}.dcm`}`);
    const fresh = await indexFiles(new FileListProvider(list.map((o) => new Blob([o.bytes])), { paths }), { readHeaders: (items) => this._readHeaders(items), signal: this._abort.signal });
    const known = new Set();
    for (const study of index.studies.values()) for (const inst of study.instances) known.add(inst.sop);
    const added = [];
    const skipped = [];
    const failed = [];
    const seen = new Set();
    const objectOf = (path) => list[Number(/^added-\d+-(\d+)\//.exec(path)[1])];
    const sopOf = (path) => objectOf(path).sopInstanceUid || "";
    for (const [studyUid, study] of fresh.studies) {
      const open = index.studies.get(studyUid);
      const mine = open && this._patient && open.patientKey === this._patient.patientKey && study.patientKey === open.patientKey;
      const merged = mine ? this._mergeIndex(open, study, run, known) : [];
      if (merged.length) this._loaded.delete(studyUid);
      for (const inst of study.instances) {
        seen.add(inst.path);
        if (merged.includes(inst.sop)) added.push(inst.sop);
        else skipped.push({ sopInstanceUid: inst.sop, reason: mine ? "present" : "other_study" });
      }
    }
    for (const bad of fresh.unreadable) {
      seen.add(bad.path);
      failed.push({ sopInstanceUid: sopOf(bad.path), reason: bad.reason });
    }
    // Never listed by the header pass: the same SOP twice in one batch (the index kept the first), else not DICOM at all.
    const indexed = new Set([...added, ...skipped.map((x) => x.sopInstanceUid)]);
    paths.forEach((path, i) => {
      if (seen.has(path)) return;
      const sop = list[i].sopInstanceUid || "";
      if (sop && indexed.has(sop)) skipped.push({ sopInstanceUid: sop, reason: "duplicate" });
      else failed.push({ sopInstanceUid: sop, reason: "not_dicom" });
    });
    return { added, skipped, failed };
  }

  // Appends `study`'s instances to `open`, ids re-keyed `added-<run>-<id>` (paths are `added-<run>-<i>/...`): never colliding with the open index.
  _mergeIndex(open, study, run, known) {
    const added = [];
    for (const inst of study.instances) {
      if (known.has(inst.sop)) continue;
      const id = `added-${run}-${inst.id}`;
      open.instances.push({ ...inst, id });
      this._index.files.set(id, inst.readable);
      for (const m of study.modalities) open.modalities.add(m);
      known.add(inst.sop);
      added.push(inst.sop);
    }
    return added;
  }

  // ---- the StudySource surface ----------------------------------------------------------------------------------------

  can(capability) {
    return this.capabilities.includes(capability);
  }

  isInteractiveRequest(action, payload) {
    return WasmStudySource.isInteractiveRequest(action, payload);
  }

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event).push(fn);
    // "ready" fires once, also for a listener added after the index finished.
    if (event === "ready" && this._readyFired) setTimeout(() => this._call(fn), 0);
  }

  _call(fn, ...args) {
    try {
      fn(...args);
    } catch (error) {
      console.error("[wasm-source] listener threw", error);
    }
  }

  _emit(event, ...args) {
    for (const fn of this._listeners.get(event) || []) this._call(fn, ...args);
  }

  onRequestComplete(fn) {
    this._observers.push(fn);
  }

  hasPendingInteractive() {
    return [...this._pending.values()].some((entry) => entry.interactive);
  }

  connect() {
    return Promise.resolve();
  }

  teardownForUnload() {}

  watchActivity() {}

  unwatchActivity() {}

  getAveragePingLatencyMs() {
    return null;
  }

  /** Stops the workers and drops every decoded texture (the page leaves local mode). */
  close() {
    this._abort.abort();
    this._pool.terminate();
    this._lru.clear();
    this._loaded.clear();
  }

  // ---- patients and studies -------------------------------------------------------------------------------------------

  _requireIndex() {
    if (!this._index) throw coded("LOCAL_NOT_READY", "the local files are still being read");
    return this._index;
  }

  /** Chooses the patient whose studies `studies.metadata` answers; the others of that patient are the priors. */
  selectPatient(patientKey) {
    const patient = this._requireIndex().patients.find((p) => p.patientKey === patientKey);
    if (!patient) throw coded("LOCAL_PATIENT_NOT_FOUND", "no such patient in the opened files");
    this._patient = patient;
  }

  get selectedPatientKey() {
    return this._patient ? this._patient.patientKey : null;
  }

  /** The selected patient's studies, newest first (the chooser's summary). */
  studies() {
    const index = this._requireIndex();
    return this._patient ? this._patient.studies.map((uid) => studySummary(index.studies.get(uid))) : [];
  }

  /** The selected patient's other studies. */
  priors(studyUid) {
    return this.studies().filter((s) => s.studyUid !== studyUid);
  }

  _study(studyUid) {
    const index = this._requireIndex();
    if (!studyUid) throw new Error("Missing studyInstanceUID");
    if (!this._patient) throw coded("LOCAL_PATIENT_NOT_SELECTED", "choose a patient first");
    const study = index.studies.get(studyUid);
    if (!study || study.patientKey !== this._patient.patientKey) throw coded("LOCAL_STUDY_NOT_FOUND", "the study is not in the opened files");
    return study;
  }

  _load(studyUid) {
    const study = this._study(studyUid);
    const hit = this._loaded.get(studyUid);
    if (hit) return { ...hit, fromCache: true };
    // render-server's row order: the study directory's `<sop>.dcm` files, sorted.
    const instances = study.instances.slice().sort((a, b) => (`${a.sop}.dcm` < `${b.sop}.dcm` ? -1 : `${a.sop}.dcm` > `${b.sop}.dcm` ? 1 : 0));
    const metadata = VC.buildStudyMetadata(studyUid, instances.map((i) => ({ filePath: i.path, metadata: i.metadata })));
    const loaded = { metadata, bySop: VC.indexInstancesBySop(metadata), files: new Map(instances.map((i) => [i.path, i])), generatedAt: Date.now() };
    this._loaded.set(studyUid, loaded);
    return { ...loaded, fromCache: false };
  }

  _file(loaded, filePath) {
    const i = loaded.files.get(filePath);
    if (!i) throw new Error("Cached file path not found for this instance");
    return { id: i.id, readable: i.readable, size: i.size, frames: i.frames };
  }

  _instance(payload) {
    const studyUid = studyUidOf(payload);
    const sopUid = String(payload.sopInstanceUID || "").trim();
    if (!studyUid || !sopUid) throw new Error("Missing studyInstanceUID or sopInstanceUID");
    const loaded = this._load(studyUid);
    const instance = loaded.bySop.get(sopUid);
    if (!instance) throw new Error("Requested SOP instance is not present in study metadata");
    return { studyUid, sopUid, loaded, instance, file: this._file(loaded, instance.filePath) };
  }

  _checkDecodable(instance, sopUid) {
    const ts = String((instance.metadata && instance.metadata.TransferSyntaxUID) || "").trim();
    if (VIDEO_TRANSFER_SYNTAXES.has(ts)) throw coded("LOCAL_UNSUPPORTED_VIDEO", `SOP instance ${sopUid} is video (${ts}), which the local viewer can't decode`);
  }

  _checkInMemory(file) {
    if (file.size > this.maxInMemoryBytes) throw coded("LOCAL_FILE_TOO_LARGE", `a ${file.size}-byte file is too large to open here (limit ${this.maxInMemoryBytes} bytes)`);
  }

  // ---- requests ---------------------------------------------------------------------------------------------------------

  wsRequest(action, payload = {}) {
    this._seq += 1;
    const id = `local-${this._seq}`;
    this.requestCount += 1;
    this.lastRequestId = id;
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    const priority = (payload && payload.priority) || DEFAULT_PRIORITY[action] || "texture";
    const entry = { id, action, priority, interactive: this.isInteractiveRequest(action, payload), jobs: [], cancelled: false, reject: null };
    const promise = new Promise((resolve, reject) => {
      entry.reject = reject;
      this._run(entry, action, payload || {}).then(
        (response) => !entry.cancelled && resolve(response),
        (error) => !entry.cancelled && reject(error)
      );
    });
    promise.requestId = id;
    this._pending.set(id, entry);
    const done = () => this._pending.delete(id);
    promise.then(
      (response) => {
        done();
        const bytes = response && response.dataBytes instanceof Uint8Array ? response.dataBytes.length : 0;
        this.bytesReceived += bytes;
        this._observe({ action, payload, ok: true, response, bytes, ms: this._elapsed(startedAt) });
      },
      (error) => {
        done();
        this._observe({ action, payload, ok: false, response: null, bytes: 0, ms: this._elapsed(startedAt), errorCode: error && error.code ? error.code : null });
      }
    );
    return promise;
  }

  _elapsed(startedAt) {
    return (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt;
  }

  _observe(info) {
    for (const fn of this._observers) this._call(fn, info);
  }

  cancel(ids) {
    for (const id of (ids || []).filter(Boolean)) {
      const entry = this._pending.get(id);
      if (!entry || entry.cancelled) continue;
      entry.cancelled = true;
      for (const jobId of entry.jobs) this._pool.cancel(jobId);
      entry.reject(coded("CANCELLED", "Request cancelled by the client before it finished"));
    }
  }

  _job(entry, op, msg, { affinity } = {}) {
    if (entry.cancelled) throw coded("CANCELLED", "Request cancelled by the client before it finished");
    const promise = this._pool.run(op, msg, { priority: entry.priority, affinity });
    entry.jobs.push(promise.jobId);
    this.stats.decodes += 1;
    return promise;
  }

  async _run(entry, action, payload) {
    // Let wsRequest return (and a cancel arrive) before any work starts.
    await Promise.resolve();
    if (action === "ping") return {};
    if (action === "studies.cancel") {
      this.cancel(Array.isArray(payload.ids) ? payload.ids : []);
      return {};
    }
    const handler = {
      "studies.metadata": this._metadata,
      "studies.render": this._render,
      "studies.pdf": this._pdf,
      "studies.imageTexture": this._imageTexture,
      "studies.imageStackTexture": this._imageStackTexture,
      "studies.mprVolumeTexture": this._volumeTexture,
      "studies.histogram": this._histogram,
    }[action];
    if (!handler) throw coded("LOCAL_UNSUPPORTED_ACTION", `${action} is not available for local files`);
    await this.ready;
    return handler.call(this, entry, payload);
  }

  // A texture response from the LRU or the worker. A cached one is shared, so an uncompressed payload (which the viewer may
  // rebias in place) is handed out as a copy.
  async _texture(entry, key, produce) {
    const cached = this._lru.get(key);
    const out = cached || (await produce());
    if (!cached) this._lru.set(key, out, (out.dataBytes && out.dataBytes.length) || 0);
    const dataBytes = out.texture && out.texture.compression === "none" ? out.dataBytes.slice() : out.dataBytes;
    return { ...out, texture: { ...out.texture }, dataBytes };
  }

  async _metadata(entry, payload) {
    const studyUid = studyUidOf(payload);
    const loaded = this._load(studyUid);
    return { studyInstanceUID: studyUid, metadata: loaded.metadata, fromCache: loaded.fromCache, generatedAt: loaded.generatedAt };
  }

  // render-server renderInstance (the classic tier). dcmnorm-wasm has no JPEG passthrough: passthrough is always false.
  async _render(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    if (!VC.isRenderableImageInstance(instance)) {
      if (VC.isPdfInstance(instance)) throw new Error("Selected SOP instance is a DICOM PDF and cannot be rendered as an image");
      throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
    }
    this._checkDecodable(instance, sopUid);
    this._checkInMemory(file);
    const format = String(payload.format || "jpeg").toLowerCase() === "png" ? "png" : "jpeg";
    const numberOfFrames = frameCountOf(instance.metadata);
    const frameIndex = clampFrameIndex(payload.frameIndex, numberOfFrames);
    const { width, height } = fitDimensionsToViewport(
      instance.metadata.Columns,
      instance.metadata.Rows,
      clampDimension(payload.viewportWidth ?? payload.width, 1024),
      clampDimension(payload.viewportHeight ?? payload.height, 1024)
    );
    let windowCenter = VC.parseOptionalFiniteNumber(payload.windowCenter);
    let windowWidth = VC.parseOptionalFiniteNumber(payload.windowWidth);
    if (payload.autoLevel !== false && windowCenter == null && windowWidth == null && instance.metadata.WindowCenter != null && instance.metadata.WindowWidth != null) {
      windowCenter = VC.parseOptionalFiniteNumber(instance.metadata.WindowCenter);
      windowWidth = VC.parseOptionalFiniteNumber(instance.metadata.WindowWidth);
    }
    const startedAt = Date.now();
    const rendered = await this._job(
      entry,
      "render",
      { file, options: { format, outputWidth: width, outputHeight: height, frameIndex, ...(windowCenter != null && windowWidth != null ? { windowCenter, windowWidth } : {}) } },
      { affinity: numberOfFrames > 1 ? file.id : undefined }
    );
    return {
      mimeType: rendered.mimeType,
      dataBytes: rendered.dataBytes,
      studyInstanceUID: studyUid,
      sopInstanceUID: sopUid,
      seriesInstanceUID: instance.seriesUid,
      frameIndex,
      numberOfFrames,
      width,
      height,
      windowCenter,
      windowWidth,
      overlays: [],
      selectedOverlayIndex: null,
      passthrough: false,
      fromCache: false,
      renderMs: Date.now() - startedAt,
    };
  }

  async _pdf(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    if (!VC.isPdfInstance(instance)) throw new Error("Selected SOP instance is not a DICOM PDF document");
    const encapsulated = instance.metadata.EncapsulatedDocument;
    let bytes = null;
    if (encapsulated && typeof encapsulated.InlineBinary === "string" && encapsulated.InlineBinary.length > 0) {
      const binary = atob(encapsulated.InlineBinary);
      bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    } else {
      const ref = encapsulated && parseBulkDataUri(encapsulated.BulkDataURI);
      if (ref) bytes = await readRange(file.readable, ref.offset, ref.length);
    }
    if (!bytes || !bytes.length) throw new Error("Failed to extract PDF from instance (no EncapsulatedDocument bulk data available)");
    return { mimeType: "application/pdf", dataBytes: bytes, studyInstanceUID: studyUid, sopInstanceUID: sopUid };
  }

  // render-server exportImageTexture.
  async _imageTexture(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    this._checkDecodable(instance, sopUid);
    if (!VC.isRenderableImageInstance(instance)) throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
    const numberOfFrames = frameCountOf(instance.metadata);
    const frameIndex = clampFrameIndex(payload.frameIndex, numberOfFrames);
    const targetMaxDim = VC.resolveTextureMaxDim(payload);
    const color = VC.isColorInstance(instance.metadata);
    if (color && VC.isColorPassthroughEligible(instance.metadata)) {
      throw coded("COLOR_PASSTHROUGH_ELIGIBLE", `SOP instance ${sopUid} is JPEG-Baseline color with no overlay - it belongs to the renderInstance passthrough path, not the GPU texture pipeline`);
    }
    const window = color ? {} : VC.resolveDefaultWindowOptions(payload, instance.metadata);
    const key = JSON.stringify(["image", studyUid, sopUid, frameIndex, targetMaxDim ?? null, window]);
    const out = await this._texture(entry, key, () =>
      this._job(entry, "frameTexture", { file, frameIndex, color, targetMaxDim, window, compression: this.compression }, { affinity: numberOfFrames > 1 ? file.id : undefined })
    );
    return { studyInstanceUID: studyUid, sopInstanceUID: sopUid, seriesInstanceUID: instance.seriesUid, frameIndex, ...out };
  }

  // render-server exportFrameStackTexture + _exportFrameStackTextureUncached.
  async _imageStackTexture(entry, payload) {
    const studyUid = studyUidOf(payload);
    if (!studyUid) throw new Error("Missing studyInstanceUID");
    const loaded = this._load(studyUid);
    const { bySop } = loaded;
    const slabOpts = { slabTargetBytes: this.stackSlabBytes };
    const slab = VC.resolveSlabRange(payload);
    const limit = VC.resolveMaxStackBytes(payload);
    const estimate = VC.estimateFrameStackSize(bySop, payload);
    if (slab && estimate) VC.checkSlabRange(slab, estimate.frameCount, estimate.bytes / estimate.frameCount, limit, slabOpts);
    else if (estimate && estimate.bytes > limit) throw VC.frameStackTooLargeError(estimate.frameCount, estimate.cols, estimate.rows, limit);

    const sopInstanceUIDs = Array.isArray(payload.sopInstanceUIDs) && payload.sopInstanceUIDs.length > 0 ? payload.sopInstanceUIDs.map(String) : null;
    let sources;
    let seriesInstanceUID = null;
    let representative;
    let affinity;
    if (sopInstanceUIDs) {
      sources = [];
      let first = null;
      for (const sopUid of sopInstanceUIDs) {
        const instance = bySop.get(sopUid);
        if (!instance) throw new Error(`Requested SOP instance ${sopUid} is not present in study metadata`);
        if (!VC.isRenderableImageInstance(instance)) throw new Error(`SOP instance ${sopUid} is not image-renderable (missing pixel data)`);
        this._checkDecodable(instance, sopUid);
        const rows = Number(instance.metadata.Rows) || 0;
        const cols = Number(instance.metadata.Columns) || 0;
        const isColor = VC.isColorInstance(instance.metadata);
        if (!first) first = { rows, cols, isColor };
        else if (rows !== first.rows || cols !== first.cols) {
          throw coded("FRAME_DIMENSION_MISMATCH", `Frame stack sources do not share the same dimensions (expected ${first.cols}x${first.rows}, found ${cols}x${rows} for instance ${sopUid}) - cannot build a shared frame-stack texture`);
        } else if (isColor !== first.isColor) {
          throw coded("FRAME_STACK_MIXED", `Frame stack sources mix color and grayscale instances (instance ${sopUid} is ${isColor ? "color" : "grayscale"}) - cannot build a shared frame-stack texture`);
        }
        sources.push({ file: this._file(loaded, instance.filePath) });
        if (!seriesInstanceUID) seriesInstanceUID = instance.seriesUid;
      }
      representative = bySop.get(sopInstanceUIDs[0]).metadata;
    } else {
      const { sopUid, instance, file } = this._instance(payload);
      this._checkDecodable(instance, sopUid);
      if (!VC.isRenderableImageInstance(instance)) throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
      const n = frameCountOf(instance.metadata);
      sources = [{ file, frameIndices: Array.from({ length: n }, (_, i) => i) }];
      seriesInstanceUID = instance.seriesUid;
      representative = instance.metadata;
      affinity = file.id;
    }

    const color = VC.isColorInstance(representative);
    if (color && VC.isColorPassthroughEligible(representative)) {
      throw coded("COLOR_PASSTHROUGH_ELIGIBLE", "Frame stack's representative instance is JPEG-Baseline color with no overlay - it belongs to the renderInstance passthrough path, not the GPU texture pipeline");
    }
    const totalFrames = sources.reduce((total, s) => total + (s.frameIndices ? s.frameIndices.length : 1), 0);
    const rows = Number(representative.Rows) || 0;
    const cols = Number(representative.Columns) || 0;
    const frameBytes = rows > 0 && cols > 0 ? rows * cols * (color ? 3 : 2) : 0;
    if (slab) {
      VC.checkSlabRange(slab, totalFrames, frameBytes, limit, slabOpts);
      sources = sliceFrameStackSources(sources, slab.start, slab.count);
    } else if (frameBytes > 0 && frameBytes * totalFrames > limit) {
      throw VC.frameStackTooLargeError(totalFrames, cols, rows, limit);
    }
    // A stack export reads each of its files whole.
    for (const s of sources) this._checkInMemory(s.file);
    const window = color ? {} : VC.resolveDefaultWindowOptions(payload, representative);
    const key = JSON.stringify(["stack", studyUid, sopInstanceUIDs || String(payload.sopInstanceUID || ""), slab, window]);
    const out = await this._texture(entry, key, () =>
      this._job(entry, "stackTexture", { sources, color, window, compression: this.compression }, { affinity })
    );
    return {
      studyInstanceUID: studyUid,
      ...(seriesInstanceUID ? { seriesInstanceUID } : {}),
      frameCount: slab ? slab.count : totalFrames,
      ...(slab ? { frameStart: slab.start, totalFrames } : {}),
      ...out,
    };
  }

  // render-server exportVolumeTexture over getOrBuildVolume's files (the series' image instances, in metadata order).
  async _volumeTexture(entry, payload) {
    const studyUid = studyUidOf(payload);
    const seriesUid = String(payload.seriesInstanceUID || "").trim();
    if (!studyUid || !seriesUid) throw new Error("Missing studyInstanceUID or seriesInstanceUID");
    const loaded = this._load(studyUid);
    const series = (loaded.metadata.series || []).find((s) => String(s.SeriesInstanceUID) === seriesUid);
    if (!series) throw new Error("Requested series is not present in study metadata");
    const targetMaxDim = VC.resolveTextureMaxDim(payload);
    const images = (series.instances || []).filter((instance) => VC.isRenderableImageInstance({ metadata: instance }));
    const sliceCount = images.reduce((sum, instance) => sum + frameCountOf(instance), 0);
    if (images.length < 1 || sliceCount < 2) throw coded("VOLUME_UNSUPPORTED", "not enough slices to build a volume: the series has fewer than 2 image instances or frames");
    for (const instance of images) this._checkDecodable({ metadata: instance }, instance.SOPInstanceUID);
    const files = images.map((instance) => this._file(loaded, instance.filePath));
    const voxelBytes = (Number(images[0].Rows) || 0) * (Number(images[0].Columns) || 0) * sliceCount * 4;
    const fileBytes = files.reduce((sum, f) => sum + f.size, 0);
    if (voxelBytes > this.maxVolumeBytes || fileBytes > this.maxInMemoryBytes) {
      throw coded("VOLUME_UNSUPPORTED", `volume too large to open here: ${Math.round(voxelBytes / 1048576)} MB of voxels from ${Math.round(fileBytes / 1048576)} MB of files`);
    }
    const window = VC.resolveDefaultWindowOptions(payload, series.instances[0] || null);
    const key = JSON.stringify(["volume", studyUid, seriesUid, targetMaxDim ?? null, window]);
    const out = await this._texture(entry, key, () => this._job(entry, "volumeTexture", { files, targetMaxDim, window, compression: this.compression }));
    const { volumeBuildMs, ...texture } = out;
    return { studyInstanceUID: studyUid, seriesInstanceUID: seriesUid, ...texture, volumeBuilt: true, volumeBuildMs: volumeBuildMs || 0 };
  }

  // render-server computeHistogram: one entry per frame (three for colour), over the modality values.
  async _histogram(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    this._checkDecodable(instance, sopUid);
    if (!VC.isRenderableImageInstance(instance)) throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
    const numberOfFrames = frameCountOf(instance.metadata);
    const frameIndices = payload.frameIndex != null ? [clampFrameIndex(payload.frameIndex, numberOfFrames)] : Array.from({ length: numberOfFrames }, (_, i) => i);
    const result = await this._job(
      entry,
      "histogram",
      {
        file,
        frameIndices,
        color: VC.isColorInstance(instance.metadata),
        binCount: Number(payload.binCount) || 256,
        minValue: VC.parseOptionalFiniteNumber(payload.minValue) ?? undefined,
        maxValue: VC.parseOptionalFiniteNumber(payload.maxValue) ?? undefined,
      },
      { affinity: numberOfFrames > 1 ? file.id : undefined }
    );
    return { studyInstanceUID: studyUid, sopInstanceUID: sopUid, seriesInstanceUID: instance.seriesUid, histograms: result.histograms };
  }
}

/** A WasmSource over `opts.files` (see the constructor). `ready` resolves with the patients when the index pass is done. */
export function createWasmSource(opts) {
  return new WasmStudySource(opts);
}

if (typeof globalThis !== "undefined") globalThis.DVWasmStudySource = Object.freeze({ createWasmSource, WasmStudySource, LOCAL_CAPABILITIES, VIDEO_TRANSFER_SYNTAXES });
