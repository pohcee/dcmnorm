// The preparer's workers: as many lanes as it may use, each one decode worker (a decode-pool of one), started when
// there is something for it to do. A lane whose worker fails (its module may not even have loaded), or is at one job
// for longer than `stuckMs`, is ended with that job and its item, and the next job starts another; how many there are
// can change at any time. Jobs run by their task's priority, then in order.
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

const closedError = () => coded("LOCAL_SOURCE_CLOSED", "the preparer is closed");

/** opts: {workers, maxMemoryBytes, createWorker(), clock: {setTimeout, clearTimeout}, stuckMs}. */
export function createRunner({ workers, maxMemoryBytes, createWorker, clock, stuckMs }) {
  let limit = workers;
  let memory = maxMemoryBytes;
  let closed = false;
  let sequence = 0;
  const lanes = new Set(); // {pool, job, timer}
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
    lane.pool.terminate();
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

  function addLane() {
    const lane = { pool: createDecodePool({ workers: 1, createWorker }), job: null, timer: null };
    lanes.add(lane);
    return lane;
  }

  function pump() {
    if (closed) return;
    for (const lane of [...lanes]) if (!lane.job && lanes.size > limit) endLane(lane);
    while (queue.length) {
      const idle = [...lanes].find((lane) => !lane.job);
      if (!idle && lanes.size >= limit) return;
      const job = takeFirst(queue);
      try {
        start(idle || addLane(), job);
      } catch (error) {
        const why = (error && error.message) || error;
        const failure = coded("LOCAL_WORKER_FAILED", `no worker could be started: ${why}`);
        job.reject(failure);
        leave(job.task, failure);
      }
    }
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
      if (!HEAVY_OPS.has(lane.job.op)) continue;
      endLane(lane);
      lane.job = null;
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
      if (!closed) admit();
      return { task, admitted };
    },
    /** A task that isn't counted (work shared by others that are). */
    share: (rank) => createTask(rank, 0),
    setLimits(next) {
      if (next.workers !== undefined) limit = next.workers;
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
