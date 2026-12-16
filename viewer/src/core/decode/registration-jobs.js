// studies.register on the page: what a request has to say, what of a series goes to the registration worker
// (registration-worker.js), and that worker's life. Nothing here knows where the files are: a source gives the instance
// records (frame-jobs.js: {id, readable, size, frames, metadata, frameIndex}) of the two series, and any source can.
//
//   createRegistrar({createWorker, idleMs?, maxMs?}).run(message, {priority}) -> {promise, cancel()}, release(), close()
//
// One registration runs at a time, in a worker that is started for the first and ended when none was asked for in
// idleMs, so that its memory goes back. What runs is synchronous in there: cancelling it ends the worker, and the next
// gets a new one.

import { createDecodePool, PRIORITY_RANK } from "./decode-pool.js";
import { coded, frameCountOf, wireFile } from "./frame-jobs.js";
import { checkVolumeImages } from "./volume-texture.js";

const IDLE_MS = 30000;
// The limit of a whole run: a read that never comes back (a file on a share that went away). A worker says nothing while it
// computes, so the pool waits for it as long. A run whose worker breaks isn't given to another one: it would break that too.
const MAX_MS = 5 * 60000;

const uid = (value) => String(value || "").trim();

/**
 * The request as the sources use it: {fixed, moving: {studyInstanceUID, seriesInstanceUID}, mode, initialMatrix?,
 * sameSide, midline, priority}. Throws for one that can't be answered. A rigid run is what a reader waits for: "interactive".
 */
export function registrationRequest(payload) {
  const side = (name) => {
    const given = payload[name] || {};
    const out = { studyInstanceUID: uid(given.studyInstanceUID), seriesInstanceUID: uid(given.seriesInstanceUID) };
    if (!out.studyInstanceUID || !out.seriesInstanceUID) {
      throw new Error(`Missing ${name} studyInstanceUID or seriesInstanceUID`);
    }
    return out;
  };
  const request = { fixed: side("fixed"), moving: side("moving"), mode: payload.mode || "estimate" };
  if (request.fixed.seriesInstanceUID === request.moving.seriesInstanceUID) {
    throw new Error("the same series can't be registered to itself");
  }
  if (!["estimate", "rigid"].includes(request.mode)) throw new Error(`unknown registration mode ${request.mode}`);
  if (payload.initialMatrix != null) {
    const matrix = Array.from(payload.initialMatrix, Number);
    if (matrix.length !== 16 || !matrix.every(Number.isFinite)) throw new Error("initialMatrix is not 16 numbers");
    request.initialMatrix = matrix;
  }
  request.sameSide = payload.sameSide === true;
  request.midline = payload.midline === true;
  request.priority = request.mode === "rigid" ? "interactive" : payload.priority;
  return request;
}

/**
 * A series as the worker takes it, from its image instances' records: where its frames are and how they are stored, its
 * modality, whether its attenuation is corrected for, and nothing else of its headers. `key` is the same for the same series. Throws SINGLE_IMAGE, and
 * VOLUME_UNSUPPORTED for a series that can make no volume (colour, a video).
 */
export function registrationSeries(records, key, { isVideo = () => false } = {}) {
  const images = records.map((r) => r.metadata || {});
  const frames = images.reduce((sum, metadata) => sum + frameCountOf(metadata), 0);
  if (frames < 2) throw coded("SINGLE_IMAGE", "a single image can't be registered");
  checkVolumeImages(images, { isVideo, maxBytes: Infinity });
  const files = records.map((r, i) => {
    const { PhotometricInterpretation, SamplesPerPixel } = images[i];
    return { ...wireFile(r), frameIndex: r.frameIndex, metadata: { PhotometricInterpretation, SamplesPerPixel } };
  });
  const attenuationCorrected = images.every(({ CorrectedImage, AttenuationCorrected }) => (
    [].concat(CorrectedImage || []).join("\\").split("\\").includes("ATTN") || AttenuationCorrected === "YES"));
  return { key, modality: uid(images[0].Modality).toUpperCase(), attenuationCorrected, files };
}

export function createRegistrar({ createWorker, idleMs = IDLE_MS, maxMs = MAX_MS }) {
  let lane = null; // a decode pool of one worker
  let running = null;
  let queue = [];
  let idle = null;
  let closed = false;

  function endWorker() {
    clearTimeout(idle);
    if (lane) lane.terminate();
    lane = null;
  }

  // `job` is over: its worker goes with it when that can't be used again.
  function finish(job, { worker = true } = {}) {
    if (running !== job) return;
    clearTimeout(job.timer);
    running = null;
    if (!worker) endWorker();
    next();
  }

  function next() {
    if (running || closed) return;
    clearTimeout(idle);
    if (!queue.length) {
      if (lane) idle = setTimeout(endWorker, idleMs);
      if (idle && idle.unref) idle.unref();
      return;
    }
    const job = queue.reduce((a, b) => (b.rank < a.rank ? b : a));
    queue = queue.filter((other) => other !== job);
    running = job;
    job.timer = setTimeout(() => {
      job.reject(coded("REGISTRATION_TIMEOUT", "the registration took too long"));
      finish(job, { worker: false });
    }, maxMs);
    try {
      if (!lane) lane = createDecodePool({ workers: 1, createWorker, limitOf: () => maxMs, onBroken: () => {} });
    } catch (error) {
      job.reject(coded("LOCAL_WORKER_FAILED", `the registration worker could not start: ${error.message}`));
      finish(job);
      return;
    }
    lane.run("register", job.message).then(
      (result) => {
        job.resolve(result);
        finish(job);
      },
      (error) => {
        job.reject(error);
        // No code: dcmnorm-wasm trapped, and its instance is no good any more.
        finish(job, { worker: !!error.code && error.code !== "LOCAL_WORKER_FAILED" });
      }
    );
  }

  return {
    run(message, { priority } = {}) {
      const job = { message, rank: PRIORITY_RANK[priority] ?? PRIORITY_RANK.texture };
      const promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
      const cancel = () => {
        job.reject(coded("CANCELLED", "Request cancelled before it finished"));
        queue = queue.filter((other) => other !== job);
        finish(job, { worker: false });
      };
      if (closed) job.reject(coded("LOCAL_SOURCE_CLOSED", "the local source is closed"));
      else queue.push(job);
      next();
      return { promise, cancel };
    },
    // Nobody needs the last pair's volumes any more: a worker with nothing to do ends now.
    release() {
      if (!running) endWorker();
    },
    close() {
      if (closed) return;
      closed = true;
      const gone = running ? [running, ...queue] : queue;
      queue = [];
      for (const job of gone) {
        clearTimeout(job.timer);
        job.reject(coded("LOCAL_SOURCE_CLOSED", "the local source is closed"));
      }
      running = null;
      endWorker();
    },
  };
}
