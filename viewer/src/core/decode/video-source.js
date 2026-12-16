// The local source's videos (wasm-source.js). A video is indexed once, when it is first asked for: where its frames and
// segments are, how many there are (whatever NumberOfFrames says) and what is known to be missing. Its frames are then
// decoded in segments by the source's worker pool (video-ops.js), and come out as the same frame results as an image's, so
// stacks, slabs, histograms and renders take them as they are.
//
// Frames asked for together become one job per segment, in the order in which they were asked for: the shown frame's
// segment first, then outward. A segment of many frames is several jobs, from the shown frame on to the end and then from
// the start. A segment that more than one job needs (these, or the parts of it that two slabs hold) goes to one worker,
// which keeps the decoder, so that it is decoded about once and not once per job.
//
// A damaged frame comes as a black one. `info.damaged` has it with its reason from then on, for the pane to say so.

import { frameValuesAt, image2dMeta } from "./frame-texture.js";
import { createDecodePool, PRIORITY_RANK } from "./decode-pool.js";
import { VIDEO_TRANSFER_SYNTAXES } from "./video-ops.js";

export { VIDEO_TRANSFER_SYNTAXES };

// Frames per job of a segment that is too long for one, and the most that still go in one.
const PART_FRAMES = 24;
const WHOLE_FRAMES = 36;
// A file over this is indexed by a worker of its own, which then goes: a worker's wasm memory never shrinks, and indexing
// needs room for the whole stream.
const OWN_WORKER_BYTES = 48 * 1024 * 1024;

// `reason` is for the reader, the rest of the message is not.
function coded(code, message, reason) {
  const error = new Error(reason ? `${message}: ${reason}` : message);
  error.code = code;
  if (reason) error.reason = reason;
  return error;
}

const cancelledError = () => coded("CANCELLED", "Request cancelled by the client before it finished");

export const transferSyntaxOf = (metadata) => String((metadata && metadata.TransferSyntaxUID) || "").trim();
export const isVideo = (metadata) => VIDEO_TRANSFER_SYNTAXES.has(transferSyntaxOf(metadata));

/**
 * The frames `wanted` of one segment as jobs: [[frame, ...], ...], each a run without gaps. `first` (the frame asked for
 * first) is in the first job.
 */
export function segmentJobs(segment, wanted) {
  const [first] = wanted;
  const sorted = [...wanted].sort((a, b) => a - b);
  // A long segment from the first wanted frame on, then the frames before it.
  const long = segment.frameCount > WHOLE_FRAMES;
  const ordered = long ? [...sorted.filter((k) => k >= first), ...sorted.filter((k) => k < first)] : sorted;
  const jobs = [];
  for (const k of ordered) {
    const run = jobs[jobs.length - 1];
    if (run && run[run.length - 1] === k - 1 && !(long && run.length >= PART_FRAMES)) run.push(k);
    else jobs.push([k]);
  }
  if (!long) jobs.sort((a, b) => b.includes(first) - a.includes(first));
  return { jobs, long };
}

export class LocalVideos {
  /** opts: pool, createWorker, blobOf(bytes) -> Blob, wireFile(record), stats, limit() (the most bytes read whole). */
  constructor({ pool, createWorker, blobOf, wireFile, stats, limit }) {
    this._pool = pool;
    this._createWorker = createWorker;
    this._blobOf = blobOf || ((bytes) => new Blob([bytes]));
    this._wireFile = wireFile;
    this._stats = stats;
    this._limit = limit;
    this._capabilities = null;
    this._opening = new Map(); // record id -> promise of its info
    this._frames = new Map(); // `${record id}:${frame}` -> slot of a frame being decoded
    this._jobs = new Map(); // pool job id -> {slots}
    this._waiting = []; // slots asked for in this tick
    this._indexers = new Set();
    stats.video = { indexed: 0, jobs: 0, frames: 0, decodeMs: 0 };
  }

  /** What the workers' dcmnorm-wasm can do: {videoSyntaxes: Set}. */
  capabilities() {
    if (!this._capabilities) {
      this._capabilities = this._pool.run("capabilities", {}, { priority: "interactive" }).then((r) => ({ videoSyntaxes: new Set(r.videoSyntaxes) }));
      this._capabilities.catch(() => (this._capabilities = null));
    }
    return this._capabilities;
  }

  /** The video of an instance record, indexed on the first call. Its info is `record.video` from then on. */
  open(record) {
    if (record.video) return Promise.resolve(record.video);
    let opening = this._opening.get(record.id);
    if (!opening) {
      opening = this._open(record);
      this._opening.set(record.id, opening);
      // What cannot be decoded stays so; anything else (a closed source, a lost worker) may be tried again.
      opening.catch((error) => {
        if (!["LOCAL_UNSUPPORTED_VIDEO", "LOCAL_VIDEO_UNREADABLE", "LOCAL_FILE_TOO_LARGE"].includes(error.code)) this._opening.delete(record.id);
      });
    }
    return opening;
  }

  async _open(record) {
    const ts = transferSyntaxOf(record.metadata);
    const what = `SOP instance ${record.sop} is video (${ts})`;
    const { videoSyntaxes } = await this.capabilities();
    if (!videoSyntaxes.has(ts)) throw coded("LOCAL_UNSUPPORTED_VIDEO", `${what}, which the local viewer can't decode`, /\.10[78]$/.test(ts) ? "HEVC needs a program outside the browser" : undefined);
    if (record.size > this._limit()) throw coded("LOCAL_FILE_TOO_LARGE", `${what} of ${record.size} bytes, too large to open here (limit ${this._limit()} bytes)`);
    let found;
    try {
      found = await this._index(record);
    } catch (error) {
      if (error.code === "DV_VIDEO_UNSUPPORTED") throw coded("LOCAL_UNSUPPORTED_VIDEO", `${what}, which the local viewer can't decode`, error.message);
      if (error.code === "DV_VIDEO_INVALID") throw coded("LOCAL_VIDEO_UNREADABLE", `${what}, which could not be read`, error.message);
      throw error;
    }
    const { stream, unreadableFrames, ...info } = found;
    this._stats.video.indexed += 1;
    info.stream = stream ? { readable: { kind: "file", file: this._blobOf(stream) } } : null;
    info.damaged = new Map(unreadableFrames.map((k) => [k, "its header cannot be read"]));
    record.video = info;
    return info;
  }

  async _index(record) {
    const msg = { file: this._wireFile(record) };
    if (record.size <= OWN_WORKER_BYTES) return this._pool.run("videoIndex", msg, { priority: "interactive" });
    const own = createDecodePool({ workers: 1, createWorker: this._createWorker });
    this._indexers.add(own);
    try {
      return await own.run("videoIndex", msg);
    } finally {
      this._indexers.delete(own);
      own.terminate();
    }
  }

  close() {
    for (const own of this._indexers) own.terminate();
  }

  /**
   * Frame k of an opened video -> a FrameResult (decode-worker.js), route "video". Frames asked for in one tick share jobs;
   * a frame being decoded is shared by everyone who asks for it. `entry` is wasm-source.js's request.
   */
  frame(entry, record, k) {
    if (entry.cancelled) throw cancelledError();
    const key = `${record.id}:${k}`;
    let slot = this._frames.get(key);
    if (!slot) {
      slot = { key, record, k, job: null, holders: new Set() };
      slot.promise = new Promise((resolve, reject) => Object.assign(slot, { resolve, reject }));
      slot.promise.catch(() => {});
      this._frames.set(key, slot);
      if (this._waiting.push(slot) === 1) queueMicrotask(() => this._flush());
    } else if (slot.job) {
      this._pool.raise(slot.job.id, entry.priority);
      entry.jobs.push(slot.job.id);
    }
    slot.holders.add(entry);
    return slot.promise;
  }

  _flush() {
    const slots = this._waiting.splice(0);
    const groups = new Map(); // segment -> slots, in the order they were asked for
    for (const slot of slots) {
      const segment = this.segmentOf(slot.record, slot.k);
      if (!segment || [...slot.holders].every((entry) => entry.cancelled)) {
        this._settle(slot, segment ? cancelledError() : coded("LOCAL_FRAME_OUT_OF_RANGE", `there is no frame ${slot.k + 1}, the video has ${slot.record.video.frames}`));
        continue;
      }
      if (!groups.has(segment)) groups.set(segment, new Map());
      groups.get(segment).set(slot.k, slot);
    }
    for (const [segment, wanted] of groups) {
      const { jobs, long } = segmentJobs(segment, [...wanted.keys()]);
      for (const frames of jobs) this._start(segment, frames.map((k) => wanted.get(k)), long);
    }
  }

  /**
   * Whether a job for `segment` that ended with `error` is to be sent again, with segmentOf's answer. A keyframe of H.264
   * can promise that its segment depends on nothing before it when that is not so, which decoding finds out. The segment
   * then takes the ones before it as well, as far back as `earlier` says, and keeps doing so.
   */
  takesEarlier(record, segment, error) {
    if (!error || error.code !== "DV_VIDEO_NEEDS_EARLIER") return false;
    const { segments } = record.video;
    const at = segments.findIndex((s) => s.firstFrame === segment.firstFrame);
    if (segments[at] !== segment) return true; // another job was here first
    if (!segment.earlier) return false;
    const all = segments.slice(at - segment.earlier, at + 1).map((s) => s.own || s);
    const spans = Float64Array.from(all.flatMap((s) => [...s.spans]));
    segments[at] = { ...segment, spans, index: all.map((s) => s.index), earlier: 0, own: segment };
    return true;
  }

  segmentOf(record, k) {
    return record.video.segments.find((s) => k >= s.firstFrame && k < s.firstFrame + s.frameCount);
  }

  // What video-ops.js needs to decode a frame of `record`.
  message(record, segment) {
    const { video, frameIndex } = record;
    const { rows, columns, samplesPerPixel } = video;
    const { own, ...wired } = segment;
    return {
      file: this._wireFile(record),
      ...(video.stream ? { stream: { ...video.stream } } : {}),
      segment: wired,
      shape: { rows, columns, samplesPerPixel },
      icc: !!(frameIndex && frameIndex.pixel && frameIndex.pixel.hasIccProfile),
      pixelDataOffset: frameIndex ? frameIndex.pixelDataOffset : -1,
    };
  }

  _start(segment, slots, long) {
    const { record } = slots[0];
    const holders = slots.flatMap((slot) => [...slot.holders]);
    const priority = holders.map((entry) => entry.priority).sort((a, b) => (PRIORITY_RANK[a] ?? 9) - (PRIORITY_RANK[b] ?? 9))[0];
    const part = slots.length > 1 && slots.length < segment.frameCount;
    const keep = long || part ? `${record.id}:${segment.firstFrame}${segment.own ? ":joined" : ""}` : undefined;
    const msg = { ...this.message(record, segment), first: slots[0].k, count: slots.length, keep };
    const run = this._pool.run("videoFrames", msg, { priority, affinity: keep && record.video.segments.indexOf(segment) });
    const job = { id: run.jobId, slots };
    this._jobs.set(job.id, job);
    for (const slot of slots) {
      slot.job = job;
      for (const entry of slot.holders) entry.jobs.push(job.id);
    }
    this._stats.decodes += 1;
    this._stats.video.jobs += 1;
    run.then(
      ({ frames, readMs, decodeMs }) => {
        this._jobs.delete(job.id);
        this._stats.video.frames += frames.length;
        this._stats.video.decodeMs += decodeMs;
        slots.forEach((slot, i) => this._settle(slot, null, this._result(record, frames[i], { readMs: readMs / slots.length, decodeMs: decodeMs / slots.length })));
      },
      (error) => {
        const wanted = this._jobs.delete(job.id); // and not dropped meanwhile
        if (wanted && this.takesEarlier(record, segment, error)) this._start(this.segmentOf(record, slots[0].k), slots, long);
        else for (const slot of slots) this._settle(slot, error);
      }
    );
  }

  _settle(slot, error, result) {
    if (this._frames.get(slot.key) === slot) this._frames.delete(slot.key);
    if (error) slot.reject(error);
    else slot.resolve(result);
  }

  _result(record, frame, times) {
    const { video, frameIndex } = record;
    if (frame.damage) video.damaged.set(frame.frameIndex, frame.damage);
    const result = { ...frame, route: "video", width: video.columns, height: video.rows, ...times };
    // A stream longer than the header says: the frames beyond have the last one's numbers, as in a stack (wasm-source.js).
    const values = frameValuesAt(frameIndex && frameIndex.values, frame.frameIndex);
    result.texture = image2dMeta(result, { values });
    return result;
  }

  /** `entry` lets go of a pool job; true if it was one of these. It ends when nobody wants any of its frames. */
  drop(entry, jobId) {
    const job = this._jobs.get(jobId);
    if (!job) return false;
    for (const slot of job.slots) slot.holders.delete(entry);
    if (job.slots.some((slot) => [...slot.holders].some((other) => !other.cancelled))) return true;
    this._jobs.delete(jobId);
    for (const slot of job.slots) if (this._frames.get(slot.key) === slot) this._frames.delete(slot.key);
    this._pool.cancel(jobId);
    return true;
  }
}
