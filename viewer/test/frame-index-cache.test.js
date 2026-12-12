// The frame-index cache (src/core/index/frame-index-cache.js): frame indexes (byte offsets and pixel layout, never header
// bytes or metadata) kept across visits, keyed by a SHA-256 of the file's path, size and mtime.
// Run: cd viewer && node --test test/frame-index-cache.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let C;

test.before(async () => {
  C = await import(path.join(__dirname, "../src/core/index/frame-index-cache.js"));
});

const entry = { path: "DISC/DICOM/SYNTHETIC^ALPHA/I1", size: 3666, lastModified: 1765500000000 };
const index = (n) => ({
  version: 1,
  wasmVersion: "0.26.0",
  pixel: { transferSyntaxUid: "1.2.840.10008.1.2.1", rows: 20, columns: 24, samplesPerPixel: 1, bitsAllocated: 16, bitsStored: 12, highBit: 11, pixelRepresentation: 0, photometricInterpretation: "MONOCHROME2", planarConfiguration: 0, numberOfFrames: 1, encapsulated: false, hasIccProfile: false, hasModalityLutSequence: false },
  pixelDataOffset: 774 + n,
  valueOffset: 786 + n,
  valueLength: 960,
  complete: true,
  method: "native",
  spans: new Float64Array([786 + n, 960]),
  fragments: 0,
  unsupported: null,
  values: { slope: new Float64Array([1]), intercept: new Float64Array([0]), windowCenter: new Float64Array([NaN]), windowWidth: new Float64Array([NaN]), invert: false },
});

test("key is a hash and never contains the path", async () => {
  const key = await C.frameIndexKey(entry, "0.26.0");
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.ok(!key.includes("DISC") && !key.includes("SYNTHETIC"));
  // Path, size, mtime and the wasm version each change it.
  const others = await Promise.all([
    C.frameIndexKey({ ...entry, path: "DISC/DICOM/OTHER/I1" }, "0.26.0"),
    C.frameIndexKey({ ...entry, size: 3667 }, "0.26.0"),
    C.frameIndexKey({ ...entry, lastModified: entry.lastModified + 1 }, "0.26.0"),
    C.frameIndexKey(entry, "0.27.0"),
  ]);
  assert.equal(new Set([key, ...others]).size, 5);
  assert.equal(await C.frameIndexKey({ ...entry }, "0.26.0"), key, "the same file gives the same key");
});

test("no key without lastModified", async () => {
  for (const lastModified of [0, -1, undefined, null, NaN, Infinity, "x"]) {
    assert.equal(await C.frameIndexKey({ ...entry, lastModified }, "0.26.0"), null, String(lastModified));
  }
});

test("round trip and LRU eviction", async () => {
  const backend = C.memoryBackend();
  const cache = C.createFrameIndexCache({ backend, maxEntries: 10 });
  const keys = [];
  for (let i = 0; i < 12; i += 1) {
    const key = await C.frameIndexKey({ ...entry, path: `f${i}` }, "0.26.0");
    keys.push(key);
    await cache.put(key, index(i));
  }
  await cache.idle();
  assert.deepEqual(await cache.get(keys[11]), index(11));
  assert.equal((await backend.keys()).length, 10);
  assert.equal(await cache.get(keys[0]), null, "the oldest is gone");
  assert.equal(await cache.get(keys[1]), null, "the second oldest is gone");
  assert.deepEqual(await cache.get(keys[2]), index(2));
  await cache.delete(keys[2]);
  assert.equal(await cache.get(keys[2]), null);
  await cache.clear();
  assert.deepEqual(await backend.keys(), []);
  assert.equal(await cache.get(null), null, "no key: a miss");
});

test("a stored record holds the frame index only (no header bytes, no metadata)", async () => {
  const backend = C.memoryBackend();
  const cache = C.createFrameIndexCache({ backend });
  const key = await C.frameIndexKey(entry, "0.26.0");
  await cache.put(key, { ...index(0), header: new TextEncoder().encode("SYNTHETIC^ALPHA"), metadata: { PatientName: "SYNTHETIC^ALPHA" }, path: entry.path });
  const record = await backend.get(key);
  const stored = record.value;
  assert.ok(!("header" in stored) && !("metadata" in stored) && !("path" in stored));
  assert.ok(!JSON.stringify(record).includes("SYNTHETIC"));
});

test("keys are salted per profile: two fresh backends give different keys for the same file", async () => {
  const a = C.createFrameIndexCache({ backend: C.memoryBackend() });
  const b = C.createFrameIndexCache({ backend: C.memoryBackend() });
  const [saltA, saltB] = [await a.salt(), await b.salt()];
  assert.equal(saltA.length, 32);
  assert.deepEqual(await a.salt(), saltA, "one salt per profile");
  const [keyA, keyB] = [await C.frameIndexKey(entry, "0.26.0", saltA), await C.frameIndexKey(entry, "0.26.0", saltB)];
  assert.match(keyA, /^[0-9a-f]{64}$/);
  assert.notEqual(keyA, keyB);
  // A backend with no salt() keeps its salt as a record of its own; one that fails to: no salt (no cache).
  const plain = C.memoryBackend();
  delete plain.salt;
  const basic = C.createFrameIndexCache({ backend: { get: plain.get, put: plain.put, delete: plain.delete, clear: plain.clear, keys: plain.keys } });
  assert.equal((await basic.salt()).length, 32);
  const fail = () => Promise.reject(new Error("quota"));
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await C.createFrameIndexCache({ backend: { get: fail, put: fail, delete: fail, clear: fail, keys: fail, salt: fail } }).salt(), null);
  } finally {
    console.warn = warn;
  }
});

test("batched reads; writes in the background, idle() waits for them", async () => {
  const backend = C.memoryBackend();
  let gets = 0;
  const getMany = backend.getMany;
  backend.getMany = (keys) => ((gets += 1), getMany(keys));
  const cache = C.createFrameIndexCache({ backend });
  const keys = await Promise.all([0, 1, 2].map((i) => C.frameIndexKey({ ...entry, path: `f${i}` }, "0.26.0")));
  cache.putMany(keys.map((key, i) => [key, index(i)]));
  await cache.idle();
  assert.deepEqual(await cache.getMany([keys[0], null, keys[2]]), [index(0), null, index(2)]);
  assert.equal(gets, 1, "one backend read for the batch");
});

test("backend errors are misses", async () => {
  const fail = () => Promise.reject(new Error("quota"));
  const backend = { get: fail, put: fail, delete: fail, clear: fail, keys: fail };
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    const cache = C.createFrameIndexCache({ backend, maxEntries: 1 });
    const key = await C.frameIndexKey(entry, "0.26.0");
    assert.equal(await cache.get(key), null);
    await cache.put(key, index(0));
    await cache.put(key, index(1));
    await cache.delete(key);
    await cache.clear();
    assert.equal(await cache.get(key), null);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1, "one warning per session");
});
