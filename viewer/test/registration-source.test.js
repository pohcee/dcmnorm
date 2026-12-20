// studies.register of the local source: the registration's own worker (registration-worker.js), its life (registration-
// jobs.js) and the source around them (wasm-source.js), over synthetic DICOM files with the real dcmnorm-wasm in-process.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const CORE = path.join(__dirname, "../src/core/decode");
let W;
let Worker;
let Reg;
let Jobs;
let F;
let R;
let wasm;

test.before(async () => {
  F = await import("./fixtures.mjs");
  R = await import("./registration-fixtures.mjs");
  W = await import(path.join(CORE, "wasm-source.js"));
  Worker = await import(path.join(CORE, "decode-worker.js"));
  Reg = await import(path.join(CORE, "registration-worker.js"));
  Jobs = await import(path.join(CORE, "registration-jobs.js"));
  wasm = await F.loadWasm();
});

const ORG = "1.2.826.0.1.3680043.10.1512.77";
const CT = { cols: 64, rows: 52, slices: 48, spacing: 6, step: 5, centre: [0, 10, 60] };
const move = () => R.transform([0, 0, 4], [9, -7, 22]);
const ct = (grid, seen) => R.bodyVolume("CT", { ...CT, ...grid }, seen);
const files = (n, volume, more = {}) => R.bodyFiles(wasm, { volume, study: `${ORG}.${n}`, series: `${ORG}.${n}.1`, date: `2026110${n}`, ...more });
const side = (n) => ({ studyInstanceUID: `${ORG}.${n}`, seriesInstanceUID: `${ORG}.${n}.1` });
const ask = (mode = "estimate", fixed = 1, moving = 2, more = {}) => ({ studyInstanceUID: side(fixed).studyInstanceUID, fixed: side(fixed), moving: side(moving), mode, priority: "texture", ...more });

// A source over `list`, with every worker it starts counted: {decode, registration} [{messages, terminated}].
async function open(t, list, opts = {}) {
  const started = { decode: [], registration: [] };
  const counted = (kind, make) => () => {
    const worker = make();
    const one = { messages: [], terminated: false };
    started[kind].push(one);
    return {
      postMessage: (msg, transfer) => {
        if (msg.op !== "hello") one.messages.push(msg);
        worker.postMessage(msg, transfer);
      },
      addEventListener: (type, fn) => worker.addEventListener(type, fn),
      terminate: () => {
        one.terminated = true;
        worker.terminate();
      },
    };
  };
  const { registrationWorker, ...more } = opts;
  const source = W.createWasmSource({
    files: list.flat().map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 1,
    frameIndexCache: false,
    createWorker: counted("decode", () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm)))),
    createRegistrationWorker: counted("registration", registrationWorker || (() => Worker.createInProcessWorker(R.untimedHandler(Reg.createRegistrationHandler(F.memEnv(wasm)))))),
    ...more,
  });
  t.after(() => source.close());
  await source.ready;
  return { source, started };
}

const rejects = (promise, code) => assert.rejects(promise, (e) => e.code === code || assert.fail(`${e.code}: ${e.message}`));
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(done, why) {
  for (let i = 0; i < 400; i += 1) {
    if (done()) return;
    await soon();
  }
  assert.fail(`not in time: ${why}`);
}

// A registration worker that answers when the test says so.
function scripted(log) {
  return () => {
    const listeners = { message: [], error: [] };
    const worker = {
      jobs: [],
      terminated: false,
      postMessage: (msg) => {
        if (msg.op === "hello") queueMicrotask(() => listeners.message.forEach((fn) => fn({ data: { id: msg.id, ok: true } })));
        else worker.jobs.push(msg);
      },
      addEventListener: (type, fn) => (listeners[type] = listeners[type] || []).push(fn),
      terminate: () => {
        worker.terminated = true;
      },
      answer: (result = { matrix: R.IDENTITY, confidence: 0.9, type: "rigid", engine: "dcmnorm" }, at = 0) => listeners.message.forEach((fn) => fn({ data: { id: worker.jobs[at].id, ok: true, result } })),
      fail: (error, at = 0) => listeners.message.forEach((fn) => fn({ data: { id: worker.jobs[at].id, ok: false, error } })),
      crash: () => listeners.error.forEach((fn) => fn({ message: "out of memory" })),
    };
    log.push(worker);
    return worker;
  };
}

test("a prior is registered from its files: the estimate's answer is the rigid transform, and rigid starts from it", async (t) => {
  const { source, started } = await open(t, [files(1, ct()), files(2, ct({ step: 4, slices: 60 }, move()))]);
  assert.equal(source.can("register"), true);
  assert.equal(started.registration.length, 0, "no worker before it is needed");
  const decodes = source.stats.decodes;
  const auto = await source.wsRequest("studies.register", ask());
  assert.equal(auto.type, "rigid");
  assert.equal(auto.mode, "estimate");
  assert.equal(auto.engine, "dcmnorm");
  assert.ok(auto.confidence >= 0.5);
  assert.ok(R.errorMm(auto.matrix, move()) < 3, `off by ${R.errorMm(auto.matrix, move())} mm`);
  assert.deepEqual([auto.fixed, auto.moving], [side(1), side(2)]);
  const rigid = await source.wsRequest("studies.register", ask("rigid", 1, 2, { initialMatrix: auto.matrix }));
  assert.equal(rigid.mode, "rigid");
  assert.notEqual(rigid.qualityLabel, "poor");
  assert.ok(R.errorMm(rigid.matrix, move()) < 3);
  assert.ok(rigid.sharedMm > 100 && rigid.sharedMm < 240, `${rigid.sharedMm} mm`);
  assert.equal(rigid.checkedPart.from.length, 3);
  assert.equal(started.registration.length, 1, "one worker for both");
  assert.equal(source.stats.decodes, decodes, "the decode workers had nothing to do with it");
});

test("a pair that doesn't match, in the same place of the scanner, is not aligned: below the viewer's limit, and poor when asked for rigid", async (t) => {
  const { source } = await open(t, [files(1, ct()), files(2, R.placed(ct({ centre: [0, 10, -520] }), [4, 0, 586]))]);
  const answer = await source.wsRequest("studies.register", ask()).catch((error) => error);
  if (answer instanceof Error) assert.equal(answer.code, "REGISTRATION_NO_OVERLAP");
  else assert.ok(answer.confidence < 0.3 && answer.type === "translation", `confidence ${answer.confidence}`);
  const rigid = await source.wsRequest("studies.register", ask("rigid")).catch((error) => error);
  if (rigid instanceof Error) assert.equal(rigid.code, "REGISTRATION_NO_OVERLAP");
  else assert.equal(rigid.qualityLabel, "poor");
});

test("rescales that change from slice to slice, a tilted stack and another orientation register too", async (t) => {
  const stored = (k) => ({ slope: k % 2 ? 2 : 1, intercept: -1024 });
  const sagittal = { cols: 52, rows: 48, slices: 64, spacing: 5, step: 6, rowDir: [0, 1, 0], colDir: [0, 0, -1] };
  const { source } = await open(t, [files(1, ct()), files(2, ct({ tilt: 1.2 }, move()), { stored }), files(3, ct(sagittal, move()))]);
  for (const prior of [2, 3]) {
    const answer = await source.wsRequest("studies.register", ask("estimate", 1, prior));
    assert.equal(answer.type, "rigid", `series ${prior}`);
    assert.ok(R.errorMm(answer.matrix, move()) < 4, `series ${prior} off by ${R.errorMm(answer.matrix, move())} mm`);
  }
});

test("what can't be registered is answered with a code, before a worker is started where the headers say so", async (t) => {
  const small = { cols: 32, rows: 26, spacing: 12, step: 10, slices: 8 };
  const el = (tag, vr, value) => ({ tag, vr, value });
  const turned = ct({ ...small, slices: 2, rowDir: [0, 1, 0], colDir: [0, 0, -1] });
  const planes = files(5, ct({ ...small, slices: 3 })).concat(R.bodyFiles(wasm, { volume: turned, study: `${ORG}.5`, series: `${ORG}.5.9`, more: [el(0x0020000e, "UI", `${ORG}.5.1`)] }));
  const { source, started } = await open(t, [
    files(1, ct(small)),
    files(2, ct({ ...small, slices: 1 })),
    files(3, ct({ ...small, slices: 3 })),
    files(4, ct(small), { more: [el(0x00280002, "US", 3), el(0x00280004, "CS", "RGB"), el(0x00280006, "US", 0), el(0x00280100, "US", 8), el(0x00280101, "US", 8), el(0x00280102, "US", 7), el(0x00280103, "US", 0), el(0x7fe00010, "OW", new Uint8Array(32 * 26 * 3))] }),
    planes,
  ]);
  await rejects(source.wsRequest("studies.register", ask("estimate", 1, 2)), "SINGLE_IMAGE");
  await rejects(source.wsRequest("studies.register", ask("estimate", 1, 4)), "VOLUME_UNSUPPORTED");
  await assert.rejects(source.wsRequest("studies.register", ask("estimate", 1, 1)), /same series/);
  await assert.rejects(source.wsRequest("studies.register", { ...ask(), mode: "elastic" }), /mode/);
  await assert.rejects(source.wsRequest("studies.register", ask("rigid", 1, 3, { initialMatrix: [1, 2, 3] })), /initialMatrix/);
  await assert.rejects(source.wsRequest("studies.register", { mode: "rigid", fixed: side(1) }), /moving/);
  assert.equal(started.registration.length, 0);
  await rejects(source.wsRequest("studies.register", ask("estimate", 1, 3)), "REGISTRATION_TOO_FEW_SLICES");
  await rejects(source.wsRequest("studies.register", ask("estimate", 1, 5)), "VOLUME_UNSUPPORTED");
  assert.equal(started.registration.length, 1);
});

test("two series of which nothing says the side aren't read: an MR's, a PET's unless its attenuation is corrected for, a CT's that isn't in HU, one of two modalities", async (t) => {
  const small = (modality) => R.bodyVolume(modality, { ...CT, slices: 6 });
  const corrected = (value) => ({ more: [{ tag: 0x00280051, vr: "CS", value }] });
  const list = [files(1, small("CT")), files(2, small("MR")), files(3, small("PT")), files(4, small("PT"), corrected(["DECY", "ATTN", "SCAT"])), files(5, small("PT"), corrected(["DECY", "SCAT"])),
    files(6, small("CT"), { more: [{ tag: 0x00281054, vr: "LO", value: "US" }] }), files(7, small("PT"), { more: [{ tag: 0x00280051, vr: "CS", value: ["ATTN"] }, { tag: 0x00189759, vr: "CS", value: "NO" }] }),
    [...files(8, small("CT")).slice(0, 5), ...files(8, small("MR")).slice(5)]];
  const workers = [];
  const { source, started } = await open(t, list, { registrationWorker: scripted(workers) });
  for (const moving of [2, 3, 5, 6, 7, 8]) await rejects(source.wsRequest("studies.register", ask("estimate", 1, moving)), "REGISTRATION_SIDE_UNKNOWN");
  assert.equal(started.registration.length, 0);
  for (const [i, job] of [["estimate", 1, 4], ["estimate", 1, 2, { sameSide: true }], ["estimate", 1, 2, { midline: true }], ["rigid", 1, 2]].entries()) {
    const asked = source.wsRequest("studies.register", ask(...job));
    await until(() => workers.length && workers[0].jobs.length > i, job.join());
    workers[0].answer(undefined, i);
    await asked;
  }
  assert.deepEqual(workers[0].jobs.map(({ moving }) => [moving.modality, moving.showsSide]), [["PT", true], ["MR", false], ["MR", false], ["MR", false]]);
});

test("a multi-frame object is a series like another: its frames are the slices", async (t) => {
  const volume = ct({}, move());
  const enhanced = R.bodyEnhancedFile(wasm, { volume, study: `${ORG}.2`, series: `${ORG}.2.1` });
  const { source } = await open(t, [files(1, ct()), [enhanced]]);
  const answer = await source.wsRequest("studies.register", ask());
  assert.equal(answer.type, "rigid");
  assert.ok(R.errorMm(answer.matrix, move()) < 3);
});

test("the worker is told geometry, modality and where the files are: no patient values and no UIDs", async (t) => {
  const log = [];
  const { source, started } = await open(t, [files(1, ct()), files(2, ct())], { registrationWorker: scripted(log) });
  const answer = source.wsRequest("studies.register", ask("rigid", 1, 2, { initialMatrix: R.IDENTITY }));
  await until(() => log.length && log[0].jobs.length, "the job reaches the worker");
  const [msg] = started.registration[0].messages;
  const words = [];
  (function walk(value) {
    if (typeof value === "string") words.push(value);
    else if (value && typeof value === "object" && !(value instanceof F.MemFile) && !ArrayBuffer.isView(value)) Object.entries(value).forEach(([k, v]) => (words.push(k), walk(v)));
  })(msg);
  assert.deepEqual(words.filter((w) => /SYN|1\.2\.826|Patient|UID|2026|1970/i.test(w) && w !== "transferSyntaxUid"), []);
  assert.equal(msg.fixed.modality, "CT");
  assert.equal(msg.fixed.files.length, CT.slices);
  assert.deepEqual([msg.sameSide, msg.midline], [false, false]);
  log[0].answer();
  await answer;
  const stated = source.wsRequest("studies.register", ask("rigid", 1, 2, { sameSide: true, midline: true }));
  await until(() => log[0].jobs.length === 2, "the next one too");
  assert.deepEqual([log[0].jobs[1].sameSide, log[0].jobs[1].midline], [true, true]);
  log[0].answer(undefined, 1);
  await stated;
});

test("a cancelled run ends its worker at once; one that waits just leaves the queue", async (t) => {
  const log = [];
  const { source } = await open(t, [files(1, ct()), files(2, ct()), files(3, ct())], { registrationWorker: scripted(log) });
  const first = source.wsRequest("studies.register", ask("estimate", 1, 2));
  await until(() => log.length, "the first runs");
  const second = source.wsRequest("studies.register", ask("estimate", 1, 3));
  const third = source.wsRequest("studies.register", ask("estimate", 2, 3));
  const results = Promise.allSettled([first, second, third]);
  await soon();
  source.cancel([second.requestId]);
  await rejects(second, "CANCELLED");
  assert.equal(log.length, 1);
  assert.equal(log[0].terminated, false);
  source.cancel([first.requestId]);
  await rejects(first, "CANCELLED");
  assert.equal(log[0].terminated, true);
  await until(() => log.length === 2 && log[1].jobs.length, "the third gets a new worker");
  log[0].answer({ matrix: move() });
  log[1].answer({ matrix: R.IDENTITY, confidence: 0.5 });
  assert.deepEqual((await third).matrix, R.IDENTITY);
  await results;
});

test("what the reader asked for goes before an automatic run that waits", async (t) => {
  const log = [];
  const { source } = await open(t, [files(1, ct()), files(2, ct()), files(3, ct())], { registrationWorker: scripted(log) });
  const runs = [ask("estimate", 1, 2), ask("estimate", 1, 3), ask("rigid", 1, 3)].map((r) => source.wsRequest("studies.register", r));
  for (let i = 0; i < 3; i += 1) {
    await until(() => log[0] && log[0].jobs.length === i + 1, `job ${i + 1}`);
    await soon();
    assert.equal(log[0].jobs.length, i + 1, "one at a time");
    log[0].answer(undefined, i);
  }
  await Promise.all(runs);
  assert.deepEqual(log[0].jobs.map((j) => j.mode), ["estimate", "rigid", "estimate"]);
});

test("another patient, or the source closed: the run ends, and its worker with it", async (t) => {
  const log = [];
  const other = { patientId: "SYN-Q", patientName: "SYNTHETIC^OTHER" };
  const { source } = await open(t, [files(1, ct()), files(2, ct()), files(3, ct(), other)], { registrationWorker: scripted(log) });
  const [one, two] = (await source.ready).patients.slice().sort((a, b) => b.studies.length - a.studies.length);
  source.selectPatient(one.patientKey);
  const run = source.wsRequest("studies.register", ask());
  run.catch(() => {});
  await until(() => log.length, "it runs");
  source.selectPatient(one.patientKey);
  await soon();
  assert.equal(log[0].terminated, false, "the same patient again changes nothing");
  source.selectPatient(two.patientKey);
  await rejects(run, "CANCELLED");
  assert.equal(log[0].terminated, true);
  await rejects(source.wsRequest("studies.register", ask("estimate", 3, 1)), "LOCAL_STUDY_NOT_FOUND");
  source.selectPatient(one.patientKey);
  const next = source.wsRequest("studies.register", ask());
  next.catch(() => {});
  await until(() => log.length === 2, "it runs again");
  source.close();
  await rejects(next, "LOCAL_SOURCE_CLOSED");
  assert.equal(log[1].terminated, true);
});

test("the worker ends when nothing was asked of it for a while, and a later request starts another", async (t) => {
  const log = [];
  const { source } = await open(t, [files(1, ct()), files(2, ct())], { registrationWorker: scripted(log), registrationIdleMs: 40 });
  for (let i = 0; i < 2; i += 1) {
    const run = source.wsRequest("studies.register", ask());
    await until(() => log.length === i + 1 && log[i].jobs.length, "it runs");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(log[i].terminated, false, "never while it works");
    log[i].answer();
    await run;
    await until(() => log[i].terminated, "it ends when idle");
  }
});

test("released, the worker ends at once when it has nothing to do; one that works goes on", async (t) => {
  const log = [];
  const { source } = await open(t, [files(1, ct()), files(2, ct())], { registrationWorker: scripted(log) });
  source.releaseRegistration();
  const run = source.wsRequest("studies.register", ask());
  await until(() => log.length && log[0].jobs.length, "it runs");
  source.releaseRegistration();
  assert.equal(log[0].terminated, false);
  log[0].answer();
  await run;
  assert.equal(log[0].terminated, false);
  source.releaseRegistration();
  assert.equal(log[0].terminated, true);
});

test("a worker that died is replaced for the next request; a refusal keeps it", async (t) => {
  const log = [];
  const { source } = await open(t, [files(1, ct()), files(2, ct())], { registrationWorker: scripted(log) });
  const run = () => {
    const promise = source.wsRequest("studies.register", ask());
    promise.catch(() => {});
    return promise;
  };
  const lost = run();
  await until(() => log.length, "it runs");
  log[0].crash();
  await rejects(lost, "LOCAL_WORKER_FAILED");
  assert.equal(log[0].terminated, true);
  const trapped = run();
  await until(() => log.length === 2 && log[1].jobs.length, "a new worker");
  log[1].fail({ code: null, message: "unreachable executed" });
  await assert.rejects(trapped, /unreachable/);
  assert.equal(log[1].terminated, true, "its dcmnorm-wasm is gone");
  const refused = run();
  await until(() => log.length === 3 && log[2].jobs.length, "another");
  log[2].fail({ code: "DV_REGISTRATION_MEMORY", message: "too large" });
  await rejects(refused, "DV_REGISTRATION_MEMORY");
  assert.equal(log[2].terminated, false);
});

test("a registration that never ends is given up", async () => {
  const log = [];
  const registrar = Jobs.createRegistrar({ createWorker: scripted(log), maxMs: 20 });
  await rejects(registrar.run({}).promise, "REGISTRATION_TIMEOUT");
  assert.equal(log[0].terminated, true);
  registrar.close();
});

test("a frame index the file no longer matches: the file is indexed again and the run repeated once", async (t) => {
  const { source, started } = await open(t, [files(1, ct()), files(2, ct({}, move()))]);
  await source.wsRequest("studies.metadata", side(2));
  const record = source._study(side(2).studyInstanceUID).instances[7];
  const spans = Array.from(record.frameIndex.spans);
  record.frameIndex = { ...record.frameIndex, spans: [record.size + 10, spans[1]] };
  const answer = await source.wsRequest("studies.register", ask());
  assert.equal(answer.type, "rigid");
  assert.deepEqual(Array.from(record.frameIndex.spans), spans);
  assert.equal(started.registration[0].messages.length, 2);
});

test("without a registration worker of its own, a source with its own workers doesn't offer it", async (t) => {
  const { source } = await open(t, [files(1, ct())], { createRegistrationWorker: undefined });
  assert.equal(source.can("register"), false);
  assert.equal(source.can("imageTexture"), true);
  await rejects(source.wsRequest("studies.register", ask()), "LOCAL_UNSUPPORTED_ACTION");
});

test("the worker keeps the volumes of the last pair only: a rigid run after the estimate reads no file again", async () => {
  const reads = [];
  const env = F.memEnv(wasm);
  const handler = Reg.createRegistrationHandler({ ...env, syncSource: (readable) => (reads.push(readable), env.syncSource(readable)) });
  const list = [files(1, ct()), files(2, ct()), files(3, ct())];
  const { indexFiles } = await import(path.join(__dirname, "../src/core/index/file-index.js"));
  const readHeaders = async (items) => (await Worker.createDecodeHandler(env).handle("header", { items })).result;
  const index = await indexFiles(list.flat().map((f) => new F.MemFile(f.bytes, f.path)), { readHeaders });
  const seriesOf = (n) => Jobs.registrationSeries(index.studies.get(`${ORG}.${n}`).instances, `${n}`);
  const run = (a, b, mode) => handler.handle("register", { fixed: seriesOf(a), moving: seriesOf(b), mode });
  await run(1, 2, "estimate");
  assert.ok(reads.length > 0);
  reads.length = 0;
  await run(1, 2, "rigid");
  assert.equal(reads.length, 0);
  await run(1, 3, "estimate");
  assert.equal(new Set(reads).size, CT.slices, "only the new prior is read");
  reads.length = 0;
  await run(1, 2, "estimate");
  assert.ok(reads.length > 0, "the one before is gone");
  handler.dispose();
});
