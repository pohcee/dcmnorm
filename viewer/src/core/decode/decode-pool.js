// The local viewer's decode workers (docs/viewer.md; spec section 5.2):
// min(hardwareConcurrency - 2, 8) workers (at least 1), each with its own dcmnorm-wasm (decode-worker.js). Jobs run in the
// viewer's priority order (interactive first, then thumbnail, texture, prefetch, background: render-server's work-scheduler
// ranks, RenderSocket's PRIORITY_RANK), oldest first within one. The viewer's jobs have no affinity (each reads only its
// own span or header); a job with an `affinity` key always runs on the same worker. Keys that are whole numbers (>= 0) go
// around the workers in turn (a video's segments, video-source.js), any other key to the worker that its hash names.
//
// A queued job's priority can be raised (raise): a request of higher priority that joins a job already queued (a shared
// frame job) moves it up.
//
// Worker protocol: post {id, op, ...msg} -> {id, ok: true, result} | {id, ok: false, error: {code, message, needBytes?}}.
// A worker is anything with postMessage, addEventListener("message" | "error") and terminate(): a module Worker in the
// browser, decode-worker.js createInProcessWorker in the tests.

// Every pool's live workers, for a debug check (window.__dvDecodePool.liveWorkers): a worker counts from its creation to
// its pool's terminate(). A second open must not leave the first one's workers running.
const live = { workers: 0 };
if (typeof globalThis !== "undefined" && !globalThis.__dvDecodePool) {
  Object.defineProperty(globalThis, "__dvDecodePool", {
    configurable: true,
    value: Object.freeze({
      get liveWorkers() {
        return live.workers;
      },
    }),
  });
}

export const PRIORITY_RANK = Object.freeze({ interactive: 0, thumbnail: 1, texture: 2, prefetch: 3, background: 4 });

/** min(hardwareConcurrency - 2, 8), at least 1 (unknown: 1). */
export function defaultWorkerCount(hardwareConcurrency) {
  const n = Number(hardwareConcurrency) > 0 ? Math.floor(Number(hardwareConcurrency)) : 2;
  return Math.max(1, Math.min(n - 2, 8));
}

function hash(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function cancelledError() {
  const error = new Error("Request cancelled before it finished");
  error.code = "CANCELLED";
  return error;
}

function toError(payload) {
  const error = new Error((payload && payload.message) || "decode worker failed");
  if (payload && payload.code) error.code = payload.code;
  if (payload && payload.needBytes !== undefined) error.needBytes = payload.needBytes;
  return error;
}

/**
 * {run(op, msg, {priority, affinity, transfer}) -> Promise (with .jobId), cancel(jobId) -> boolean,
 * raise(jobId, priority) -> boolean, pendingCount(), size, terminate()}. `createWorker(index)` makes one worker (called `workers` times, up front).
 */
export function createDecodePool({ workers, createWorker } = {}) {
  const count = Number(workers) > 0 ? Math.floor(Number(workers)) : defaultWorkerCount(typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined);
  const shared = [];
  const jobs = new Map(); // id -> job (queued or running)
  let seq = 0;
  let terminated = false;

  const slots = Array.from({ length: count }, (_, index) => {
    const slot = { index, worker: createWorker(index), queue: [], current: null };
    live.workers += 1;
    slot.worker.addEventListener("message", (event) => finish(slot, event.data));
    slot.worker.addEventListener("error", (event) => {
      const job = slot.current;
      slot.current = null;
      if (job) settle(job, false, { code: "LOCAL_WORKER_FAILED", message: (event && event.message) || "decode worker failed" });
      dispatch();
    });
    return slot;
  });

  function settle(job, ok, payload) {
    jobs.delete(job.id);
    if (job.cancelled) return;
    if (ok) job.resolve(payload);
    else job.reject(toError(payload));
  }

  function finish(slot, data) {
    if (!data || data.id === undefined) return;
    const job = slot.current;
    if (!job || job.id !== data.id) return;
    slot.current = null;
    settle(job, !!data.ok, data.ok ? data.result : data.error);
    dispatch();
  }

  const better = (a, b) => !b || a.rank < b.rank || (a.rank === b.rank && a.seq < b.seq);
  function best(list) {
    let pick = null;
    for (const job of list) if (better(job, pick)) pick = job;
    return pick;
  }

  function dispatch() {
    if (terminated) return;
    for (const slot of slots) {
      if (slot.current) continue;
      const own = best(slot.queue);
      const any = best(shared);
      const job = own && (!any || better(own, any)) ? own : any;
      if (!job) continue;
      const list = job === own ? slot.queue : shared;
      list.splice(list.indexOf(job), 1);
      slot.current = job;
      try {
        slot.worker.postMessage({ id: job.id, op: job.op, ...job.msg }, job.transfer || []);
      } catch (error) {
        slot.current = null;
        settle(job, false, { code: "LOCAL_WORKER_FAILED", message: error.message });
      }
    }
  }

  return {
    size: count,
    run(op, msg = {}, { priority, affinity, transfer } = {}) {
      seq += 1;
      const id = seq;
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.jobId = id;
      if (terminated) {
        reject(toError({ code: "LOCAL_SOURCE_CLOSED", message: "the local source is closed" }));
        return promise;
      }
      const rank = Object.hasOwn(PRIORITY_RANK, priority) ? PRIORITY_RANK[priority] : PRIORITY_RANK.texture;
      const job = { id, op, msg, transfer, rank, seq: id, resolve, reject, cancelled: false, priority: priority || "texture" };
      jobs.set(id, job);
      if (affinity != null) slots[(Number.isSafeInteger(affinity) ? affinity : hash(affinity)) % count].queue.push(job);
      else shared.push(job);
      dispatch();
      return promise;
    },
    // A queued job takes `priority` when that ranks higher than its own (it keeps its place among equals: its seq). False
    // when the job is unknown, already running or already at least that high.
    raise(id, priority) {
      const job = jobs.get(id);
      if (!job || job.cancelled || !Object.hasOwn(PRIORITY_RANK, priority) || PRIORITY_RANK[priority] >= job.rank) return false;
      if (slots.some((s) => s.current === job)) return false;
      job.rank = PRIORITY_RANK[priority];
      job.priority = priority;
      return true;
    },
    // A queued job is dropped; a running one finishes in its worker, but its caller is told CANCELLED now.
    cancel(id) {
      const job = jobs.get(id);
      if (!job) return false;
      for (const list of [shared, ...slots.map((s) => s.queue)]) {
        const at = list.indexOf(job);
        if (at >= 0) list.splice(at, 1);
      }
      if (!slots.some((s) => s.current === job)) jobs.delete(id);
      job.cancelled = true;
      job.reject(cancelledError());
      return true;
    },
    pendingCount: (predicate = () => true) => [...jobs.values()].filter((job) => !job.cancelled && predicate(job)).length,
    terminate() {
      if (terminated) return;
      terminated = true;
      for (const job of jobs.values()) if (!job.cancelled) job.reject(toError({ code: "LOCAL_SOURCE_CLOSED", message: "the local source is closed" }));
      jobs.clear();
      shared.length = 0;
      for (const slot of slots) {
        slot.queue.length = 0;
        slot.current = null;
        try {
          slot.worker.terminate();
        } catch {
          // gone
        }
        live.workers -= 1;
      }
    },
  };
}
