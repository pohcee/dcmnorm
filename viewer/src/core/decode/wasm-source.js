// WasmSource (docs/viewer.md; spec section 5.1): the viewer's StudySource over local files. It answers the source actions
// the local viewer offers from files the user opened, with dcmnorm-wasm in decode workers, in the
// shapes that the viewer's decoders take from every source, a remote one too:
//   studies.metadata           {studyInstanceUID, metadata, fromCache, generatedAt}  (viewer-core buildStudyMetadata)
//   studies.render             {mimeType, dataBytes, ..., width, height, windowCenter, windowWidth, passthrough: false}
//   studies.pdf                {mimeType: "application/pdf", dataBytes, ...}
//   studies.imageTexture       {texture: TextureMeta, dataBytes, sopInstanceUID, seriesInstanceUID, frameIndex}
//   studies.imageStackTexture  {texture, dataBytes, frameCount, frameStart?, totalFrames?, seriesInstanceUID?}  (slabs as today)
//   studies.mprVolumeTexture   {texture, dataBytes, seriesInstanceUID, volumeBuilt, volumeBuildMs}
//   studies.histogram          {histograms: [dcmnorm FrameHistogram]}
//   studies.videoInfo          {frames, declaredFrames, frameRate, codec, incomplete, damagedFrames}  (this source's own)
//   studies.palette            the Palette Color Lookup Table of a presentation state: {rgba}, 256 entries (palette-ops.js)
//   studies.overlays           {frames, planes}: the overlay planes of an image with their pixels on the asked `frames` (overlay-ops.js)
//   studies.segmentation       what a SEG or label map says of itself (dcmnorm-wasm's SegmentationDescription), from its header
//   studies.segmentationFrames {frames: [{index, crop}]} of the asked `frames` (segmentation-ops.js)
//   studies.parametricMap      what a parametric map says of itself (dcmnorm-wasm's ParametricMapDescription), from its header
//   studies.parametricMapFrames {frames: [{index, values, width, height}]} of the asked `map` and `frames` (parametric-map-ops.js)
//   studies.annotations        slide annotations: {description, points, offsets} (dcmnorm-wasm's readAnnotations)
//   studies.surfaces           a surface segmentation: {description, points, triangles} (dcmnorm-wasm's readSurfaceSegmentation)
//   studies.structureSet       an RT Structure Set: {description, points, offsets} (dcmnorm-wasm's readStructureSet)
//   studies.register           {mode, engine, type, matrix, ...}  (registration-match.js: one series registered to another, in a
//                              worker of its own, registration-worker.js; offered when the source can start one)
//   studies.cancel, ping       no-ops (cancel drops the named requests)
// Which instance goes to which tier (overlays, frame-stack limits, slabs, default window, texture size; this source has no
// colour JPEG passthrough, so a colour JPEG baseline image is a texture and a stack like any other colour image)
// is viewer-core's rule (src/core/viewer-core, which a remote source's server can use too).
//
// Frames: every instance record carries its frame index (file-index.js, from the header pass). A texture, a frame stack, a
// histogram and a render are decoded frame by frame with the worker's `frame` op (render: its `render` op over the one
// frame): each job reads only the header and that frame's span, never the whole file, and has no worker affinity. A stack
// queues the displayed frame first, then outward. Jobs for the same frame (file, frame, output, targetMaxDim) in flight
// at once are shared (_frame). Textures are never gzipped here (TextureMeta.compression "none"). The worker's pixels are
// stored values (or RGBA8) with slope/intercept/window in TextureMeta (frame-texture.js). An instance with no frame index
// (no File Meta, deflated, frames indexFrames can't locate) takes the no-span path, which reads its file whole (bounded by
// wholeReadMaxBytes). A frame span the file no longer matches (FRAME_SPAN_INVALID: the file changed since its index was
// cached) re-indexes that file once, by a scan, and the job is retried.
// A video's frames have no place of their own in the file: video-source.js indexes it once and decodes it in segments, and
// they come out as frame results like the others. Its own frame count replaces NumberOfFrames in the metadata, which the
// viewer holds too. Which videos open is what the workers' dcmnorm-wasm says it decodes.
// The MPR volume and frame stacks are assembled frame by frame too: one `frame` job per slice or layer (a layer the frame
// op gives no stored values for - Modality LUT Sequence, ICC profile, no frame index - comes back from its legacy or
// no-span route as its export's samples and rescale, a layer like the others). The volume's slice order and geometry
// come from the files' compact headers (`volumePlan`). Layers sharing one rescale and sample format are assembled here;
// otherwise the worker packs them (`stackPack`), and a volume that needs a deshear or a downsample is finished there
// (`volumeFinish`).
// stats: `routes` counts the `frame` jobs by the route that decoded them (imagedecoder, bitmap, wasm, legacy), one per
// job (a job shared by several requests counts once). `decodes` counts every worker job this source started: the frame
// jobs and also the render, volumePlan, stackPack and volumeFinish jobs, so it is not the sum of `routes`.
// `wholeReads` counts the files those jobs (the ones `decodes` counts) read whole (each result's wholeRead /
// wholeReads); whole reads of the open-time header pass are not in it (that pass is counted in `frameIndex`:
// {cached, scanned}).
//
// Local errors (error.code): LOCAL_UNSUPPORTED_VIDEO (a video that this dcmnorm-wasm does not decode),
// LOCAL_VIDEO_UNREADABLE (its stream is no video of that kind), LOCAL_VIDEO_FRAME_DAMAGED (a render of a damaged frame),
// LOCAL_FILE_TOO_LARGE (a file over wholeReadMaxBytes, default 1 GiB, that has to be read whole: no frame index),
// FRAME_SPAN_INVALID (a frame span still wrong after the re-index),
// LOCAL_PATIENT_NOT_SELECTED / LOCAL_STUDY_NOT_FOUND / LOCAL_PATIENT_NOT_FOUND, LOCAL_UNSUPPORTED_ACTION; and
// those of every source (GPU_VOLUME_TOO_LARGE, STACK_SLAB_INVALID, VOLUME_UNSUPPORTED, FRAME_DIMENSION_MISMATCH,
// FRAME_STACK_MIXED (a stack mixing colour and grey layers), COLOR_PASSTHROUGH_ELIGIBLE, CANCELLED).
//
// Decoded textures live in memory only, in an LRU (texture-lru.js). The one thing stored across visits is each file's frame
// index (frame-index-cache.js, IndexedDB: byte offsets and pixel layout, keyed by a hash; never header bytes or metadata),
// looked up and filled around the header pass (_readHeaders); `frameIndexCache: false` turns it off.
// A volume too large (maxVolumeBytes, default 1 GiB: its stored samples at 2 bytes a voxel, or 4 when the worker has to
// finish it as f32 voxels) is VOLUME_UNSUPPORTED: the viewer then uses its
// frame-stack / per-image tiers. A colour series is VOLUME_UNSUPPORTED too.
//
// Loaded as a module script; registers globalThis.DVWasmStudySource, which DVStudySource.wasm(opts) (study-source.js) uses.

import viewerCore from "../viewer-core/index.js";
import { FileListProvider } from "../providers/index.js";
import { indexFiles, summarize, studySummary, wholeReadLimit } from "../index/file-index.js";
import { createFrameIndexCache, frameIndexKey, isCacheable, availableIndexedDB } from "../index/frame-index-cache.js";
import { createDecodePool, liveWorkers } from "./decode-pool.js";
import { moduleWorkerFactory, registrationWorkerFactory } from "./module-worker.js";
import { createRegistrar, registrationRequest, registrationSeries } from "./registration-jobs.js";
import { checkSide } from "./registration-side.js";
import { createTextureLru } from "./texture-lru.js";
import { chooseRoute } from "./frame-route.js";
import { assembleInTurns, frameValuesAt, image2dMeta, stackMeta, withAskedWindow } from "./frame-texture.js";
import { TwoValues } from "./two-values.js";
import { asRgba, bySopFile, coded, fitDimensionsToViewport, frameCountOf, frameMessage, headerFiles, layerValues, overlaysMessage, renderMessage, renderOptions, sharedStored, storedLayerOf, storedLayers, wireFile } from "./frame-jobs.js";
import { DEFAULT_MAX_VOLUME_BYTES, checkVolumeBytes, checkVolumeImages, volumeTexture } from "./volume-texture.js";
import { WORKERS_UNAVAILABLE } from "../../errors.js";
import { readRange } from "../providers/worker-readable.js";
import { LocalVideos, VIDEO_TRANSFER_SYNTAXES, isVideo } from "./video-source.js";
import { slideMessage } from "../index/slide-file.js";

export { VIDEO_TRANSFER_SYNTAXES };

const VC = viewerCore;

// textureFirst: the files are here, so the viewer draws each stored image from its texture first and only (no
// lossy render before it, no lossy prefetch); a remote source never has it (study-source.js DV_LOCAL_ONLY_CAPABILITIES).
export const LOCAL_CAPABILITIES = Object.freeze(["metadata", "render", "imageTexture", "imageStackTexture", "mprVolumeTexture", "mprVolumeSlices", "pdf", "histogram", "textureFirst", "addObjects", "wsi", "register", "segmentations", "parametricMaps", "palettes", "overlays"]);

// The actions that a reader waits for, unless the request says another priority.
const INTERACTIVE_ACTIONS = Object.freeze(["studies.render", "studies.pdf", "studies.histogram", "studies.mprReformat"]);
// The most requests the debug requestLog keeps (the most recent ones).
const REQUEST_LOG_MAX = 10000;
// The priority of an action that is asked for without one.
const DEFAULT_PRIORITY = Object.freeze({
  "studies.render": "interactive",
  "studies.pdf": "interactive",
  "studies.histogram": "interactive",
  "studies.imageTexture": "texture",
  "studies.imageStackTexture": "texture",
  "studies.mprVolumeTexture": "texture",
  "studies.wsiLayout": "interactive",
  "studies.wsiTile": "texture",
  "studies.palette": "texture",
  "studies.overlays": "texture",
  "studies.segmentation": "texture",
  "studies.segmentationFrames": "texture",
  "studies.parametricMap": "texture",
  "studies.parametricMapFrames": "texture",
  "studies.structureSet": "texture",
  "studies.annotations": "texture",
  "studies.surfaces": "texture",
  "studies.shape": "interactive",
});

// A frame stack of at least this many bytes is asked for in slabs, of viewer-core's default size.
const STACK_SLAB_MIN_STACK_BYTES = 256 * 1024 * 1024;
// Bytes a pixel of a colour frame-stack layer: the frame op's RGBA8 (the slab planner, study-store.js, reads it from
// the source as colorTextureBytesPerPixel; without it, RGB8's 3).
const COLOR_TEXTURE_BYTES_PER_PIXEL = 4;

const HISTOGRAM_VIDEO_FRAMES = 48;

// Reading a request: what is missing or out of range gets a value that can be used.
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

// The frame that a request asks for. An image's is clamped; a frame that a video does not have is
// refused: its NumberOfFrames is often wrong, and one frame given for another would hide that.
function askedFrame(instance, value) {
  const count = frameCountOf(instance.metadata);
  if (!isVideo(instance.metadata) || value == null) return clampFrameIndex(value, count);
  const k = Number(value);
  if (Number.isInteger(k) && k >= 0 && k < count) return k;
  throw coded("LOCAL_FRAME_OUT_OF_RANGE", `there is no frame ${k + 1}, the video has ${count}`);
}

function parseBulkDataUri(uri) {
  if (typeof uri !== "string" || !uri.length) return null;
  const params = new URLSearchParams(uri.includes("?") ? uri.slice(uri.indexOf("?") + 1) : uri);
  const offset = Number(params.get("offset"));
  const length = Number(params.get("length"));
  return Number.isFinite(offset) && Number.isFinite(length) && offset >= 0 && length > 0 ? { offset, length } : null;
}

// The sources of layers start .. start+count-1.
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

// Layer order for a stack: `start` first, then outward (start + 1, start - 1, start + 2, ...).
function outward(start, count) {
  const order = [start];
  for (let d = 1; order.length < count; d += 1) {
    if (start + d < count) order.push(start + d);
    if (start - d >= 0) order.push(start - d);
  }
  return order;
}

// One frame's histogram, counted as dcmnorm's own does (histogram.rs histogram_from_values): modality values for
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

// How a frame of a stack that failed is taken (_stackLayers):
// - damage, what says that the frame's own bytes are bad: the decoder's failure on them ("codec", "output_size"), a frame
//   span still wrong after the re-index (FRAME_SPAN_INVALID), DV_DATA_DAMAGED. A black layer, remembered for the session;
// - the request's own end: cancelled, data still on its way, the host's storage failing (DV_STORAGE_FAILED: its own state
//   and retries), no workers or no decoder for the file at all, the source closed. The stack fails, as any request does;
// - anything else is passing (a worker that trapped or ran out of memory and was replaced, a File that couldn't be read,
//   an error with no code of ours): tried once more; when that fails too, a black layer that is not remembered, so that
//   a later request decodes it again.
const DAMAGE_CODES = new Set(["codec", "output_size", "FRAME_SPAN_INVALID", "DV_DATA_DAMAGED"]);
const REQUEST_CODES = new Set(["CANCELLED", "DV_DATA_PENDING", "DV_STORAGE_FAILED", "DV_WORKERS_UNAVAILABLE", "DV_CODEC_UNSUPPORTED", "LOCAL_SOURCE_CLOSED",
  "LOCAL_FILE_TOO_LARGE", "LOCAL_FRAME_OUT_OF_RANGE"]);
const failureKind = (error) => {
  const code = error && typeof error.code === "string" ? error.code : null;
  if (!error || error.cancelled || REQUEST_CODES.has(code) || (code && code.startsWith("unsupported:"))) return "request";
  return DAMAGE_CODES.has(code) ? "damage" : "passing";
};
// What the pane says of the frame: the decoder's words, short.
const damageReason = (error) => {
  const text = String((error && error.message) || error || "").trim().replace(/\s+/g, " ");
  return !text ? "it can't be decoded" : text.length > 120 ? `${text.slice(0, 117)}...` : text;
};
// A black layer of `like`'s shape and sample format (colour: opaque black; grey: stored value 0, with like's numbers).
function blackLayer(like) {
  const data = new Uint8Array(like.dataBytes.length);
  if (like.sampleFormat === "rgba8") for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { ...like, dataBytes: data };
}
// Colour layers as RGBA8 (a stack's and a texture's colour format).
const colourLayers = (layers) => layers.map((r) => (r.sampleFormat === "rgb8" ? asRgba(r) : r));
// The shape of a black layer of frame `frameIndex` from its file's header alone, when no frame of the request decoded:
// colour RGBA8, grey stored 16 bits (signed with PixelRepresentation 1).
function headerLayer(metadata, frameIndex) {
  const width = Number(metadata.Columns) || 0;
  const height = Number(metadata.Rows) || 0;
  if (VC.isColorInstance(metadata)) return blackLayer({ frameIndex, route: "wasm", width, height, sampleFormat: "rgba8", dataBytes: { length: width * height * 4 } });
  const sampleFormat = Number(metadata.PixelRepresentation) === 1 ? "int16" : "uint16";
  return { ...blackLayer({ frameIndex, route: "wasm", width, height, sampleFormat, dataBytes: { length: width * height * 2 } }), storedMin: 0, storedMax: 0 };
}

const studyUidOf = (payload) => String(payload.studyInstanceUID || payload.studyUid || "").trim();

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
   * maxVolumeBytes? (1 GiB: a volume's stored samples at 2 bytes a voxel, 4 when it is finished as f32), textureCacheBytes?,
   * compression? (accepted; textures here are never gzipped), createWorker? (tests), createRegistrationWorker? (a source with
   * its own createWorker and none of these can't register), registrationIdleMs? (30 s), wasmModuleUrl? /
   * wasmModule? (the worker's dcmnorm-wasm), frameIndexCache? (a FrameIndexCache, or false; default createFrameIndexCache()
   * where IndexedDB exists, else false), pool? (createWorkers: workers that the source has for as long as it is open,
   * in place of its own).
   */
  constructor(opts = {}) {
    this.kind = "wasm";
    const createRegistrationWorker = opts.createRegistrationWorker || (opts.createWorker ? null : registrationWorkerFactory(opts));
    this._registrar = createRegistrationWorker ? createRegistrar({ createWorker: createRegistrationWorker, idleMs: opts.registrationIdleMs }) : null;
    this.capabilities = this._registrar ? LOCAL_CAPABILITIES : Object.freeze(LOCAL_CAPABILITIES.filter((c) => c !== "register"));
    this.wsReady = true;
    this.requestCount = 0;
    this.lastRequestId = null;
    this.bytesReceived = 0;
    this.pingLatencySamplesMs = [];
    this.stackSlabBytes = VC.DEFAULT_STACK_SLAB_TARGET_BYTES;
    this.stackSlabMinBytes = STACK_SLAB_MIN_STACK_BYTES;
    this.stats = { decodes: 0, frameIndex: { cached: 0, scanned: 0 }, routes: Object.fromEntries(FRAME_ROUTES.map((r) => [r, 0])), wholeReads: 0 };
    this.colorTextureBytesPerPixel = COLOR_TEXTURE_BYTES_PER_PIXEL;
    this.wholeReadMaxBytes = wholeReadLimit(opts);
    this._frameIndexCache = opts.frameIndexCache === false ? null : opts.frameIndexCache || (availableIndexedDB() ? createFrameIndexCache() : null);
    this._wasmVersion = null;
    this.maxVolumeBytes = Number(opts.maxVolumeBytes) > 0 ? Number(opts.maxVolumeBytes) : DEFAULT_MAX_VOLUME_BYTES;
    this.compression = opts.compression === "gzip" ? "gzip" : "none";
    this._records = new Map(); // file id -> instance record (its frameIndex)
    this._inflight = new Map(); // _frame key -> shared frame job
    this._frameJobs = new Map(); // pool job id -> shared frame job
    this._reindexing = new Map(); // file id -> the one re-index of that file (FRAME_SPAN_INVALID)
    // file id -> {frames: Map(frameIndex -> reason), black (a black layer of its shape)}: frames of a stack that could not be
    // decoded this session (_stackLayers). Each is a black layer from then on and is not decoded again.
    this._damaged = new Map();
    // file id -> Map(frameIndex -> reason): frames of a stack that couldn't be decoded the last time, for a passing reason.
    this._unshown = new Map();
    // file id -> Map(frameIndex -> warning): frames that were decoded although something is wrong with them (frameWarnings).
    this._warned = new Map();
    this._twoValues = new TwoValues();
    this._listeners = new Map();
    this._observers = [];
    this._pending = new Map();
    this._seq = 0;
    this._index = null;
    this._patient = null;
    this._loaded = new Map();
    this._wsiLayoutsInflight = new Map(); // `${study uid}\n${series uid}` -> {promise, jobId} of the one layout job running
    this._wsiLayouts = new Map(); // study uid -> Map(series uid -> {layout, sopByInputIndex}) (studies.wsiLayout)
    // study uid -> generation, bumped when the study gains instances (addObjects) and on close: a layout job started under
    // an older generation answers its own caller but is neither joined nor cached afterwards.
    this._wsiGenerations = new Map();
    this._wsiClosed = false;
    // Debug (window.__dvSource.requestLog): null until the page's debug hook turns it on with []; then every request, in
    // order, as { action, sopInstanceUID, frameIndex } (null when the payload has none), the last REQUEST_LOG_MAX of them.
    this.requestLog = null;
    this._readyFired = false;
    this._lru = createTextureLru({ maxBytes: opts.textureCacheBytes });
    // close() stops a listing still running (and a caller's own signal does too).
    this._abort = new AbortController();
    if (opts.signal) {
      if (opts.signal.aborted) this._abort.abort();
      else opts.signal.addEventListener("abort", () => this._abort.abort(), { once: true });
    }
    // dcmnorm-wasm on its way to the workers, and {isDone} once one of them has it.
    let isLoading = false;
    let most = 0; // workers that load it themselves are not equally far
    const onWasmProgress = (bytes) => {
      if (bytes <= most) return;
      most = bytes;
      isLoading = true;
      this._emit("progress", { phase: "load", bytes });
    };
    const createWorker = opts.createWorker || moduleWorkerFactory({ ...opts, onWasmProgress });
    // opts.pool: workers that are the host session's (createWorkers), lent to this source.
    this._pool = opts.pool ? opts.pool.lend(onWasmProgress) : createDecodePool({ workers: opts.workers, createWorker });
    this._pool.started.then(() => isLoading && this._emit("progress", { phase: "load", isDone: true }), () => {});
    this._videos = new LocalVideos({ pool: this._pool, createWorker, blobOf: opts.blobOf, wireFile, stats: this.stats, limit: () => this.wholeReadMaxBytes });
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
    } catch (error) {
      this._wasmVersion = null;
      // The headers need the same workers.
      if (error.code === WORKERS_UNAVAILABLE) throw error;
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
      if (merged.length) {
        this._loaded.delete(studyUid);
        this._forgetWsiLayouts(studyUid);
      }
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

  /** Objects of addObjects that the reader gave up: out of the study. What was opened stays. */
  dropObjects(studyUid, sops) {
    const open = this._requireIndex().studies.get(studyUid);
    const given = new Set(sops || []);
    const gone = open ? open.instances.filter((inst) => given.has(inst.sop) && /^added-/.test(String(inst.id))) : [];
    if (!gone.length) return;
    open.instances = open.instances.filter((inst) => !gone.includes(inst));
    for (const inst of gone) this._index.files.delete(inst.id);
    const modalityOf = (inst) => inst.metadata && inst.metadata.Modality;
    const left = new Set(open.instances.map(modalityOf));
    for (const inst of gone) if (!left.has(modalityOf(inst))) open.modalities.delete(modalityOf(inst));
    this._loaded.delete(studyUid);
    this._forgetWsiLayouts(studyUid);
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
    this._videos.close();
    if (this._registrar) this._registrar.close();
    this._pool.terminate();
    this._lru.clear();
    this._loaded.clear();
    this._wsiClosed = true; // a layout job still running caches nothing
    this._wsiLayouts.clear();
    this._wsiLayoutsInflight.clear();
  }

  // The study's cached slide layouts and the layout jobs running for it are dropped, and its generation moves on.
  _forgetWsiLayouts(studyUid) {
    this._wsiGenerations.set(studyUid, (this._wsiGenerations.get(studyUid) || 0) + 1);
    this._wsiLayouts.delete(studyUid);
    for (const key of [...this._wsiLayoutsInflight.keys()]) if (key.startsWith(`${studyUid}\n`)) this._wsiLayoutsInflight.delete(key);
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
    if (this._patient && this._patient !== patient) this.cancel([...this._pending.values()].filter((e) => e.action === "studies.register").map((e) => e.id));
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
    // By `<sop>.dcm`, so the order doesn't depend on how the files were named or listed.
    const instances = study.instances.slice().sort((a, b) => bySopFile(a.sop, b.sop));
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

  // Before any frame of an instance is decoded: a video is opened, and what its stream holds is how many frames there are.
  async _openVideo(instance, file) {
    if (!isVideo(instance.metadata)) return null;
    const record = this._recordOf(file.id);
    const video = await this._videos.open(record);
    instance.metadata.NumberOfFrames = video.frames;
    record.metadata.NumberOfFrames = video.frames;
    return video;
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

  // The shared job for one frame: started once, joined by every request asking for the same frame while it runs.
  _frameJob(entry, record, k, opts) {
    if (entry.cancelled) throw cancelledError();
    const key = `${record.id}:${k}:${opts.output}:${opts.targetMaxDim ?? ""}:${opts.icc}`;
    let job = this._inflight.get(key);
    if (!job) {
      // A vendor slide file's tile: read from the file and decoded in the worker as a frame of its transfer syntax.
      const run = record.slide
        ? this._pool.run("slideFrame", this._slideMessage(record, k, opts), { priority: entry.priority })
        : this._pool.run("frame", frameMessage(this._frameRecord(record, k), k, { ...opts, wholeReadMaxBytes: this.wholeReadMaxBytes }), { priority: entry.priority });
      job = { key, id: run.jobId, index: record.frameIndex, holders: new Set(), promise: null };
      const forget = () => {
        if (this._inflight.get(key) === job) this._inflight.delete(key);
        this._frameJobs.delete(job.id);
      };
      job.promise = run.then(
        (result) => {
          forget();
          if (result && Object.hasOwn(this.stats.routes, result.route)) this.stats.routes[result.route] += 1;
          this._countWholeReads(result);
          this._noteWarning(record.id, k, result.warning);
          this._noteValues(record, k, result, opts);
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
    } else {
      // A caller of higher priority joining a queued job (the displayed frame joining a background stack layer) raises it.
      this._pool.raise(job.id, entry.priority);
    }
    job.holders.add(entry);
    entry.jobs.push(job.id);
    return job;
  }

  // The record that frame k is read from: another one where a frame lies outside its file (storage-source.js).
  _frameRecord(record) {
    return record;
  }

  // The slideFrame / slideRender message of frame k of a vendor slide file's instance; a frame it hasn't is refused.
  _slideMessage(record, k, extra) {
    const msg = slideMessage(record, k, extra);
    if (!msg) throw coded("LOCAL_FRAME_OUT_OF_RANGE", `there is no frame ${k} in slide instance ${record.sop}`);
    return msg;
  }

  // A part of `entry`'s work that can be stopped alone (cancel()); it stops with the request too. Its jobs are the request's
  // as well, and a frame job that another request (or the rest of this one) holds keeps running when it is stopped.
  _subEntry(entry) {
    let stopped = false;
    const sub = Object.create(entry, { cancelled: { get: () => stopped || entry.cancelled } });
    const jobs = [];
    jobs.push = (...ids) => {
      entry.jobs.push(...ids);
      return Array.prototype.push.apply(jobs, ids);
    };
    sub.jobs = jobs;
    sub.cancel = () => {
      if (stopped) return;
      stopped = true;
      for (const jobId of jobs) this._dropJob(sub, jobId);
    };
    return sub;
  }

  // A request lets go of a job: a shared frame job still wanted by another request keeps running.
  _dropJob(entry, jobId) {
    if (this._videos.drop(entry, jobId)) return;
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
        // The file is still arriving or its storage fails: the index stays, and the next failure asks again.
        const arriving = r && r.kind === "pending";
        if (arriving || (r && r.reason === "storage")) {
          this._reindexing.delete(record.id);
          if (arriving) throw Object.assign(coded("DV_DATA_PENDING", `${r.needBytes} bytes of the file are needed to find its frames`), { needBytes: r.needBytes });
          throw coded("DV_STORAGE_FAILED", "the stored file can't be read to find its frames");
        }
        record.frameIndex = r && r.kind === "dicom" ? r.frameIndex || null : null;
      });
      this._reindexing.set(record.id, pending);
    }
    try {
      await pending;
    } catch (error) {
      if (error && (error.code === "DV_DATA_PENDING" || error.code === "DV_STORAGE_FAILED")) throw error;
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
    // A video comes at its own size: the renderer takes what dcmnorm decodes (up to 8192 x 8192).
    if (isVideo(record.metadata)) return record.video ? this._videos.frame(entry, record, frameIndex) : this._videos.open(record).then(() => this._videos.frame(entry, record, frameIndex));
    // A targetMaxDim the frame already fits changes nothing: left out, so the job is the one other requests share.
    const meta = record.metadata || {};
    const fits = targetMaxDim != null && targetMaxDim >= Math.max(Number(meta.Rows) || Infinity, Number(meta.Columns) || Infinity);
    const opts = { output, targetMaxDim: targetMaxDim == null || fits ? undefined : targetMaxDim, icc };
    // A vendor slide file has no frame index to re-read.
    if (record.slide) return this._frameJob(entry, record, frameIndex, opts).promise;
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
    if (Array.isArray(this.requestLog)) {
      if (this.requestLog.length >= REQUEST_LOG_MAX) this.requestLog.splice(0, this.requestLog.length - REQUEST_LOG_MAX + 1);
      this.requestLog.push({ action, sopInstanceUID: payload && payload.sopInstanceUID != null ? String(payload.sopInstanceUID) : null, frameIndex: payload && payload.frameIndex != null ? Number(payload.frameIndex) : null });
    }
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

  /** No pair that was registered is on screen any more: the registration's worker needn't keep its volumes. */
  releaseRegistration() {
    if (this._registrar) this._registrar.release();
  }

  cancel(ids) {
    for (const id of (ids || []).filter(Boolean)) {
      const entry = this._pending.get(id);
      if (!entry || entry.cancelled) continue;
      entry.cancelled = true;
      for (const jobId of entry.jobs) this._dropJob(entry, jobId);
      if (entry.registration) entry.registration.cancel();
      entry.reject(cancelledError());
    }
  }

  _job(entry, op, msg, { transfer } = {}) {
    if (entry.cancelled) throw cancelledError();
    const run = this._pool.run(op, msg, { priority: entry.priority, transfer });
    entry.jobs.push(run.jobId);
    this.stats.decodes += 1;
    const promise = run.then((result) => {
      this._countWholeReads(result);
      return result;
    });
    promise.jobId = run.jobId;
    return promise;
  }

  // stats.wholeReads: a result's files read whole (wholeReads, else one for wholeRead).
  _countWholeReads(result) {
    if (!result || !result.wholeRead) return;
    this.stats.wholeReads += Number(result.wholeReads) > 0 ? Number(result.wholeReads) : 1;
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
      "studies.videoInfo": this._videoInfo,
      "studies.wsiLayout": this._wsiLayout,
      "studies.wsiTile": this._wsiTile,
      "studies.palette": this._palette,
      "studies.overlays": this._overlays,
      "studies.segmentation": this._segmentation,
      "studies.segmentationFrames": this._segmentationFrames,
      "studies.parametricMap": this._parametricMap,
      "studies.parametricMapFrames": this._parametricMapFrames,
      "studies.structureSet": this._structureSet,
      "studies.annotations": this._annotations,
      "studies.surfaces": this._surfaces,
      "studies.shape": this._shape,
      "studies.register": this._registrar && this._register,
    }[action];
    if (!handler) throw coded("LOCAL_UNSUPPORTED_ACTION", `${action} is not available for local files`);
    await this.ready;
    return handler.call(this, entry, payload);
  }

  // A texture response from the LRU or the worker. What the LRU keeps is never handed out: the viewer may rebias an
  // uncompressed payload in place. `produce` answers {texture, dataBytes} (one buffer: an uncompressed one is handed out
  // as a copy) or {texture, dataParts} (a stack's or volume's layers, in order): the LRU keeps the layers and each answer
  // is their assembly, a fresh buffer, so a miss costs no copy beyond the assembly itself and only a hit copies.
  // A null key is not kept: a video's. The pane has a window of its frames on the GPU, and a long one played from end to
  // end would only fill the LRU with frames that are gone again before they are shown a second time.
  async _texture(entry, key, produce) {
    const cached = key === null ? undefined : this._lru.get(key);
    const out = cached || (await produce());
    if (!cached && key !== null && !(out.texture && out.texture.incomplete)) this._lru.set(key, out, out.dataParts ? out.dataParts.reduce((n, part) => n + part.length, 0) : (out.dataBytes && out.dataBytes.length) || 0);
    const { dataParts, ...rest } = out;
    // Copied in turns: a volume's copy in one task would hold the page.
    let dataBytes;
    if (dataParts) dataBytes = await assembleInTurns(dataParts);
    else dataBytes = out.texture && out.texture.compression === "none" ? await assembleInTurns([out.dataBytes]) : out.dataBytes;
    return { ...rest, texture: { ...out.texture }, dataBytes };
  }

  async _metadata(entry, payload) {
    const studyUid = studyUidOf(payload);
    const loaded = this._load(studyUid);
    return { studyInstanceUID: studyUid, metadata: loaded.metadata, fromCache: loaded.fromCache, generatedAt: loaded.generatedAt };
  }

  // studies.render: an image windowed to 8 bits. dcmnorm-wasm has no JPEG passthrough: passthrough is always false.
  async _render(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    if (!VC.isRenderableImageInstance(instance)) {
      if (VC.isPdfInstance(instance)) throw new Error("Selected SOP instance is a DICOM PDF and cannot be rendered as an image");
      throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
    }
    const video = await this._openVideo(instance, file);
    const format = String(payload.format || "jpeg").toLowerCase() === "png" ? "png" : "jpeg";
    const numberOfFrames = frameCountOf(instance.metadata);
    const frameIndex = askedFrame(instance, payload.frameIndex);
    // `ownSize` (this source's own): not fitted to a viewport, which is 64 to 4096 wide and high.
    const { width, height } = payload.ownSize === true
      ? { width: Number(instance.metadata.Columns), height: Number(instance.metadata.Rows) }
      : fitDimensionsToViewport(
          instance.metadata.Columns,
          instance.metadata.Rows,
          clampDimension(payload.viewportWidth ?? payload.width, 1024),
          clampDimension(payload.viewportHeight ?? payload.height, 1024)
        );
    let windowCenter = VC.parseOptionalFiniteNumber(payload.windowCenter);
    let windowWidth = VC.parseOptionalFiniteNumber(payload.windowWidth);
    if (payload.autoLevel !== false && windowCenter == null && windowWidth == null) {
      ({ windowCenter = null, windowWidth = null } = VC.resolveDefaultWindowOptions({}, instance.metadata));
    }
    const startedAt = Date.now();
    const { showOverlays, overlayIndex } = payload;
    const options = renderOptions({ format, width, height, windowCenter, windowWidth, showOverlays, overlayIndex });
    // The one frame as its own object (only the header and its span read); no frame index: the file read whole.
    const record = this._recordOf(file.id);
    const rendered = video ? await this._renderVideoFrame(entry, record, frameIndex, options) : await this._renderFrame(entry, record, frameIndex, options);
    if (rendered.warning) this._noteWarning(file.id, frameIndex, rendered.warning);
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

  // {mimeType, width, height, dataBytes} of one frame by the worker's `render`; `options`: renderOptions'.
  _renderFrame(entry, record, k, options) {
    if (record.slide) return this._job(entry, "slideRender", this._slideMessage(record, k, { options }));
    return this._withReindex(record, () => {
      const index = record.frameIndex;
      return { promise: this._job(entry, "render", renderMessage(this._frameRecord(record, k), k, options, this.wholeReadMaxBytes)), index };
    });
  }

  async _renderVideoFrame(entry, record, k, options) {
    for (;;) {
      const segment = this._videos.segmentOf(record, k);
      try {
        return await this._job(entry, "videoRender", { ...this._videos.message(record, segment), first: k, options });
      } catch (error) {
        if (!this._videos.takesEarlier(record, segment, error)) throw error;
      }
    }
  }

  // What is known about a video: how many frames its stream holds (NumberOfFrames in the metadata is set to that), its rate,
  // and what is damaged or missing. videoStatus(sop) is the same without asking, with the damage found since.
  async _videoInfo(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    if (!(await this._openVideo(instance, file))) throw new Error(`SOP instance ${sopUid} is not a video`);
    return { studyInstanceUID: studyUid, sopInstanceUID: sopUid, ...this.videoStatus(studyUid, sopUid) };
  }

  isVideo(studyUid, sopUid) {
    const loaded = this._loaded.get(studyUid);
    const instance = loaded && loaded.bySop.get(sopUid);
    return !!instance && isVideo(instance.metadata);
  }

  videoStatus(studyUid, sopUid) {
    const loaded = this._loaded.get(studyUid);
    const instance = loaded && loaded.bySop.get(sopUid);
    const video = instance && this._recordOf(this._file(loaded, instance.filePath).id).video;
    if (!video) return null;
    const { codec, frames, declaredFrames, frameRate, incomplete, damaged } = video;
    return { codec, frames, declaredFrames, frameRate, incomplete, damagedFrames: [...damaged].map(([frameIndex, reason]) => ({ frameIndex, reason })).sort((a, b) => a.frameIndex - b.frameIndex) };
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

  // studies.imageTexture: one frame's stored values.
  async _imageTexture(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    await this._openVideo(instance, file);
    if (!VC.isRenderableImageInstance(instance)) throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
    const frameIndex = askedFrame(instance, payload.frameIndex);
    const targetMaxDim = VC.resolveTextureMaxDim(payload);
    // A colour JPEG baseline image too: this source has no passthrough (studies.render decodes it as well), so its texture
    // is the one decode of it there is (the browser's JPEG decoder where it is faithful, else dcmnorm-wasm's).
    const color = VC.isColorInstance(instance.metadata);
    const window = color ? {} : VC.resolveDefaultWindowOptions(payload, instance.metadata);
    const key = isVideo(instance.metadata) ? null : JSON.stringify(["image", studyUid, sopUid, frameIndex, targetMaxDim ?? null, window]);
    const out = await this._texture(entry, key, async () => {
      // A frame of a multiframe image (a cine) whose bytes are damaged is black, as a stack's layer is (_stackLayers), and
      // said in the pane's note; it isn't decoded again. Any other failure, and a single image's, stays the request's.
      const cineFrame = !isVideo(instance.metadata) && frameCountOf(instance.metadata) > 1;
      let result = null;
      let error = null;
      if (!cineFrame || !this._damaged.get(file.id)?.frames.has(frameIndex)) {
        try {
          result = await this._frame(entry, file, frameIndex, { output: "texture", targetMaxDim, icc: "apply" });
        } catch (failure) {
          if (!cineFrame || failureKind(failure) !== "damage") throw failure;
          error = failure;
        }
      }
      if (!result) {
        const record = this._recordOf(file.id);
        if (error) this._noteDamage(file.id, frameIndex, error, headerLayer(record.metadata, frameIndex));
        const layers = await this._stackLayers(entry, [{ file, record, frameIndex }], [0]);
        const [layer] = colourLayers(layers);
        const texture = image2dMeta(layer, { values: frameValuesAt(record.frameIndex && record.frameIndex.values, frameIndex), frameIndex, window });
        return { texture: layers.incomplete ? { ...texture, incomplete: true } : texture, dataBytes: layer.dataBytes };
      }
      return { texture: withAskedWindow(result.texture, window), dataBytes: result.dataBytes };
    });
    return { studyInstanceUID: studyUid, sopInstanceUID: sopUid, seriesInstanceUID: instance.seriesUid, frameIndex, ...out };
  }

  // studies.imageStackTexture: the frames of an image, or the images of a series, as layers; all of them or one slab.
  async _imageStackTexture(entry, payload) {
    const studyUid = studyUidOf(payload);
    if (!studyUid) throw new Error("Missing studyInstanceUID");
    const loaded = this._load(studyUid);
    const { bySop } = loaded;
    const asked = Array.isArray(payload.sopInstanceUIDs) && payload.sopInstanceUIDs.length > 0 ? payload.sopInstanceUIDs : [payload.sopInstanceUID];
    for (const instance of asked.map((sop) => bySop.get(String(sop || "").trim()))) if (instance) await this._openVideo(instance, this._file(loaded, instance.filePath));
    const slabOpts = { slabTargetBytes: this.stackSlabBytes };
    const slab = VC.resolveSlabRange(payload);
    const limit = VC.resolveMaxStackBytes(payload);
    const estimate = VC.estimateFrameStackSize(bySop, payload);
    if (estimate) {
      // viewer-core counts colour at RGB8's 3 bytes; the frame op's colour layers are RGBA8.
      const first = bySop.get(Array.isArray(payload.sopInstanceUIDs) && payload.sopInstanceUIDs.length > 0 ? String(payload.sopInstanceUIDs[0]) : String(payload.sopInstanceUID || "").trim());
      const layerBytes = estimate.rows * estimate.cols * (first && VC.isColorInstance(first.metadata) ? this.colorTextureBytesPerPixel : 2);
      if (slab) VC.checkSlabRange(slab, estimate.frameCount, layerBytes, limit, slabOpts);
      else if (layerBytes * estimate.frameCount > limit) throw VC.frameStackTooLargeError(estimate.frameCount, estimate.cols, estimate.rows, limit);
    }

    const sopInstanceUIDs = Array.isArray(payload.sopInstanceUIDs) && payload.sopInstanceUIDs.length > 0 ? payload.sopInstanceUIDs.map(String) : null;
    let sources;
    let seriesInstanceUID = null;
    let representative;
    let shown = 0; // the displayed layer (of the whole stack), decoded first
    if (sopInstanceUIDs) {
      sources = [];
      let first = null;
      for (const sopUid of sopInstanceUIDs) {
        const instance = bySop.get(sopUid);
        if (!instance) throw new Error(`Requested SOP instance ${sopUid} is not present in study metadata`);
        if (!VC.isRenderableImageInstance(instance)) throw new Error(`SOP instance ${sopUid} is not image-renderable (missing pixel data)`);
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
      const { instance, file } = this._instance(payload);
      if (!VC.isRenderableImageInstance(instance)) throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
      const n = frameCountOf(instance.metadata);
      sources = [{ file, frameIndices: Array.from({ length: n }, (_, i) => i) }];
      seriesInstanceUID = instance.seriesUid;
      representative = instance.metadata;
      shown = askedFrame(instance, payload.frameIndex);
    }

    // Colour JPEG baseline frames too (no passthrough here): each decoded once into its RGBA8 layer, as a video's are.
    const color = VC.isColorInstance(representative);
    const totalFrames = sources.reduce((total, s) => total + (s.frameIndices ? s.frameIndices.length : 1), 0);
    const rows = Number(representative.Rows) || 0;
    const cols = Number(representative.Columns) || 0;
    const frameBytes = rows > 0 && cols > 0 ? rows * cols * (color ? this.colorTextureBytesPerPixel : 2) : 0;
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
    const key = isVideo(representative) ? null : JSON.stringify(["stack", studyUid, sopInstanceUIDs || String(payload.sopInstanceUID || ""), slab, window]);
    const out = await this._texture(entry, key, () => this._stackFromFrames(entry, layers, { window, first: first >= 0 && first < layers.length ? first : 0 }));
    return {
      studyInstanceUID: studyUid,
      ...(seriesInstanceUID ? { seriesInstanceUID } : {}),
      frameCount: slab ? slab.count : totalFrames,
      ...(slab ? { frameStart: slab.start, totalFrames } : {}),
      ...out,
    };
  }

  // One `frame` job per layer (output "pixels" for a volume, "texture" for a stack), `order` first: their results in layer
  // order. A failed layer drops the request's other queued jobs (a volume's; a stack's are _stackLayers').
  async _framesOf(entry, layers, order, output) {
    const jobs = new Array(layers.length);
    for (const i of order) jobs[i] = this._frame(entry, layers[i].file, layers[i].frameIndex, { output });
    try {
      return await Promise.all(jobs);
    } catch (error) {
      if (!entry.cancelled) for (const jobId of entry.jobs) this._dropJob(entry, jobId);
      throw error;
    }
  }

  // A stack's layers, as _framesOf, but a frame that fails does not fail the stack (failureKind): a damaged one is a black
  // layer, remembered (this._damaged: frameDamage) and never decoded again; a passing failure is tried once more, and
  // then a black layer that isn't remembered (this._unshown) and leaves the stack uncached (texture.incomplete), so a
  // later request decodes it again. With no layer decoded, the black layer's shape is the header's. Only the request's
  // own end (cancelled, pending, no workers, no decoder) fails it, once every layer has settled.
  async _stackLayers(entry, layers, order) {
    const known = (l) => this._damaged.get(l.file.id)?.frames.has(l.frameIndex);
    const decode = (i) => this._frame(entry, layers[i].file, layers[i].frameIndex, { output: "texture" });
    const jobs = new Array(layers.length);
    for (const i of order) if (!known(layers[i])) jobs[i] = decode(i);
    let settled = await Promise.allSettled(Array.from(jobs, (job) => job || null));
    const failRequest = () => {
      const failed = settled.find((s) => s.status === "rejected" && failureKind(s.reason) === "request");
      if (!failed && !entry.cancelled) return;
      if (!entry.cancelled) for (const jobId of entry.jobs) this._dropJob(entry, jobId);
      throw entry.cancelled ? cancelledError() : failed.reason;
    };
    failRequest();
    // Passing failures: once more (a worker that trapped has been replaced by now).
    const again = settled.map((s, i) => (s.status === "rejected" && failureKind(s.reason) === "passing" ? i : -1)).filter((i) => i >= 0);
    if (again.length > 0) {
      const retried = await Promise.allSettled(again.map(decode));
      settled = settled.slice();
      again.forEach((i, k) => (settled[i] = retried[k]));
      failRequest();
    }
    const good = settled.find((s) => s.status === "fulfilled" && s.value);
    const like = good ? good.value : layers.map((l) => this._damaged.get(l.file.id)?.black).find(Boolean) || headerLayer(layers[0].record.metadata, layers[0].frameIndex);
    let incomplete = false;
    const out = settled.map((s, i) => {
      const { file, frameIndex } = layers[i];
      if (s.status === "fulfilled" && s.value) {
        this._unshown.get(file.id)?.delete(frameIndex);
        return s.value;
      }
      if (s.status === "rejected") {
        const kind = failureKind(s.reason);
        if (kind === "damage") {
          this._noteDamage(file.id, frameIndex, s.reason, like);
        } else {
          if (!this._unshown.has(file.id)) this._unshown.set(file.id, new Map());
          this._unshown.get(file.id).set(frameIndex, damageReason(s.reason));
          incomplete = true;
        }
      }
      return { ...blackLayer(like), frameIndex };
    });
    if (incomplete) out.incomplete = true;
    return out;
  }

  // Frame `frameIndex` of file `id` is damaged (for the session); `like`: a layer of its shape, for its black layer.
  _noteDamage(id, frameIndex, error, like) {
    if (!this._damaged.has(id)) this._damaged.set(id, { frames: new Map(), black: blackLayer(like) });
    this._damaged.get(id).frames.set(frameIndex, damageReason(error));
    this._unshown.get(id)?.delete(frameIndex);
  }

  /**
   * Frames of an instance that a stack shows as black layers: {damagedFrames, unshownFrames} ([{frameIndex, reason}] each),
   * or null when there is none. damagedFrames: their bytes are damaged (for the session); unshownFrames: they couldn't be
   * decoded the last time they were asked for, for another reason (a later request tries again).
   */
  frameDamage(studyUid, sopUid) {
    const loaded = this._loaded.get(studyUid);
    const instance = loaded && loaded.bySop.get(sopUid);
    if (!instance) return null;
    let id;
    try {
      id = this._file(loaded, instance.filePath).id;
    } catch {
      return null;
    }
    const listed = (map) => [...(map || [])].map(([frameIndex, reason]) => ({ frameIndex, reason })).sort((a, b) => a.frameIndex - b.frameIndex);
    const damagedFrames = listed(this._damaged.get(id)?.frames);
    const unshownFrames = listed(this._unshown.get(id));
    return damagedFrames.length || unshownFrames.length ? { damagedFrames, unshownFrames } : null;
  }

  // The values of a grey frame that was decoded in full size, for seriesValues.
  _noteValues(record, frameIndex, result, { targetMaxDim } = {}) {
    if (!result || targetMaxDim || typeof result.storedMin !== "number") return;
    const { StudyInstanceUID: study, SeriesInstanceUID: series, SOPInstanceUID: sop } = record.metadata || {};
    const given = result.route === "legacy" && result.texture
      ? { slope: result.texture.rescaleSlope, intercept: result.texture.rescaleIntercept }
      : frameValuesAt(record.frameIndex && record.frameIndex.values, frameIndex) || {};
    const scale = { slope: Number.isFinite(given.slope) ? given.slope : 1, intercept: Number.isFinite(given.intercept) ? given.intercept : 0 };
    if (this._twoValues.note({ study, series, sop, frameIndex }, result, scale)) this._emit("seriesvalues", { studyUid: study, seriesUid: series });
  }

  /** Of a series whose images, as far as they were decoded, hold two values in all (two-values.js of()), else null. */
  seriesValues(studyUid, seriesUid) {
    return this._twoValues.of(studyUid, seriesUid);
  }

  // What the decoder said of frame `frameIndex` of file `id`, which it decoded nevertheless; nothing: it is whole.
  _noteWarning(id, frameIndex, warning) {
    if (!warning) {
      this._warned.get(id)?.delete(frameIndex);
      return;
    }
    if (!this._warned.has(id)) this._warned.set(id, new Map());
    this._warned.get(id).set(frameIndex, warning);
  }

  /**
   * Frames of an instance that are shown although something is wrong with them, of those that were decoded so far:
   * [{frameIndex, warning}] (FrameDecoder.warning: "image_data_missing" | "completeness_unknown" | "color_order_uncertain" | "bit_depth_uncertain" |
   * "end_marker_missing"), or null when there is none.
   */
  frameWarnings(studyUid, sopUid) {
    const loaded = this._loaded.get(studyUid);
    const instance = loaded && loaded.bySop.get(sopUid);
    if (!instance || !this._warned.size) return null;
    let id;
    try {
      id = this._file(loaded, instance.filePath).id;
    } catch {
      return null;
    }
    const frames = [...(this._warned.get(id) || [])].map(([frameIndex, warning]) => ({ frameIndex, warning })).sort((a, b) => a.frameIndex - b.frameIndex);
    return frames.length ? frames : null;
  }

  /**
   * A frame stack from one `frame` job per layer, the displayed layer (`first`) queued first and then outward. Every
   * layer takes the frame op: one with no frame index or a legacy route (Modality LUT Sequence, ICC, a frame FrameDecoder
   * can't take) comes back as its export's samples and rescale. Layers sharing one rescale and sample format are
   * assembled here; otherwise the worker packs them (stackPack). Colour and grey layers together: FRAME_STACK_MIXED.
   */
  async _stackFromFrames(entry, layers, { window, first }) {
    const raw = await this._stackLayers(entry, layers, outward(first, layers.length));
    const out = await this._stackOfLayers(entry, layers, raw, window);
    // A layer black for a passing reason: the stack is not kept (here or by the viewer), so a later request decodes it again.
    return raw.incomplete ? { ...out, texture: { ...out.texture, incomplete: true } } : out;
  }

  async _stackOfLayers(entry, layers, raw, window) {
    const colour = raw.map((r) => r.sampleFormat === "rgba8" || r.sampleFormat === "rgb8");
    if (colour.some((c) => c !== colour[0])) {
      const at = colour.indexOf(!colour[0]);
      throw coded("FRAME_STACK_MIXED", `Frame stack sources mix color and grayscale frames (layer ${at} is ${colour[at] ? "color" : "grayscale"}, layer 0 is ${colour[0] ? "color" : "grayscale"}) - cannot build a shared frame-stack texture`);
    }
    const results = colour[0] ? raw.map(asRgba) : raw;
    const dims = results.find((r) => r.width !== results[0].width || r.height !== results[0].height);
    if (dims) {
      throw coded("FRAME_DIMENSION_MISMATCH", `Frame stack sources do not share the same dimensions (expected ${results[0].width}x${results[0].height}, found ${dims.width}x${dims.height}) - cannot build a shared frame-stack texture`);
    }
    const values = layerValues(layers, results);
    const frameIndices = layers.map((l) => l.frameIndex);
    const parts = () => results.map((r) => r.dataBytes);
    if (colour[0]) return { texture: stackMeta(results, { values, frameIndices, window }), dataParts: parts() };
    const stored = results.map((r, i) => storedLayerOf(r, values[i]));
    const rescales = stored.map(({ slope, intercept }) => ({ slope, intercept }));
    if (sharedStored(stored)) return { texture: stackMeta(results, { values, frameIndices, window, rescales }), dataParts: parts() };
    // Layers whose rescale or sample format (uint16 / int16) differs: packed by the worker with the export's rule.
    const samples = await assembleInTurns(results.map((r) => r.dataBytes));
    const packed = await this._job(entry, "stackPack", { samples, layers: storedLayers(stored, results[0].width, results[0].height), contentKind: "framestack" }, { transfer: [samples.buffer] });
    const texture = stackMeta(results, { values, frameIndices, window, rescales, packed: packed.texture });
    return { texture, dataBytes: packed.dataBytes };
  }

  // The instances of a series that a request for all of it is about.
  _seriesInstances(loaded, series) {
    return series.instances || [];
  }

  // `payload.slices` ([{sopInstanceUID, frame?}]): the volume is of these images alone, a time point's of a series that
  // took its slices again and again. -> {images, frames (for each image: which of its frames; null: all)}.
  _volumeImages(images, slices) {
    if (!slices) return { images, frames: null };
    const wanted = new Map();
    for (const { sopInstanceUID, frame } of slices) {
      const sop = String(sopInstanceUID);
      if (!wanted.has(sop)) wanted.set(sop, []);
      wanted.get(sop).push(Math.max(0, Math.floor(Number(frame)) || 0));
    }
    const found = images.filter((image) => wanted.has(String(image.SOPInstanceUID)));
    if (found.length !== wanted.size) throw new Error("A requested slice is not an image of the series");
    return { images: found, frames: found.map((image) => (Number(image.NumberOfFrames) > 1 ? wanted.get(String(image.SOPInstanceUID)) : null)) };
  }

  // studies.mprVolumeTexture over the series' image instances, in metadata order, frame by frame:
  // the plan from the files' compact headers (volumePlan), one `frame` job per slice, then the stored
  // layers assembled here (one shared rescale and sample format, nothing to resample), packed by the worker (stackPack:
  // mixed rescale) or finished there (volumeFinish: deshear, irregular spacing, downsample).
  async _volumeTexture(entry, payload) {
    const studyUid = studyUidOf(payload);
    const seriesUid = String(payload.seriesInstanceUID || "").trim();
    if (!studyUid || !seriesUid) throw new Error("Missing studyInstanceUID or seriesInstanceUID");
    const loaded = this._load(studyUid);
    const series = (loaded.metadata.series || []).find((s) => String(s.SeriesInstanceUID) === seriesUid);
    if (!series) throw new Error("Requested series is not present in study metadata");
    const targetMaxDim = VC.resolveTextureMaxDim(payload);
    const instances = this._seriesInstances(loaded, series);
    const { images, frames } = this._volumeImages(instances.filter((instance) => VC.isRenderableImageInstance({ metadata: instance })), payload.slices);
    checkVolumeImages(images, { isVideo, maxBytes: this.maxVolumeBytes });
    const files = images.map((instance) => this._file(loaded, instance.filePath));
    const window = VC.resolveDefaultWindowOptions(payload, instances[0] || null);
    const ofSome = !!payload.slices;
    const key = JSON.stringify(["volume", studyUid, seriesUid, targetMaxDim ?? null, window, ...(ofSome ? [images.map((image) => image.SOPInstanceUID), frames] : [])]);
    const out = await this._texture(entry, key, async () => {
      const startedAt = Date.now();
      const records = files.map((f) => this._recordOf(f.id));
      const plan = await this._planVolume(entry, records, seriesUid, { frames, ofSome });
      checkVolumeBytes(plan.width * plan.height * plan.depth, 2, this.maxVolumeBytes);
      const built = await this._buildVolume(entry, { plan, files, records, window, targetMaxDim, seriesUid, ofSome });
      return { ...built, volumeBuildMs: Date.now() - startedAt };
    });
    const { volumeBuildMs, ...texture } = out;
    return { studyInstanceUID: studyUid, seriesInstanceUID: seriesUid, ...texture, volumeBuilt: true, volumeBuildMs: volumeBuildMs || 0 };
  }

  // dcmnorm-wasm planVolume's plan of a series' image records; ofSome: they, or `frames` of them, are not the whole series.
  _planVolume(entry, records, seriesUid, { frames = null } = {}) {
    return this._job(entry, "volumePlan", { files: headerFiles(records, frames), wholeReadMaxBytes: this.wholeReadMaxBytes });
  }

  // {texture, dataBytes | dataParts} of a planned volume.
  async _buildVolume(entry, { plan, files, records, window, targetMaxDim }) {
    const layers = plan.slices.map(({ file, frame }) => ({ file: files[file], record: records[file], frameIndex: frame }));
    const results = await this._framesOf(entry, layers, layers.map((_, i) => i), "pixels");
    return volumeTexture(plan, layers, results, { window, targetMaxDim, maxBytes: this.maxVolumeBytes, job: (op, msg, opts) => this._job(entry, op, msg, opts) });
  }

  // One series registered to another of the same patient (registration-match.js), in the registration's own worker: the series'
  // image records go there as they are, and their files are read and decoded there.
  async _register(entry, payload) {
    const { fixed, moving, mode, initialMatrix, sameSide, midline, priority } = registrationRequest(payload);
    for (let attempt = 0; ; ) {
      if (entry.cancelled) throw cancelledError();
      const { records, isNow, watch } = await this._registrationSides(entry, [fixed, moving]);
      // The files a series is made of name it for the worker: a study can gain images.
      const [a, b] = records.map((list) => registrationSeries(list, list.map((r) => r.id).join(" "), { isVideo }));
      checkSide(a, b, { mode, sameSide, midline }); // before anything is read
      const used = new Map(records.flat().map((r) => [r.id, r.frameIndex]));
      const message = { fixed: a, moving: b, mode, initialMatrix, sameSide, midline, wholeReadMaxBytes: this.wholeReadMaxBytes };
      const run = this._registrar.run(message, { priority });
      entry.registration = run;
      const unwatch = watch(() => run.cancel());
      try {
        const result = await run.promise;
        if (isNow()) return { mode, ...result, fixed, moving };
      } catch (error) {
        if (entry.cancelled || isNow()) {
          const stale = error && error.code === "FRAME_SPAN_INVALID" && used.has(error.fileId);
          if (!stale || attempt > 0 || !(await this._reindexOnce(this._recordOf(error.fileId), used.get(error.fileId)))) throw error;
          attempt += 1;
        }
      } finally {
        unwatch();
      }
      // Not what the two series are any more (an image of them came, went or was replaced, or a header says another side):
      // run again on what they are now.
    }
  }

  // The image records of the two sides, {studyInstanceUID, seriesInstanceUID} each -> {records: [[...], [...]], isNow() (they
  // are still what the series are), watch(changed) -> unwatch (changed() when they may not be)}. Local files don't change.
  async _registrationSides(entry, sides) {
    const recordsOf = ({ studyInstanceUID, seriesInstanceUID }) => {
      const loaded = this._load(studyInstanceUID);
      const series = (loaded.metadata.series || []).find((s) => String(s.SeriesInstanceUID) === seriesInstanceUID);
      if (!series) throw new Error("Requested series is not present in study metadata");
      const images = (series.instances || []).filter((instance) => VC.isRenderableImageInstance({ metadata: instance }));
      return images.map((instance) => this._recordOf(this._file(loaded, instance.filePath).id));
    };
    return { records: sides.map(recordsOf), isNow: () => true, watch: () => () => {} };
  }

  // A slide series' layout (levels, tile layouts, LABEL/OVERVIEW, optical paths) from the compact headers of its instances
  // (the worker's wsiLayout op, the files' bytes before Pixel Data), cached per series until the study gains an instance
  // (_forgetWsiLayouts: a job running then is neither joined by a later caller nor cached).
  // sopByInputIndex[i] is the SOP instance UID of the layout's inputIndex i.
  async _wsiLayout(entry, payload) {
    const studyUid = studyUidOf(payload);
    const seriesUid = String(payload.seriesInstanceUID || "").trim();
    if (!studyUid || !seriesUid) throw new Error("Missing studyInstanceUID or seriesInstanceUID");
    this._study(studyUid); // the selected patient's study, before a cached or running answer is handed out
    const cached = (this._wsiLayouts.get(studyUid) || new Map()).get(seriesUid);
    if (cached) return cached;
    // A concurrent first call for the series joins the running one (and runs its own if that one was cancelled).
    const key = `${studyUid}\n${seriesUid}`;
    const running = this._wsiLayoutsInflight.get(key);
    if (running) {
      // A caller of higher priority joining a queued job (a slide pane opening while a background caller describes the
      // series) raises it, as a frame job is.
      if (running.jobId != null) this._pool.raise(running.jobId, entry.priority);
      try {
        return await running.promise;
      } catch (error) {
        if (!error || error.code !== "CANCELLED" || entry.cancelled) throw error;
        return this._wsiLayout(entry, payload);
      }
    }
    const job = { promise: null, jobId: null };
    job.promise = this._describeSlide(entry, studyUid, seriesUid, job);
    this._wsiLayoutsInflight.set(key, job);
    const forget = () => this._wsiLayoutsInflight.get(key) === job && this._wsiLayoutsInflight.delete(key);
    job.promise.then(forget, forget);
    return job.promise;
  }

  // `job.jobId` is set to the worker job's id as soon as it is queued (before the first await), for joiners to raise.
  async _describeSlide(entry, studyUid, seriesUid, job = {}) {
    const generation = this._wsiGenerations.get(studyUid) || 0;
    const loaded = this._load(studyUid);
    const series = (loaded.metadata.series || []).find((s) => String(s.SeriesInstanceUID) === seriesUid);
    if (!series) throw new Error("Requested series is not present in study metadata");
    const instances = this._seriesInstances(loaded, series);
    const records = instances.map((instance) => this._recordOf(this._file(loaded, instance.filePath).id));
    // A vendor slide file's series: its layout is the file's own, read with its header (slide-file.js); no job.
    const vendor = records.length && records.every((r) => r.slide && r.slide.file === records[0].slide.file) ? records[0].slide.file : null;
    if (vendor) {
      const answer = { layout: vendor.layout, sopByInputIndex: [...vendor.layout.levels.map((l) => l.level.sopInstanceUid), ...vendor.layout.extras.map((e) => e.sopInstanceUid)] };
      if (this._wsiClosed || (this._wsiGenerations.get(studyUid) || 0) !== generation) return answer;
      if (!this._wsiLayouts.has(studyUid)) this._wsiLayouts.set(studyUid, new Map());
      this._wsiLayouts.get(studyUid).set(seriesUid, answer);
      return answer;
    }
    const { wholeReadMaxBytes } = this;
    const message = { files: headerFiles(records), seriesInstanceUid: seriesUid, wholeReadMaxBytes };
    const run = this._job(entry, "wsiLayout", message);
    job.jobId = run.jobId;
    const { wholeRead, wholeReads, ...layout } = await run;
    const answer = { layout, sopByInputIndex: instances.map((instance) => String(instance.SOPInstanceUID)) };
    // The study gained instances (or the source closed) while this job ran: its answer is its caller's only.
    if (this._wsiClosed || (this._wsiGenerations.get(studyUid) || 0) !== generation) return answer;
    if (!this._wsiLayouts.has(studyUid)) this._wsiLayouts.set(studyUid, new Map());
    this._wsiLayouts.get(studyUid).set(seriesUid, answer);
    return answer;
  }

  async _palette(entry, payload) {
    return this._job(entry, "palette", { file: this._segmentationFile(payload) });
  }

  // The overlay planes of an image with their pixels on `frames` (default the first), apart from its picture (overlay-ops.js).
  async _overlays(entry, payload) {
    const { instance, file } = this._instance(payload);
    const count = frameCountOf(instance.metadata);
    const frames = (Array.isArray(payload.frames) ? payload.frames : [0]).map(Number).filter((k) => Number.isInteger(k) && k >= 0 && k < count);
    const record = this._recordOf(file.id);
    if (record.slide) return { frames, planes: [] };
    // Frames whose bytes came by themselves (_frameRecord) are read each from its own.
    const jobs = [];
    for (const k of frames) {
      const of = this._frameRecord(record, k);
      const last = jobs.at(-1);
      if (last && last.of === of) last.frames.push(k);
      else jobs.push({ of, frames: [k] });
    }
    const answers = await Promise.all(jobs.map((job) => this._withReindex(record, () => {
      const index = record.frameIndex;
      return { promise: this._job(entry, "overlays", overlaysMessage(job.of === record ? record : this._frameRecord(record, job.frames[0]), job.frames, this.wholeReadMaxBytes)), index };
    })));
    const [first = { planes: [] }, ...rest] = answers;
    return { frames, planes: first.planes.map((plane, i) => ({ ...plane, frames: [plane, ...rest.map((answer) => answer.planes[i])].flatMap((one) => one.frames) })) };
  }

  // A segmentation's header, and frames of it (segmentation-ops.js): read in the worker by ranges, whatever the file's size.
  async _segmentation(entry, payload) {
    return this._job(entry, "segmentation", { file: this._segmentationFile(payload) });
  }

  // `given`: {id, readable}, an object that isn't in the study.
  _segmentationFile(payload) {
    return payload.given ? { id: payload.given.id, readable: payload.given.readable } : wireFile(this._recordOf(this._instance(payload).file.id));
  }

  async _segmentationFrames(entry, payload) {
    const frames = (Array.isArray(payload.frames) ? payload.frames : []).map(Number).filter((k) => Number.isInteger(k) && k >= 0);
    return this._job(entry, "segmentationFrames", { file: this._segmentationFile(payload), frames });
  }

  async _parametricMap(entry, payload) {
    return this._job(entry, "parametricMap", { file: this._segmentationFile(payload) });
  }

  async _parametricMapFrames(entry, payload) {
    const { map, frames, shrink } = payload;
    const isIndex = (v) => Number.isInteger(v) && v >= 0;
    if (!isIndex(map) || !Array.isArray(frames)) throw coded("LOCAL_FRAME_OUT_OF_RANGE", "a map and its frames are asked for by their numbers");
    return this._job(entry, "parametricMapFrames", { file: this._segmentationFile(payload), map, frames: frames.filter(isIndex), shrink: isIndex(shrink) ? Math.min(shrink, 16) : 0 });
  }

  async _structureSet(entry, payload) {
    return this._job(entry, "structureSet", { file: this._segmentationFile(payload) });
  }

  async _surfaces(entry, payload) {
    return this._job(entry, "surfaces", { file: this._segmentationFile(payload) });
  }

  async _annotations(entry, payload) {
    return this._job(entry, "annotations", { file: this._segmentationFile(payload) });
  }

  // Work on masks and outlines (shape-ops.js), off the page's thread.
  async _shape(entry, { name, args }) {
    return this._job(entry, "shape", { name, args });
  }

  // One tile (frame `frameIndex` of the slide instance `sopInstanceUID`) as a texture, the optical path's ICC profile applied
  // once by the frame op (icc "apply", the route studies.imageTexture takes). No texture LRU: the viewer's TileCache owns the
  // tiles. No colour-passthrough refusal: a JPEG tile is decoded here like any other. The frame job is shared with a concurrent
  // request for the same tile, so an uncompressed payload is handed out as the caller's own copy (the viewer may rebias it in place).
  async _wsiTile(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    await this._openVideo(instance, file);
    if (!VC.isRenderableImageInstance(instance)) throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
    const frameIndex = Number(payload.frameIndex);
    const numberOfFrames = frameCountOf(instance.metadata);
    if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= numberOfFrames) {
      throw coded("LOCAL_FRAME_OUT_OF_RANGE", `frame ${payload.frameIndex} is not one of the ${numberOfFrames} frames of SOP instance ${sopUid}`);
    }
    const result = await this._frame(entry, file, frameIndex, { output: "texture", icc: "apply" });
    return { studyInstanceUID: studyUid, sopInstanceUID: sopUid, seriesInstanceUID: instance.seriesUid, frameIndex, texture: { ...result.texture }, dataBytes: result.texture.compression === "none" ? result.dataBytes.slice() : result.dataBytes };
  }

  // studies.histogram: one entry per frame (three for colour), over the modality values.
  async _histogram(entry, payload) {
    const { studyUid, sopUid, instance, file } = this._instance(payload);
    await this._openVideo(instance, file);
    if (!VC.isRenderableImageInstance(instance)) throw new Error("Selected SOP instance is not image-renderable (missing pixel data)");
    const numberOfFrames = frameCountOf(instance.metadata);
    const frameIndices = payload.frameIndex != null ? [askedFrame(instance, payload.frameIndex)] : Array.from({ length: numberOfFrames }, (_, i) => i);
    const opts = {
      binCount: Number(payload.binCount) || 256,
      minValue: VC.parseOptionalFiniteNumber(payload.minValue) ?? undefined,
      maxValue: VC.parseOptionalFiniteNumber(payload.maxValue) ?? undefined,
    };
    // The frames' raw values (the legacy route: its export's, over the frame as its own 1-frame object), binned here.
    const histogramOf = async (k) => {
      const result = await this._frame(entry, file, k, { output: "pixels" });
      const index = this._recordOf(file.id).frameIndex;
      return frameHistograms(result, k, index && index.values, opts);
    };
    const histograms = [];
    // A video can be too long to hold all its frames at once.
    const atOnce = isVideo(instance.metadata) ? HISTOGRAM_VIDEO_FRAMES : frameIndices.length;
    for (let i = 0; i < frameIndices.length; i += atOnce) histograms.push(...(await Promise.all(frameIndices.slice(i, i + atOnce).map(histogramOf))).flat());
    return { studyInstanceUID: studyUid, sopInstanceUID: sopUid, seriesInstanceUID: instance.seriesUid, histograms };
  }
}

/**
 * Decode workers that one source after the other can have (opts.pool): {lend(onWasmProgress?) -> the pool of one
 * source, started, terminate()}. They load dcmnorm-wasm once; what a source leaves of its work ends with it
 * (decode-pool.js lend). opts: workers?, createWorker?, wasmModuleUrl?, wasmModule?.
 */
export function createWorkers(opts = {}) {
  let hear = null; // the progress of loading the module, for the source that has them now
  const onWasmProgress = (bytes) => hear && hear(bytes);
  const createWorker = opts.createWorker || moduleWorkerFactory({ ...opts, onWasmProgress });
  const pool = createDecodePool({ workers: opts.workers, createWorker });
  return {
    started: pool.started,
    lend(onWasmProgress = null) {
      hear = onWasmProgress;
      return pool.lend();
    },
    terminate: () => pool.terminate(),
  };
}

/** A WasmSource over `opts.files` (see the constructor). `ready` resolves with the patients when the index pass is done. */
export function createWasmSource(opts) {
  return new WasmStudySource(opts);
}

// A debug check (window.__dvDecodePool.liveWorkers): a second open must not leave the first one's workers running.
if (typeof globalThis !== "undefined" && !globalThis.__dvDecodePool) {
  Object.defineProperty(globalThis, "__dvDecodePool", {
    configurable: true,
    value: Object.freeze({
      get liveWorkers() {
        return liveWorkers();
      },
    }),
  });
}

if (typeof globalThis !== "undefined") globalThis.DVWasmStudySource = Object.freeze({ createWasmSource, createWorkers, WasmStudySource, LOCAL_CAPABILITIES, VIDEO_TRANSFER_SYNTAXES });
