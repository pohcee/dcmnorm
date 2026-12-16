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
// once, whoever listens, and silence for ever after); "bad", which answers that its wasm module failed; "silent"; "none",
// which can't be made.
function workers(kindOf) {
  const made = [];
  const createWorker = () => {
    const kind = kindOf(made.length);
    const heard = { message: [], error: [] };
    const worker = { kind, ended: false, jobs: [], say: (type, event) => !worker.ended && heard[type].forEach((fn) => fn(event)) };
    made.push(worker);
    if (kind === "none") throw new Error("blocked");
    if (kind === "refused") queueMicrotask(() => worker.say("error", {}));
    return Object.assign(worker, {
      addEventListener: (type, fn) => heard[type].push(fn),
      terminate: () => (worker.ended = true),
      postMessage({ id, op, dies }) {
        if (kind === "refused" || kind === "silent") return;
        if (op !== "capabilities") worker.jobs.push(op);
        queueMicrotask(() => {
          if (dies) worker.say("error", { message: "out of memory" });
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

test("a worker that breaks at a job is replaced: that job fails, the next ones are done", async (t) => {
  const { pool, made, clock } = poolOf(t, 1, () => "good");
  const broken = assert.rejects(pool.run("a", { dies: true }), { code: "LOCAL_WORKER_FAILED", message: "out of memory" });
  const next = pool.run("b");
  await broken;
  clock.advance(Pool.WORKER_START.pauseMs);
  assert.equal(await next, "b");
  assert.deepEqual(made.map((w) => w.ended), [true, false]);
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
