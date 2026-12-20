const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// The decode pool's workers that don't start, or break (src/core/decode/decode-pool.js): every job ends.

let Pool;
before(async () => {
  Pool = await import(path.join(__dirname, "../src/core/decode/decode-pool.js"));
});

function manualClock() {
  const timers = new Map();
  let now = 0;
  let id = 0;
  return {
    setTimeout: (fn, ms) => (timers.set((id += 1), { fn, at: now + ms }), id),
    clearTimeout: (key) => timers.delete(key),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
      }
      now = end;
    },
    // What is due fires once; what that starts is not due yet.
    sleep(ms) {
      now += ms;
      for (const [key, { fn, at }] of [...timers]) if (at <= now && timers.delete(key)) fn();
    },
    get waiting() {
      return timers.size;
    },
  };
}

const turns = async (n = 20) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

// Workers that do what `kindOf(n)` says of the n-th made: "good"; "refused", whose script doesn't load (an error event,
// once, whoever listens, and silence for ever after); "bad", which answers that its wasm module failed; "silent";
// "none", which can't be made. And of those that are good until their first job: "frail" breaks, "garbled" answers what
// can't be read, "trapped" answers that its module did, "mute" doesn't answer.
function workers(kindOf) {
  const made = [];
  const createWorker = () => {
    const kind = kindOf(made.length);
    const heard = { message: [], error: [], messageerror: [] };
    const worker = { kind, ended: false, jobs: [], say: (type, event) => !worker.ended && heard[type].forEach((fn) => fn(event)) };
    made.push(worker);
    if (kind === "none") throw new Error("blocked");
    if (kind === "refused") queueMicrotask(() => worker.say("error", {}));
    return Object.assign(worker, {
      addEventListener: (type, fn) => heard[type].push(fn),
      terminate: () => (worker.ended = true),
      postMessage({ id, op, dies }) {
        if (kind === "refused" || kind === "silent") return;
        if (op !== "hello") worker.jobs.push(op);
        const isJob = op !== "hello";
        if (isJob && kind === "mute") return;
        queueMicrotask(() => {
          if (isJob && kind === "garbled") worker.say("messageerror", {});
          else if (isJob && kind === "trapped")
            worker.say("message", { data: { id, ok: false, error: { code: null, message: "unreachable" } } });
          else if (dies || (isJob && kind === "frail")) worker.say("error", { message: "out of memory" });
          else if (kind === "bad") worker.say("message", { data: { id, ok: false, error: { message: "no wasm" } } });
          else worker.say("message", { data: { id, ok: true, result: op } });
        });
      },
    });
  };
  return { made, createWorker };
}

const poolOf = (t, count, kindOf) => {
  const clock = manualClock();
  const { made, createWorker } = workers(kindOf);
  const pool = Pool.createDecodePool({ workers: count, createWorker, start: { clock } });
  t.after(() => pool.terminate());
  return { pool, made, clock };
};

for (const kind of ["refused", "bad", "none"]) {
  test(`${kind}: the workers are started once more; then the jobs fail, and a later one starts them again`, async (t) => {
    let isBroken = true;
    const { pool, made, clock } = poolOf(t, 2, () => (isBroken ? kind : "good"));
    // The first is asked for when the workers have failed already, as after a long listing.
    await turns();
    const jobs = ["a", "b", "c"].map((op, i) => pool.run(op, {}, i ? { affinity: i } : {}));
    const ends = Promise.all(jobs.map((job) => assert.rejects(job, { code: "DV_WORKERS_UNAVAILABLE" })));
    await turns();
    assert.equal(made.length, 2);
    clock.advance(Pool.WORKER_START.pauseMs);
    await turns();
    await ends;
    await assert.rejects(pool.started, { code: "DV_WORKERS_UNAVAILABLE" });
    assert.equal(made.length, 4);
    assert.equal(pool.pendingCount(), 0);
    isBroken = false;
    assert.deepEqual(await Promise.all([pool.run("d"), pool.run("e", {}, { affinity: 1 })]), ["d", "e"]);
  });
}

test("refused once: the jobs wait for the second try", async (t) => {
  const { pool, clock } = poolOf(t, 2, (n) => (n < 2 ? "refused" : "good"));
  const jobs = Promise.all([pool.run("a"), pool.run("b", {}, { affinity: 1 })]);
  await turns();
  clock.advance(Pool.WORKER_START.pauseMs);
  assert.deepEqual(await jobs, ["a", "b"]);
});

test("silent: given up after a minute, without another try", async (t) => {
  const { pool, made, clock } = poolOf(t, 2, () => "silent");
  const job = assert.rejects(pool.run("a"), { code: "DV_WORKERS_UNAVAILABLE", message: /no answer for 60 s/ });
  clock.advance(Pool.WORKER_START.limitMs - 1);
  await turns();
  assert.equal(pool.pendingCount(), 1);
  clock.advance(1);
  await job;
  assert.deepEqual(made.map((w) => w.ended), [true, true]);
});

test("one worker doesn't start: the others do its jobs, those bound to it too", async (t) => {
  for (const kind of ["refused", "silent"]) {
    const { pool, made, clock } = poolOf(t, 2, (n) => (n === 1 ? "good" : kind));
    const jobs = Promise.all([pool.run("a", {}, { affinity: 0 }), pool.run("b")]);
    assert.deepEqual(await jobs, ["a", "b"], `${kind}: they don't wait until it is given up`);
    clock.advance(kind === "silent" ? Pool.WORKER_START.limitMs : Pool.WORKER_START.pauseMs);
    assert.equal(await pool.run("c", {}, { affinity: 0 }), "c", kind);
    assert.deepEqual(made[1].jobs, ["a", "b", "c"], kind);
  }
});

test("a worker that breaks is replaced and its job goes to another, once; the next jobs are done", async (t) => {
  const { pool, made, clock } = poolOf(t, 2, () => "good");
  const code = "LOCAL_WORKER_FAILED";
  const broken = assert.rejects(pool.run("a", { dies: true }), { code, message: /worker failed at a: out of memory/ });
  const next = pool.run("b");
  await broken;
  assert.deepEqual(made.map((w) => w.ended), [true, true]);
  clock.advance(Pool.WORKER_START.pauseMs);
  assert.equal(await next, "b");
  assert.deepEqual(made.map((w) => w.ended), [true, true, false, false]);
  // Its worker took what it was given with it.
  const gone = pool.run("c", { dies: true }, { transfer: [new ArrayBuffer(1)] });
  await assert.rejects(gone, { code });
  assert.equal(made.filter((w) => w.jobs.includes("c")).length, 1);
});

test("a worker that breaks once at a job: the other one does it", async (t) => {
  const { pool, made } = poolOf(t, 2, (n) => (n ? "good" : "frail"));
  assert.equal(await pool.run("a"), "a");
  assert.deepEqual(made.map((w) => w.ended), [true, false]);
});

test("a message that the page can't read counts as the worker's end", async (t) => {
  const { pool, made } = poolOf(t, 2, (n) => (n ? "good" : "garbled"));
  assert.equal(await pool.run("a"), "a");
  assert.deepEqual(made.map((w) => w.ended), [true, false]);
});

test("a worker that is silent at a job is ended; one that is reading is not, however long it takes", async (t) => {
  const { pool, made, clock } = poolOf(t, 1, () => "mute");
  const { limitMs, pauseMs } = Pool.WORKER_START;
  let isDone = false;
  const job = pool.run("header").finally(() => (isDone = true));
  const failed = assert.rejects(job, { code: "LOCAL_WORKER_FAILED", message: /failed at header: no answer for 60 s/ });
  await turns();
  made[0].say("message", { data: { alive: "reading" } });
  clock.advance(60 * limitMs);
  await turns();
  assert.equal(made[0].ended, false);
  made[0].say("message", { data: { alive: true } });
  clock.advance(limitMs - 1);
  assert.equal(made[0].ended, false);
  clock.advance(1);
  assert.equal(made[0].ended, true);
  clock.advance(pauseMs);
  await turns();
  assert.equal(isDone, false, "another worker has it");
  clock.advance(limitMs);
  await failed;
});

test("decoding may say nothing for longer than reading headers may", async (t) => {
  const { pool, made, clock } = poolOf(t, 1, () => "mute");
  const job = assert.rejects(pool.run("volumeFinish", {}, { transfer: [new ArrayBuffer(1)] }), /no answer for 300 s/);
  await turns();
  clock.advance(4 * 60 * 1000);
  assert.equal(made[0].ended, false);
  clock.advance(60 * 1000);
  await job;
});

test("a worker whose start moves has no limit", async (t) => {
  const { pool, made, clock } = poolOf(t, 1, () => "silent");
  const job = pool.run("a");
  for (let n = 0; n < 30; n += 1) {
    clock.advance(50 * 1000);
    made[0].say("message", { data: { alive: true } });
  }
  made[0].kind = "good";
  made[0].say("message", { data: { id: 0, ok: true } });
  made[0].jobs.length = 0;
  assert.equal(made.length, 1);
  pool.terminate();
  await assert.rejects(job, { code: "LOCAL_SOURCE_CLOSED" });
});

test("the computer slept: the overdue timer alone doesn't end a worker", async (t) => {
  const { made, clock } = poolOf(t, 1, () => "silent");
  clock.sleep(60 * 60 * 1000);
  assert.equal(made[0].ended, false);
});

test("workers that break after each start are not started for ever; a new job starts them", async (t) => {
  const { pool, made, clock } = poolOf(t, 1, () => "good");
  for (let n = 0; n < 10; n += 1) {
    await turns();
    made.at(-1).say("error", { message: "out of memory" });
    clock.advance(1000);
  }
  assert.equal(made.length, 3);
  assert.equal(await pool.run("a"), "a");
  assert.equal(made.length, 4);
});

test("a worker whose module trapped answers its job and is replaced", async (t) => {
  const { pool, made, clock } = poolOf(t, 1, (n) => (n ? "good" : "trapped"));
  await assert.rejects(pool.run("a"), { message: "unreachable" });
  assert.equal(made[0].ended, true);
  const next = pool.run("b");
  clock.advance(Pool.WORKER_START.pauseMs);
  assert.equal(await next, "b");
});

test("closed while its workers start: the jobs say so, and no worker or timer is left", async (t) => {
  const before = Pool.liveWorkers();
  for (const kind of ["refused", "silent"]) {
    const { pool, made, clock } = poolOf(t, 2, () => kind);
    const job = assert.rejects(pool.run("a"), { code: "LOCAL_SOURCE_CLOSED" });
    await turns();
    pool.terminate();
    await job;
    clock.advance(Pool.WORKER_START.limitMs);
    assert.equal(clock.waiting, 0, kind);
    assert.equal(made.length, 2, kind);
    assert.ok(made.every((w) => w.ended), kind);
  }
  assert.equal(Pool.liveWorkers(), before);
});

test("a job that can't be posted fails alone: the one behind it is done", async (t) => {
  const { pool, made } = poolOf(t, 1, () => "good");
  await pool.run("a");
  const { postMessage } = made[0];
  made[0].postMessage = (message) => {
    if (message.op === "odd") throw new Error("could not be cloned");
    postMessage(message);
  };
  const before = pool.run("b");
  const odd = assert.rejects(pool.run("odd"), { code: "LOCAL_WORKER_FAILED", message: "could not be cloned" });
  const after = pool.run("c");
  let last = null;
  after.then((value) => (last = value));
  assert.equal(await before, "b");
  await odd;
  await turns();
  assert.equal(last, "c");
});

test("lent to one study after the other: a study's end ends its jobs alone, and the workers stay but for one at its job", async (t) => {
  const { pool, made } = poolOf(t, 2, (n) => (n === 0 ? "mute" : "good"));
  await pool.started;
  const first = pool.lend();
  assert.equal(first.size, 2);
  const stuck = first.run("a", {}, { affinity: 0 }); // the worker never answers it
  const queued = first.run("b", {}, { affinity: 0 });
  const done = await first.run("c", {}, { affinity: 1 });
  const second = pool.lend();
  const other = second.run("d", {}, { affinity: 1 });
  assert.equal(first.pendingCount(), 2);
  assert.equal(second.pendingCount(), 1);
  assert.equal(first.cancel(other.jobId), false, "not its job");
  first.terminate();
  await assert.rejects(stuck, { code: "LOCAL_SOURCE_CLOSED" });
  await assert.rejects(queued, { code: "LOCAL_SOURCE_CLOSED" });
  await assert.rejects(first.run("e"), { code: "LOCAL_SOURCE_CLOSED" });
  assert.equal(done, "c");
  assert.equal(await other, "d", "the other study's job is done");
  assert.deepEqual([made[0].ended, made[1].ended], [true, false], "the one at its job is ended, the other stays");
  assert.equal(made.length, 3, "and one is started in its place");
  assert.equal(await second.run("f", {}, { affinity: 0 }), "f");
  assert.equal(pool.pendingCount(), 0);
  second.terminate();
  assert.deepEqual(made.map((w) => w.ended), [true, false, false]);
});

test("lent: a job cancelled while its worker is at it is still the study's: the study's end ends that worker", async (t) => {
  const { pool, made } = poolOf(t, 1, (n) => (n === 0 ? "mute" : "good"));
  await pool.started;
  const first = pool.lend();
  const running = first.run("a"); // the worker never answers it
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(first.cancel(running.jobId), true);
  await assert.rejects(running, { code: "CANCELLED" });
  first.terminate();
  assert.equal(made[0].ended, true, "the worker at the old study's job is ended");
  assert.equal(await pool.lend().run("b"), "b", "the next study's job doesn't wait behind it");
});
