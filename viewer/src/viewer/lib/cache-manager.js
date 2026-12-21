/**
 * The viewer's caches of image data (frames, textures, thumbnails): memory only (docs/viewer.md: no OPFS, IndexedDB or
 * service-worker copy of study data; the one thing stored, the frame-index cache, holds offsets and pixel layout only).
 *
 * Three pools, plain globals the viewer reads (study-store.js, viewport-controller.js, mpr-controller.js, fusion.js):
 *   opfsCache           lossy renders (frames)
 *   opfsVolumeCache     decoded GPU textures (volumes, frame stacks, single frames)
 *   opfsThumbnailCache  thumbnails
 * The names stay those of the OPFS pools they replace, so the viewer's callers are unchanged.
 */
(function (DV) {

// The same interface the viewer used on the OPFS pools (get/set for frames, getEntry/setEntry/hasEntry/deleteEntry for
// textures, deleteFrame, listKeys, findStudies), held in this page's memory, least recently used out first over maxSizeMB.
// No getEntryFile: callers then read the whole entry (getEntry). Gone with the page.
class MemoryCacheManager {
  constructor(maxSizeMB = 256) {
    this.maxSizeBytes = maxSizeMB * 1024 * 1024;
    this.currentSizeBytes = 0;
    this.enabled = false;
    this.cacheDisabled = false;
    this.memoryOnly = true;
    this._entries = new Map(); // key -> { value, size }, in recency order (oldest first)
  }

  disableCache() {
    this.cacheDisabled = true;
  }

  async init() {
    this.enabled = !this.cacheDisabled;
    return this.enabled;
  }

  _key(studyUid, seriesUid, sopUid, frameIndex) {
    return `${studyUid}/${seriesUid}/${sopUid}/${frameIndex}`;
  }

  _read(key) {
    if (!this.enabled || this.cacheDisabled) return null;
    const hit = this._entries.get(key);
    if (!hit) return null;
    this._entries.delete(key);
    this._entries.set(key, hit);
    return hit.value;
  }

  _write(key, value, size, overwrite) {
    if (!this.enabled || this.cacheDisabled || !(size > 0) || size > this.maxSizeBytes) return;
    const existing = this._entries.get(key);
    if (existing && !overwrite) return;
    if (existing) this._remove(key);
    while (this.currentSizeBytes + size > this.maxSizeBytes && this._entries.size) this._remove(this._entries.keys().next().value);
    this._entries.set(key, { value, size });
    this.currentSizeBytes += size;
  }

  _remove(key) {
    const hit = this._entries.get(key);
    if (!hit) return 0;
    this._entries.delete(key);
    this.currentSizeBytes -= hit.size;
    return hit.size;
  }

  // The small pictures are kept by UID alone. A study from a host's storage can get other content under the same UIDs
  // (study-store.js contentMark): nothing of it is kept here.
  _byUidAlone() {
    return typeof DV.contentHasVersions === "function" && DV.contentHasVersions();
  }

  async get(studyUid, seriesUid, sopUid, frameIndex) {
    const value = this._read(this._key(studyUid, seriesUid, sopUid, frameIndex));
    return value ? { ...value, fromCache: true } : null;
  }

  set(studyUid, seriesUid, sopUid, frameIndex, imageData) {
    const dataBytes = imageData && imageData.dataBytes instanceof Uint8Array ? imageData.dataBytes : null;
    if (dataBytes && dataBytes.length && !this._byUidAlone()) {
      this._write(this._key(studyUid, seriesUid, sopUid, frameIndex), {
        dataBytes,
        mimeType: imageData.mimeType,
        windowCenter: imageData.windowCenter || null,
        windowWidth: imageData.windowWidth || null,
        overlays: imageData.overlays || [],
        selectedOverlayIndex: imageData.selectedOverlayIndex ?? null,
        passthrough: !!imageData.passthrough,
      }, dataBytes.length, false);
    }
    return Promise.resolve();
  }

  async hasEntry(cacheKey) {
    return this.enabled && !this.cacheDisabled && this._entries.has(cacheKey);
  }

  async getEntry(cacheKey) {
    const value = this._read(cacheKey);
    return value ? { dataBytes: value.dataBytes, meta: value.meta, fromCache: true } : null;
  }

  // A texture with a layer that couldn't be decoded this time (meta.incomplete: black for a passing reason) is not kept, so
  // that it is asked for again.
  setEntry(cacheKey, dataBytes, meta, options = {}) {
    if (meta && meta.incomplete) return Promise.resolve();
    if (dataBytes instanceof Uint8Array && dataBytes.length) this._write(cacheKey, { dataBytes, meta }, dataBytes.length, !!options.overwrite);
    return Promise.resolve();
  }

  async deleteEntry(cacheKey) {
    return this._remove(cacheKey);
  }

  async deleteFrame(studyUid, seriesUid, sopUid, frameIndex) {
    this._remove(this._key(studyUid, seriesUid, sopUid, frameIndex));
  }

  async listKeys(studyUid) {
    const prefix = `${studyUid}/`;
    return new Set([...this._entries.keys()].filter((k) => k.startsWith(prefix)));
  }

  async findStudies(studyUids) {
    const found = new Set();
    for (const uid of studyUids || []) if (uid && [...this._entries.keys()].some((k) => k.startsWith(`${uid}/`))) found.add(uid);
    return found;
  }

  async allRows() {
    return [...this._entries.entries()].map(([id, hit]) => ({ id, size: hit.size }));
  }

  async removeStudy(studyUid) {
    let removed = 0;
    for (const key of await this.listKeys(studyUid)) removed += this._remove(key);
    return removed;
  }

  async clear() {
    this._entries.clear();
    this.currentSizeBytes = 0;
  }
}

// The sizes are this page's memory: lossy renders, decoded textures (the WasmSource keeps its own compressed texture LRU
// too), thumbnails.
const opfsCache = new MemoryCacheManager(256);
const opfsVolumeCache = new MemoryCacheManager(1024);
const opfsThumbnailCache = new MemoryCacheManager(64);

// Node (tests); a no-op in the browser, where these are plain globals.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { MemoryCacheManager, opfsCache, opfsVolumeCache, opfsThumbnailCache };
}

// What other files use.
Object.assign(DV, { opfsCache, opfsVolumeCache, opfsThumbnailCache });
})((globalThis.DV = globalThis.DV || {}));
