// The frame-index cache: what the header pass learnt about where each file's frames are (indexFrames), kept across visits so
// a second open of the same files skips the scan. An ES module; it also registers globalThis.DVFrameIndexCache for the
// classic scripts (src/start.js DcmnormViewer.clearFrameIndexCache).
//
// Privacy: the one thing the viewer stores about opened files. A record is {usedAt (last-used time, for eviction), value:
// a CachedFrameIndex}: byte offsets, the pixel layout and per-frame rescale/window numbers (CACHED_FIELDS, enforced here on
// every put). Never header bytes, metadata, UIDs, names, dates or paths. Its key is a SHA-256 of [KEY_VERSION,
// wasmVersion, path, size, lastModified, salt], the salt 32 random bytes made once per browser profile and kept beside the
// records: the path goes into the hash, never into the store, and a key can't be recomputed from a path elsewhere. A file with no usable
// mtime (an archive entry spooled in memory) has no key and is never cached. No salt (storage refused): no cache.
//
//   frameIndexKey(entry: {path, size, lastModified}, wasmVersion, salt?: Uint8Array) -> Promise<string (64 hex) | null>
//   createFrameIndexCache({backend?: Backend (default idbBackend()), maxEntries?: 5000}) -> FrameIndexCache
//     salt() -> Promise<Uint8Array | null>
//     get(key), getMany(keys) -> Promise<CachedFrameIndex | null> / Promise<(CachedFrameIndex | null)[]>  (one read)
//     put(key, value), putMany([[key, value]]), delete(key), clear()   (writes: one transaction each call, chained)
//       clear() -> Promise<boolean>: false when it failed or had no answer in ANSWER_MS
//     idle() -> Promise: every write (and eviction) started so far is done. None of these reject.
//   memoryBackend(), idbBackend({indexedDB?, dbName?: "dcmnorm-viewer", store?: "frame-index", metaStore?: "meta"}) -> Backend
//     Backend: {get, put, delete, clear, keys} (Promises); optional batch/eviction methods getMany(keys), putMany(entries),
//     count(), deleteOldest(n), salt(), which the cache falls back from when absent.
//
// A backend that fails (no IndexedDB, quota, private mode) makes the cache a miss: it logs one console.warn per cache and
// never rejects. So does one that doesn't answer in ANSWER_MS: the open waits for the salt and the stored indexes. Hits
// refresh their record's last-used time (at most once a minute) and puts are written in the background (the open never
// waits for them); above maxEntries the least recently used 10% (of maxEntries) are deleted, after the write, through
// the usedAt index.

export const FRAME_INDEX_DB = "dcmnorm-viewer";
export const FRAME_INDEX_STORE = "frame-index";
export const FRAME_INDEX_META_STORE = "meta";
// The database is opened at whatever version it has (a versionless open): a database made by this code is version 1,
// one whose stores were missing is bumped by one to add them, and a later open must not ask for a lower version than
// that (a VersionError would turn the cache off for good in that profile). Bounded, so a racing tab can't loop us.
const MAX_OPEN_ATTEMPTS = 4;
const DEFAULT_MAX_ENTRIES = 5000;
const ANSWER_MS = 5000;
// Part of every key. Bump it whenever indexFrames' output changes meaning (a field added or read differently, spans
// located differently, a file newly refused or newly indexed) without a dcmnorm-wasm version bump, as in dev builds:
// the old records then miss instead of being trusted. 2: PixelFacts.byteSwapped (big-endian 8-bit OW), the scan's
// absolute fragment ceiling, and offset-table starts checked for a frame marker. 3: the scan groups fragments by the
// transfer syntax's own start marker only. 4: files with VRs that DICOM doesn't have are indexed, and
// PixelFacts.overlayInPixels. A prepared index holds the same output: its format (src/prepare/formats.js)
// changes with this.
export const KEY_VERSION = 4;
const SALT_BYTES = 32;
const SALT_KEY = "salt";
// A hit refreshes its record's recency at most this often (not a write per hit).
const TOUCH_MS = 60 * 1000;

/** The fields of a CachedFrameIndex: indexFrames' FrameIndex minus `header`, plus `wasmVersion`. Nothing else is stored. */
export const CACHED_FIELDS = Object.freeze(["version", "wasmVersion", "pixel", "pixelDataOffset", "valueOffset", "valueLength", "complete", "method", "spans", "fragments", "unsupported", "values"]);
const PIXEL_FIELDS = ["transferSyntaxUid", "rows", "columns", "samplesPerPixel", "bitsAllocated", "bitsStored", "highBit", "pixelRepresentation", "photometricInterpretation", "planarConfiguration", "numberOfFrames", "encapsulated", "hasIccProfile", "hasModalityLutSequence", "byteSwapped", "overlayInPixels"];
const VALUES_FIELDS = ["slope", "intercept", "windowCenter", "windowWidth", "invert"];

const pick = (object, fields) => {
  const out = {};
  for (const field of fields) if (object && field in object) out[field] = object[field];
  return out;
};

/** A FrameIndex (or a CachedFrameIndex) as it may be cached: CACHED_FIELDS only, header bytes dropped. */
export function toCachedFrameIndex(index, wasmVersion) {
  const out = pick(index, CACHED_FIELDS);
  if (wasmVersion !== undefined) out.wasmVersion = String(wasmVersion);
  if (out.pixel) out.pixel = pick(out.pixel, PIXEL_FIELDS);
  if (out.values) out.values = pick(out.values, VALUES_FIELDS);
  return out;
}

/** Whether an index is worth caching: complete, with spans. */
export function isCacheable(index) {
  return !!index && index.complete === true && !!index.spans && index.spans.length > 0;
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** The cache key of one file, or null (no positive finite lastModified: never cached; or no WebCrypto). */
export async function frameIndexKey(entry, wasmVersion, salt) {
  const lastModified = entry ? entry.lastModified : undefined;
  if (typeof lastModified !== "number" || !Number.isFinite(lastModified) || lastModified <= 0) return null;
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return null;
  const data = new TextEncoder().encode(JSON.stringify([KEY_VERSION, String(wasmVersion), String(entry.path), Number(entry.size), lastModified, salt ? hex(salt) : ""]));
  return hex(new Uint8Array(await subtle.digest("SHA-256", data)));
}

function randomSalt() {
  const salt = new Uint8Array(SALT_BYTES);
  globalThis.crypto.getRandomValues(salt);
  return salt;
}

/** globalThis.indexedDB, or null where reading it throws (storage blocked, opaque origins) or it is absent. */
export function availableIndexedDB() {
  try {
    return (typeof globalThis !== "undefined" && globalThis.indexedDB) || null;
  } catch {
    return null;
  }
}

const clone = (value) => (typeof structuredClone === "function" ? structuredClone(value) : value);

/** A Backend in memory (tests; one visit). Values are cloned in and out, as IndexedDB does. Its own salt. */
export function memoryBackend() {
  const map = new Map();
  let salt = null;
  const oldestFirst = () => Array.from(map.entries()).sort((a, b) => (Number(a[1] && a[1].usedAt) || 0) - (Number(b[1] && b[1].usedAt) || 0));
  return {
    get: async (key) => (map.has(key) ? clone(map.get(key)) : undefined),
    getMany: async (keys) => keys.map((key) => (map.has(key) ? clone(map.get(key)) : undefined)),
    put: async (key, value) => {
      map.set(key, clone(value));
    },
    putMany: async (entries) => {
      for (const [key, value] of entries) map.set(key, clone(value));
    },
    delete: async (key) => {
      map.delete(key);
    },
    clear: async () => {
      map.clear();
      salt = null;
    },
    keys: async () => Array.from(map.keys()),
    count: async () => map.size,
    deleteOldest: async (n) => {
      for (const [key] of oldestFirst().slice(0, n)) map.delete(key);
    },
    salt: async () => (salt || (salt = randomSalt())).slice(),
  };
}

const settle = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** A Backend over IndexedDB: `store` (out-of-line keys, an index on usedAt) and `metaStore` (the salt). */
export function idbBackend({ indexedDB: factory = availableIndexedDB(), dbName = FRAME_INDEX_DB, store = FRAME_INDEX_STORE, metaStore = FRAME_INDEX_META_STORE } = {}) {
  let opening = null;
  const ready = (db) => db.objectStoreNames.contains(store) && db.objectStoreNames.contains(metaStore);
  // version undefined: open at the current version (made at 1 when there is none).
  const openAt = (version, attempt = 1) =>
    new Promise((resolve, reject) => {
      if (!factory) throw new Error("IndexedDB is not available");
      let settled = false;
      const fail = (error) => {
        settled = true;
        reject(error);
      };
      const request = version === undefined ? factory.open(dbName) : factory.open(dbName, version);
      request.onupgradeneeded = () => {
        const db = request.result;
        const os = db.objectStoreNames.contains(store) ? request.transaction.objectStore(store) : db.createObjectStore(store);
        if (!os.indexNames.contains("usedAt")) os.createIndex("usedAt", "usedAt");
        if (!db.objectStoreNames.contains(metaStore)) db.createObjectStore(metaStore);
      };
      request.onblocked = () => fail(new Error("IndexedDB upgrade blocked"));
      request.onerror = () => {
        const error = request.error;
        // Our bump lost to another tab's upgrade past it: open what is there now.
        if (!settled && version !== undefined && error && error.name === "VersionError" && attempt < MAX_OPEN_ATTEMPTS) {
          settled = true;
          openAt(undefined, attempt + 1).then(resolve, reject);
          return;
        }
        fail(error);
      };
      request.onsuccess = () => {
        const db = request.result;
        // Blocked, then let through later: nobody waits for this connection any more.
        if (settled) {
          db.close();
          return;
        }
        if (!ready(db) || !db.transaction(store).objectStore(store).indexNames.contains("usedAt")) {
          // The database exists without these stores: add them with a version bump.
          const next = db.version + 1;
          db.close();
          settled = true;
          if (attempt >= MAX_OPEN_ATTEMPTS) reject(new Error("IndexedDB: the frame-index stores could not be added"));
          else openAt(next, attempt + 1).then(resolve, reject);
          return;
        }
        db.onversionchange = () => {
          db.close();
          opening = null;
        };
        settled = true;
        resolve(db);
      };
    });
  const db = () => {
    if (!opening) {
      opening = openAt(undefined);
      opening.catch(() => {
        opening = null;
      });
    }
    return opening;
  };
  // One transaction over `names`; fn(stores) issues requests and returns the result's getter.
  const run = async (names, mode, fn) => {
    const handle = await db();
    return new Promise((resolve, reject) => {
      const tx = handle.transaction(names, mode);
      const result = fn((name) => tx.objectStore(name));
      tx.oncomplete = () => resolve(typeof result === "function" ? result() : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    });
  };
  const one = (mode, call) =>
    run(store, mode, (os) => {
      let value;
      settle(call(os(store))).then((v) => (value = v), () => {});
      return () => value;
    });
  return {
    get: (key) => one("readonly", (os) => os.get(key)),
    getMany: (keys) =>
      run(store, "readonly", (os) => {
        const out = new Array(keys.length);
        const s = os(store);
        keys.forEach((key, i) => settle(s.get(key)).then((v) => (out[i] = v), () => {}));
        return () => out;
      }),
    put: (key, value) => run(store, "readwrite", (os) => void os(store).put(value, key)),
    putMany: (entries) =>
      run(store, "readwrite", (os) => {
        const s = os(store);
        for (const [key, value] of entries) s.put(value, key);
      }),
    delete: (key) => run(store, "readwrite", (os) => void os(store).delete(key)),
    clear: () =>
      run([store, metaStore], "readwrite", (os) => {
        os(store).clear();
        os(metaStore).clear();
      }),
    keys: () => one("readonly", (os) => os.getAllKeys()),
    count: () => one("readonly", (os) => os.count()),
    deleteOldest: (n) =>
      run(store, "readwrite", (os) => {
        let left = n;
        const cursor = os(store).index("usedAt").openCursor();
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (!c || left <= 0) return;
          c.delete();
          left -= 1;
          c.continue();
        };
      }),
    // Read, or made and kept, in one readwrite transaction (two tabs agree on one salt).
    salt: () =>
      run(metaStore, "readwrite", (os) => {
        const meta = os(metaStore);
        let salt = null;
        settle(meta.get(SALT_KEY)).then((v) => {
          if (v instanceof Uint8Array && v.length === SALT_BYTES) salt = v;
          else {
            salt = randomSalt();
            meta.put(salt, SALT_KEY);
          }
        }, () => {});
        return () => salt;
      }),
  };
}

const pageStorage = { asks: 0 }; // how many of its answers are late

/** The frame-index cache over a Backend (see the top of this file). */
export function createFrameIndexCache({ backend, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const store = backend || idbBackend();
  // The page's storage is one: the next viewer on the page doesn't wait for it again.
  const stuck = backend ? { asks: 0 } : pageStorage;
  const limit = Math.max(1, Math.floor(Number(maxEntries)) || DEFAULT_MAX_ENTRIES);
  let warned = false;
  let clock = 0;
  let writes = Promise.resolve();
  let saltPromise = null;
  const now = () => (clock = Math.max(Date.now(), clock + 1));
  const safe = async (fn, fallback) => {
    try {
      return await fn();
    } catch (error) {
      if (!warned) {
        warned = true;
        console.warn("[frame-index-cache] unavailable; frames are indexed without it:", (error && error.name) || "Error", (error && error.message) || "");
      }
      return fallback;
    }
  };
  // A browser's storage can be stuck, and the cache only saves time: what has no answer in ANSWER_MS is given up, and
  // nothing more is asked or kept for writing until the answer does come.
  const inTime = (fn, fallback) =>
    safe(() => {
      let timer;
      const answer = Promise.resolve(fn());
      const late = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          stuck.asks += 1;
          const isBack = () => (stuck.asks -= 1);
          answer.then(isBack, isBack);
          reject(new Error(`no answer for ${ANSWER_MS / 1000} s`));
        }, ANSWER_MS);
      });
      return Promise.race([answer, late]).finally(() => clearTimeout(timer));
    }, fallback);
  const ask = (fn, fallback) => (stuck.asks ? Promise.resolve(fallback) : inTime(fn, fallback));
  // Writes run one after another, in the background; each call's promise settles when its own write is done.
  const write = (fn) => {
    const done = writes.then(() => ask(fn));
    writes = done;
    return done;
  };

  // The optional Backend methods, from the basic ones when a backend has not got them.
  const getMany = (keys) => (store.getMany ? store.getMany(keys) : Promise.all(keys.map((key) => store.get(key))));
  const putMany = (entries) => (store.putMany ? store.putMany(entries) : Promise.all(entries.map(([key, value]) => store.put(key, value))));
  const count = async () => (store.count ? store.count() : (await store.keys()).filter((k) => k !== SALT_KEY).length);
  async function deleteOldest(n) {
    if (store.deleteOldest) return store.deleteOldest(n);
    const keys = (await store.keys()).filter((k) => k !== SALT_KEY);
    const used = await Promise.all(keys.map(async (key) => [key, Number(((await store.get(key)) || {}).usedAt) || 0]));
    used.sort((a, b) => a[1] - b[1]);
    for (const [key] of used.slice(0, n)) await store.delete(key);
  }
  async function storedSalt() {
    if (store.salt) return store.salt();
    const record = await store.get(SALT_KEY);
    if (record && record.salt instanceof Uint8Array) return record.salt;
    const salt = randomSalt();
    await store.put(SALT_KEY, { salt });
    return salt;
  }
  async function evictIfFull() {
    const n = await count();
    if (n > limit) await deleteOldest(Math.max(n - limit, Math.ceil(limit * 0.1)));
  }

  const cache = {
    /** This profile's key salt, or null (storage refused: run without the cache). */
    salt() {
      if (!saltPromise) {
        saltPromise = ask(storedSalt, null).then((salt) => {
          if (!salt) saltPromise = null;
          return salt;
        });
      }
      return saltPromise;
    },
    async getMany(keys) {
      const wanted = keys.map((key) => (key ? key : null));
      const asked = wanted.filter(Boolean);
      if (!asked.length) return wanted.map(() => null);
      const records = await ask(() => getMany(asked), []);
      const byKey = new Map();
      asked.forEach((key, i) => byKey.set(key, records[i]));
      const stale = Date.now() - TOUCH_MS;
      const touch = [];
      const out = wanted.map((key) => {
        const record = key ? byKey.get(key) : null;
        if (!record || typeof record !== "object" || !record.value) return null;
        if (!(record.usedAt > stale)) touch.push([key, { usedAt: now(), value: record.value }]);
        return record.value;
      });
      if (touch.length) write(() => putMany(touch));
      return out;
    },
    async get(key) {
      return (await cache.getMany([key]))[0];
    },
    putMany(entries) {
      const clean = entries.filter(([key, value]) => key && value).map(([key, value]) => [key, { usedAt: now(), value: toCachedFrameIndex(value) }]);
      if (!clean.length) return writes;
      return write(async () => {
        await putMany(clean);
        await evictIfFull();
      });
    },
    put(key, value) {
      return cache.putMany([[key, value]]);
    },
    delete(key) {
      return key ? write(() => store.delete(key)) : writes;
    },
    clear() {
      saltPromise = null;
      // Also where the storage was stuck: it was asked for, and it may have come back.
      const cleared = writes.then(() => inTime(async () => (await store.clear(), true), false));
      writes = cleared;
      return cleared;
    },
    idle() {
      return writes.then(() => undefined);
    },
  };
  return cache;
}

/**
 * Clears the default (IndexedDB) frame-index cache: DcmnormViewer.clearFrameIndexCache. -> whether it is empty now; a
 * browser without IndexedDB has none.
 */
export async function clearDefaultFrameIndexCache() {
  try {
    if (!globalThis.indexedDB) return true;
  } catch {
    return false;
  }
  return createFrameIndexCache().clear();
}

if (typeof globalThis !== "undefined") {
  globalThis.DVFrameIndexCache = Object.freeze({ frameIndexKey, createFrameIndexCache, memoryBackend, idbBackend, availableIndexedDB, clearDefaultFrameIndexCache });
}
