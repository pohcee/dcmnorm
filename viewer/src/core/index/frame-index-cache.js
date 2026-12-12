// The frame-index cache: what the header pass learnt about where each file's frames are (indexFrames), kept across visits so
// a second open of the same files skips the scan. An ES module; it also registers globalThis.DVFrameIndexCache for the
// classic scripts (src/start.js DcmnormViewer.clearFrameIndexCache).
//
// Privacy: the one thing the viewer stores about opened files. A record is a CachedFrameIndex only: byte offsets, the pixel
// layout and per-frame rescale/window numbers (CACHED_FIELDS, enforced here on every put). Never header bytes, metadata,
// UIDs, names, dates or paths. Its key is a SHA-256 of [1, wasmVersion, path, size, lastModified]: the path goes into the
// hash, never into the store. A file with no usable mtime (an archive entry spooled in memory) has no key and is never
// cached.
//
//   frameIndexKey(entry: {path, size, lastModified}, wasmVersion) -> Promise<string (64 hex) | null>
//   createFrameIndexCache({backend?: Backend (default idbBackend()), maxEntries?: 5000}) -> FrameIndexCache
//     get(key) -> Promise<CachedFrameIndex | null>; put(key, value); delete(key); clear()   (all Promises; never reject)
//   memoryBackend(), idbBackend({indexedDB?, dbName?: "dcmnorm-viewer", store?: "frame-index"}) -> Backend
//     Backend: {get(key), put(key, value), delete(key), clear(), keys()}, all Promises.
//
// A backend that fails (no IndexedDB, quota, private mode) makes the cache a miss: it logs one console.warn per cache and
// never rejects. Above maxEntries the least recently used 10% (of maxEntries) are deleted.

export const FRAME_INDEX_DB = "dcmnorm-viewer";
export const FRAME_INDEX_STORE = "frame-index";
const DEFAULT_MAX_ENTRIES = 5000;
const KEY_VERSION = 1;
// A hit refreshes its record's recency at most this often (not a write per hit).
const TOUCH_MS = 60 * 1000;

/** The fields of a CachedFrameIndex: indexFrames' FrameIndex minus `header`, plus `wasmVersion`. Nothing else is stored. */
export const CACHED_FIELDS = Object.freeze(["version", "wasmVersion", "pixel", "pixelDataOffset", "valueOffset", "valueLength", "complete", "method", "spans", "fragments", "unsupported", "values"]);
const PIXEL_FIELDS = ["transferSyntaxUid", "rows", "columns", "samplesPerPixel", "bitsAllocated", "bitsStored", "highBit", "pixelRepresentation", "photometricInterpretation", "planarConfiguration", "numberOfFrames", "encapsulated", "hasIccProfile", "hasModalityLutSequence"];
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

/** The cache key of one file, or null (no positive finite lastModified: never cached; or no WebCrypto). */
export async function frameIndexKey(entry, wasmVersion) {
  const lastModified = entry ? entry.lastModified : undefined;
  if (typeof lastModified !== "number" || !Number.isFinite(lastModified) || lastModified <= 0) return null;
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return null;
  const data = new TextEncoder().encode(JSON.stringify([KEY_VERSION, String(wasmVersion), String(entry.path), Number(entry.size), lastModified]));
  const digest = new Uint8Array(await subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

const clone = (value) => (typeof structuredClone === "function" ? structuredClone(value) : value);

/** A Backend in memory (tests; and a page without IndexedDB, for one visit). Values are cloned in and out, as IndexedDB does. */
export function memoryBackend() {
  const map = new Map();
  return {
    get: async (key) => (map.has(key) ? clone(map.get(key)) : undefined),
    put: async (key, value) => {
      map.set(key, clone(value));
    },
    delete: async (key) => {
      map.delete(key);
    },
    clear: async () => {
      map.clear();
    },
    keys: async () => Array.from(map.keys()),
  };
}

const settle = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** A Backend over one IndexedDB object store (out-of-line keys). */
export function idbBackend({ indexedDB: factory = globalThis.indexedDB, dbName = FRAME_INDEX_DB, store = FRAME_INDEX_STORE } = {}) {
  let opening = null;
  const openAt = (version) =>
    new Promise((resolve, reject) => {
      if (!factory) {
        reject(new Error("IndexedDB is not available"));
        return;
      }
      const request = version ? factory.open(dbName, version) : factory.open(dbName);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
      };
      request.onblocked = () => reject(new Error("IndexedDB upgrade blocked"));
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(store)) {
          // The database exists without this store: add it with a version bump.
          const next = db.version + 1;
          db.close();
          openAt(next).then(resolve, reject);
          return;
        }
        db.onversionchange = () => {
          db.close();
          opening = null;
        };
        resolve(db);
      };
    });
  const db = () => {
    if (!opening) {
      opening = openAt(null);
      opening.catch(() => {
        opening = null;
      });
    }
    return opening;
  };
  const run = async (mode, fn) => {
    const handle = await db();
    return new Promise((resolve, reject) => {
      const tx = handle.transaction(store, mode);
      let result;
      settle(fn(tx.objectStore(store))).then((value) => {
        result = value;
      }, () => {});
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    });
  };
  return {
    get: (key) => run("readonly", (os) => os.get(key)),
    put: (key, value) => run("readwrite", (os) => os.put(value, key)).then(() => undefined),
    delete: (key) => run("readwrite", (os) => os.delete(key)).then(() => undefined),
    clear: () => run("readwrite", (os) => os.clear()).then(() => undefined),
    keys: () => run("readonly", (os) => os.getAllKeys()),
  };
}

/** The frame-index cache over a Backend (see the top of this file). */
export function createFrameIndexCache({ backend, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const store = backend || idbBackend();
  const limit = Math.max(1, Math.floor(Number(maxEntries)) || DEFAULT_MAX_ENTRIES);
  let warned = false;
  let clock = 0;
  let count = null; // entries in the store, as far as this cache knows (null: not counted yet)
  let evicting = null;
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

  async function evict() {
    const keys = await store.keys();
    count = keys.length;
    if (keys.length <= limit) return;
    const used = await Promise.all(keys.map(async (key) => [key, Number(((await store.get(key)) || {}).usedAt) || 0]));
    used.sort((a, b) => a[1] - b[1]);
    const drop = used.slice(0, Math.max(keys.length - limit, Math.ceil(limit * 0.1)));
    for (const [key] of drop) await store.delete(key);
    count = keys.length - drop.length;
  }

  return {
    async get(key) {
      if (!key) return null;
      const record = await safe(() => store.get(key), null);
      if (!record || typeof record !== "object" || !record.value) return null;
      if (!(record.usedAt > Date.now() - TOUCH_MS)) await safe(() => store.put(key, { usedAt: now(), value: record.value }));
      return record.value;
    },
    async put(key, value) {
      if (!key || !value) return;
      await safe(async () => {
        await store.put(key, { usedAt: now(), value: toCachedFrameIndex(value) });
        if (count === null) count = (await store.keys()).length;
        else count += 1; // may count a replaced key: the eviction pass recounts
        if (count > limit && !evicting) {
          evicting = evict().finally(() => {
            evicting = null;
          });
          await evicting;
        }
      });
    },
    async delete(key) {
      if (key) await safe(() => store.delete(key));
    },
    async clear() {
      await safe(() => store.clear());
      count = 0;
    },
  };
}

/** Clears the default (IndexedDB) frame-index cache: DcmnormViewer.clearFrameIndexCache. */
export async function clearDefaultFrameIndexCache() {
  if (typeof globalThis.indexedDB === "undefined" || !globalThis.indexedDB) return;
  await createFrameIndexCache().clear();
}

if (typeof globalThis !== "undefined") {
  globalThis.DVFrameIndexCache = Object.freeze({ frameIndexKey, createFrameIndexCache, memoryBackend, idbBackend, clearDefaultFrameIndexCache });
}
