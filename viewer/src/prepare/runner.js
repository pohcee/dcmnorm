// The preparer's workers: as many lanes as it may use, each one decode worker (a decode-pool of one), started when
// there is something for it to do. Jobs run by their task's priority, then in order; how many lanes there are can
// change at any time.
//
// - A worker is first asked whether it is there. One that isn't (its script or dcmnorm-wasm didn't load) is no fault of
//   any item: the jobs wait for the other lanes, and fail with DV_WORKERS_UNAVAILABLE when there are none. No other is
//   started while one works; the next task that comes, or the next job when no lane is left, tries again.
// - A lane whose worker fails at a job, or is at one for longer than `stuckMs`, is ended with that job and its item
//   (LOCAL_WORKER_FAILED), and another one takes its place.
// - A job whose task is over may end by itself. After ABANDONED_MS its worker is ended: it may hold files open.
//
// A task is one item's jobs. No more tasks are let in than `maxMemoryBytes` has room for by their own estimates; one is
// always let in.

import { createDecodePool } from "../core/decode/decode-pool.js";
import { coded } from "../core/decode/frame-jobs.js";

// The ops that leave a worker's memory as large as a volume (wasm memory never shrinks), or that are too long to be
// left to finish when nobody wants them any more.
const HEAVY_OPS = new Set(["volumeFinish", "stackPack"]);
// What a wasm module that has trapped says: its memory can't be trusted after that.
const TRAP_RE = /\bunreachable\b|out of (bounds|memory)|allocation failed/i;

// How long a job that nobody waits for any more may go on.
const ABANDONED_MS = 2000;

/** The code of a task that no worker could be started for. */
export const WORKERS_UNAVAILABLE = "DV_WORKERS_UNAVAILABLE";

const closedError = () => coded("LOCAL_SOURCE_CLOSED", "the preparer is closed");

/** opts: {workers, maxMemoryBytes, createWorker(), clock: {setTimeout, clearTimeout}, stuckMs}. */
export function createRunner({ workers, maxMemoryBytes, createWorker, clock, stuckMs }) {
  let limit = workers;
  let memory = maxMemoryBytes;
  let closed = false;
  let mayStart = true; // false since a worker didn't start, until there is another task
  let sequence = 0;
  const lanes = new Set(); // {pool, isReady, job, timer}
  const queue = []; // jobs that wait for a lane
  const waiting = []; // tasks that wait to be let in: {task, admit}
  const tasks = new Set(); // those that are in

  const before = (a, b) => a.task.rank - b.task.rank || a.sequence - b.sequence;
  const takeFirst = (list) => {
    const first = list.reduce((best, entry) => (best && before(best, entry) < 0 ? best : entry), null);
    if (first) list.splice(list.indexOf(first), 1);
    return first;
  };

  function endLane(lane) {
    clock.clearTimeout(lane.timer);
    lanes.delete(lane);
    if (lane.pool) lane.pool.terminate();
  }

  function settle(lane, job, how, value) {
    if (lane.job !== job) return;
    clock.clearTimeout(lane.timer);
    lane.job = null;
    // A header job answers for each file: without a code of its own, its failure is the worker's too.
    const trapped = how === "reject" && value && !value.code && (TRAP_RE.test(value.message) || job.op === "header");
    const broken = trapped || (how === "reject" && value && value.code === "LOCAL_WORKER_FAILED");
    if (broken) value.code = "LOCAL_WORKER_FAILED";
    if (broken || lanes.size > limit || HEAVY_OPS.has(job.op)) endLane(lane);
    job[how](value);
    // The rest of the item isn't tried on one worker after the other.
    if (broken) leave(job.task, value);
    pump();
  }

  // The worker of a job that was abandoned has ABANDONED_MS to be done with it.
  function endSoon(lane, job) {
    clock.clearTimeout(lane.timer);
    const ended = coded("LOCAL_WORKER_FAILED", "the worker was ended: it went on with a job nobody wants");
    lane.timer = clock.setTimeout(() => settle(lane, job, "reject", ended), ABANDONED_MS);
  }

  function start(lane, job) {
    lane.job = job;
    lane.timer = clock.setTimeout(() => {
      const seconds = Math.round(stuckMs / 1000);
      const why = `the worker was ended: it was at one job (${job.op}) for ${seconds} s`;
      settle(lane, job, "reject", coded("LOCAL_WORKER_FAILED", why));
    }, stuckMs);
    lane.pool.run(job.op, job.msg, { transfer: job.transfer }).then(
      (result) => settle(lane, job, "resolve", result),
      (error) => settle(lane, job, "reject", error)
    );
  }

  // Asks a new worker something that needs no file: its answer says that its script and dcmnorm-wasm are there.
  function addLane() {
    const lane = { pool: null, isReady: false, job: null, timer: null };
    lanes.add(lane);
    const failed = (error) => {
      if (!lanes.has(lane)) return;
      endLane(lane);
      startFailed(error);
    };
    const seconds = Math.round(stuckMs / 1000);
    try {
      lane.pool = createDecodePool({ workers: 1, createWorker });
    } catch (error) {
      failed(error);
      return;
    }
    lane.timer = clock.setTimeout(() => failed(new Error(`no answer for ${seconds} s`)), stuckMs);
    lane.pool.run("capabilities").then(() => {
      if (!lanes.has(lane)) return;
      clock.clearTimeout(lane.timer);
      lane.isReady = true;
      pump();
    }, failed);
  }

  function startFailed(error) {
    mayStart = false;
    if (!lanes.size) {
      const why = (error && error.message) || error;
      const unavailable = coded(WORKERS_UNAVAILABLE, `no worker could be started: ${why}`);
      const jobs = queue.splice(0);
      for (const job of jobs) job.reject(unavailable);
      for (const job of jobs) leave(job.task, unavailable);
    }
    pump();
  }

  function pump() {
    if (closed) return;
    for (const lane of [...lanes]) if (!lane.job && lanes.size > limit) endLane(lane);
    for (const lane of lanes) if (queue.length && lane.isReady && !lane.job) start(lane, takeFirst(queue));
    const starting = [...lanes].filter((lane) => !lane.isReady).length;
    for (let n = starting; n < queue.length && lanes.size < limit && (mayStart || !lanes.size); n += 1) addLane();
  }

  function admit() {
    if (closed) return;
    while (waiting.length) {
      const used = [...tasks].reduce((n, task) => n + task.bytes, 0);
      const next = waiting.reduce((best, entry) => (best && before(best, entry) < 0 ? best : entry), null);
      if (tasks.size && used + next.task.bytes > memory) return;
      takeFirst(waiting);
      tasks.add(next.task);
      next.resolve(next.task);
    }
  }

  // The task is over: its jobs that wait are dropped, and a long one that runs is ended with its worker.
  function leave(task, error) {
    if (task.over) return;
    task.over = error || closedError();
    tasks.delete(task);
    for (const list of [queue, waiting]) {
      for (const entry of list.filter((e) => e.task === task)) {
        list.splice(list.indexOf(entry), 1);
        entry.reject(task.over);
      }
    }
    for (const lane of [...lanes]) {
      if (!lane.job || lane.job.task !== task) continue;
      lane.job.reject(task.over);
      if (HEAVY_OPS.has(lane.job.op)) {
        endLane(lane);
        lane.job = null;
      } else endSoon(lane, lane.job);
    }
    admit();
    pump();
  }

  function createTask(rank, bytes) {
    const task = { rank, bytes, over: null };
    /** One worker job (decode-worker.js's protocol). */
    task.job = (op, msg, { transfer } = {}) =>
      new Promise((resolve, reject) => {
        if (task.over) return reject(task.over);
        queue.push({ task, op, msg, transfer, sequence: (sequence += 1), resolve, reject });
        return pump();
      });
    task.leave = (error) => leave(task, error);
    return task;
  }

  return {
    /** {task, admitted}: a task for work of about `bytes`, and the Promise that there is room for it. */
    open(rank, bytes) {
      const task = createTask(rank, bytes);
      const admitted = new Promise((resolve, reject) => {
        if (closed) reject(closedError());
        else waiting.push({ task, sequence: (sequence += 1), resolve, reject });
      });
      mayStart = true;
      if (!closed) admit();
      return { task, admitted };
    },
    /** A task that isn't counted (work shared by others that are). */
    share: (rank) => createTask(rank, 0),
    setLimits(next) {
      if (next.workers !== undefined) limit = next.workers;
      mayStart = true;
      if (next.maxMemoryBytes !== undefined) memory = next.maxMemoryBytes;
      admit();
      pump();
    },
    get lanes() {
      return lanes.size;
    },
    close() {
      if (closed) return;
      closed = true;
      const running = [...lanes].filter((lane) => lane.job).map((lane) => lane.job);
      const open = new Set([...tasks, ...[...waiting, ...queue, ...running].map((entry) => entry.task)]);
      for (const task of open) task.leave(closedError());
      for (const lane of [...lanes]) endLane(lane);
    },
  };
}
