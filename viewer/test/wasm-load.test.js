// The page's one load of dcmnorm-wasm and who waits for it (src/core/decode/wasm-module.js, module-worker.js).
const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let moduleWorkerFactory;
before(async () => {
  ({ moduleWorkerFactory } = await import(path.join(__dirname, "../src/core/decode/module-worker.js")));
});

const EMPTY = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0); // a wasm module with nothing in it
const turns = async () => {
  for (let n = 0; n < 20; n += 1) await new Promise((resolve) => setImmediate(resolve));
};

// A line whose requests are answered by hand, and workers that keep what they are sent.
function lineOf(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    const request = { url, isEnded: false };
    const body = new ReadableStream({
      start(controller) {
        request.send = (bytes) => controller.enqueue(bytes);
        request.finish = () => controller.close();
        signal.addEventListener("abort", () => {
          request.isEnded = true;
          controller.error(signal.reason);
        });
      },
    });
    asked.push(request);
    return new Response(body, { headers: { "content-type": "application/wasm" } });
  });
  const before = globalThis.Worker;
  globalThis.Worker = class {
    said = [];
    isEnded = false;
    heard = {};
    constructor(url) {
      this.url = String(url);
    }
    postMessage = (message) => this.said.push(message);
    addEventListener(type, fn) {
      (this.heard[type] = this.heard[type] || []).push(fn);
    }
    say(type, event) {
      for (const fn of this.heard[type] || []) fn(event);
    }
    terminate() {
      this.isEnded = true;
    }
  };
  t.after(() => {
    globalThis.Worker = before;
  });
  return asked;
}
let count = 0;
const anAddress = () => `http://127.0.0.1/${(count += 1)}/dcmnorm_wasm.js`; // what is loaded stays loaded
const moduleOf = (worker) => (worker.said.find((message) => message.op === "init") || {}).wasmModule;

test("the last worker that waits ends the load, and the next one begins another", async (t) => {
  const asked = lineOf(t);
  const start = moduleWorkerFactory({ wasmModuleUrl: anAddress() });
  const [a, b] = [start(), start()];
  await turns();
  asked[0].send(EMPTY.subarray(0, 4));
  a.terminate();
  await turns();
  assert.deepEqual([asked.length, asked[0].isEnded, a.isEnded], [1, false, true], "the other one waits");
  a.terminate(); // once more: it doesn't count twice
  const c = start();
  b.terminate();
  await turns();
  assert.deepEqual([asked.length, asked[0].isEnded], [1, false], "one that came later does too");
  c.terminate();
  assert.equal(asked[0].isEnded, true);
  const d = start();
  await turns();
  assert.equal(asked.length, 2, "nothing of it is kept");
  asked[1].send(EMPTY);
  asked[1].finish();
  await turns();
  assert.ok(moduleOf(d) instanceof WebAssembly.Module);
  d.terminate();
  const e = start();
  await turns();
  assert.deepEqual([asked.length, moduleOf(e) === moduleOf(d)], [2, true], "a load that is done stays");
});

test("a load that has been silent for 5 s: who comes then has its own, who waits keeps it", async (t) => {
  const asked = lineOf(t);
  const start = moduleWorkerFactory({ wasmModuleUrl: anAddress() });
  const first = start();
  await turns();
  t.mock.timers.tick(4000);
  asked[0].send(EMPTY.subarray(0, 4));
  await turns();
  t.mock.timers.tick(4000);
  const second = start();
  await turns();
  assert.equal(asked.length, 1, "it moves");
  t.mock.timers.tick(1000);
  const third = start();
  const fourth = start();
  await turns();
  assert.deepEqual([asked.length, asked[0].isEnded], [2, false]);
  asked[1].send(EMPTY);
  asked[1].finish();
  await turns();
  assert.ok(moduleOf(third) && moduleOf(third) === moduleOf(fourth));
  assert.equal(moduleOf(first), undefined);
  asked[0].send(EMPTY.subarray(4));
  asked[0].finish();
  await turns();
  assert.ok(moduleOf(first) && moduleOf(first) === moduleOf(second), "it came after all");
  start();
  await turns();
  assert.equal(asked.length, 2);
});

test("a silent load that ends does not take the one after it along", async (t) => {
  const asked = lineOf(t);
  const start = moduleWorkerFactory({ wasmModuleUrl: anAddress() });
  const first = start();
  await turns();
  t.mock.timers.tick(6000);
  const second = start();
  await turns();
  first.terminate();
  await turns();
  const third = start();
  await turns();
  assert.deepEqual(asked.map((request) => request.isEnded), [true, false]);
  asked[1].send(EMPTY);
  asked[1].finish();
  await turns();
  assert.ok(moduleOf(second) && moduleOf(second) === moduleOf(third));
});

test("only those that wait hear how far it is", async (t) => {
  const asked = lineOf(t);
  const wasmModuleUrl = anAddress();
  const heard = { a: [], b: [] };
  const startA = moduleWorkerFactory({ wasmModuleUrl, onWasmProgress: (bytes) => heard.a.push(bytes) });
  const [a, a2] = [startA(), startA()];
  moduleWorkerFactory({ wasmModuleUrl, onWasmProgress: (bytes) => heard.b.push(bytes) })();
  await turns();
  a.terminate();
  asked[0].send(EMPTY.subarray(0, 4));
  await turns();
  a2.terminate();
  asked[0].send(EMPTY.subarray(4));
  asked[0].finish();
  await turns();
  assert.deepEqual(heard, { a: [4], b: [4, 8] });
});

test("workers ended before their script came: the next ones ask under another address", (t) => {
  lineOf(t);
  const start = moduleWorkerFactory({ wasmModuleUrl: anAddress() });
  const [a, b] = [start(), start()];
  assert.equal(a.url, b.url);
  a.say("message", { data: { alive: true } });
  a.terminate();
  assert.equal(start().url, a.url, "its script had come");
  b.terminate();
  b.terminate();
  const c = start();
  assert.notEqual(c.url, b.url);
  assert.equal(new URL(c.url).pathname, new URL(b.url).pathname);
  assert.equal(moduleWorkerFactory({ wasmModuleUrl: anAddress() })().url, c.url, "whoever starts them");
  c.say("error", {});
  c.terminate();
  assert.equal(start().url, c.url, "a refusal is an answer");
});
