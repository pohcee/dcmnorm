### Task 5: Frame index in the header pass, IndexedDB cache, the 1 GiB ceiling removed from opening

**Files:**
- Create: `viewer/src/core/index/frame-index-cache.js`, `viewer/test/frame-index-cache.test.js`
- Modify:
  - `viewer/src/core/index/file-index.js`:
    - `readFileHeader` uses `indexFrames` for Part 10, non-deflated files, and drops `encapsulatedComplete`;
    - `DEFAULT_MAX_IN_MEMORY_BYTES` → `WHOLE_READ_MAX_BYTES`, used only by the raw, deflated and no-Pixel-Data branches;
    - items carry `size` and `lastModified` from the provider's `FileEntry`;
    - `indexFiles` copies each header result's `frameIndex` onto the instance record it builds (beside `sop`,
      `series`, `frames`, `ts`, `metadata`). Any `readHeaders` caller then gets it, including phase 5's `addObjects`,
      which calls `indexFiles` directly.
  - `viewer/src/core/import/dicom.js`: add `factsFromMetadata(metadata)`, which returns exactly what `headerFacts(doc)`
    returns, from the flat `readJson` metadata.
  - `viewer/src/core/decode/decode-worker.js`, `header` op:
    - `cachedIndex` handling;
    - `window`;
    - `useOffsetTables` (default true);
    - `wholeReadMaxBytes` (`maxInMemoryBytes` is still accepted as an alias; `wholeReadMaxBytes` wins when both are
      given).
  - `viewer/src/core/decode/wasm-source.js`:
    - `_build`: look up and fill the cache around its own `readHeaders` (it does not attach `frameIndex`:
      `indexFiles` does);
    - `this.maxInMemoryBytes` stays as a property alias (getter/setter) of `this.wholeReadMaxBytes`;
    - count `stats.frameIndex = {cached, scanned}`;
    - the constructor option `frameIndexCache` (a `FrameIndexCache`, or `false`; default
      `createFrameIndexCache()` when `indexedDB` exists, else `false`).
  - `viewer/src/start.js` and `viewer/src/viewer/open-shell.js`: `DcmnormViewer.start({frameIndexCache})` is passed to
    `DVStudySource.wasm`.
  - Add `DcmnormViewer.clearFrameIndexCache(): Promise<void>`.
- Modify: `viewer/test/fixtures.mjs`:
  - `memEnv(wasm)` also accepts `{kind: "test-virtual", source}` readables: its `syncSource` returns `source`, and its
    `readWhole` throws `"whole read of a virtual file"`;
  - add `export function virtualNative({frames, rows, cols, bitsAllocated})`, a synthesizing `{size, read}` like Task
    3's `virtualEncapsulated`.
- Test: `viewer/test/local-file-index.test.js`, `viewer/test/local-wasm-source.test.js`

**Interfaces:**
- Consumes: `wasm.indexFrames` (Task 3); `F.virtualEncapsulated` (Task 3).
- Produces: `frameIndexKey`, `createFrameIndexCache`, `memoryBackend()`, `idbBackend({indexedDB, dbName: "dcmnorm-viewer",
  store: "frame-index"})` (signatures in "Interfaces for later phases").
  - Backends implement `{get, put, delete, clear, keys}`, all returning Promises.
  - The cache swallows backend errors (logs one `console.warn` per session) and behaves as a miss.
  - Above `maxEntries` (default 5000) it deletes the least recently used 10%.
- Produces:
  - header results with `frameIndex` / `frameIndexFrom`;
  - instance records `{id, path, readable, size, sop, series, frames, ts, metadata, frameIndex}` (`sop` and `series`
    as today; phase 5 relies on them);
  - the header op message `{items, window?, useOffsetTables?, ignoreCache?, wholeReadMaxBytes?}`. `ignoreCache` means
    the page sends no `cachedIndex` and replaces the cache entry afterwards; Task 7 uses it to re-index.
- `frameIndexKey`:
  - SHA-256 hex (`crypto.subtle`) of `JSON.stringify([1, wasmVersion, path, size, lastModified])`;
  - `null` when `lastModified` isn't a positive finite number (spooled archive entries are never cached).

- [ ] **Step 1: Failing tests:**
  - `frame-index-cache.test.js`:
    - `key is a hash and never contains the path`: the key matches `/^[0-9a-f]{64}$/`;
    - `no key without lastModified`;
    - `round trip and LRU eviction` (memoryBackend, maxEntries 10, 12 puts → 10 left, the 2 oldest gone);
    - `backend errors are misses` (a backend whose methods reject).
  - `local-file-index.test.js`:
    - `factsFromMetadata equals headerFacts` on every fixture file;
    - `truncated encapsulated file is listed unreadable` (an HTJ2K transcode cut 10 bytes into its last fragment →
      `reason "truncated"`);
    - `the header pass carries a frame index` (3 spans for the multi-frame MR; `frameIndexFrom "scan"`).
  - `local-wasm-source.test.js`:
    - `second open hits the cache`: two `createWasmSource` over the same `MemFile`s, sharing a `memoryBackend` cache →
      `stats.frameIndex` `{cached: 0, scanned: n}` then `{cached: n, scanned: 0}`, and identical metadata;
    - `stale cache entry is re-indexed`: put a cached index whose `pixelDataOffset` is off by 2 → `scanned` counts it,
      and the cache entry is replaced.
  - `no ceiling on opening`:
    - a provider yielding one `{kind: "test-virtual", source: F.virtualNative({frames: 3072, rows: 1024, cols: 1024,
      bitsAllocated: 8})}` readable (3 GiB);
    - → indexed as `dicom`, 3,072 spans, `readWhole` never called, no `too_big`.
  - `header op honours useOffsetTables false`: a BOT-carrying HTJ2K transcode → `frameIndex.method === "scan"`.
  - `indexFiles attaches frameIndex for any readHeaders`: `indexFiles(provider, {readHeaders})` called directly (no
    WasmSource) → every image instance has `frameIndex`.
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
  - The worker's header path for a Part 10, non-deflated file:
    1. If `cachedIndex` is given, check that `read(pixelDataOffset, 4)` is `E0 7F 10 00`. If so, use it.
    2. Otherwise run `indexFrames(source, {window, useOffsetTables})`.
    3. Then `readJson` for metadata: of `index.header` after a scan (no second read), or of
       `source.read(0, pixelDataOffset)` after a cache hit.
    4. `complete == false` → `unreadable("truncated")`.
  - The page `put`s only complete indexes with spans.
  - The tag check catches nothing for native files, whose Pixel Data never moves; their stale-cache detection is
    size + mtime only (accepted, and noted in the code).
- [ ] **Step 4:** `npm test` PASS; `npm run test:ui` PASS (unchanged specs).
- [ ] **Step 5: Commit** `feat(viewer): frame index in the header pass, IndexedDB frame-index cache, no size ceiling on open`.

