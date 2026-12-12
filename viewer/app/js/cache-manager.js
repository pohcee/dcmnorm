/**
 * OPFS Cache Manager for DICOM Image Frames
 * 
 * Persists image/frame blobs to Origin Private File System (OPFS) with:
 * - IndexedDB metadata tracking for fast lookups
 * - Configurable size limits with FIFO eviction
 * - Automatic re-fetch on cache miss (data removed externally)
 * - Does NOT cache study metadata (fast + changes frequently)
 * - Cross-page coordination (#680): every page of this origin (the worklist, each viewer tab)
 *   shares these OPFS directories and IndexedDB tables, so size accounting tolerates other pages'
 *   writes and the pages elect one cache writer - see SBCacheCoordination at the end of this file.
 */

class OPFSCacheManager {
  constructor(maxSizeMB = 500, options = {}) {
    this.maxSizeBytes = maxSizeMB * 1024 * 1024;
    this.currentSizeBytes = 0;
    // Ungrouped pools only (grouped ones use the group's): see _limitToQuota.
    this.quotaLimitBytes = null;
    // dbName/tableName default to the original frame-cache identity below (opfsCache) - passed
    // explicitly by a second instance (see opfsVolumeCache) that needs its own IndexedDB
    // database/OPFS subtree, separate from the frame cache's own table (a single GPU volume
    // texture can be 100-250MB, which would otherwise evict a large fraction of the frame cache
    // just by existing).
    this.dbName = options.dbName || 'SafebridgeImageCache';
    this.dbVersion = 1;
    this.tableName = options.tableName || 'frames';
    // opfsSubdir actually gives each instance its own OPFS directory subtree (init() below) -
    // dbName/tableName above only isolate the IndexedDB *metadata*. Both instances key by the
    // same `study/series/sop/frameIndex` format, so without this, opfsCache's (JPEG) and
    // opfsVolumeCache's (GPU texture) files landed in the very same directory tree on the shared
    // origin-wide OPFS root - `navigator.storage.getDirectory()` returns ONE root, not a fresh one
    // per instance. When a GPU texture's own file was momentarily missing, _readFromOPFS's `.jpg`
    // fallback (meant only for the frame cache's own legacy naming) could then silently pick up
    // the OTHER cache's JPEG bytes for the same key and hand them to the gzip decompressor -
    // surfacing as "The compressed data was not valid: incorrect header check". This is exactly
    // why pools sharing a SharedCacheBudget (below) still keep their own dbName/tableName/
    // opfsSubdir - only the size accounting and eviction ordering are actually shared, storage
    // stays isolated.
    this.opfsSubdir = options.opfsSubdir || null;
    this.db = null;
    this.root = null;
    this.enabled = false;
    this.cacheDisabled = false;
    // When set, this pool draws from a SharedCacheBudget instead of its own independent
    // maxSizeBytes - see that class's own doc. this.maxSizeBytes/currentSizeBytes are still
    // tracked locally either way (needed for the group's own totalUsedBytes sum and for this
    // pool's own bookkeeping), but write-admission checks and eviction target the GROUP's
    // combined total, not this pool's own maxSizeBytes.
    this.budgetGroup = options.budgetGroup || null;
    if (this.budgetGroup) this.budgetGroup.register(this);
    // Cross-page size accounting (#680): currentSizeBytes is this page's own running total, but
    // other pages of the origin write and evict the same tables. Their {type:"changed"} messages
    // (SBCacheCoordination) apply their delta here and mark the total stale; _ensureFreshSize
    // re-reads it from IndexedDB before the next write admission or eviction. A missed message
    // only costs accuracy until the next re-read (SIZE_MAX_AGE_MS at the latest).
    this.coordination = options.coordination || null;
    this.coordinationName = `${this.dbName}/${this.tableName}`;
    this.sizeStale = false;
    this.sizeReadAt = 0;
    this._sizeRefreshPromise = null;
  }

  // Re-read when another page changed this table (but at most once per SIZE_MIN_REFRESH_MS, so two
  // busy writers don't turn every write into a full table scan - the deltas they post keep the
  // total close in between), and in any case once the last read is SIZE_MAX_AGE_MS old (covers a
  // message that never arrived).
  _sizeNeedsRefresh(now = Date.now()) {
    const age = now - this.sizeReadAt;
    if (age >= OPFSCacheManager.SIZE_MAX_AGE_MS) return true;
    return this.sizeStale && age >= OPFSCacheManager.SIZE_MIN_REFRESH_MS;
  }

  // One re-read at a time - the 20 prefetch lanes all reach set() together.
  _refreshSize() {
    if (!this._sizeRefreshPromise) {
      this._sizeRefreshPromise = this._recalculateCacheSize()
        .catch((err) => console.warn('[cache] failed to re-read cache size', err))
        .finally(() => { this._sizeRefreshPromise = null; });
    }
    return this._sizeRefreshPromise;
  }

  // Called before every write admission / eviction. Grouped pools refresh as a group: the
  // admission check reads the group's total.
  async _ensureFreshSize() {
    if (this.budgetGroup) return this.budgetGroup.ensureFresh();
    if (this._sizeNeedsRefresh()) await this._refreshSize();
  }

  // Another page wrote, deleted, evicted or cleared in this table.
  onExternalChange(message) {
    this.sizeStale = true;
    if (message && message.cleared) this.currentSizeBytes = 0;
    else if (message && Number.isFinite(message.deltaBytes)) this.currentSizeBytes = Math.max(0, this.currentSizeBytes + message.deltaBytes);
  }

  _postChanged(deltaBytes, extra) {
    if (!this.coordination) return;
    this.coordination.postChanged(this, deltaBytes, extra);
  }

  // Used by set()/setEntry() write-admission checks and _evictUntilFits below - route through
  // the shared group's combined totals when this pool belongs to one, otherwise this pool's own.
  _effectiveUsedBytes() {
    return this.budgetGroup ? this.budgetGroup.totalUsedBytes : this.currentSizeBytes;
  }
  _effectiveMaxBytes() {
    if (this.budgetGroup) return this.budgetGroup.effectiveMaxBytes;
    return this.quotaLimitBytes != null ? Math.min(this.maxSizeBytes, this.quotaLimitBytes) : this.maxSizeBytes;
  }

  // The browser refused a write (QuotaExceededError) although the budget had room: it allows this
  // origin less than its estimate() said (#861; seen at ~2 GB of a 12.8 GB estimate). Make room for
  // the entry plus a margin, least recently used first, and try once more. Still refused: the
  // ceiling becomes what is stored now (in memory, this page), so the next write evicts instead
  // and the warmer's hasHeadroom() says no - it stops ("full") instead of fetching what it cannot
  // keep. -> true when written.
  async _writeWithQuotaRetry(cacheKey, dataBytes, ext, metadata) {
    const attempt = async () => {
      await this._writeToOPFS(cacheKey, dataBytes, ext);
      await this._saveFrameMetadata(metadata);
    };
    try {
      await attempt();
      return true;
    } catch (err) {
      if (!isQuotaExceededError(err)) throw err;
    }
    await this._deleteFromOPFS(cacheKey);
    const freed = await this._evictBytes(dataBytes.length + OPFSCacheManager.QUOTA_RETRY_MARGIN_BYTES);
    try {
      await attempt();
      console.warn(`[cache] browser storage full: evicted ${(freed / 1024 / 1024).toFixed(0)}MB to write ${cacheKey}`);
      return true;
    } catch (err) {
      if (!isQuotaExceededError(err)) throw err;
    }
    await this._deleteFromOPFS(cacheKey);
    this._limitToQuota();
    return false;
  }

  // At least `bytes` freed, least recently used first (across the shared budget's pools). -> bytes freed.
  async _evictBytes(bytes) {
    if (this.budgetGroup) return this.budgetGroup.evictBytes(bytes);
    let freed = 0;
    for (const item of await this._getAllEntriesForEviction()) {
      if (freed >= bytes) break;
      freed += await this._deleteEntryById(item.id);
    }
    return freed;
  }

  _limitToQuota() {
    if (this.budgetGroup) {
      this.budgetGroup.limitToQuota();
      return;
    }
    this.quotaLimitBytes = this.currentSizeBytes;
    console.warn(`[cache] browser storage full: ceiling lowered to ${(this.quotaLimitBytes / 1024 / 1024).toFixed(0)}MB for this page`);
  }

  /**
   * Set cache disabled flag (prevents all cache operations in this session)
   */
  disableCache() {
    this.cacheDisabled = true;
    console.log('[cache] cache DISABLED for this viewing session');
  }

  // The origin-wide OPFS root, narrowed to this instance's own subdirectory when opfsSubdir is
  // set - see the constructor's comment for why this matters (isolating opfsCache from
  // opfsVolumeCache, which otherwise share the exact same directory tree).
  async _resolveRoot() {
    const origin = await navigator.storage.getDirectory();
    if (!this.opfsSubdir) return origin;
    return origin.getDirectoryHandle(this.opfsSubdir, { create: true });
  }

  /**
   * Initialize OPFS and IndexedDB
   */
  async init(purgeOnInit = false) {
    try {
      // If cache is disabled, only purge persistent cache if requested, then skip persistent setup
      if (this.cacheDisabled) {
        if (purgeOnInit) {
          // Try to purge persistent cache even if not using it this session
          try {
            // Check OPFS support
            if (navigator.storage && navigator.storage.getDirectory) {
              this.root = await this._resolveRoot();
              // Try to init DB for clear
              this.db = await this._openDb();
              console.log('[cache] purging cache contents at startup');
              await this.clear();
            }
          } catch (purgeErr) {
            console.warn('[cache] failed to purge persistent cache', purgeErr);
          }
        }
        this.enabled = false;
        return false;
      }

      // Check OPFS support
      if (!navigator.storage || !navigator.storage.getDirectory) {
        console.warn('[cache] OPFS not supported in this browser');
        this.enabled = false;
        return false;
      }

      // Request persistent storage quota
      if (navigator.storage && navigator.storage.persist) {
        const persistent = await navigator.storage.persist();
        console.log(`[cache] persistent storage requested: ${persistent}`);
      }

      // A clear left pending by a sign-out (#708) runs before this page reads anything.
      if (OPFSCacheManager.beforeInit) await OPFSCacheManager.beforeInit;

      // Initialize OPFS root
      this.root = await this._resolveRoot();

      // Initialize IndexedDB
      this.db = await this._openDb();

      if (purgeOnInit) {
        console.log('[cache] purging cache contents at startup');
        await this.clear();
      }

      // Load existing cache metadata and calculate current size (after optional purge)
      await this._recalculateCacheSize();

      this.enabled = true;
      if (!this.coordination && typeof SBCacheCoordination !== 'undefined') this.coordination = SBCacheCoordination;
      if (this.coordination) this.coordination.registerPool(this);
      const groupSuffix = this.budgetGroup ? `, shared budget: ${(this.budgetGroup.maxSizeBytes / 1024 / 1024).toFixed(0)}MB total across ${this.budgetGroup.pools.length} pool(s)` : '';
      console.log(
        `[cache] OPFS cache initialized (max: ${(this._effectiveMaxBytes() / 1024 / 1024).toFixed(0)}MB, ` +
        `current: ${(this.currentSizeBytes / 1024 / 1024).toFixed(2)}MB${groupSuffix})`
      );
      return true;
    } catch (err) {
      console.warn('[cache] failed to initialize OPFS cache', err);
      this.enabled = false;
      return false;
    }
  }

  /**
   * Get frame from cache (OPFS + IndexedDB)
   * Returns null if not cached or data is missing (cache miss -> will refetch)
   */
  async get(studyUid, seriesUid, sopUid, frameIndex) {
    if (!this.enabled || this.cacheDisabled) return null;

    try {
      const cacheKey = this._getCacheKey(studyUid, seriesUid, sopUid, frameIndex);

      // Get metadata from IndexedDB
      const metadata = await this._getFrameMetadata(cacheKey);
      if (!metadata) return null;

      const ext = metadata.ext || this._mimeTypeToExt(metadata.mimeType);

      // Try to read from OPFS
      const dataBytes = await this._readFromOPFS(cacheKey, ext);
      if (!dataBytes) {
        // File missing but metadata exists (another page evicted it between the two reads, or the
        // browser dropped it): delete the row and return null to trigger refetch.
        await this._deleteRowCounted(cacheKey);
        console.log(`[cache] cache miss (file removed externally): ${cacheKey}`);
        return null;
      }

      // Update access time for eviction tracking - fire-and-forget, see _touchAccessTime.
      this._touchAccessTime(cacheKey, metadata);

      return {
        dataBytes,
        mimeType: metadata.mimeType,
        windowCenter: metadata.windowCenter,
        windowWidth: metadata.windowWidth,
        overlays: metadata.overlays,
        selectedOverlayIndex: metadata.selectedOverlayIndex,
        passthrough: metadata.passthrough,
        fromCache: true,
      };
    } catch (err) {
      console.warn('[cache] error reading from OPFS cache', err);
      return null;
    }
  }

  /**
   * Set frame in cache (OPFS + IndexedDB)
   * Silently skips if already cached
   */
  set(studyUid, seriesUid, sopUid, frameIndex, imageData) {
    if (!this.enabled || this.cacheDisabled) return Promise.resolve();
    const cacheKey = this._getCacheKey(studyUid, seriesUid, sopUid, frameIndex);
    return this._withKeyLock(cacheKey, () => this._setUnlocked(cacheKey, studyUid, seriesUid, sopUid, frameIndex, imageData));
  }

  async _setUnlocked(cacheKey, studyUid, seriesUid, sopUid, frameIndex, imageData) {
    try {

      // Check if already cached
      const existing = await this._getFrameMetadata(cacheKey);
      if (existing) return;

      const dataBytes = imageData && imageData.dataBytes instanceof Uint8Array
        ? imageData.dataBytes
        : null;

      if (!(dataBytes instanceof Uint8Array) || dataBytes.length === 0) {
        return;
      }

      const ext = this._mimeTypeToExt(imageData && imageData.mimeType);
      const estimatedSize = dataBytes.length;

      // Evict oldest entries if necessary (against a total that includes other pages' writes)
      await this._ensureFreshSize();
      if (this._effectiveUsedBytes() + estimatedSize > this._effectiveMaxBytes()) {
        await this._evictUntilFits(estimatedSize);
      }

      const metadata = {
        id: cacheKey,
        studyUid,
        seriesUid,
        sopUid,
        frameIndex,
        mimeType: imageData.mimeType,
        ext,
        windowCenter: imageData.windowCenter || null,
        windowWidth: imageData.windowWidth || null,
        overlays: imageData.overlays || [],
        selectedOverlayIndex: imageData.selectedOverlayIndex ?? null,
        passthrough: !!imageData.passthrough,
        size: estimatedSize,
        addedTime: Date.now(),
        accessTime: Date.now(),
      };

      // OPFS file, then its IndexedDB row.
      if (!(await this._writeWithQuotaRetry(cacheKey, dataBytes, ext, metadata))) return;
      this.currentSizeBytes += estimatedSize;
      this._postChanged(estimatedSize);

      console.log(
        `[cache] persisted ${cacheKey} ` +
        `(cache: ${(this._effectiveUsedBytes() / 1024 / 1024).toFixed(2)}MB / ${(this._effectiveMaxBytes() / 1024 / 1024).toFixed(0)}MB)`
      );
    } catch (err) {
      console.warn('[cache] error writing to OPFS cache', err);
    }
  }

  /**
   * Generic get/set for a caller-supplied cache key + arbitrary metadata - the frame-shaped
   * get()/set() above assume a {mimeType, windowCenter, overlays, ...} JPEG-frame metadata
   * shape and a study/series/sop/frame key; a GPU volume/frame texture's metadata (TextureMeta)
   * doesn't fit that, and a whole-volume payload is keyed by study/series alone (see
   * js/viewer/mpr-controller.js's opfsVolumeCache instance, which uses ONLY these two methods,
   * never the frame-shaped ones above). Reuses the same OPFS/IndexedDB read/write/evict
   * machinery either way - only the metadata shape and key format differ.
   */
  /**
   * Whether `cacheKey` has a row here (getEntry/setEntry keys) - its IndexedDB row only, no file read, so the study
   * warmer (#861) can skip a texture already cached without reading tens of MB. Works before init(). A row whose file
   * went missing still counts; getEntry() finds that out when the viewer reads it.
   */
  async hasEntry(cacheKey) {
    if (!this.enabled || this.cacheDisabled || typeof indexedDB === 'undefined') return false;
    try {
      if (OPFSCacheManager.beforeInit) await OPFSCacheManager.beforeInit;
      const db = this.db || (await this._openDb());
      return await new Promise((resolve, reject) => {
        const req = db.transaction(this.tableName, 'readonly').objectStore(this.tableName).getKey(cacheKey);
        req.onsuccess = () => resolve(req.result !== undefined);
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      return false;
    }
  }

  // Under the key's lock, like the writes (#1164): a read between an overwrite's row delete and its row save used to
  // pair the old row's meta (gzip) with the new file (decoded), and the renderer's gunzip then failed ("incorrect
  // header check", surfacing as "TypeError: Failed to fetch"): on CI, a series load and a resize render of a viewer
  // reopening a cached study, while the decoded copy of its first read was being written. Measured in a page: 101 of
  // 193 reads racing an overwrite got the mixed pair; none under the lock.
  getEntry(cacheKey) {
    if (!this.enabled || this.cacheDisabled) return Promise.resolve(null);
    return this._withKeyLock(cacheKey, () => this._getEntryUnlocked(cacheKey));
  }

  async _getEntryUnlocked(cacheKey) {
    try {
      const metadata = await this._getFrameMetadata(cacheKey);
      if (!metadata) return null;

      const dataBytes = await this._readFromOPFS(cacheKey, metadata.ext || 'bin');
      if (!dataBytes) {
        await this._deleteRowCounted(cacheKey);
        console.log(`[cache] entry cache miss (file removed externally): ${cacheKey}`);
        return null;
      }

      this._touchAccessTime(cacheKey, metadata);
      return { dataBytes, meta: metadata.meta, fromCache: true };
    } catch (err) {
      console.warn('[cache] error reading entry from OPFS cache', err);
      return null;
    }
  }

  /**
   * getEntry without the read (#1079): the entry's meta and its OPFS `File` (a Blob), so a caller can read byte ranges
   * of it (`file.slice(a, b).arrayBuffer()`) instead of the whole file. A hot frame stack is 300-800 MB; reading the
   * layer on screen first is what makes it show at once. -> { file, meta, fromCache } or null. A File is a snapshot:
   * reading it after the entry was rewritten or evicted rejects (NotReadableError / NotFoundError), and the caller
   * treats that as a miss (deleteEntry, refetch).
   */
  // Opened under the key's lock (see getEntry): the File snapshot and the meta are of the same write.
  getEntryFile(cacheKey) {
    if (!this.enabled || this.cacheDisabled) return Promise.resolve(null);
    return this._withKeyLock(cacheKey, () => this._getEntryFileUnlocked(cacheKey));
  }

  async _getEntryFileUnlocked(cacheKey) {
    try {
      const metadata = await this._getFrameMetadata(cacheKey);
      if (!metadata) return null;
      const file = await this._openOPFSFile(cacheKey, metadata.ext || 'bin');
      if (!file) {
        await this._deleteRowCounted(cacheKey);
        console.log(`[cache] entry cache miss (file removed externally): ${cacheKey}`);
        return null;
      }
      this._touchAccessTime(cacheKey, metadata);
      return { file, meta: metadata.meta, fromCache: true };
    } catch (err) {
      console.warn('[cache] error opening entry in OPFS cache', err);
      return null;
    }
  }

  // Removes one getEntry/setEntry entry (its file and row), e.g. one whose file could no longer be read (#1079).
  deleteEntry(cacheKey) {
    if (!this.enabled || this.cacheDisabled) return Promise.resolve(0);
    return this._withKeyLock(cacheKey, () => this._deleteEntryById(cacheKey));
  }

  // `overwrite`: replaces an existing entry instead of leaving it in place - used by
  // js/viewer/mpr-controller.js and viewport-controller.js to swap a cached entry's COMPRESSED
  // bytes for its DECODED form once something has actually decoded it once (see
  // gpu-volume-renderer.js's uploadVolumeTexture/uploadFrameTexture/uploadStackTexture `onDecoded`
  // callback), so a later re-visit reads ready-to-upload bytes instead of paying decompression
  // again. Without this, the plain "already cached, skip" check below would silently keep the
  // original compressed bytes forever.
  setEntry(cacheKey, dataBytes, meta, options = {}) {
    if (!this.enabled || this.cacheDisabled) return Promise.resolve();
    return this._withKeyLock(cacheKey, () => this._setEntryUnlocked(cacheKey, dataBytes, meta, options));
  }

  async _setEntryUnlocked(cacheKey, dataBytes, meta, { overwrite = false } = {}) {
    try {
      const existing = await this._getFrameMetadata(cacheKey);
      if (existing && !overwrite) return;

      if (!(dataBytes instanceof Uint8Array) || dataBytes.length === 0) return;

      const estimatedSize = dataBytes.length;
      if (existing) {
        // Back out the old entry's own size contribution first - _writeToOPFS below overwrites
        // the same file in place, but currentSizeBytes must not double-count it as if this were
        // a brand new entry, which would permanently inflate the tracked size on every overwrite.
        this.currentSizeBytes = Math.max(0, this.currentSizeBytes - (existing.size || 0));
        // Drop the old row before rewriting its file: a page closed between the file write and the
        // row save below used to leave the new (decoded) bytes behind the old row's meta (gzip), so
        // the next reader failed with "incorrect header check" until the entry was evicted. Now
        // that window leaves a file without a row - a miss, refetched and rewritten.
        await this._deleteRow(cacheKey);
      }
      await this._ensureFreshSize();
      if (this._effectiveUsedBytes() + estimatedSize > this._effectiveMaxBytes()) {
        await this._evictUntilFits(estimatedSize);
      }

      const metadata = {
        id: cacheKey,
        ext: 'bin',
        meta,
        size: estimatedSize,
        addedTime: Date.now(),
        accessTime: Date.now(),
      };
      if (!(await this._writeWithQuotaRetry(cacheKey, dataBytes, 'bin', metadata))) {
        // The old row is gone already (overwrite): its bytes no longer count.
        if (existing) this._postChanged(-(existing.size || 0));
        return;
      }
      this.currentSizeBytes += estimatedSize;
      this._postChanged(estimatedSize - (existing ? existing.size || 0 : 0));

      console.log(
        `[cache] persisted entry ${cacheKey} ` +
        `(cache: ${(this._effectiveUsedBytes() / 1024 / 1024).toFixed(2)}MB / ${(this._effectiveMaxBytes() / 1024 / 1024).toFixed(0)}MB)`
      );
    } catch (err) {
      console.warn('[cache] error writing entry to OPFS cache', err);
    }
  }

  /**
   * Removes one cached frame (studies.render's lossy JPEG cache only - see the frame-shaped
   * get()/set() above). Used to reclaim space once a GPU/lossless texture covering this same
   * frame has landed in opfsVolumeCache - see js/viewer/study-store.js's
   * purgeLossyFramesForInstance/purgeLossyFramesForSeries, the only callers. Silently a no-op if
   * the frame was never cached (nothing to reclaim) - this is best-effort cleanup, not something
   * a caller needs to check the result of.
   */
  async deleteFrame(studyUid, seriesUid, sopUid, frameIndex) {
    if (!this.enabled || this.cacheDisabled) return;
    try {
      const cacheKey = this._getCacheKey(studyUid, seriesUid, sopUid, frameIndex);
      const metadata = await this._getFrameMetadata(cacheKey);
      if (!metadata) return;
      await this._deleteFromOPFS(cacheKey);
      await this._deleteRowCounted(cacheKey);
    } catch (err) {
      console.warn('[cache] error deleting frame from OPFS cache', err);
    }
  }

  /**
   * Clear entire cache
   */
  async clear() {
    // Allow purge during init before `enabled` is set.
    if (!this.root || !this.db) return;

    try {
      // Clear OPFS directory recursively (names first: removing while iterating can skip entries)
      const names = [];
      for await (const [name] of this.root.entries()) names.push(name);
      for (const name of names) {
        await this.root.removeEntry(name, { recursive: true });
      }

      // Clear IndexedDB
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(this.tableName, 'readwrite');
        const req = tx.objectStore(this.tableName).clear();
        req.onsuccess = () => {
          this.currentSizeBytes = 0;
          this._postChanged(null, { cleared: true });
          console.log('[cache] cache cleared');
          resolve();
        };
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      console.warn('[cache] error clearing cache', err);
    }
  }

  // Every key this pool holds for one study (a key-range read of the index, no file opened), as a Set. Read-only,
  // like findStudies; an empty Set when the pool is off or unreadable (#861: the viewer skips lossy prefetch for images
  // whose lossless texture the worklist warmer already stored).
  async listKeys(studyUid) {
    if (!studyUid || this.cacheDisabled || typeof indexedDB === 'undefined') return new Set();
    try {
      if (OPFSCacheManager.beforeInit) await OPFSCacheManager.beforeInit;
      const db = this.db || (await this._openDb());
      const ids = await new Promise((resolve, reject) => {
        const req = db.transaction(this.tableName, 'readonly').objectStore(this.tableName)
          .getAllKeys(IDBKeyRange.bound(`${studyUid}/`, `${studyUid}/\uffff`));
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      return new Set(ids);
    } catch (_) {
      return new Set();
    }
  }

  // Which of `studyUids` have at least one entry in this pool - read-only, works before (and
  // without) init(), so the worklist can mark cached rows after a reload (#680) without requesting
  // persistent storage or scanning the whole table. By key prefix, not the studyUid index:
  // setEntry() rows (GPU textures) carry no studyUid field, but every key starts with `<study>/`.
  async findStudies(studyUids) {
    const found = new Set();
    const uids = (studyUids || []).filter(Boolean);
    if (uids.length === 0 || this.cacheDisabled || typeof indexedDB === 'undefined') return found;
    try {
      if (OPFSCacheManager.beforeInit) await OPFSCacheManager.beforeInit;
      const db = this.db || (await this._openDb());
      await new Promise((resolve, reject) => {
        const tx = db.transaction(this.tableName, 'readonly');
        const store = tx.objectStore(this.tableName);
        for (const uid of uids) {
          const req = store.getKey(IDBKeyRange.bound(`${uid}/`, `${uid}/￿`));
          req.onsuccess = () => { if (req.result !== undefined) found.add(uid); };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } catch (err) {
      console.warn('[cache] study lookup failed', err);
    }
    return found;
  }

  // The OPFS root and IndexedDB handle without init() (no persist() request, no size scan, nothing
  // enabled): what clearing, removing a study and the contents listing need (#708).
  async _ensureHandles() {
    if (!this.root) this.root = await this._resolveRoot();
    if (!this.db) this.db = await this._openDb();
  }

  // Every metadata row of this pool (#708 contents listing).
  async allRows() {
    await this._ensureHandles();
    return new Promise((resolve, reject) => {
      const req = this.db.transaction(this.tableName, 'readonly').objectStore(this.tableName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // Deletes every entry of one study (files + rows, counted and announced like an eviction) and
  // then its OPFS directory, for anything a row no longer pointed at. Returns the bytes removed.
  async removeStudy(studyUid) {
    if (!studyUid) return 0;
    await this._ensureHandles();
    const ids = await new Promise((resolve, reject) => {
      const req = this.db.transaction(this.tableName, 'readonly').objectStore(this.tableName)
        .getAllKeys(IDBKeyRange.bound(`${studyUid}/`, `${studyUid}/\uffff`));
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    let removed = 0;
    for (const id of ids) removed += await this._deleteEntryById(id);
    try {
      await this.root.removeEntry(studyUid, { recursive: true });
    } catch (_) {
      // No directory left.
    }
    return removed;
  }

  // ========== Private helpers ==========

  // Writes to one key, and the getEntry/getEntryFile reads of it, run one after another in this page. Two writes in
  // flight for the same key (a
  // texture's compressed copy and the decoded copy replacing it, from two lanes) could interleave:
  // the second found no row yet (no overwrite), its file write landed after the first's and the
  // first's row save after the second's - a "gzip" row in front of decoded bytes, failing every
  // later read with "incorrect header check" until evicted (#708, seen on cold opens).
  _withKeyLock(key, fn) {
    if (!this._keyChains) this._keyChains = new Map();
    const run = (this._keyChains.get(key) || Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {});
    this._keyChains.set(key, tail);
    tail.then(() => {
      if (this._keyChains.get(key) === tail) this._keyChains.delete(key);
    });
    return run;
  }

  // One IndexedDB connection per pool, shared by init() and the read-only lookups.
  _openDb() {
    if (!this._dbPromise) {
      this._dbPromise = this._initDB().catch((err) => {
        this._dbPromise = null;
        throw err;
      });
    }
    return this._dbPromise;
  }

  _getCacheKey(studyUid, seriesUid, sopUid, frameIndex) {
    return `${studyUid}/${seriesUid}/${sopUid}/${frameIndex}`;
  }

  async _initDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, this.dbVersion);

      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);

      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(this.tableName)) {
          const store = db.createObjectStore(this.tableName, { keyPath: 'id' });
          store.createIndex('studyUid', 'studyUid', { unique: false });
          store.createIndex('accessTime', 'accessTime', { unique: false });
        }
      };
    });
  }

  async _getFrameMetadata(cacheKey) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.tableName, 'readonly');
      const req = tx.objectStore(this.tableName).get(cacheKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async _saveFrameMetadata(metadata) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.tableName, 'readwrite');
      const req = tx.objectStore(this.tableName).put(metadata);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  // Bumps accessTime on an ALREADY-LOADED metadata object and writes it back - LRU eviction
  // bookkeeping only, never awaited by get()/getEntry() (see their own comments): a continuous
  // scroll through a cached stack calls those on every single frame, and this used to be one more
  // sequential IndexedDB round trip blocking each one's return, on top of redundantly re-reading
  // metadata the caller already had in hand. Fire-and-forget instead - a lost update just means
  // slightly stale LRU ordering, never a correctness issue.
  _touchAccessTime(cacheKey, metadata) {
    metadata.accessTime = Date.now();
    return this._saveFrameMetadata(metadata).catch((err) => {
      console.warn('[cache] failed to update access time', cacheKey, err);
    });
  }

  async _recalculateCacheSize() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.tableName, 'readonly');
      const req = tx.objectStore(this.tableName).getAll();

      req.onsuccess = () => {
        this.currentSizeBytes = req.result.reduce((sum, item) => sum + (item.size || 0), 0);
        this.sizeStale = false;
        this.sizeReadAt = Date.now();
        resolve();
      };

      req.onerror = () => reject(req.error);
    });
  }

  // Every entry's {id, accessTime, size} from this pool's own IndexedDB table, unsorted-by-caller
  // (the accessTime index means IndexedDB itself returns them in accessTime order, but callers
  // that merge multiple pools' results together - see SharedCacheBudget - re-sort anyway, so this
  // doesn't rely on that incidental ordering). Shared by this pool's own _evictUntilFits and by
  // SharedCacheBudget.evictUntilFits when this pool belongs to one.
  async _getAllEntriesForEviction() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.tableName, 'readonly');
      const index = tx.objectStore(this.tableName).index('accessTime');
      const req = index.getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // Deletes one IndexedDB row in a single readwrite transaction and returns the size it actually
  // held - 0 when the row was already gone (another page evicted it first; #680). Callers subtract
  // that, never the size from an older snapshot, so a double delete can't undercount.
  _deleteRow(id) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.tableName, 'readwrite');
      const store = tx.objectStore(this.tableName);
      const getReq = store.get(id);
      let removed = 0;
      getReq.onsuccess = () => {
        if (!getReq.result) return;
        removed = getReq.result.size || 0;
        store.delete(id);
      };
      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  // _deleteRow plus this page's own accounting and the cross-page notice.
  async _deleteRowCounted(id) {
    const removed = await this._deleteRow(id);
    if (removed > 0) {
      this.currentSizeBytes = Math.max(0, this.currentSizeBytes - removed);
      this._postChanged(-removed);
    }
    return removed;
  }

  // Deletes one entry (OPFS file + IndexedDB row) by id and updates this pool's own
  // currentSizeBytes - the actual per-entry eviction step, called directly by this pool's own
  // _evictUntilFits, or by SharedCacheBudget.evictUntilFits for an entry it picked from this pool
  // as part of a cross-pool eviction pass. The candidate list is a snapshot: an entry another page
  // already deleted costs nothing here (its file is gone - _deleteFromOPFS ignores that - and
  // _deleteRow reports 0 bytes removed).
  async _deleteEntryById(id) {
    try {
      await this._deleteFromOPFS(id);
    } catch (err) {
      console.warn('[cache] error deleting from OPFS', err);
    }
    const removed = await this._deleteRowCounted(id);
    if (removed > 0) console.log(`[cache] evicted: ${id}`);
    return removed;
  }

  async _evictUntilFits(neededBytes) {
    // Grouped pools evict against the GROUP's combined total, potentially from either pool -
    // see SharedCacheBudget's own doc for why this can't just be "ask each pool to individually
    // fit neededBytes within its own maxSizeBytes" (that would recreate exactly the fixed,
    // study-composition-blind split a shared budget exists to avoid).
    if (this.budgetGroup) {
      await this.budgetGroup.evictUntilFits(neededBytes);
      return;
    }
    const items = await this._getAllEntriesForEviction();
    // FIFO/LRU eviction: remove oldest-accessed items first, until neededBytes fits.
    for (const item of items) {
      if (this.currentSizeBytes + neededBytes <= this._effectiveMaxBytes()) break;
      await this._deleteEntryById(item.id);
    }
  }

  async _readFromOPFS(cacheKey, ext) {
    try {
      const file = await this._openOPFSFile(cacheKey, ext);
      if (!file) return null;
      return new Uint8Array(await file.arrayBuffer());
    } catch (err) {
      return null;
    }
  }

  // The entry's OPFS File (not read), or null when it is not there.
  async _openOPFSFile(cacheKey, ext) {
    try {
      const pathParts = cacheKey.split('/');
      let current = this.root;

      // Navigate directories (don't create, just read)
      for (let i = 0; i < pathParts.length - 1; i++) {
        try {
          current = await current.getDirectoryHandle(pathParts[i]);
        } catch {
          return null; // Path doesn't exist
        }
      }

      const fileStem = pathParts[pathParts.length - 1];
      const candidates = [
        `${fileStem}.${ext || "bin"}`,
        `${fileStem}.jpg`,
      ];

      for (const fileName of candidates) {
        try {
          const fileHandle = await current.getFileHandle(fileName);
          return await fileHandle.getFile();
        } catch (_) {
          // Try next candidate.
        }
      }

      return null;
    } catch (err) {
      return null;
    }
  }

  async _writeToOPFS(cacheKey, dataBytes, ext) {
    const pathParts = cacheKey.split('/');
    let current = this.root;

    // Navigate/create directories
    for (let i = 0; i < pathParts.length - 1; i++) {
      current = await current.getDirectoryHandle(pathParts[i], { create: true });
    }

    const fileName = `${pathParts[pathParts.length - 1]}.${ext || "bin"}`;
    const fileHandle = await current.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();

    await writable.write(dataBytes);
    await writable.close();
  }

  async _deleteFromOPFS(cacheKey) {
    try {
      const pathParts = cacheKey.split('/');
      let current = this.root;

      // Navigate to parent directory
      for (let i = 0; i < pathParts.length - 1; i++) {
        try {
          current = await current.getDirectoryHandle(pathParts[i]);
        } catch {
          return; // Path doesn't exist
        }
      }

      const fileStem = pathParts[pathParts.length - 1];
      try {
        await current.removeEntry(`${fileStem}.jpg`);
      } catch (_) {
        // Ignore missing legacy file.
      }

      for await (const [name] of current.entries()) {
        if (name.startsWith(`${fileStem}.`)) {
          await current.removeEntry(name);
        }
      }
    } catch {
      // File already doesn't exist, ignore
    }
  }

  _mimeTypeToExt(mimeType) {
    const normalized = String(mimeType || '').toLowerCase();
    if (normalized === 'image/jpeg') return 'jpg';
    if (normalized === 'image/png') return 'png';
    if (normalized === 'application/pdf') return 'pdf';
    if (normalized === 'video/mp4') return 'mp4';
    return 'bin';
  }
}

// Coordinates a single combined size budget across multiple OPFSCacheManager pools that each
// keep their OWN separate IndexedDB table/OPFS subdirectory (still required - see
// OPFSCacheManager's own constructor doc for why sharing storage directly risks a key collision
// between differently-shaped assets) but should otherwise behave like ONE cache: one ceiling, one
// LRU ordering spanning every pool, so space allocates itself to whichever pool a given study
// actually needs (an MPR-heavy study can spend most of the budget on GPU textures; a 2D-heavy one
// on lossy JPEG frames) instead of each pool being stuck with a fixed, study-composition-blind
// slice that can thrash under-budget while a sibling pool sits mostly empty.
OPFSCacheManager.SIZE_MIN_REFRESH_MS = 1000;
OPFSCacheManager.SIZE_MAX_AGE_MS = 60 * 1000;
// A promise init() and findStudies() wait for: the clear a sign-out left pending (#708).
OPFSCacheManager.beforeInit = null;
// Freed on top of the entry itself before the one retry after a QuotaExceededError (#861).
OPFSCacheManager.QUOTA_RETRY_MARGIN_BYTES = 64 * 1024 * 1024;

// QuotaExceededError (a DOMException; 22 is its legacy code), from an OPFS write or an IndexedDB put.
// The local viewer's cache backend (#1513, docs/local-viewer.md: local mode persists no study data, no OPFS, IndexedDB or
// service-worker copy). The same interface the viewer uses on the OPFS pools (get/set for frames, getEntry/setEntry/
// hasEntry/deleteEntry for textures, deleteFrame, listKeys, findStudies), held in this page's memory, least recently used
// out first over maxSizeMB. No getEntryFile: callers then read the whole entry (getEntry). Gone with the page.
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

  async get(studyUid, seriesUid, sopUid, frameIndex) {
    const value = this._read(this._key(studyUid, seriesUid, sopUid, frameIndex));
    return value ? { ...value, fromCache: true } : null;
  }

  set(studyUid, seriesUid, sopUid, frameIndex, imageData) {
    const dataBytes = imageData && imageData.dataBytes instanceof Uint8Array ? imageData.dataBytes : null;
    if (dataBytes && dataBytes.length) {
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

  setEntry(cacheKey, dataBytes, meta, options = {}) {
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

function isQuotaExceededError(err) {
  return !!err && (err.name === 'QuotaExceededError' || err.code === 22 || !!(err.inner && err.inner.name === 'QuotaExceededError'));
}

class SharedCacheBudget {
  constructor(maxSizeBytes) {
    this.maxSizeBytes = maxSizeBytes;
    // Set when the browser refused a write with room left in the budget (_limitToQuota): what was
    // stored then. Until the cache is cleared or the user sets a size, this page's ceiling.
    this.quotaLimitBytes = null;
    this.pools = [];
  }

  get effectiveMaxBytes() {
    return this.quotaLimitBytes != null ? Math.min(this.maxSizeBytes, this.quotaLimitBytes) : this.maxSizeBytes;
  }

  limitToQuota() {
    this.quotaLimitBytes = this.totalUsedBytes;
    console.warn(`[cache] browser storage full: ceiling lowered to ${(this.quotaLimitBytes / 1024 / 1024).toFixed(0)}MB for this page`);
  }

  // The user cleared the cache or chose a size: try the full ceiling again.
  resetQuotaLimit() {
    this.quotaLimitBytes = null;
  }

  // At least `bytes` freed across the pools, least recently used first. -> bytes freed.
  async evictBytes(bytes) {
    const allEntries = [];
    for (const pool of this.pools.filter((p) => p.db)) {
      for (const entry of await pool._getAllEntriesForEviction()) allEntries.push({ pool, id: entry.id, accessTime: entry.accessTime });
    }
    allEntries.sort((a, b) => a.accessTime - b.accessTime);
    let freed = 0;
    for (const entry of allEntries) {
      if (freed >= bytes) break;
      freed += await entry.pool._deleteEntryById(entry.id);
    }
    return freed;
  }

  register(pool) {
    this.pools.push(pool);
  }

  get totalUsedBytes() {
    return this.pools.reduce((sum, pool) => sum + pool.currentSizeBytes, 0);
  }

  // The admission check reads the SUM, so one member that needs a re-read (#680) re-reads all of
  // them (each deduped by its own _refreshSize). Only initialized pools - an uninitialized one has
  // no db yet and contributes 0 either way.
  async ensureFresh() {
    const now = Date.now();
    const ready = this.pools.filter((pool) => pool.db);
    if (!ready.some((pool) => pool._sizeNeedsRefresh(now))) return;
    await Promise.all(ready.map((pool) => pool._refreshSize()));
  }

  // Whether a background writer (the study warmer, #680) may still add data: below `fraction` of
  // the ceiling, so warming fills the budget up to that mark and stops there instead of evicting
  // earlier warmed (or viewed) studies to make room for the next one.
  async hasHeadroom(fraction = 0.9) {
    await this.ensureFresh();
    return this.totalUsedBytes < this.effectiveMaxBytes * fraction;
  }

  // Cross-pool LRU: gathers every registered pool's own entries (each already indexed by
  // accessTime within its own table), merges them into one list, and evicts oldest-first
  // regardless of which pool an entry belongs to - a genuine shared ordering, not "ask each pool
  // to individually make room," which would just reproduce a fixed per-pool split.
  async evictUntilFits(neededBytes) {
    const max = this.effectiveMaxBytes;
    if (this.totalUsedBytes + neededBytes <= max) return;

    const allEntries = [];
    for (const pool of this.pools) {
      const entries = await pool._getAllEntriesForEviction();
      for (const entry of entries) allEntries.push({ pool, id: entry.id, accessTime: entry.accessTime, size: entry.size });
    }
    allEntries.sort((a, b) => a.accessTime - b.accessTime);

    for (const entry of allEntries) {
      if (this.totalUsedBytes + neededBytes <= max) break;
      await entry.pool._deleteEntryById(entry.id);
    }
  }
}

// ---- Browser cache settings (#708) ----
// Per browser, in localStorage, so the worklist and every viewer tab of this origin agree:
// - the content budget's ceiling (MB; default 4096, never below 1024). The default is 32768 (capped at
//   80% of the browser's quota) for a radiologist whose organization reads on the reading worklist
//   (#861): the worklist stores that default in `sb-cache-default-mb` (setReadingDefault below), so a
//   viewer page, which cannot tell, keeps the same ceiling. A size the user chose always wins;
// - "Clear on sign-out" (on unless set to "0") and the clear a sign-out left pending. js/utils.js
//   marks it on Logout from any page (same key names there), and the next page that loads this
//   file - the sign-in page right after logout, else the next worklist or viewer - runs it before
//   anything reads the cache (OPFSCacheManager.beforeInit, set at the end of this file).
const SB_CACHE_DEFAULT_MAX_MB = 4096;
const SB_CACHE_READING_DEFAULT_MAX_MB = 32768;
const SB_CACHE_MIN_MAX_MB = 1024;
function createBrowserCacheSettings(storage) {
  const KEYS = Object.freeze({
    maxMb: 'sb-cache-max-mb',
    defaultMb: 'sb-cache-default-mb',
    clearOnSignOut: 'sb-cache-clear-on-signout',
    clearPending: 'sb-cache-clear-pending',
  });
  const MB = 1024 * 1024;
  const read = (key) => {
    try {
      return storage ? storage.getItem(key) : null;
    } catch (_) {
      return null;
    }
  };
  const write = (key, value) => {
    try {
      if (!storage) return false;
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
      return true;
    } catch (_) {
      return false;
    }
  };
  const validMb = (raw) => {
    const mb = Number(raw);
    return raw != null && Number.isFinite(mb) && mb >= SB_CACHE_MIN_MAX_MB ? Math.round(mb) : null;
  };
  const defaultMb = () => validMb(read(KEYS.defaultMb)) || SB_CACHE_DEFAULT_MAX_MB;
  const maxMbFrom = (raw) => validMb(raw) || defaultMb();
  return {
    KEYS,
    maxBytes: () => maxMbFrom(read(KEYS.maxMb)) * MB,
    // The value another page wrote (its `storage` event).
    maxBytesFrom: (raw) => maxMbFrom(raw) * MB,
    setMaxBytes: (bytes) => write(KEYS.maxMb, String(Math.max(SB_CACHE_MIN_MAX_MB, Math.round(bytes / MB)))),
    // Whether the user chose a size (the Browser cache panel); the default then never applies.
    hasChosenMax: () => validMb(read(KEYS.maxMb)) != null,
    // The ceiling without a chosen size; null goes back to 4096.
    setDefaultMaxBytes: (bytes) => write(KEYS.defaultMb, bytes == null ? null : String(Math.max(SB_CACHE_MIN_MAX_MB, Math.round(bytes / MB)))),
    // 32768 MB for a radiologist (#861), at most 80% of the quota, never below the 4096 everyone gets. quota null
    // (the browser does not say): 4096.
    readingDefaultBytes: (quota) => {
      const cap = Number(quota) > 0 ? Math.floor((Number(quota) * 0.8) / MB) : 0;
      return Math.max(SB_CACHE_DEFAULT_MAX_MB, Math.min(SB_CACHE_READING_DEFAULT_MAX_MB, cap)) * MB;
    },
    clearOnSignOut: () => read(KEYS.clearOnSignOut) !== '0',
    setClearOnSignOut: (on) => write(KEYS.clearOnSignOut, on ? '1' : '0'),
    clearPending: () => read(KEYS.clearPending) === '1',
    setClearPending: (on) => write(KEYS.clearPending, on ? '1' : null),
  };
}

function sbLocalStorageOrNull() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch (_) {
    return null; // blocked storage throws on access
  }
}

const sbCacheSettings = createBrowserCacheSettings(sbLocalStorageOrNull());

// One shared 4096MB budget for the two "how much of this study's pixel data do I keep resident"
// pools - lossy JPEG frames (opfsCache) and lossless GPU volume/frame/stack textures
// (opfsVolumeCache). These two used to have independent, separately-sized budgets (500MB / 2048MB
// - see git history for the full story of each bump), but a fixed split is inherently a guess:
// a study with no MPR-eligible series never touches the texture pool's share at all while the
// frame pool alone can thrash, and vice versa for a texture-heavy study. Sharing one combined
// ceiling with real cross-pool LRU eviction (SharedCacheBudget above) lets whichever pool a given
// study actually stresses use as much of the 4096MB as it needs. Sized for "the client may want
// to hold multiple studies' worth of prefetched content resident at once," not just one.
//
// #708: the ceiling is a per-browser setting now (the worklist's Browser cache panel), 4096MB
// unless changed (32768MB by default for a reader, #861) - see createBrowserCacheSettings above.
const contentCacheBudget = new SharedCacheBudget(sbCacheSettings.maxBytes());

// opfsSubdir gives each pool its own OPFS directory (see OPFSCacheManager's own
// constructor/_resolveRoot doc) - both pools key by the same study/series/sop/frameIndex format,
// so without it, opfsVolumeCache's texture files would land in the exact same directory as these
// JPEG files and could get cross-read by _readFromOPFS's legacy .jpg fallback. The first
// constructor argument (maxSizeMB) is unused/ignored once budgetGroup is set - see
// OPFSCacheManager's own _effectiveUsedBytes/_effectiveMaxBytes.
// The local viewer (#1513, window.SB_MODE === 'local'): every pool is a MemoryCacheManager instead (nothing of a study is
// written to the browser's storage); the sizes are this page's memory: lossy renders, decoded textures (the WasmSource keeps
// its own compressed texture LRU too), thumbnails.
const SB_CACHE_MEMORY_ONLY = typeof window !== 'undefined' && window.SB_MODE === 'local';

const opfsCache = SB_CACHE_MEMORY_ONLY ? new MemoryCacheManager(256) : new OPFSCacheManager(0, { opfsSubdir: 'frames', budgetGroup: contentCacheBudget });

// GPU volume/large-frame texture payloads (js/viewer/gpu-volume-renderer.js) - own IndexedDB
// database/OPFS subtree (same collision-avoidance reasoning as opfsCache's own doc), sharing
// contentCacheBudget's combined 4096MB with opfsCache above instead of its own fixed slice.
const opfsVolumeCache = SB_CACHE_MEMORY_ONLY ? new MemoryCacheManager(1024) : new OPFSCacheManager(0, { dbName: 'SafebridgeVolumeCache', tableName: 'volumes', opfsSubdir: 'textures', budgetGroup: contentCacheBudget });

// Third pool, exclusively for thumbnails (js/viewer/study-store.js's own thumbnail get/set calls,
// StudyStore.THUMBNAIL_CACHE_FRAME_INDEX) - deliberately NOT part of contentCacheBudget above.
// Confirmed via direct testing that thumbnails sharing a budget with full-resolution lossy JPEG
// frames get evicted by them: a thumbnail is touched once (at initial study load) and then never
// again for the rest of the session, while the aggressive prefetch-queue design (this session's
// own background lossless/lossy queues) can legitimately write hundreds of full-res frames - each
// far larger than a thumbnail - across a large study, so by pure LRU recency a thumbnail is often
// the OLDEST-touched entry and the first evicted, even though it's tiny and should never need to
// be. That surfaced as "thumbnails are being re-fetched on reload" even though nothing ever
// explicitly purged them. Merging thumbnails into contentCacheBudget too would reintroduce
// exactly that: LRU alone doesn't know a thumbnail is small-and-essential vs. a frame being
// large-and-disposable, it only knows recency. A small dedicated reservation sidesteps the need
// for priority-aware eviction entirely, and costs nothing - 100MB is enormously generous for
// thumbnails alone (tens of KB each; even a study with hundreds of series stays well under this),
// so under normal use this budget is never actually approached.
const opfsThumbnailCache = SB_CACHE_MEMORY_ONLY ? new MemoryCacheManager(64) : new OPFSCacheManager(100, { dbName: 'SafebridgeThumbnailCache', tableName: 'thumbnails', opfsSubdir: 'thumbnails' });

// ---- One cache writer at a time (#680) ----
// The worklist (portal/index.html) and every viewer tab (portal/viewer.html) are the same origin,
// so they share the pools above. Rules (docs/multi-monitor-viewer.md, "Prefetch into the browser
// cache"):
// - every viewer page holds the Web Lock "sb-viewer-active" (shared) for its whole lifetime;
// - the study warmer (js/study-warmer.js) writes only while holding "sb-cache-warmer" (exclusive,
//   requested ifAvailable - so one page warms, the others skip), and on the worklist only while no
//   viewer holds "sb-viewer-active" - it re-checks before every task;
// - while a viewer is open, the worklist posts its warm list on the BroadcastChannel "sb-cache"
//   ({type:"warm", studies}) and the viewer warms them once its own queues are idle;
// - every write, delete, eviction or clear posts {type:"changed", pool, deltaBytes} (or
//   cleared:true) on the same channel; the other pages apply the delta, mark that pool's total stale
//   and re-read it from IndexedDB before their next write admission or eviction.
// Feature-detected: without Web Locks or BroadcastChannel `supported` is false, which turns warming
// off (isViewerActive() answers true, withWarmerLock() never runs its callback) - two writers must
// never happen by accident. The viewer itself is unaffected either way.
// A factory (env injected) so the logic runs under node:test with fakes; the page uses the
// SBCacheCoordination instance below.
function createCacheCoordination(env = {}) {
  const CHANNEL_NAME = 'sb-cache';
  const VIEWER_LOCK = 'sb-viewer-active';
  const WARMER_LOCK = 'sb-cache-warmer';
  const BroadcastChannelImpl = env.BroadcastChannel;
  const locks = env.locks;
  const supported = typeof BroadcastChannelImpl === 'function' && !!locks
    && typeof locks.request === 'function' && typeof locks.query === 'function';

  let channel = null;
  const pools = new Set();
  const warmListeners = new Set();
  let viewerHoldStarted = false;

  function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'changed') {
      for (const pool of pools) {
        if (pool.coordinationName === message.pool) pool.onExternalChange(message);
      }
    } else if (message.type === 'warm' && Array.isArray(message.studies)) {
      const studies = message.studies.filter((uid) => typeof uid === 'string' && uid);
      for (const listener of warmListeners) {
        try {
          listener(studies.slice());
        } catch (err) {
          console.warn('[cache] warm listener failed', err);
        }
      }
    }
  }

  // Opened lazily (first pool registered / first subscriber), so merely loading this file opens
  // nothing.
  function getChannel() {
    if (!supported) return null;
    if (!channel) {
      try {
        channel = new BroadcastChannelImpl(CHANNEL_NAME);
        channel.onmessage = (event) => handleMessage(event && event.data);
      } catch (err) {
        console.warn('[cache] BroadcastChannel unavailable', err);
        channel = null;
      }
    }
    return channel;
  }

  function post(message) {
    const ch = getChannel();
    if (!ch) return;
    try {
      ch.postMessage(message);
    } catch (err) {
      // Best effort: a lost notice only costs accuracy (see OPFSCacheManager._sizeNeedsRefresh).
    }
  }

  return {
    supported,
    VIEWER_LOCK,
    WARMER_LOCK,

    registerPool(pool) {
      pools.add(pool);
      getChannel();
    },

    postChanged(pool, deltaBytes, extra) {
      post({ type: 'changed', pool: pool.coordinationName, ...(Number.isFinite(deltaBytes) ? { deltaBytes } : {}), ...(extra || {}) });
    },

    // Viewer pages only: held until the page goes away (the browser releases it then).
    holdViewerActive() {
      if (!supported || viewerHoldStarted) return supported;
      viewerHoldStarted = true;
      locks.request(VIEWER_LOCK, { mode: 'shared' }, () => new Promise(() => {})).catch((err) => {
        viewerHoldStarted = false;
        console.warn('[cache] could not hold the viewer lock', err);
      });
      return true;
    },

    // True when any page of this origin holds (or waits for) the viewer lock. Unsupported or a
    // failed query answers true: the caller (the worklist warmer) then stays off.
    async isViewerActive() {
      if (!supported) return true;
      try {
        const state = await locks.query();
        return [...(state.held || []), ...(state.pending || [])].some((lock) => lock && lock.name === VIEWER_LOCK);
      } catch (err) {
        return true;
      }
    },

    // Runs fn() while holding the warmer lock; resolves false at once when another page holds it
    // (or locks are unsupported), true once fn() finished.
    async withWarmerLock(fn) {
      if (!supported) return false;
      return locks.request(WARMER_LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock) return false;
        await fn();
        return true;
      });
    },

    postWarm(studies) {
      const list = (studies || []).filter((uid) => typeof uid === 'string' && uid);
      if (list.length > 0) post({ type: 'warm', studies: list });
    },

    // Returns an unsubscribe function.
    onWarm(listener) {
      warmListeners.add(listener);
      getChannel();
      return () => warmListeners.delete(listener);
    },

    _handleMessage: handleMessage,
  };
}

const SBCacheCoordination = createCacheCoordination({
  BroadcastChannel: typeof BroadcastChannel === 'function' ? BroadcastChannel : undefined,
  locks: typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : undefined,
});

// ---- Contents, clear and size (#708: the worklist's Browser cache panel) ----

// Per-study totals from the pools' metadata rows: [{ studyUid, bytes, thumbnailBytes, entries,
// lastAccess }], most recently used first. Frame rows carry studyUid; texture rows (setEntry) only
// their key, which starts with it.
function summarizeCacheRows(contentRows, thumbnailRows) {
  const byStudy = new Map();
  const add = (row, thumbnail) => {
    const id = row && typeof row.id === 'string' ? row.id : '';
    const studyUid = (row && row.studyUid) || id.split('/')[0];
    if (!studyUid) return;
    let study = byStudy.get(studyUid);
    if (!study) {
      study = { studyUid, bytes: 0, thumbnailBytes: 0, entries: 0, lastAccess: 0 };
      byStudy.set(studyUid, study);
    }
    const size = Number(row.size) || 0;
    if (thumbnail) study.thumbnailBytes += size;
    else {
      study.bytes += size;
      study.entries += 1;
    }
    study.lastAccess = Math.max(study.lastAccess, Number(row.accessTime) || 0);
  };
  for (const row of contentRows || []) add(row, false);
  for (const row of thumbnailRows || []) add(row, true);
  return [...byStudy.values()].sort((a, b) => b.lastAccess - a.lastAccess);
}

// Storage v2 (#899): an instance replaced by a different copy keeps its SOP UID, and this cache is keyed by
// SOP, so its old pixels would still be served. Each study with a manifest has a version (render-server's
// `studyVersion`, its archive and manifest generations). This remembers the last one seen per study in
// this browser; a different one, or none remembered (cleared, or fallen off the end), means the study's
// entries can't be trusted. A study without a version is never touched. Storage failing reads as "none
// remembered", which at worst fetches a study again.
const SB_STUDY_VERSIONS_KEY = 'sb-study-versions';
const SB_STUDY_VERSIONS_MAX = 2000;

function createStudyVersionTracker(storage) {
  const read = () => {
    try {
      const parsed = JSON.parse(storage.getItem(SB_STUDY_VERSIONS_KEY));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  };
  return {
    // True when the study's cached entries must go. Remembers the version either way, newest last.
    changed(studyUid, version) {
      const known = read();
      const same = known[studyUid] === version;
      delete known[studyUid];
      known[studyUid] = version;
      for (const oldest of Object.keys(known).slice(0, Math.max(0, Object.keys(known).length - SB_STUDY_VERSIONS_MAX))) delete known[oldest];
      try {
        storage.setItem(SB_STUDY_VERSIONS_KEY, JSON.stringify(known));
      } catch (_) {
        // Next time it reads as not remembered.
      }
      return !same;
    },
  };
}

const sbBrowserCache = {
  settings: sbCacheSettings,
  studyVersions: createStudyVersionTracker(sbLocalStorageOrNull() || { getItem: () => null, setItem: () => {} }),
  minMaxBytes: SB_CACHE_MIN_MAX_MB * 1024 * 1024,
  contentPools: () => [opfsCache, opfsVolumeCache],
  allPools: () => [opfsCache, opfsVolumeCache, opfsThumbnailCache],

  supported() {
    return typeof navigator !== 'undefined' && !!navigator.storage && typeof navigator.storage.getDirectory === 'function'
      && typeof indexedDB !== 'undefined';
  },

  // { studies (summarizeCacheRows; a study with only thumbnails is listed too), contentBytes,
  //   maxBytes, thumbnailBytes, thumbnailMaxBytes }
  async contents() {
    const [frames, textures, thumbnails] = await Promise.all(this.allPools().map((pool) => pool.allRows()));
    const contentRows = frames.concat(textures);
    const sum = (rows) => rows.reduce((total, row) => total + (Number(row.size) || 0), 0);
    return {
      studies: summarizeCacheRows(contentRows, thumbnails),
      contentBytes: sum(contentRows),
      maxBytes: contentCacheBudget.effectiveMaxBytes,
      thumbnailBytes: sum(thumbnails),
      thumbnailMaxBytes: opfsThumbnailCache.maxSizeBytes,
    };
  },

  // What the browser allows this site ({quota, usage}) and whether it may evict the whole origin
  // under disk pressure (persisted false). Fields are null where the browser does not say.
  async storageInfo() {
    const out = { quota: null, usage: null, persisted: null };
    try {
      if (navigator.storage.estimate) Object.assign(out, await navigator.storage.estimate());
      if (navigator.storage.persisted) out.persisted = await navigator.storage.persisted();
    } catch (_) {
      // leave nulls
    }
    return out;
  },

  // Asks again (the worklist's init() asks once; Chrome grants it to sites the user engages with).
  async requestPersistence() {
    try {
      return navigator.storage.persist ? await navigator.storage.persist() : false;
    } catch (_) {
      return false;
    }
  },

  // Every pool's rows and files, then whatever else this origin keeps in OPFS (files from before
  // the pools had their own directories). The pools' own directories stay - an open viewer holds
  // handles to them. Other pages hear {changed, cleared} and zero their totals. One clear at a time
  // across the origin (see runPendingClear).
  clear() {
    return this._withClearLock(() => this._clearUnlocked());
  },

  // The clear a sign-out left pending, at most once: every page that loads this file while the
  // note is set calls this, and they queue on the lock - the first clears, the rest find the note
  // gone. Without the lock, a sign-in page cut off mid-clear by a quick sign-in left the note set,
  // and the worklist and each viewer window it opened then cleared at the same time, under a
  // viewer already reading and writing.
  runPendingClear() {
    return this._withClearLock(async () => {
      if (!this.settings.clearPending()) return;
      await this._clearUnlocked();
      this.settings.setClearPending(false);
    });
  },

  _withClearLock(fn) {
    const locks = typeof navigator !== 'undefined' && navigator.locks;
    return locks && typeof locks.request === 'function' ? locks.request('sb-cache-clear', fn) : fn();
  },

  async _clearUnlocked() {
    contentCacheBudget.resetQuotaLimit();
    for (const pool of this.allPools()) {
      pool.quotaLimitBytes = null;
      await pool._ensureHandles();
      await pool.clear();
      if (!pool.coordination && typeof SBCacheCoordination !== 'undefined') SBCacheCoordination.postChanged(pool, null, { cleared: true });
    }
    try {
      const origin = await navigator.storage.getDirectory();
      const keep = new Set(this.allPools().map((pool) => pool.opfsSubdir).filter(Boolean));
      const names = [];
      for await (const [name] of origin.entries()) if (!keep.has(name)) names.push(name);
      for (const name of names) await origin.removeEntry(name, { recursive: true }).catch(() => {});
    } catch (err) {
      console.warn('[cache] could not sweep the OPFS root', err);
    }
  },

  async removeStudy(studyUid) {
    let removed = 0;
    for (const pool of this.allPools()) removed += await pool.removeStudy(studyUid);
    return removed;
  },

  // Before a study's pixels are read (#899). If its entries can't be removed, this page stops using the
  // cache at all: a slower study, not an old image.
  async applyStudyVersion(studyUid, version) {
    if (!studyUid || !version || !this.supported() || !this.studyVersions.changed(studyUid, version)) return;
    try {
      await this.removeStudy(studyUid);
    } catch (err) {
      console.warn('[cache] could not drop an outdated study; not using the cache on this page', err);
      for (const pool of this.allPools()) pool.disableCache();
    }
  },

  // The worklist, once it knows whether this user reads on the reading worklist (#861): the larger
  // default for a reader (settings.readingDefaultBytes), 4096 otherwise. Every open page follows it
  // (storage event below); a size the user chose is untouched and still wins. Never evicts here: a
  // lower ceiling is reached by the next write's eviction. -> the ceiling now.
  async setReadingDefault(reading) {
    let bytes = null;
    if (reading) {
      const info = this.supported() ? await this.storageInfo() : { quota: null };
      bytes = this.settings.readingDefaultBytes(info.quota);
    }
    this.settings.setDefaultMaxBytes(bytes);
    contentCacheBudget.maxSizeBytes = this.settings.maxBytes();
    return contentCacheBudget.maxSizeBytes;
  },

  // New ceiling for this browser; every open page picks it up (storage event below). Lowering it
  // evicts down to it now, least recently used first.
  async setMaxBytes(bytes) {
    const target = Math.max(this.minMaxBytes, Math.round(bytes));
    this.settings.setMaxBytes(target);
    contentCacheBudget.maxSizeBytes = this.settings.maxBytes();
    contentCacheBudget.resetQuotaLimit();
    const pools = this.contentPools();
    for (const pool of pools) await pool._ensureHandles();
    await Promise.all(pools.map((pool) => pool._refreshSize()));
    await contentCacheBudget.evictUntilFits(0);
    return contentCacheBudget.maxSizeBytes;
  },
};

// Browser only: follow the ceiling other pages set, and run a clear a sign-out left pending.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !SB_CACHE_MEMORY_ONLY) {
  window.addEventListener('storage', (event) => {
    if (!event) return;
    if (event.key === sbCacheSettings.KEYS.maxMb) contentCacheBudget.maxSizeBytes = sbCacheSettings.maxBytesFrom(event.newValue);
    else if (event.key === sbCacheSettings.KEYS.defaultMb) contentCacheBudget.maxSizeBytes = sbCacheSettings.maxBytes();
  });
  if (sbCacheSettings.clearPending() && sbBrowserCache.supported()) {
    OPFSCacheManager.beforeInit = sbBrowserCache.runPendingClear()
      .catch((err) => console.warn('[cache] sign-out clear failed', err))
      .finally(() => { OPFSCacheManager.beforeInit = null; });
  }
}

// Node (test/cache-coordination.test.js); a no-op in the browser, where these are plain globals.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { OPFSCacheManager, MemoryCacheManager, SharedCacheBudget, isQuotaExceededError, createCacheCoordination, createBrowserCacheSettings, summarizeCacheRows, createStudyVersionTracker };
}
