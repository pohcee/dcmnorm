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
// is viewer-core's rule (src/core/viewer-core, the same module render-server requires).
//
// Frames: every instance record carries its frame index (file-index.js, from the header pass). A texture, a frame stack, a
// histogram and a render are decoded frame by frame with the worker's `frame` op (render: its `render` op over the one
// frame): each job reads only the header and that frame's span, never the whole file, and has no worker affinity. A stack
// queues the displayed frame first, then outward. Jobs for the same frame (file, frame, output, targetMaxDim) in flight
// at once are shared (_frame). Textures are never gzipped here (TextureMeta.compression "none"). The worker's pixels are
// stored values (or RGBA8) with slope/intercept/window in TextureMeta (frame-texture.js). An instance with no frame index
// (no File Meta, deflated, frames indexFrames can't locate) takes the no-span path, which reads its file whole (bounded by
// wholeReadMaxBytes). A frame span the file no longer matches (FRAME_SPAN_INVALID: the file changed since its index was
// cached) re-indexes that file once, by a scan, and the job is retried. `stats.routes` counts the decodes per route.
// The MPR volume and a stack with a layer the frame op gives no stored values for (a Modality LUT Sequence, an ICC
// profile, a frame FrameDecoder can't take) are still dcmnorm's whole-file texture exports.
//
// Local errors (error.code): LOCAL_UNSUPPORTED_VIDEO (an MPEG-2/4 or HEVC instance: no decode in the browser),
// LOCAL_FILE_TOO_LARGE (a file over wholeReadMaxBytes, default 1 GiB, that has to be read whole: no frame index, or the
// whole-file stack and volume exports), FRAME_SPAN_INVALID (a frame span still wrong after the re-index),
// LOCAL_PATIENT_NOT_SELECTED / LOCAL_STUDY_NOT_FOUND / LOCAL_PATIENT_NOT_FOUND, LOCAL_UNSUPPORTED_ACTION; and
// render-server's own (GPU_VOLUME_TOO_LARGE, STACK_SLAB_INVALID, VOLUME_UNSUPPORTED, FRAME_DIMENSION_MISMATCH,
// FRAME_STACK_MIXED (also: a stack whose layers' rescale differs), COLOR_PASSTHROUGH_ELIGIBLE, CANCELLED).
//
// Decoded textures live in memory only, in an LRU (texture-lru.js). The one thing stored across visits is each file's frame
// index (frame-index-cache.js, IndexedDB: byte offsets and pixel layout, keyed by a hash; never header bytes or metadata),
// looked up and filled around the header pass (_readHeaders); `frameIndexCache: false` turns it off.
// A volume too large for one wasm heap (maxVolumeBytes of f32 voxels, default 1 GiB) is VOLUME_UNSUPPORTED, as render-server
// does over DV_VOLUME_MAX_MB: the viewer then uses its frame-stack / per-image tiers.
//
// Loaded as a module script; registers globalThis.DVWasmStudySource, which DVStudySource.wasm(opts) (study-source.js) uses.

import viewerCore from "../viewer-core/index.js";
import { indexFiles, summarize, studySummary, wholeReadLimit } from "../index/file-index.js";
import { createFrameIndexCache, frameIndexKey, isCacheable, availableIndexedDB } from "../index/frame-index-cache.js";
import { createDecodePool } from "./decode-pool.js";
import { createTextureLru } from "./texture-lru.js";
import { chooseRoute } from "./frame-route.js";
import { assembleStack, sharedRescale, stackMeta, withAskedWindow } from "./frame-texture.js";
import { readRange } from "../providers/worker-readable.js";

const VC = viewerCore;

// textureFirst: the files are here, so the viewer draws each stored image from its texture first and only (no
// lossy render before it, no lossy prefetch); a remote source never has it (study-source.js DV_LOCAL_ONLY_CAPABILITIES).
export const LOCAL_CAPABILITIES = Object.freeze(["metadata", "render", "imageTexture", "imageStackTexture", "mprVolumeTexture", "pdf", "histogram", "textureFirst"]);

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

// The frame op's routes, as stats.routes counts them.
const FRAME_ROUTES = Object.freeze(["imagedecoder", "bitmap", "wasm", "legacy"]);

// A file as a worker job carries it.
const wireFile = (i) => ({ id: i.id, readable: i.readable, size: i.size, frames: i.frames });

// One frame's values out of a frame index's FrameValues (arrays indexed by frame; NaN = absent).
function frameValuesAt(values, k) {
  if (!values) return null;
  const at = (v) => (v != null && typeof v === "object" && "length" in v ? v[k] : v);
  return { slope: at(values.slope), intercept: at(values.intercept), windowCenter: at(values.windowCenter), windowWidth: at(values.windowWidth), invert: !!values.invert };
}

// Whether the header says colour (true), grey (false) or neither (null): the no-span path's `color` hint.
function colorHint(metadata) {
  const photometric = String((metadata && metadata.PhotometricInterpretation) || "").trim().toUpperCase();
  if (photometric.startsWith("MONOCHROME")) return false;
  if (photometric === "PALETTE COLOR" || photometric === "RGB" || photometric.startsWith("YBR") || Number(metadata && metadata.SamplesPerPixel) === 3) return true;
  return null;
}

// The frame's span and pixel facts out of a frame index, or null (no index, or frames it couldn't locate).
function spanOf(frameIndex, k) {
  if (!frameIndex || !frameIndex.pixel || !frameIndex.spans || 2 * k + 1 >= frameIndex.spans.length) return null;
  return [frameIndex.spans[2 * k], frameIndex.spans[2 * k + 1]];
}

// Layer order for a stack: `start` first, then outward (start + 1, start - 1, start + 2, ...).
function outward(start, count) {
  const order = [start];
  for (let d = 1; order.length < count; d += 1) {
    if (start + d < count) order.push(start + d);
    if (start - d >= 0) order.push(start - d);
  }
  return order;
}

// render-server's dcmnorm histogram (histogram.rs histogram_from_values), over one frame's values: modality values for
// grayscale, 0-255 per channel for colour.
function histogramFromValues(frameIndex, channel, values, { binCount, minValue, maxValue }) {
  const bins = Math.max(1, Math.floor(binCount) || 256);
  const n = values.length;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  if (n === 0) min = max = 0;
  const mean = n === 0 ? 0 : sum / n;
  let sq = 0;
  for (let i = 0; i < n; i += 1) sq += (values[i] - mean) ** 2;
  const rangeMin = minValue ?? min;
  let rangeMax = maxValue ?? max;
  if (rangeMax <= rangeMin) rangeMax = rangeMin + 1;
  const binWidth = (rangeMax - rangeMin) / bins;
  const counts = new Array(bins).fill(0);
  for (let i = 0; i < n; i += 1) counts[Math.min(bins - 1, Math.max(0, Math.trunc((values[i] - rangeMin) / binWidth)))] += 1;
  return { frameIndex, channel, binCount: bins, rangeMin, rangeMax, binWidth, counts, pixelCount: n, minValue: min, maxValue: max, mean, stdDev: n === 0 ? 0 : Math.sqrt(sq / n) };
}

// One frame result's histograms: grey, its stored values through the frame's slope/intercept (the legacy route's: its
// export's own); colour, R/G/B over 0-255 unless a range is asked for (histogram.rs rgb_channel_histograms).
function frameHistograms(result, frameIndex, values, opts) {
  const bytes = result.dataBytes;
  if (result.sampleFormat === "rgba8" || result.sampleFormat === "rgb8") {
    const stride = result.sampleFormat === "rgba8" ? 4 : 3;
    const n = Math.floor(bytes.length / stride);
    const channels = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
    for (let p = 0, i = 0; p < n; p += 1, i += stride) {
      channels[0][p] = bytes[i];
      channels[1][p] = bytes[i + 1];
      channels[2][p] = bytes[i + 2];
    }
    const range = { binCount: opts.binCount, minValue: opts.minValue ?? 0, maxValue: opts.maxValue ?? 255 };
    return ["red", "green", "blue"].map((name, c) => histogramFromValues(frameIndex, name, channels[c], range));
  }
  let slope;
  let intercept;
  if (result.route === "legacy" && result.texture) {
    slope = result.texture.rescaleSlope;
    intercept = result.texture.rescaleIntercept;
  } else {
    const v = frameValuesAt(values, frameIndex) || {};
    slope = Number.isFinite(v.slope) ? v.slope : 1;
    intercept = Number.isFinite(v.intercept) ? v.intercept : 0;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength >> 1;
  const signed = result.sampleFormat === "int16";
  const out = new Float64Array(count);
  for (let i = 0; i < count; i += 1) out[i] = (signed ? view.getInt16(i * 2, true) : view.getUint16(i * 2, true)) * slope + intercept;
  return [histogramFromValues(frameIndex, null, out, opts)];
}

const cancelledError = () => coded("CANCELLED", "Request cancelled by the client before it finished");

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
   * signal? (aborts the listing); workers?, wholeReadMaxBytes? (1 GiB; maxInMemoryBytes is its alias, wholeReadMaxBytes wins),
   * maxVolumeBytes? (1 GiB of f32 voxels), textureCacheBytes?, compression? ("none"; "gzip" only reaches the whole-file stack
   * and volume exports: frame textures are never gzipped), createWorker? (tests), wasmModuleUrl? /
   * wasmModule? (the worker's dcmnorm-wasm), frameIndexCache? (a FrameIndexCache, or false; default createFrameIndexCache()
   * where IndexedDB exists, else false).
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
    this.stats = { decodes: 0, frameIndex: { cached: 0, scanned: 0 }, routes: Object.fromEntries(FRAME_ROUTES.map((r) => [r, 0])) };
    this.wholeReadMaxBytes = wholeReadLimit(opts);
    this._frameIndexCache = opts.frameIndexCache === false ? null : opts.frameIndexCache || (availableIndexedDB() ? createFrameIndexCache() : null);
    this._wasmVersion = null;
    this.maxVolumeBytes = Number(opts.maxVolumeBytes) > 0 ? Number(opts.maxVolumeBytes) : DEFAULT_MAX_VOLUME_BYTES;
    this.compression = opts.compression === "gzip" ? "gzip" : "none";
    this._records = new Map(); // file id -> instance record (its frameIndex)
    this._inflight = new Map(); // _frame key -> shared frame job
    this._frameJobs = new Map(); // pool job id -> shared frame job
    this._reindexing = new Map(); // file id -> the one re-index of that file (FRAME_SPAN_INVALID)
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

  /** The whole-read bound; `maxInMemoryBytes` is its alias. */
  get maxInMemoryBytes() {
    return this.wholeReadMaxBytes;
  }

  set maxInMemoryBytes(value) {
    this.wholeReadMaxBytes = value;
  }

  // The frame-index cache key of each item (null: not cached), over the workers' dcmnorm-wasm version and this profile's
  // salt (none: no cache this time).
  async _frameIndexKeys(items) {
    if (!this._wasmVersion) this._wasmVersion = this._pool.run("version", {}, { priority: "interactive" }).then((r) => r.wasmVersion);
    let version;
    let salt;
    try {
      [version, salt] = await Promise.all([this._wasmVersion, this._frameIndexCache.salt()]);
    } catch {
      this._wasmVersion = null;
    }
    if (!version || !salt) return items.map(() => null);
    return Promise.all(items.map((item) => frameIndexKey(item, version, salt).catch(() => null)));
  }

  /**
   * The header op over `items` (indexFiles' readHeaders), with the frame-index cache around it: the items' cached indexes
   * are read in one go and sent (the worker checks each against the file), and the complete scanned indexes are written
   * in the background (the open does not wait for the cache). opts: {useOffsetTables?, ignoreCache?} (re-index: no cached
   * index is sent, and the entry is replaced).
   */
  async _readHeaders(items, opts = {}) {
    const cache = this._frameIndexCache;
    const keys = cache ? await this._frameIndexKeys(items) : items.map(() => null);
    const cached = cache && !opts.ignoreCache && keys.some(Boolean) ? await cache.getMany(keys) : items.map(() => null);
    const sent = items.map((item, i) => (cached[i] ? { ...item, cachedIndex: cached[i] } : item));
    const chunks = [];
    for (let i = 0; i < sent.length; i += 32) chunks.push(sent.slice(i, i + 32));
    const msg = { wholeReadMaxBytes: this.wholeReadMaxBytes, ...(opts.useOffsetTables === false ? { useOffsetTables: false } : {}), ...(opts.ignoreCache ? { ignoreCache: true } : {}) };
    const results = (await Promise.all(chunks.map((chunk) => this._pool.run("header", { ...msg, items: chunk }, { priority: "interactive" })))).flat();
    const counts = this.stats.frameIndex;
    const puts = [];
    results.forEach((r, i) => {
      if (r.frameIndexFrom === "cache") counts.cached += 1;
      if (r.frameIndexFrom !== "scan") return;
      counts.scanned += 1;
      if (!keys[i]) return;
      if (isCacheable(r.frameIndex)) puts.push([keys[i], r.frameIndex]);
      else if (opts.ignoreCache || cached[i]) cache.delete(keys[i]);
    });
    if (puts.length) cache.putMany(puts);
    return results;
  }

  async _build(opts) {
    const readHeaders = (items) => this._readHeaders(items);
    this._index = await indexFiles(opts.provider || opts.files, { readHeaders, paths: opts.paths, signal: this._abort.signal, progress: (event) => this._emit("progress", event) });
    if (this._index.patients.length === 1) this._patient = this._index.patients[0];
    return summarize(this._index);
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
    if (file.size > this.wholeReadMaxBytes) throw coded("LOCAL_FILE_TOO_LARGE", `a ${file.size}-byte file is too large to open here (limit ${this.wholeReadMaxBytes} bytes)`);
  }

  // The instance record of a file id (its frameIndex is replaced in place by a re-index).
  _recordOf(id) {
    let record = this._records.get(id);
    if (!record && this._index) {
      for (const study of this._index.studies.values()) for (const i of study.instances) this._records.set(i.id, i);
      record = this._records.get(id);
    }
    if (!record) throw new Error("Cached file path not found for this instance");
    return record;
  }

  // ---- frames -----------------------------------------------------------------------------------------------------------

  // A `frame` job's message for frame k of an instance record.
  _frameMsg(record, k, { output, targetMaxDim, icc }) {
    const index = record.frameIndex;
    const span = spanOf(index, k);
    const msg = {
      file: wireFile(record),
      frameIndex: k,
      span,
      pixel: span ? index.pixel : null,
      values: span ? frameValuesAt(index.values, k) : null,
      output,
      icc,
      pixelDataOffset: index && Number.isFinite(index.pixelDataOffset) ? index.pixelDataOffset : -1,
      wholeReadMaxBytes: this.wholeReadMaxBytes,
    };
    if (targetMaxDim != null) msg.targetMaxDim = targetMaxDim;
    if (!span) {
      const color = colorHint(record.metadata);
      if (color != null) msg.color = color;
    }
    return msg;
  }

  // The shared job for one frame: started once, joined by every request asking for the same frame while it runs.
  _frameJob(entry, record, k, opts) {
    if (entry.cancelled) throw cancelledError();
    const key = `${record.id}:${k}:${opts.output}:${opts.targetMaxDim ?? ""}`;
    let job = this._inflight.get(key);
    if (!job) {
      const run = this._pool.run("frame", this._frameMsg(record, k, opts), { priority: entry.priority });
      job = { key, id: run.jobId, index: record.frameIndex, holders: new Set(), promise: null };
      const forget = () => {
        if (this._inflight.get(key) === job) this._inflight.delete(key);
        this._frameJobs.delete(job.id);
      };
      job.promise = run.then(
        (result) => {
          forget();
          if (result && Object.hasOwn(this.stats.routes, result.route)) this.stats.routes[result.route] += 1;
          return result;
        },
        (error) => {
          forget();
          throw error;
        }
      );
      this._inflight.set(key, job);
      this._frameJobs.set(job.id, job);
      this.stats.decodes += 1;
    }
    job.holders.add(entry);
    entry.jobs.push(job.id);
    return job;
  }

  // A request lets go of a job: a shared frame job still wanted by another request keeps running.
  _dropJob(entry, jobId) {
    const job = this._frameJobs.get(jobId);
    if (job) {
      job.holders.delete(entry);
      if ([...job.holders].some((e) => !e.cancelled)) return;
      if (this._inflight.get(job.key) === job) this._inflight.delete(job.key);
      this._frameJobs.delete(jobId);
    }
    this._pool.cancel(jobId);
  }

  // Re-indexes the file once (a scan: no offset tables, no cached index; the cache entry is replaced) when its frame
  // index is still `used`. True when the record now holds another index (worth one retry).
  async _reindexOnce(record, used) {
    let pending = this._reindexing.get(record.id);
    if (!pending) {
      if (record.frameIndex !== used) return true;
      const item = { id: record.id, path: record.path, readable: record.readable, size: record.size, lastModified: record.lastModified };
      pending = this._readHeaders([item], { useOffsetTables: false, ignoreCache: true }).then(([r]) => {
        record.frameIndex = r && r.kind === "dicom" ? r.frameIndex || null : null;
      });
      this._reindexing.set(record.id, pending);
    }
    try {
      await pending;
    } catch {
      return false;
    }
    return record.frameIndex !== used;
  }

  // Runs start() -> {promise, index (the frame index it used)}; on FRAME_SPAN_INVALID re-indexes the file (once per file)
  // and runs it once more. A second failure rejects with the code.
  async _withReindex(record, start) {
    for (let attempt = 0; ; attempt += 1) {
      const { promise, index } = start();
      try {
        return await promise;
      } catch (error) {
        if (!error || error.code !== "FRAME_SPAN_INVALID" || attempt > 0 || !(await this._reindexOnce(record, index))) throw error;
      }
    }
  }

  /**
   * One frame of `file` (an instance's file, _file) through the worker's `frame` op -> FrameResult. opts: {output
   * ("texture" | "pixels"), targetMaxDim?, icc ("apply")}. Jobs in flight for the same `${file.id}:${frameIndex}:${output}:
   * ${targetMaxDim}` are shared; the result is shared too (never changed in place). A window is not the worker's: the
   * caller sets its own (withAskedWindow / stackMeta).
   */
  _frame(entry, file, frameIndex, { output = "texture", targetMaxDim, icc = "apply" } = {}) {
    const record = this._recordOf(file.id);
    // A targetMaxDim the frame already fits changes nothing: left out, so the job is the one other requests share.
    const meta = record.metadata || {};
    const fits = targetMaxDim != null && targetMaxDim >= Math.max(Number(meta.Rows) || Infinity, Number(meta.Columns) || Infinity);
    const opts = { output, targetMaxDim: targetMaxDim == null || fits ? undefined : targetMaxDim, icc };
    return this._withReindex(record, () => {
      const job = this._frameJob(entry, record, frameIndex, opts);
      return { promise: job.promise, index: job.index };
    });
  }

  /** Debug (window.__dvSource.decodeForTest): frame `frameIndex` of the instance `sopInstanceUid`, output "pixels". */
  async _decodeForTest(sopInstanceUid, frameIndex = 0) {
    const index = await this.ready.then(() => this._requireIndex());
    let record = null;
    for (const study of index.studies.values()) record = record || study.instances.find((i) => i.sop === sopInstanceUid) || null;
    if (!record) throw new Error(`SOP instance ${sopInstanceUid} is not in the opened files`);
    return this._frame({ id: "debug", priority: "interactive", jobs: [], cancelled: false }, wireFile(record), Number(frameIndex) || 0, { output: "pixels" });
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
      for (const jobId of entry.jobs) this._dropJob(entry, jobId);
      entry.reject(cancelledError());
    }
  }

  _job(entry, op, msg, { affinity } = {}) {
    if (entry.cancelled) throw cancelledError();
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
    const options = { format, outputWidth: width, outputHeight: height, ...(windowCenter != null && windowWidth != null ? { windowCenter, windowWidth } : {}) };
    // The one frame as its own object (only the header and its span read); no frame index: the file read whole.
    const record = this._recordOf(file.id);
    const rendered = await this._withReindex(record, () => {
      const index = record.frameIndex;
      const span = spanOf(index, frameIndex);
      const msg = { file, frameIndex, span, pixel: span ? index.pixel : null, pixelDataOffset: index && Number.isFinite(index.pixelDataOffset) ? index.pixelDataOffset : -1, options, wholeReadMaxBytes: this.wholeReadMaxBytes };
      return { promise: this._job(entry, "render", msg), index };
    });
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
    const out = await this._texture(entry, key, async () => {
      const result = await this._frame(entry, file, frameIndex, { output: "texture", targetMaxDim, icc: "apply" });
      return { texture: withAskedWindow(result.texture, window), dataBytes: result.dataBytes };
    });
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
    let shown = 0; // the displayed layer (of the whole stack), decoded first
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
      shown = Math.max(0, sopInstanceUIDs.indexOf(String(payload.sopInstanceUID || "")));
    } else {
      const { sopUid, instance, file } = this._instance(payload);
      this._checkDecodable(instance, sopUid);
      if (!VC.isRenderableImageInstance(instance)) throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
      const n = frameCountOf(instance.metadata);
      sources = [{ file, frameIndices: Array.from({ length: n }, (_, i) => i) }];
      seriesInstanceUID = instance.seriesUid;
      representative = instance.metadata;
      affinity = file.id;
      shown = payload.frameIndex != null ? clampFrameIndex(payload.frameIndex, n) : 0;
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
    const window = color ? {} : VC.resolveDefaultWindowOptions(payload, representative);
    // The layers, in stack order: each source's frames (a source without frameIndices: its frame 0).
    const layers = sources.flatMap((s) => (s.frameIndices || [0]).map((frameIndex) => ({ file: s.file, record: this._recordOf(s.file.id), frameIndex })));
    const first = slab ? shown - slab.start : shown;
    const key = JSON.stringify(["stack", studyUid, sopInstanceUIDs || String(payload.sopInstanceUID || ""), slab, window]);
    const out = await this._texture(entry, key, async () => {
      const framed = await this._stackFromFrames(entry, layers, { window, first: first >= 0 && first < layers.length ? first : 0 });
      if (framed) return framed;
      // A layer the frame op gives no stored values for: dcmnorm's stack export, which reads each file whole.
      for (const s of sources) this._checkInMemory(s.file);
      return this._job(entry, "stackTexture", { sources, color, window, compression: this.compression }, { affinity });
    });
    return {
      studyInstanceUID: studyUid,
      ...(seriesInstanceUID ? { seriesInstanceUID } : {}),
      frameCount: slab ? slab.count : totalFrames,
      ...(slab ? { frameStart: slab.start, totalFrames } : {}),
      ...out,
    };
  }

  /**
   * A frame stack from one `frame` job per layer, the displayed layer (`first`) queued first and then outward; null when
   * a layer's frame op would not give stored values (no frame index, or the legacy route) - the caller's whole-file
   * export then makes it. Layers whose rescale differs: FRAME_STACK_MIXED.
   */
  async _stackFromFrames(entry, layers, { window, first }) {
    const framed = (l) => {
      const index = l.record.frameIndex;
      return !!spanOf(index, l.frameIndex) && chooseRoute(index.pixel, { icc: "apply" }) !== "legacy";
    };
    if (!layers.length || !layers.every(framed)) return null;
    // One FrameValues for one instance's frames; one per layer when the layers come from several instances.
    const records = [...new Set(layers.map((l) => l.record))];
    const values = records.length === 1 ? records[0].frameIndex.values : layers.map((l) => l.record.frameIndex.values);
    const frameIndices = layers.map((l) => l.frameIndex);
    if (!sharedRescale(values, frameIndices)) {
      throw coded("FRAME_STACK_MIXED", "Frame stack layers do not share one rescale slope/intercept - cannot build a shared frame-stack texture here");
    }
    const jobs = new Array(layers.length);
    for (const i of outward(first, layers.length)) jobs[i] = this._frame(entry, layers[i].file, layers[i].frameIndex, { output: "texture" });
    let results;
    try {
      results = await Promise.all(jobs);
    } catch (error) {
      if (!entry.cancelled) for (const jobId of entry.jobs) this._dropJob(entry, jobId);
      throw error;
    }
    if (results.some((r) => r.route === "legacy")) return null;
    if (results.some((r) => r.sampleFormat !== results[0].sampleFormat)) {
      throw coded("FRAME_STACK_MIXED", "Frame stack sources mix color and grayscale frames - cannot build a shared frame-stack texture");
    }
    // Per-layer values as the frames were decoded (a re-index may have replaced an index).
    const decodedValues = records.length === 1 ? records[0].frameIndex && records[0].frameIndex.values : layers.map((l) => l.record.frameIndex && l.record.frameIndex.values);
    if (!sharedRescale(decodedValues, frameIndices)) throw coded("FRAME_STACK_MIXED", "Frame stack layers do not share one rescale slope/intercept - cannot build a shared frame-stack texture here");
    return { texture: stackMeta(results, { values: decodedValues, frameIndices, window }), dataBytes: assembleStack(results) };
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
    if (voxelBytes > this.maxVolumeBytes || fileBytes > this.wholeReadMaxBytes) {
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
    const opts = {
      binCount: Number(payload.binCount) || 256,
      minValue: VC.parseOptionalFiniteNumber(payload.minValue) ?? undefined,
      maxValue: VC.parseOptionalFiniteNumber(payload.maxValue) ?? undefined,
    };
    // The frames' raw values (the legacy route: its export's, over the frame as its own 1-frame object), binned here.
    const results = await Promise.all(frameIndices.map((k) => this._frame(entry, file, k, { output: "pixels" })));
    const index = this._recordOf(file.id).frameIndex;
    const histograms = results.flatMap((result, i) => frameHistograms(result, frameIndices[i], index && index.values, opts));
    return { studyInstanceUID: studyUid, sopInstanceUID: sopUid, seriesInstanceUID: instance.seriesUid, histograms };
  }
}

/** A WasmSource over `opts.files` (see the constructor). `ready` resolves with the patients when the index pass is done. */
export function createWasmSource(opts) {
  return new WasmStudySource(opts);
}

if (typeof globalThis !== "undefined") globalThis.DVWasmStudySource = Object.freeze({ createWasmSource, WasmStudySource, LOCAL_CAPABILITIES, VIDEO_TRANSFER_SYNTAXES });
