// The local viewer's decode workers (docs/viewer.md; spec section 5.2):
// min(hardwareConcurrency - 2, 8) workers (at least 1), each with its own dcmnorm-wasm (decode-worker.js). Jobs run in the
// viewer's priority order (interactive first, then thumbnail, texture, prefetch, background: render-server's work-scheduler
// ranks, RenderSocket's PRIORITY_RANK), oldest first within one. The viewer's jobs have no affinity (each reads only its
// own span or header); a job with an `affinity` key runs on the same worker, as long as that one is there. Keys that
// are whole numbers (>= 0) go around the workers in turn (a video's segments, video-source.js), any other key to the
// worker that its hash names.
//
// A queued job's priority can be raised (raise): a request of higher priority that joins a job already queued (a shared
// frame job) moves it up.
//
// Worker protocol: post {id, op, ...msg} -> {id, ok: true, result} | {id, ok: false, error: {code, message, needBytes?}}.
//
// A worker gets no job before it has answered that it is there: its first message asks what it can do, which needs no
// file. A worker whose script, modules or dcmnorm-wasm don't load says nothing on its own, or only that, once: a job
// sent to it would wait for ever. One that can't be started is ended and, after a short pause, started once more; the
// others do the work meanwhile. When none is left the jobs that wait fail with DV_WORKERS_UNAVAILABLE, and the next job
// starts them all again. A worker that breaks later is replaced in the same way, and only the job it was at fails.
//
// A worker is anything with postMessage, addEventListener("message" | "error") and terminate(): a module Worker in the
// browser, decode-worker.js createInProcessWorker in the tests.

// Every pool's live workers (liveWorkers()): a worker counts from its creation to its pool's terminate().
const live = { workers: 0 };
export const liveWorkers = () => live.workers;

/** The code of a job for which no worker could be started: no fault of the file, and another try may work. */
export const WORKERS_UNAVAILABLE = "DV_WORKERS_UNAVAILABLE";

/** How a worker is started: `tries` in all, `pauseMs` apart; one that says nothing for `limitMs` is given up. */
export const WORKER_START = Object.freeze({ tries: 2, pauseMs: 500, limitMs: 60 * 1000 });
// With other workers at work, one that couldn't be started is tried again by a job this long after.
const REVIVE_MS = 10 * 1000;
// The id of the first message; jobs count from 1.
const HELLO_ID = 0;
const CLOCK = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };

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
 * raise(jobId, priority) -> boolean, pendingCount(), size, started, terminate()}. `createWorker(index)` makes one worker
 * (called `workers` times, up front, and for a worker that has to be replaced). `started`: a Promise, resolved by the first
 * worker that is there, rejected (DV_WORKERS_UNAVAILABLE) when there is none. start: WORKER_START's fields, and clock
 * ({setTimeout, clearTimeout}).
 */
export function createDecodePool({ workers, createWorker, start = {} } = {}) {
  const { tries, pauseMs, limitMs, clock } = { ...WORKER_START, clock: CLOCK, ...start };
  const count = Number(workers) > 0 ? Math.floor(Number(workers)) : defaultWorkerCount(typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined);
  const shared = [];
  const jobs = new Map(); // id -> job (queued or running)
  let seq = 0;
  let terminated = false;

  let sayStarted;
  let sayNone;
  const started = new Promise((resolve, reject) => {
    sayStarted = resolve;
    sayNone = reject;
  });
  started.catch(() => {}); // the jobs say it too

  // state: "starting" | "ready" | "out" (it couldn't be started; since `outAt`).
  const newSlot = (index) => ({ index, worker: null, state: "out", outAt: 0, timer: null, queue: [], current: null });
  const slots = Array.from({ length: count }, (_, index) => newSlot(index));
  for (const slot of slots) begin(slot, tries);

  function endWorker(slot) {
    clock.clearTimeout(slot.timer);
    slot.timer = null;
    const { worker } = slot;
    slot.worker = null;
    if (!worker) return;
    live.workers -= 1;
    try {
      worker.terminate();
    } catch {
      // gone
    }
  }

  function begin(slot, left) {
    slot.state = "starting";
    let worker;
    try {
      worker = createWorker(slot.index);
    } catch (error) {
      notStarted(slot, left, error && error.message);
      return;
    }
    slot.worker = worker;
    live.workers += 1;
    const mine = () => slot.worker === worker;
    worker.addEventListener("message", ({ data }) => {
      if (!mine() || !data) return;
      if (slot.state === "ready") finish(slot, data);
      else if (data.id !== HELLO_ID) return;
      else if (data.ok) isReady(slot);
      else notStarted(slot, left, data.error && data.error.message);
    });
    worker.addEventListener("error", (event) => {
      if (!mine()) return;
      if (slot.state === "ready") broke(slot, event && event.message);
      else notStarted(slot, left, (event && event.message) || "its script could not be loaded");
    });
    // A worker that is only slow is not tried again: another one would be as slow.
    slot.timer = clock.setTimeout(() => notStarted(slot, 1, `no answer for ${Math.round(limitMs / 1000)} s`), limitMs);
    try {
      worker.postMessage({ id: HELLO_ID, op: "capabilities" });
    } catch (error) {
      notStarted(slot, left, error.message);
    }
  }

  function isReady(slot) {
    clock.clearTimeout(slot.timer);
    slot.timer = null;
    slot.state = "ready";
    sayStarted();
    dispatch();
  }

  function notStarted(slot, left, why) {
    endWorker(slot);
    if (terminated) return;
    if (left > 1) {
      slot.timer = clock.setTimeout(() => begin(slot, left - 1), pauseMs);
      return;
    }
    slot.state = "out";
    slot.outAt = Date.now();
    if (slots.some((s) => s.state !== "out")) return;
    const message = `no decode worker could be started: ${why || "it failed"}`;
    const unavailable = { code: WORKERS_UNAVAILABLE, message };
    sayNone(toError(unavailable));
    const waiting = [shared, ...slots.map((s) => s.queue)].flatMap((jobs) => jobs.splice(0));
    for (const job of waiting) settle(job, false, unavailable);
  }

  // A worker that was at work says that it failed: it may be gone, and then it never answers again.
  function broke(slot, why) {
    const job = slot.current;
    slot.current = null;
    endWorker(slot);
    slot.state = "starting";
    slot.timer = clock.setTimeout(() => begin(slot, tries), pauseMs);
    if (job) settle(job, false, { code: "LOCAL_WORKER_FAILED", message: why || "decode worker failed" });
    dispatch();
  }

  // For a new job: what couldn't be started is tried again.
  function revive() {
    const none = slots.every((slot) => slot.state === "out");
    const before = Date.now() - REVIVE_MS;
    for (const slot of slots) if (slot.state === "out" && (none || slot.outAt <= before)) begin(slot, tries);
  }

  function settle(job, ok, payload) {
    jobs.delete(job.id);
    if (job.cancelled) return;
    if (ok) job.resolve(payload);
    else job.reject(toError(payload));
  }

  function finish(slot, data) {
    if (data.id === undefined) return;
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
      if (slot.current || slot.state !== "ready") continue;
      // Those bound to a worker that isn't there are anyone's: the affinity only saves work.
      const lists = [shared, slot.queue, ...slots.filter((s) => s.state !== "ready").map((s) => s.queue)];
      const job = best(lists.map(best).filter(Boolean));
      if (!job) continue;
      const list = lists.find((jobs) => jobs.includes(job));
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
    started,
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
      revive();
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
        endWorker(slot);
      }
      sayNone(toError({ code: "LOCAL_SOURCE_CLOSED", message: "the local source is closed" }));
    },
  };
}
