// studies.register over a host's storage (docs/viewer-host-contract.md section 2): the two series as the storage has them
// now, every byte of them read first; an image that comes, goes or is replaced while it runs makes it run again on what the
// series are then. The fake storage of the conformance kit, the real dcmnorm-wasm in this process.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let K;
let R;
let Worker;
let Reg;
let WR;
let summaryOf;
let corrected;
let createFakeStorage;
const open = new Set();

test.before(async () => {
  K = await import("./storage-kit.mjs");
  R = await import("./registration-fixtures.mjs");
  Worker = await import(path.join(__dirname, "../src/core/decode/decode-worker.js"));
  Reg = await import(path.join(__dirname, "../src/core/decode/registration-worker.js"));
  WR = await import(path.join(__dirname, "../src/core/providers/worker-readable.js"));
  ({ summaryOf, corrected } = await import("../src/testing/synthetic.js"));
  ({ createFakeStorage } = await import("../src/testing/fake-storage.js"));
});
test.afterEach(() => {
  for (const source of open) source.close();
  open.clear();
});

const ORG = "1.2.826.0.1.3680043.10.1512.78";
const CT = { cols: 64, rows: 52, slices: 48, spacing: 6, step: 5, centre: [0, 10, 60] };
const move = () => R.transform([0, 0, 4], [9, -7, 22]);
const ct = (seen) => R.bodyVolume("CT", CT, seen);
const side = (n) => ({ studyInstanceUID: `${ORG}.${n}`, seriesInstanceUID: `${ORG}.${n}.1` });
const ask = (mode = "rigid") => ({ studyInstanceUID: side(1).studyInstanceUID, fixed: side(1), moving: side(2), mode, priority: "texture" });

// The open study (1) and its prior (2, `moved`), listed with their headers; `here`: whose bytes are there from the start.
async function stored({ here = [1, 2] } = {}) {
  const storage = createFakeStorage();
  const studies = {};
  for (const [n, volume] of [[1, ct()], [2, ct(move())]]) {
    const objects = R.bodyFiles(K.wasm, { volume, study: `${ORG}.${n}`, series: `${ORG}.${n}.1`, date: `2026110${n}` }).map((f) => K.objectOf(f.bytes));
    const study = storage.study(`${ORG}.${n}`);
    study.list(objects, { listing: "complete", summary: summaryOf(`${ORG}.${n}`, objects) });
    if (here.includes(n)) for (const { sop } of objects) await study.arrive(sop);
    studies[n] = { study, objects };
  }
  storage.relate(`${ORG}.1`, [summaryOf(`${ORG}.2`, studies[2].objects)]);
  return { storage, studies };
}

// A source over the storage, with its registration worker in this process and every message to it kept. Its answers wait
// for `held` (a promise) when there is one.
async function sourceOver(storage, gate = {}) {
  const messages = [];
  const runs = new Set();
  const env = { wasm: K.wasm, syncSource: WR.toSyncSource, readWhole: WR.readAll, decodeJpeg: null };
  const createRegistrationWorker = () => {
    const worker = Worker.createInProcessWorker(R.untimedHandler(Reg.createRegistrationHandler(env)));
    return {
      postMessage: (msg, transfer) => {
        if (msg.op !== "hello") messages.push(msg);
        if (msg.op === "register") runs.add(msg.id);
        worker.postMessage(msg, transfer);
      },
      addEventListener: (type, fn) => worker.addEventListener(type, (event) => (gate.held && event.data && runs.has(event.data.id) ? gate.held.then(() => fn(event)) : fn(event))),
      terminate: () => worker.terminate(),
    };
  };
  const source = K.openSource(storage, `${ORG}.1`, { createRegistrationWorker });
  open.add(source);
  await source.ready;
  await source.related(`${ORG}.1`);
  for (const n of [1, 2]) await K.metadata(source, `${ORG}.${n}`);
  return { source, messages };
}


test("a prior in the host's storage is registered to the open study", async () => {
  const { storage } = await stored();
  const { source } = await sourceOver(storage);
  assert.equal(source.can("register"), true);
  const answer = await source.wsRequest("studies.register", ask());
  assert.equal(answer.type, "rigid");
  assert.ok(R.errorMm(answer.matrix, move()) < 2, `${R.errorMm(answer.matrix, move())} mm`);
});

test("images that aren't here yet are waited for, and asked for", async () => {
  const { storage, studies } = await stored({ here: [1] });
  const { source, messages } = await sourceOver(storage);
  const asked = source.wsRequest("studies.register", ask());
  await K.tick(300);
  assert.equal(messages.length, 0);
  // The series is asked for whole (contract section 4), though no pane shows it.
  assert.deepEqual(studies[2].study.demands.at(-1), [{ series: `${ORG}.2.1`, priority: "visible" }]);
  for (const { sop } of studies[2].objects) await studies[2].study.arrive(sop);
  const answer = await asked;
  assert.ok(R.errorMm(answer.matrix, move()) < 2);
  assert.equal(messages.length, 1);
  await K.tick(300);
  assert.deepEqual(studies[2].study.demands.at(-1), []);
});

test("an image of a series removed while it runs: the run ends, and it runs again without that image", async () => {
  const { storage, studies } = await stored();
  const gate = {};
  const { source, messages } = await sourceOver(storage, gate);
  let release;
  gate.held = new Promise((resolve) => (release = resolve));
  const asked = source.wsRequest("studies.register", ask());
  for (let i = 0; i < 200 && !messages.length; i += 1) await K.tick(5);
  assert.equal(messages.length, 1);
  const gone = studies[2].objects[0].sop;
  studies[2].study.remove(gone);
  await K.tick(100);
  gate.held = null;
  release();
  const answer = await asked;
  assert.ok(R.errorMm(answer.matrix, move()) < 2);
  assert.equal(messages.length, 2);
  const ids = (message) => JSON.stringify(message).includes(`${gone}#`);
  assert.equal(ids(messages[0]), true);
  assert.equal(ids(messages[1]), false);
});

test("an image replaced while it runs: it runs again on the new one", async () => {
  const { storage, studies } = await stored();
  const gate = {};
  const { source, messages } = await sourceOver(storage, gate);
  let release;
  gate.held = new Promise((resolve) => (release = resolve));
  const asked = source.wsRequest("studies.register", ask());
  for (let i = 0; i < 200 && !messages.length; i += 1) await K.tick(5);
  const object = studies[2].objects[5];
  studies[2].study.replace(object);
  await studies[2].study.arrive(object.sop);
  await K.tick(100);
  gate.held = null;
  release();
  const answer = await asked;
  assert.ok(R.errorMm(answer.matrix, move()) < 2);
  assert.equal(messages.length, 2);
  assert.equal(JSON.stringify(messages[1]).includes(`${object.sop}#0`), false);
});

test("a header of a series corrected while it runs: it runs again with what the header says now", async () => {
  const { storage, studies } = await stored();
  const gate = {};
  const { source, messages } = await sourceOver(storage, gate);
  let release;
  gate.held = new Promise((resolve) => (release = resolve));
  const asked = source.wsRequest("studies.register", ask());
  for (let i = 0; i < 200 && !messages.length; i += 1) await K.tick(5);
  // A cone beam CT: its values say nothing of which side it shows.
  const object = studies[2].objects[3];
  studies[2].study.header(object.sop, corrected(object.header, { "0008103E": "CONE BEAM" }));
  for (let i = 0; i < 300 && messages.length < 2; i += 1) await K.tick(10);
  gate.held = null;
  release();
  const answer = await asked;
  assert.ok(R.errorMm(answer.matrix, move()) < 2);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => (m.msg || m).moving.showsSide), [true, false]);
});

test("cancelled while it waits for bytes: it rejects, and no run starts", async () => {
  const { storage } = await stored({ here: [1] });
  const { source, messages } = await sourceOver(storage);
  const asked = source.wsRequest("studies.register", ask());
  await K.tick(50);
  source.cancel([asked.requestId]);
  await assert.rejects(asked, (error) => error.code === "CANCELLED");
  assert.equal(messages.length, 0);
});

test("seriesContent: what the host says of each image of a series, another content once one is replaced, none once removed", async () => {
  const { storage, studies } = await stored();
  const { source } = await sourceOver(storage);
  const of = () => source.seriesContent(`${ORG}.2`, `${ORG}.2.1`);
  const [one, two] = studies[2].objects;
  const before = of();
  assert.equal(before.size, studies[2].objects.length);
  studies[2].study.replace(one);
  for (let i = 0; i < 200 && of().get(one.sop) === before.get(one.sop); i += 1) await K.tick(5);
  assert.notEqual(of().get(one.sop), before.get(one.sop));
  studies[2].study.remove(two.sop);
  for (let i = 0; i < 200 && of().has(two.sop); i += 1) await K.tick(5);
  assert.equal(of().has(two.sop), false);
  assert.equal(of().get(studies[2].objects[2].sop), before.get(studies[2].objects[2].sop));
  assert.deepEqual([...source.seriesContent(`${ORG}.9`, `${ORG}.9.1`)], []);
});
