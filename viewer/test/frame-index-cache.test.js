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

// ---- idbBackend's open: database versions ------------------------------------------------------------------------

// A small IndexedDB with versions, enough for idbBackend: open(name, version?) raises VersionError below the current
// version, runs onupgradeneeded above it (a versionless open of a new database: version 1), and stores keep values.
// `onOpen(version)` runs before each open is answered (another tab's upgrade in between).
function versionedIDB({ onOpen } = {}) {
  const dbs = new Map();
  const opens = [];
  const later = (fn) => setTimeout(fn, 0);
  const request = (run) => {
    const req = {};
    queueMicrotask(() => {
      req.result = run();
      if (req.onsuccess) req.onsuccess();
    });
    return req;
  };
  const storeOf = (rec, name) => {
    const s = rec.stores.get(name);
    return {
      indexNames: { contains: (n) => s.indexes.has(n) },
      createIndex: (n) => s.indexes.add(n),
      get: (k) => request(() => s.data.get(k)),
      put: (v, k) => request(() => void s.data.set(k, v)),
      delete: (k) => request(() => void s.data.delete(k)),
      clear: () => request(() => void s.data.clear()),
      count: () => request(() => s.data.size),
      getAllKeys: () => request(() => [...s.data.keys()]),
    };
  };
  const dbOf = (rec) => ({
    get version() {
      return rec.version;
    },
    objectStoreNames: { contains: (n) => rec.stores.has(n) },
    createObjectStore(n) {
      rec.stores.set(n, { data: new Map(), indexes: new Set() });
      return storeOf(rec, n);
    },
    transaction() {
      const tx = { objectStore: (n) => storeOf(rec, n) };
      later(() => tx.oncomplete && tx.oncomplete());
      return tx;
    },
    close() {},
  });
  const factory = {
    open(name, version) {
      opens.push(version);
      const req = {};
      later(() => {
        if (onOpen) onOpen(version, dbs);
        let rec = dbs.get(name);
        const current = rec ? rec.version : 0;
        if (version !== undefined && version < current) {
          req.error = Object.assign(new Error(`requested ${version} < ${current}`), { name: "VersionError" });
          if (req.onerror) req.onerror();
          return;
        }
        if (!rec) dbs.set(name, (rec = { version: 0, stores: new Map() }));
        const target = version === undefined ? Math.max(current, 1) : version;
        req.result = dbOf(rec);
        if (target > rec.version) {
          rec.version = target;
          req.transaction = { objectStore: (n) => storeOf(rec, n) };
          if (req.onupgradeneeded) req.onupgradeneeded();
        }
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };
  // A database as an earlier build left it: `version`, with or without the stores.
  const seed = (name, version, withStores) => {
    const rec = { version, stores: new Map() };
    if (withStores) {
      rec.stores.set(C.FRAME_INDEX_STORE, { data: new Map([["k", { usedAt: 1, value: 1 }]]), indexes: new Set(["usedAt"]) });
      rec.stores.set(C.FRAME_INDEX_META_STORE, { data: new Map(), indexes: new Set() });
    }
    dbs.set(name, rec);
  };
  return { factory, dbs, opens, seed };
}

test("idbBackend opens a database a repair left at version 2+ (no VersionError, cache stays on)", async () => {
  const idb = versionedIDB();
  idb.seed(C.FRAME_INDEX_DB, 3, true);
  const backend = C.idbBackend({ indexedDB: idb.factory });
  assert.equal(await backend.count(), 1);
  assert.deepEqual(idb.opens, [undefined], "one versionless open, no bump");
  assert.equal(idb.dbs.get(C.FRAME_INDEX_DB).version, 3);
});

test("idbBackend: a new database is made at version 1; one without the stores is bumped once", async () => {
  const fresh = versionedIDB();
  const backend = C.idbBackend({ indexedDB: fresh.factory });
  await backend.put("a", { usedAt: 1, value: 2 });
  assert.deepEqual(await backend.get("a"), { usedAt: 1, value: 2 });
  assert.equal(fresh.dbs.get(C.FRAME_INDEX_DB).version, 1);
  assert.deepEqual(fresh.opens, [undefined]);

  const bare = versionedIDB();
  bare.seed(C.FRAME_INDEX_DB, 4, false);
  const repaired = C.idbBackend({ indexedDB: bare.factory });
  assert.equal(await repaired.count(), 0);
  assert.deepEqual(bare.opens, [undefined, 5]);
  assert.ok(bare.dbs.get(C.FRAME_INDEX_DB).stores.has(C.FRAME_INDEX_META_STORE));
});

test("idbBackend: a VersionError (another tab upgraded first) reopens versionless", async () => {
  let raced = false;
  const idb = versionedIDB({
    onOpen(version, dbs) {
      // Our bump to 3 loses to another tab's upgrade to 6, which added the stores.
      if (version === 3 && !raced) {
        raced = true;
        const rec = dbs.get(C.FRAME_INDEX_DB);
        rec.version = 6;
        rec.stores.set(C.FRAME_INDEX_STORE, { data: new Map(), indexes: new Set(["usedAt"]) });
        rec.stores.set(C.FRAME_INDEX_META_STORE, { data: new Map(), indexes: new Set() });
      }
    },
  });
  idb.seed(C.FRAME_INDEX_DB, 2, false);
  const backend = C.idbBackend({ indexedDB: idb.factory });
  assert.equal(await backend.count(), 0);
  assert.deepEqual(idb.opens, [undefined, 3, undefined]);
});

test("the key carries KEY_VERSION (4 since files with unknown VRs are indexed, and overlayInPixels)", async () => {
  assert.equal(C.KEY_VERSION, 4);
  const hash = async (version) => {
    const data = new TextEncoder().encode(JSON.stringify([version, "0.26.0", entry.path, entry.size, entry.lastModified, ""]));
    return Buffer.from(await globalThis.crypto.subtle.digest("SHA-256", data)).toString("hex");
  };
  const key = await C.frameIndexKey(entry, "0.26.0");
  assert.equal(key, await hash(4));
  assert.notEqual(key, await hash(3), "a record cached under the old version is a miss");
});

test("toCachedFrameIndex keeps PixelFacts.byteSwapped", () => {
  const swapped = index(0);
  swapped.pixel = { ...swapped.pixel, bitsAllocated: 8, bitsStored: 8, highBit: 7, transferSyntaxUid: "1.2.840.10008.1.2.2", byteSwapped: true };
  assert.equal(C.toCachedFrameIndex(swapped, "0.26.0").pixel.byteSwapped, true);
});

test("storage that never answers: writes are dropped, clear() and idle() end, and it is asked again once it answers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warnings = t.mock.method(console, "warn", () => {});
  const memory = C.memoryBackend();
  const asked = [];
  let answer = null; // lets go of what is held
  const held = new Promise((resolve) => (answer = resolve));
  let isStuck = true;
  const backend = {};
  for (const [name, method] of Object.entries(memory)) {
    backend[name] = async (...args) => {
      asked.push(name);
      if (isStuck) await held;
      return method(...args);
    };
  }
  const turns = () => new Promise((resolve) => setImmediate(resolve));
  const cache = C.createFrameIndexCache({ backend });
  const ended = [];
  const end = (name, promise) => promise.then((value) => ended.push([name, value]));
  end("get", cache.get("a"));
  end("put", cache.put("a", index(1)));
  end("idle", cache.idle());
  await turns();
  t.mock.timers.tick(5000);
  for (let n = 0; n < 5; n += 1) await turns();
  assert.deepEqual(ended.map(([name]) => name).sort(), ["get", "idle", "put"], "nothing waits longer than 5 s");
  const before = asked.length;
  for (let n = 0; n < 50; n += 1) end("more", cache.put(`k${n}`, index(n)));
  end("clear", cache.clear());
  for (let n = 0; n < 60; n += 1) await turns();
  t.mock.timers.tick(5000);
  for (let n = 0; n < 20; n += 1) await turns();
  assert.deepEqual(ended.at(-1), ["clear", false], "who asked knows that nothing was cleared");
  assert.equal(ended.length, 3 + 51, "what comes while it is stuck doesn't wait in line");
  assert.ok(asked.length - before <= 1, "and isn't asked");
  assert.equal(warnings.mock.callCount(), 1);

  isStuck = false;
  answer();
  for (let n = 0; n < 5; n += 1) await turns();
  await cache.put("b", index(2));
  assert.equal((await cache.get("b")).pixelDataOffset, 776, "it is used again");
  assert.equal(await cache.clear(), true);
  assert.equal(await cache.get("b"), null);
});

test("the page's storage never answers: the next cache on the page doesn't wait for it again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "warn", () => {});
  const before = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: { open: () => ({}) } });
  t.after(() => (before ? Object.defineProperty(globalThis, "indexedDB", before) : delete globalThis.indexedDB));
  const turns = async () => {
    for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const first = C.createFrameIndexCache().get("a");
  await turns();
  t.mock.timers.tick(5000);
  assert.equal(await first, null);
  let second = "waits";
  C.createFrameIndexCache()
    .get("a")
    .then((value) => (second = value));
  await turns();
  assert.equal(second, null);
});

test("clearing the page's own store says whether it happened", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const before = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  t.after(() => (before ? Object.defineProperty(globalThis, "indexedDB", before) : delete globalThis.indexedDB));
  const stored = (get) => Object.defineProperty(globalThis, "indexedDB", { configurable: true, get });
  stored(() => undefined);
  assert.equal(await C.clearDefaultFrameIndexCache(), true, "a browser without one keeps nothing");
  const refuse = () => {
    throw new Error("denied");
  };
  stored(refuse);
  assert.equal(await C.clearDefaultFrameIndexCache(), false);
  stored(() => ({ open: refuse }));
  assert.equal(await C.clearDefaultFrameIndexCache(), false);
  assert.equal(warn.mock.callCount(), 1);
});
