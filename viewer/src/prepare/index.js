// The headless half of the viewer (docs/viewer-host-contract.md 5.1 and 12; docs/viewer.md "Preparing without a
// viewer"): what a study needs is worked out and made before anyone opens it, in a page that shows nothing, for the
// host to store. It decodes with the viewer's own workers, messages and assembly (src/core/decode/), so an asset holds
// what the viewer would have made from the file. No DOM, no WebGL, no globals, no network connection but for its own
// code.
//
// The module is ready when its import is: dcmnorm-wasm is loaded on the page too, where plan() and canDecode() ask it.
// When it can't be loaded the import ends all the same, for a module whose import failed stays failed: canDecode() and
// createPreparer() then throw DV_LOAD_FAILED, and load() tries again.

import viewerCore from "../core/viewer-core/index.js";
import { WSI_SOP_CLASS_UID } from "../core/viewer-core/series-parts.js";
import { defaultWorkerCount } from "../core/decode/decode-pool.js";
import { VIDEO_TRANSFER_SYNTAXES } from "../core/decode/video-ops.js";
import {
  bySopFile, coded, fitDimensionsToViewport, frameMessage, headerFiles, renderMessage, renderOptions,
} from "../core/decode/frame-jobs.js";
import { moduleWorkerFactory } from "../core/decode/module-worker.js";
import { DEFAULT_MAX_VOLUME_BYTES, checkVolumeImages, volumeTexture } from "../core/decode/volume-texture.js";
import { loadWasmModule } from "../core/decode/wasm-module.js";
import { DATA_DAMAGED, DATA_PENDING, LOAD_FAILED, PLAN_MISMATCH, STORAGE_FAILED, UNSUPPORTED } from "../errors.js";
import { encodeFrames, encodeIndex, encodeThumb, encodeVolume } from "./assets.js";
import { canDecodeWith } from "./can-decode.js";
import { FORMATS, THUMB_VIEWPORT, slabOf } from "./formats.js";
import { createPlanner } from "./plan.js";
import { createRunner } from "./runner.js";

export * from "./formats.js";
export { WORKERS_UNAVAILABLE } from "../errors.js";
export { decodeFrame, decodeIndex, decodeThumb, decodeVolume, frameRange } from "./assets.js";

const VC = viewerCore;
let wasm = null;
let failure = null;

/** Loads dcmnorm-wasm again when the import could not. Rejects with DV_LOAD_FAILED. */
export async function load() {
  if (!wasm) wasm = await loadWasmModule();
}

await load().catch((error) => {
  failure = error;
});

function loaded() {
  if (!wasm) throw coded(LOAD_FAILED, failure.message, { cause: failure });
  return wasm;
}

/** canDecode(header, transferSyntax?) -> true | {code: "DV_CODEC_UNSUPPORTED", detail: its syntax} (can-decode.js). */
let answer = null;
export function canDecode(header, transferSyntax) {
  answer = answer || canDecodeWith(loaded());
  return answer(header, transferSyntax);
}

const STUCK_MS = 60 * 1000;
const DEFAULT_MEMORY_BYTES = 512 * 1024 * 1024;
const WHOLE_READ_MAX_BYTES = 1024 ** 3;
// Headers read by one job, and the jobs of one item that wait in the queue at a time.
const HEADERS_PER_JOB = 16;
const JOBS_AT_ONCE = 16;
// The files whose header and frame index are kept for the next item that needs them.
const KEPT_HEADERS = 1000;

// The priorities of a demand (docs/viewer-host-contract.md 4), first to last.
const PRIORITIES = ["interactive", "visible", "thumbnail", "next", "background"];

const isVideo = (metadata) => VIDEO_TRANSFER_SYNTAXES.has(metadata && metadata.TransferSyntaxUID);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const damaged = (sop, why) => coded(DATA_DAMAGED, `${sop} can't be read: ${why}`);
const mismatch = (why) => coded(PLAN_MISMATCH, `the files are not what their headers said: ${why}`);

// `fn` over `list`, `limit` at a time: the results in order. The first failure is the whole's; nothing more is started.
async function eachOf(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  let failed = false;
  const work = async () => {
    while (next < list.length && !failed) {
      const i = next;
      next += 1;
      try {
        out[i] = await fn(list[i], i);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, work));
  return out;
}

const chunks = (list, size) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

// A worker's answer to a header that isn't one, when another try may end otherwise: the bytes are still arriving or the
// storage fails.
function headerFailure(result) {
  if (result.kind === "pending") {
    const { id, needBytes } = result;
    return coded(DATA_PENDING, `${needBytes} bytes of ${id} are needed`, { needBytes });
  }
  if (result.reason === "storage") return coded(STORAGE_FAILED, `the stored file of ${result.id} can't be read`);
  return null;
}

// A decode's error by the contract's codes: one without a code of its own is the file's.
function decodeFailure(sop, error) {
  if (!error || /^(DV_(?!FRAME)|LOCAL_|VOLUME_|CANCELLED)/.test(error.code || "")) return error;
  return Object.assign(damaged(sop, error.message), { cause: error });
}

// What the viewer's own parts refuse, by the contract's codes; `cause` is the original.
function refusal(error) {
  const code = error && error.code;
  // The plan was for a volume, so its files are others than their headers said.
  if (code === "VOLUME_UNSUPPORTED") return Object.assign(mismatch(error.message), { cause: error });
  if (code === "LOCAL_OPFS_UNSUPPORTED") {
    return coded(UNSUPPORTED, error.message, { detail: "OPFS read-only access", cause: error });
  }
  return error;
}

const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
const count = (value, fallback) =>
  value != null && Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : fallback;

/**
 * A preparer (docs/viewer-host-contract.md 5.1). opts: workers? (default: the cores less two, at most 8),
 * maxMemoryBytes? (what the running items may take together, by estimate; 512 MiB), maxVolumeBytes? (1 GiB, as the
 * viewer's source). For tests: createWorker? (decode-pool.js), clock? ({setTimeout, clearTimeout}).
 */
export function createPreparer(opts = {}) {
  loaded();
  const maxVolumeBytes = positive(opts.maxVolumeBytes, DEFAULT_MAX_VOLUME_BYTES);
  const cores = typeof navigator === "undefined" ? undefined : navigator.hardwareConcurrency;
  const runner = createRunner({
    workers: count(opts.workers, defaultWorkerCount(cores)),
    maxMemoryBytes: positive(opts.maxMemoryBytes, DEFAULT_MEMORY_BYTES),
    createWorker: opts.createWorker || moduleWorkerFactory(),
    clock: opts.clock || { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
    stuckMs: STUCK_MS,
  });
  const plan = createPlanner(wasm, { maxVolumeBytes });

  // ---- a file's header and frame index, shared by the items that need it --------------------------------------------

  const kept = new Map(); // "<sop> <content>" -> header result, the one used last at the end
  const reading = new Map(); // the same key -> {promise, task, users}

  function keep(key, result) {
    kept.delete(key);
    kept.set(key, result);
    if (kept.size > KEPT_HEADERS) kept.delete(kept.keys().next().value);
  }

  async function readHeader(job, sop, readable, more = {}) {
    const items = [{ id: sop, path: sop, readable }];
    const [result] = await job("header", { items, wholeReadMaxBytes: WHOLE_READ_MAX_BYTES, ...more });
    if (result.kind === "dicom") return result;
    if (result.reason === "too_big") throw coded("LOCAL_FILE_TOO_LARGE", `${sop} is too large to be read whole`);
    throw headerFailure(result) || damaged(sop, result.reason || result.kind);
  }

  // An instance as the decode jobs take it: {id, readable, size, metadata, frameIndex, key}.
  async function recordOf(task, handle, { sop, content }) {
    const key = `${sop} ${content}`;
    const readable = await handle.readable(sop);
    const own = (result) => ({ ...result, readable, key: content === undefined ? null : key });
    if (content === undefined) return own(await readHeader(task.job, sop, readable));
    if (kept.has(key)) {
      keep(key, kept.get(key));
      return own(kept.get(key));
    }
    let shared = reading.get(key);
    if (!shared) {
      shared = { task: runner.share(task.rank), users: 0, promise: null };
      reading.set(key, shared);
      const entry = shared;
      shared.promise = readHeader(shared.task.job, sop, readable).finally(() => {
        // An abandoned read ends late: another one may have its place by then.
        if (reading.get(key) === entry) reading.delete(key);
      });
      shared.promise.then((result) => keep(key, result), () => {});
    }
    shared.task.rank = Math.min(shared.task.rank, task.rank);
    shared.users += 1;
    try {
      return own(await Promise.race([shared.promise, task.ended]));
    } finally {
      shared.users -= 1;
      if (!shared.users && reading.get(key) === shared) {
        reading.delete(key);
        shared.task.leave(coded("CANCELLED", "nobody waits for it any more"));
      }
    }
  }

  // A decode of `record` by message(); a frame that isn't where the index says: indexed once more, by a scan.
  async function decoded(task, record, op, message) {
    try {
      return await task.job(op, message());
    } catch (error) {
      if (!error || error.code !== "FRAME_SPAN_INVALID") throw decodeFailure(record.id, error);
    }
    const rescan = async () => {
      const result = await readHeader(task.job, record.id, record.readable, { useOffsetTables: false });
      record.frameIndex = result.frameIndex;
      if (record.key) keep(record.key, result);
    };
    record.rescan = record.rescan || rescan();
    await record.rescan;
    return task.job(op, message()).catch((error) => Promise.reject(decodeFailure(record.id, error)));
  }

  const FRAME = { output: "pixels", icc: "apply", wholeReadMaxBytes: WHOLE_READ_MAX_BYTES };
  const frameOf = (task, record, k) => decoded(task, record, "frame", () => frameMessage(record, k, FRAME));

  // ---- the kinds ----------------------------------------------------------------------------------------------------

  async function makeFrames(task, handle, { produces }, from) {
    const record = await recordOf(task, handle, from[0]);
    const out = [];
    for (const { key } of produces) {
      const [first, length] = slabOf(key);
      const frames = Array.from({ length }, (_, i) => first + i);
      out.push({ key, ...encodeFrames(first, await eachOf(frames, JOBS_AT_ONCE, (k) => frameOf(task, record, k))) });
    }
    return out;
  }

  async function makeThumb(task, handle, { produces: [{ key, bytes }] }, from) {
    const record = await recordOf(task, handle, from[0]);
    const { metadata } = record;
    const size = fitDimensionsToViewport(metadata.Columns, metadata.Rows, THUMB_VIEWPORT.width, THUMB_VIEWPORT.height);
    const options = renderOptions({ format: "jpeg", ...size, ...VC.resolveDefaultWindowOptions({}, metadata) });
    const message = () => renderMessage(record, 0, options, WHOLE_READ_MAX_BYTES);
    const rendered = await decoded(task, record, "render", message);
    return [{ key, ...encodeThumb(rendered, bytes) }];
  }

  // The series `uid` as the viewer's source has it: buildStudyMetadata over its rows, its images in that order. The
  // series is the host's: the files of one whose UID was corrected may still name another, or several.
  function seriesOf(records, uid) {
    const sorted = [...records].sort((a, b) => bySopFile(a.id, b.id));
    const rows = sorted.map((r) => ({ filePath: r.id, metadata: { ...r.metadata, SeriesInstanceUID: uid } }));
    const [series] = VC.buildStudyMetadata("", rows).series;
    const byId = new Map(records.map((r) => [r.id, r]));
    const recordOfRow = (metadata) => byId.get(metadata.filePath);
    const images = series.instances.filter((metadata) => VC.isRenderableImageInstance({ metadata }));
    return { series, images, records: images.map(recordOfRow), members: series.instances.map(recordOfRow) };
  }

  const planJob = (task, records) =>
    task.job("volumePlan", { files: headerFiles(records), wholeReadMaxBytes: WHOLE_READ_MAX_BYTES }).catch((error) => {
      throw decodeFailure(records[0].id, error);
    });

  // The volume's size has to be the one planned: what else comes out was made of other slices than the host was told.
  function checkVolumeSize(volumePlan, targetMaxDim, { size, produces: [{ bytes }] }) {
    const made = wasm.finishedVolumeSize(volumePlan, targetMaxDim);
    const sides = ({ width, height, depth }) => `${width}x${height}x${depth}`;
    if (size && sides(size) !== sides(made)) throw mismatch(`a volume of ${sides(made)}, planned ${sides(size)}`);
    const made16 = made.width * made.height * made.depth * 2;
    if (made16 !== bytes) throw mismatch(`a volume of ${made16} bytes, planned ${bytes}`);
  }

  async function makeVolume(task, handle, item, from) {
    const [{ key }] = item.produces;
    const all = await eachOf(from, JOBS_AT_ONCE, (source) => recordOf(task, handle, source));
    const { series, images, records } = seriesOf(all, key.uid);
    checkVolumeImages(images, { isVideo, maxBytes: maxVolumeBytes });
    const targetMaxDim = key.params === undefined ? undefined : Number(key.params);
    const volumePlan = await planJob(task, records);
    checkVolumeSize(volumePlan, targetMaxDim, item);
    const layers = volumePlan.slices.map(({ file, frame }) => ({ record: records[file], frameIndex: frame }));
    const results = await eachOf(layers, JOBS_AT_ONCE, (layer) => frameOf(task, layer.record, layer.frameIndex));
    const window = VC.resolveDefaultWindowOptions({}, series.instances[0]);
    const finish = { window, targetMaxDim, maxBytes: maxVolumeBytes, job: task.job };
    return [{ key, ...encodeVolume(await volumeTexture(volumePlan, layers, results, finish)) }];
  }

  // Each instance's header with the host's merged into it: recordOf's is the file's alone, and goes into no asset.
  async function mergedHeaders(task, handle, from) {
    const dicom = new Map();
    for await (const header of handle.headers(from.map((f) => f.sop))) {
      dicom.set(header.sop, header.dicom);
      if (task.over) throw task.over;
    }
    const missing = from.find((f) => !isObject(dicom.get(f.sop)));
    if (missing) throw coded(DATA_PENDING, `there is no header of ${missing.sop} yet`);
    const results = await eachOf(chunks(from, HEADERS_PER_JOB), JOBS_AT_ONCE, async (chunk) => {
      const items = await Promise.all(chunk.map(async ({ sop, content }) => {
        const known = content === undefined ? null : kept.get(`${sop} ${content}`);
        const cached = known && known.frameIndex ? { cachedIndex: known.frameIndex } : {};
        return { id: sop, path: sop, readable: await handle.readable(sop), dicom: dicom.get(sop), ...cached };
      }));
      const answers = await task.job("header", { items, wholeReadMaxBytes: WHOLE_READ_MAX_BYTES });
      return answers.map((result, i) => ({ ...result, readable: items[i].readable }));
    });
    const headers = results.flat();
    for (const result of headers) if (headerFailure(result)) throw headerFailure(result);
    return headers;
  }

  // What dcmnorm refuses for good is an answer: the series makes no volume, or isn't a slide it can describe.
  const unlessRefused = (promise) =>
    promise.catch((error) => {
      if (error && /^(VOLUME_UNSUPPORTED|WSI_LAYOUT_INVALID)$/.test(error.code || "")) return null;
      throw error;
    });

  async function makeIndex(task, handle, { produces: [{ key, bytes }] }, from) {
    const headers = (await mergedHeaders(task, handle, from)).sort((a, b) => bySopFile(a.id, b.id));
    const readable = headers.filter((h) => h.kind === "dicom");
    const instances = headers.map(({ id, kind, reason, size, metadata, frameIndex }) =>
      kind === "dicom" ? { sop: id, size, metadata, frameIndex } : { sop: id, unreadable: reason || kind });
    const none = { images: [], records: [], members: [] };
    const { images, records, members } = readable.length ? seriesOf(readable, key.uid) : none;
    let volumePlan = null;
    let makesVolume = true;
    try {
      checkVolumeImages(images, { isVideo, maxBytes: maxVolumeBytes });
    } catch {
      makesVolume = false;
    }
    if (makesVolume) {
      const planned = await unlessRefused(planJob(task, records));
      if (planned) volumePlan = { sops: records.map((r) => r.id), plan: planned };
    }
    let slide = null;
    if (images.length && images.every((m) => m.SOPClassUID === WSI_SOP_CLASS_UID)) {
      const files = headerFiles(members);
      const message = { files, seriesInstanceUid: key.uid, wholeReadMaxBytes: WHOLE_READ_MAX_BYTES };
      const layout = await unlessRefused(task.job("wsiLayout", message));
      if (layout) slide = { layout, sopByInputIndex: members.map((h) => h.id) };
    }
    return [{ key, ...encodeIndex({ series: key.uid, instances, volumePlan, slide }, bytes) }];
  }

  const MAKERS = { index: makeIndex, thumb: makeThumb, frames: makeFrames, volume: makeVolume };
  // What an item that doesn't say takes while it runs, as a multiple of what it produces.
  const MEMORY = { index: 4, thumb: 1000, frames: 2, volume: 5 };

  function sourcesOf(item, snapshot) {
    const listed = new Map((item.from || []).map((f) => [f.sop, f]));
    return item.needs.map((sop) => listed.get(sop) || snapshot.get(sop) || { sop });
  }

  async function make(task, item, { handle }) {
    // An instance whose content the host didn't know when the item was planned: as it is before its bytes are read.
    let snapshot = new Map();
    if (item.needs.some((sop) => !(item.from || []).some((f) => f.sop === sop && f.content !== undefined))) {
      const now = await handle.snapshot();
      snapshot = new Map(now.instances.map((state) => [state.sop, state]));
      item = { ...item, from: (item.from || []).filter((f) => f.content !== undefined) };
    }
    const from = sourcesOf(item, snapshot);
    const { kind } = item.produces[0].key;
    const unnamed = kind === "index" && from.find((f) => f.headerContent === undefined);
    if (unnamed) throw coded(DATA_PENDING, `there is no header of ${unnamed.sop} yet`);
    const named = from.map(({ sop, content, headerContent }) =>
      kind === "index" ? { sop, content, headerContent } : { sop, content });
    const made = await MAKERS[kind](task, handle, item, named);
    made.forEach(({ key, bytes }, i) => {
      const planned = item.produces[i].bytes;
      // An index is as long as it has to be.
      if (bytes.byteLength === planned || (kind === "index" && bytes.byteLength > planned)) return;
      throw mismatch(`${bytes.byteLength} bytes for ${kind} ${key.params || key.uid}, planned ${planned}`);
    });
    return made.map(({ key, meta, bytes }) => ({ key, format: FORMATS[kind], from: named, meta, bytes }));
  }

  function check(item) {
    const produces = item && item.produces;
    const filled = (list) => Array.isArray(list) && list.length > 0;
    if (!filled(produces) || !filled(item.needs)) throw new Error("an item has produces and needs (plan)");
    const { kind, uid } = produces[0].key;
    if (!Object.hasOwn(MAKERS, kind)) throw new Error(`no such kind: ${kind}`);
    if (produces.some((p) => p.key.kind !== kind || p.key.uid !== uid)) {
      throw new Error("what an item produces is of one kind and one uid");
    }
  }

  return {
    /** The formats this build makes, by kind. A kind that isn't in it isn't made. */
    formats: () => ({ ...FORMATS }),

    /**
     * What is worth preparing (plan.js). `headers`: an iterable of {sop, dicom}, or the DICOM JSON by SOP Instance UID.
     * `listing`: the study's, as its state says it: an index and a volume are planned from a "complete" one only.
     */
    plan,

    /**
     * Makes what `item` (plan's, or with part of its `produces`) says -> its assets, in that order. opts: handle (the
     * study's StudyHandle: readable, for an index headers, and snapshot for an instance planned without a `content`),
     * priority? (a demand's; "background"), signal? (rejects with its reason, at once).
     */
    async run(item, { handle, priority = "background", signal } = {}) {
      check(item);
      if (signal) signal.throwIfAborted();
      const bytes = item.produces.reduce((n, p) => n + p.bytes, 0);
      const { kind } = item.produces[0].key;
      const rank = PRIORITIES.includes(priority) ? PRIORITIES.indexOf(priority) : PRIORITIES.length - 1;
      const { task, admitted } = runner.open(rank, positive(item.memoryBytes, bytes * MEMORY[kind]));
      let abort;
      // Rejects when the task is left from outside: what waits for the host or for shared work ends with it.
      task.ended = new Promise((_, reject) => {
        const leave = task.leave;
        task.leave = (error) => {
          leave(error);
          reject(task.over);
        };
        abort = () => task.leave(signal.reason);
      });
      task.ended.catch(() => {});
      if (signal) signal.addEventListener("abort", abort, { once: true });
      try {
        return await Promise.race([admitted.then(() => make(task, item, { handle })), task.ended]);
      } catch (error) {
        throw refusal(error);
      } finally {
        if (signal) signal.removeEventListener("abort", abort);
        task.leave(coded("CANCELLED", "the item is over"));
      }
    },

    /** {workers?, maxMemoryBytes?}, also while it works: fewer workers finish what they are at; 0 workers: a pause. */
    setLimits({ workers, maxMemoryBytes } = {}) {
      runner.setLimits({ workers: count(workers), maxMemoryBytes: positive(maxMemoryBytes) });
    },

    /** Ends the workers; what runs or waits rejects with LOCAL_SOURCE_CLOSED. */
    close() {
      runner.close();
      kept.clear();
    },
  };
}
