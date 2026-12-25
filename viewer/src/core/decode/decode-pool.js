// The local viewer's decode workers (docs/viewer.md; spec section 5.2):
// min(hardwareConcurrency - 2, 8) workers (at least 1), each with its own dcmnorm-wasm (decode-worker.js). Jobs run in
// the viewer's priority order (interactive first, then thumbnail, texture, prefetch, background), oldest first within
// one. The viewer's jobs have no affinity (each reads only its own span or header); a job with an `affinity` key runs
// on the same worker, as long as that one is there. Keys that are whole numbers (>= 0) go around the workers in turn (a
// video's segments, video-source.js), any other key to the worker that its hash names.
//
// A queued job's priority can be raised (raise): a request of higher priority that joins a job already queued (a shared
// frame job) moves it up.
//
// Worker protocol: post {id, op, ...msg} -> {id, ok: true, result} | {id, ok: false, error: {code, message, needBytes?, needRange?,
// fileId?}}.
//
// A worker gets no job before it has answered that it is there: its first message is {id: 0, op: "hello"}, which its
// message loop answers when it can take jobs (decode-worker.js serveWorker), so any script with such a loop will do. A
// worker whose script, modules or dcmnorm-wasm don't load says nothing on its own, or only that, once: a job sent to it
// would wait for ever. One that can't be started is ended and, after a short pause, started once more; the others do
// the work meanwhile. When none is left the jobs that wait fail with DV_WORKERS_UNAVAILABLE, and the next job starts
// them all again.
//
// A worker that is there may say {alive: true} at any time, and {alive: "reading"} before a read that can block it for
// as long as a slow disk or share takes. One that says nothing for WORKER_START.limitMs, or at a job for limitOf(op), is ended;
// a read is waited for as long as it takes. One that breaks, falls silent or traps is replaced, though not for ever
// where it finishes nothing. The job it was at is given to another once; when that one fails too, so does the job, with
// LOCAL_WORKER_FAILED. A trap is the job's own answer and isn't tried again.
//
// A worker is anything with postMessage, addEventListener("message" | "error") and terminate(): a module Worker in the
// browser, decode-worker.js createInProcessWorker in the tests.

import { WORKERS_UNAVAILABLE } from "../../errors.js";
import { CLOCK, LIMIT_MS, PAUSE_MS, watchSilence } from "../waiting.js";

// Every pool's live workers (liveWorkers()): a worker counts from its creation to its pool's terminate().
const live = { workers: 0 };
export const liveWorkers = () => live.workers;

/** How a worker is started: `tries` in all, `pauseMs` apart; one that says nothing for `limitMs` is given up. */
export const WORKER_START = Object.freeze({ tries: 2, pauseMs: PAUSE_MS, limitMs: LIMIT_MS });
// With other workers at work, one that couldn't be started is tried again by a job this long after.
const REVIVE_MS = 10 * 1000;
// The id of the first message; jobs count from 1.
const HELLO_ID = 0;
// What an opening waits for is done in moments between two reads. Decoding or finishing something very large is not,
// and says nothing until it's done.
const QUICK_OPS = new Set(["version", "capabilities", "header"]);
const WORK_LIMIT_MS = 5 * 60 * 1000;
const limitOfOp = (op) => (QUICK_OPS.has(op) ? LIMIT_MS : WORK_LIMIT_MS);
// So often in a row a worker may break with no job done; then it waits for a new job (revive).
const MAX_BREAKS = 3;
/** What a wasm module that has trapped says: its memory can't be trusted after that. */
export const TRAP_RE = /\bunreachable\b|out of (bounds|memory)|allocation failed/i;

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
  if (payload && Array.isArray(payload.needRange)) error.needRange = payload.needRange;
  if (payload && payload.fileId !== undefined) error.fileId = payload.fileId;
  return error;
}

/**
 * {run(op, msg, {priority, affinity, transfer}) -> Promise (with .jobId), cancel(jobId) -> boolean,
 * raise(jobId, priority) -> boolean, pendingCount(), size, started, terminate(), lend() -> the same over one owner's
 * jobs}. `createWorker(index)` makes one worker (called `workers` times, up front, and for a worker that has to be
 * replaced). `started`: a Promise, resolved by the first worker that is there, rejected (DV_WORKERS_UNAVAILABLE) when
 * there is none. start: WORKER_START's fields, and clock ({setTimeout, clearTimeout}). limitOf(op): how long a worker
 * may say nothing at a job, in ms. onBroken(): the owner sees to a worker that broke: it isn't replaced, and its job
 * fails at once.
 */
export function createDecodePool({ workers, createWorker, start = {}, limitOf = limitOfOp, onBroken = null } = {}) {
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
  // timer: of its next start; watch: of its silence (watchSilence); breaks: since it last finished a job.
  const newSlot = (index) => ({
    index, worker: null, state: "out", outAt: 0, timer: null, watch: null, breaks: 0, queue: [], current: null,
  });
  const slots = Array.from({ length: count }, (_, index) => newSlot(index));
  for (const slot of slots) begin(slot, tries);

  function endWorker(slot) {
    clock.clearTimeout(slot.timer);
    slot.timer = null;
    unwatch(slot);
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

  function watch(slot, limitMs, onSilent) {
    const why = `no answer for ${Math.round(limitMs / 1000)} s`;
    slot.watch = watchSilence({ limitMs, clock, onSilent: () => onSilent(why) });
  }

  function unwatch(slot) {
    if (slot.watch) slot.watch.stop();
    slot.watch = null;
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
      if (data.alive) {
        if (slot.watch) slot.watch[data.alive === "reading" ? "pause" : "heard"]();
        return;
      }
      if (slot.state === "ready") finish(slot, data);
      else if (data.id !== HELLO_ID) return;
      else if (data.ok) isReady(slot);
      else notStarted(slot, data.error && data.error.isSilent ? 1 : left, data.error && data.error.message);
    });
    worker.addEventListener("error", (event) => {
      if (!mine()) return;
      if (slot.state === "ready") broke(slot, event && event.message);
      else notStarted(slot, left, (event && event.message) || "its script could not be loaded");
    });
    // An answer that this page can't read: the job it was for would wait for ever.
    worker.addEventListener("messageerror", () => {
      if (!mine()) return;
      if (slot.state === "ready") broke(slot, "its answer could not be read");
      else notStarted(slot, left, "its answer could not be read");
    });
    // That took long already: it isn't tried again.
    watch(slot, limitMs, (why) => notStarted(slot, 1, why));
    try {
      worker.postMessage({ id: HELLO_ID, op: "hello" });
    } catch (error) {
      notStarted(slot, left, error.message);
    }
  }

  function isReady(slot) {
    unwatch(slot);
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

  // What was transferred to a worker went with it.
  const canMove = (job) => !onBroken && !job.isMoved && !job.cancelled && !(job.transfer && job.transfer.length);

  // A worker that was there says that it failed, or is silent: it may be gone, and then it never answers again.
  function broke(slot, why = "") {
    const job = slot.current;
    slot.current = null;
    if (job && canMove(job)) {
      job.isMoved = true;
      shared.push(job);
    } else if (job) {
      const message = `the decode worker failed at ${job.op}: ${why || "it gave no reason"}`;
      settle(job, false, { code: "LOCAL_WORKER_FAILED", message });
    }
    replace(slot, why);
  }

  function replace(slot, why) {
    endWorker(slot);
    slot.breaks += 1;
    if (onBroken) {
      slot.state = "out";
      onBroken();
      return;
    }
    if (slot.breaks >= MAX_BREAKS) notStarted(slot, 1, why);
    else {
      slot.state = "starting";
      slot.timer = clock.setTimeout(() => begin(slot, tries), pauseMs);
    }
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
    unwatch(slot);
    const hasTrapped = !data.ok && data.error && !data.error.code && TRAP_RE.test(data.error.message);
    settle(job, !!data.ok, data.ok ? data.result : data.error);
    if (hasTrapped && !onBroken) return replace(slot, data.error.message);
    slot.breaks = 0;
    return dispatch();
  }

  const better = (a, b) => !b || a.rank < b.rank || (a.rank === b.rank && a.seq < b.seq);
  function best(list) {
    let pick = null;
    for (const job of list) if (better(job, pick)) pick = job;
    return pick;
  }

  // Those bound to a worker that isn't there are anyone's: the affinity only saves work.
  function takeJob(slot) {
    const lists = [shared, slot.queue, ...slots.filter((s) => s.state !== "ready").map((s) => s.queue)];
    const job = best(lists.map(best).filter(Boolean));
    const list = lists.find((jobs) => jobs.includes(job));
    if (job) list.splice(list.indexOf(job), 1);
    return job;
  }

  function dispatch() {
    if (terminated) return;
    for (const slot of slots) {
      while (slot.state === "ready" && !slot.current) {
        const job = takeJob(slot);
        if (!job) break;
        slot.current = job;
        try {
          slot.worker.postMessage({ id: job.id, op: job.op, ...job.msg }, job.transfer || []);
          watch(slot, limitOf(job.op), (why) => broke(slot, why));
        } catch (error) {
          // The job's fault: the worker has not got it, and takes the next.
          slot.current = null;
          settle(job, false, { code: "LOCAL_WORKER_FAILED", message: error.message });
        }
      }
    }
  }

  const closed = () => toError({ code: "LOCAL_SOURCE_CLOSED", message: "the local source is closed" });

  // A view of the pool for one owner (a study): the same functions, over its own jobs. A job is the owner's until it
  // has left its worker, also when it was cancelled. Its terminate() ends those jobs alone; a worker that is at one of
  // them is ended and started anew (with it what it had open for that job), the others stay, with their module loaded.
  function lend() {
    let ended = false;
    const ownJob = (id) => {
      const job = jobs.get(id);
      return job && job.owner === view ? job : null;
    };
    const view = {
      size: count,
      started,
      run(op, msg, opts) {
        if (ended) {
          const refused = Promise.reject(closed());
          refused.jobId = 0;
          return refused;
        }
        const promise = pool.run(op, msg, opts);
        const job = jobs.get(promise.jobId);
        if (job) job.owner = view;
        return promise;
      },
      cancel: (id) => !!ownJob(id) && pool.cancel(id),
      raise: (id, priority) => !!ownJob(id) && pool.raise(id, priority),
      pendingCount: (predicate = () => true) => pool.pendingCount((job) => job.owner === view && predicate(job)),
      terminate() {
        if (ended) return;
        ended = true;
        for (const job of [...jobs.values()]) {
          if (job.owner !== view) continue;
          jobs.delete(job.id);
          for (const list of [shared, ...slots.map((s) => s.queue)]) {
            const at = list.indexOf(job);
            if (at >= 0) list.splice(at, 1);
          }
          if (!job.cancelled) job.reject(closed());
          job.cancelled = true;
        }
        for (const slot of slots) {
          if (!slot.current || slot.current.owner !== view || terminated) continue;
          slot.current = null;
          endWorker(slot);
          begin(slot, tries);
        }
        dispatch();
      },
    };
    return view;
  }

  const pool = {
    size: count,
    started,
    lend,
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
  return pool;
}
