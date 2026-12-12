// The local viewer's decoded-texture cache (#1512, docs/local-viewer.md section 2 "Memory"): an in-memory LRU bounded by
// bytes. An evicted texture is decoded again from the file, which is local and cheap. Memory only: local mode keeps no copy
// of study data in OPFS, IndexedDB or a service worker.

const GiB = 1024 ** 3;

/**
 * The CPU-side cap: 2 GiB or a quarter of the device's memory, whichever is lower. `deviceMemoryGiB` is
 * navigator.deviceMemory (Chromium reports at most 8); unknown (Firefox, Safari) counts as 4.
 */
export function defaultCpuCapBytes(deviceMemoryGiB) {
  const gib = Number(deviceMemoryGiB) > 0 ? Number(deviceMemoryGiB) : 4;
  return Math.min(2 * GiB, Math.floor((gib / 4) * GiB));
}

/** {get(key), set(key, value, bytes), has(key), delete(key), clear(), bytes, size, maxBytes}. A value over the cap isn't kept. */
export function createTextureLru({ maxBytes } = {}) {
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : defaultCpuCapBytes(typeof navigator !== "undefined" ? navigator.deviceMemory : undefined);
  const entries = new Map(); // key -> {value, bytes}, oldest first
  let total = 0;
  const drop = (key) => {
    const entry = entries.get(key);
    if (!entry) return false;
    entries.delete(key);
    total -= entry.bytes;
    return true;
  };
  return {
    get maxBytes() {
      return cap;
    },
    get bytes() {
      return total;
    },
    get size() {
      return entries.size;
    },
    has: (key) => entries.has(key),
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, bytes) {
      drop(key);
      const size = Math.max(0, Number(bytes) || 0);
      if (size > cap) return false;
      entries.set(key, { value, bytes: size });
      total += size;
      for (const oldest of entries.keys()) {
        if (total <= cap) break;
        drop(oldest);
      }
      return true;
    },
    delete: drop,
    clear() {
      entries.clear();
      total = 0;
    },
  };
}
