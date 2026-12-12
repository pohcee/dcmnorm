# Task 5 report: frame index in the header pass, IndexedDB frame-index cache, no ceiling on open

Status: DONE_WITH_CONCERNS (minor; see Concerns). Commit 74775a4 (base 409ed6e).

## What changed
- `viewer/src/core/index/frame-index-cache.js` (new):
  - `frameIndexKey(entry, wasmVersion)`: SHA-256 hex (crypto.subtle) of `JSON.stringify([1, wasmVersion, path, size, lastModified])`; null when lastModified is not a positive finite number, or when there is no WebCrypto.
  - `createFrameIndexCache({backend, maxEntries = 5000})`, `memoryBackend()` (structuredClone in/out, as IDB does), `idbBackend({indexedDB, dbName: "dcmnorm-viewer", store: "frame-index"})`.
  - Records are `{usedAt, value}`. `put` whitelists `value` to CACHED_FIELDS (and the pixel/values sub-fields), so header bytes, metadata and paths can never be stored, whatever the caller passes.
  - LRU: past maxEntries it deletes `max(count - max, ceil(10% of max))` least recently used. A hit refreshes `usedAt` at most once a minute, so a hit is not a write each time.
  - Backend errors are swallowed: one console.warn per cache, then treated as a miss.
  - Also: `toCachedFrameIndex`, `isCacheable`, `clearDefaultFrameIndexCache`. It registers `globalThis.DVFrameIndexCache`.
- `file-index.js`:
  - `DEFAULT_MAX_IN_MEMORY_BYTES` is renamed `WHOLE_READ_MAX_BYTES`. New `wholeReadLimit(opts)`: `wholeReadMaxBytes` wins, then `maxInMemoryBytes`, then 1 GiB.
  - `readFileHeader`, for a Part 10, non-deflated file:
    - uses the `cachedIndex` if the Pixel Data tag is at its `pixelDataOffset` (the big-endian TS is checked as 7F E0 00 10); otherwise runs `indexFrames(source, {window, useOffsetTables})`;
    - `complete == false` → `truncated`;
    - metadata = `readJson(index.header)` after a scan, or `readJson(read(0, pixelDataOffset))` after a cache hit, plus `PixelData` BulkDataURI. For encapsulated files the length is `valueLength - 8`, which equals readJson's own.
    - facts = `factsFromMetadata`, so the header is parsed once.
    - Error mapping: DV_FRAMES_IO → unreadable; DV_FRAMES_IMPOSSIBLE → unparseable; otherwise TRUNCATED_RE → truncated, else unparseable (same messages as datasetRead, checked). DV_FRAME_ARGUMENT is rethrown.
  - `encapsulatedComplete` is removed.
  - Files with no File Meta, deflated files and files with no Pixel Data are read whole, bounded by `wholeReadMaxBytes` (`too_big` past it). A file with no Pixel Data falls through from `indexFrames` (`pixelDataOffset -1`).
  - Kept: files with Pixel Data ≤ 1024 bytes are still read whole, so readJson's InlineBinary matches the whole-file metadata (only when the file is under the bound).
  - Results carry `frameIndex` (a CachedFrameIndex, or null for whole-read files) and `frameIndexFrom` ("cache" | "scan" | null). An index with `spans: null` (e.g. the MPEG-2 fixture, `fragments_ambiguous`) is still returned, because it carries `unsupported`.
  - `indexFiles`: items carry `size` and `lastModified` from the FileEntry; instance records gain `frameIndex`.
- `dicom.js`: added `factsFromMetadata(metadata)`. `spliceable` = metadata has PixelData.
- `decode-worker.js`:
  - The `header` op takes `{window, useOffsetTables, ignoreCache, wholeReadMaxBytes}`, with `maxInMemoryBytes` as an alias.
  - **New `version` op → `{wasmVersion}`.** The page needs the workers' dcmnorm-wasm version for the cache key and has no wasm of its own. Not in the brief.
- `wasm-source.js`:
  - New option `frameIndexCache`: a FrameIndexCache, or `false`. Default: `createFrameIndexCache()` where `indexedDB` exists, else off.
  - `wholeReadMaxBytes`, with `maxInMemoryBytes` as a getter/setter alias.
  - `stats.frameIndex = {cached, scanned}`.
  - New `_readHeaders(items, {useOffsetTables, ignoreCache})` replaces `_build`'s inline readHeaders. Task 7's re-index can call it with `ignoreCache`.
    - It looks up each key and sends `cachedIndex`.
    - It `put`s scanned indexes that are complete and have spans.
    - It deletes a key whose re-scan isn't cacheable when a cached index was sent, or with ignoreCache.
  - The header comment no longer says "nothing written to IndexedDB".
- `start.js`:
  - `start({frameIndexCache})` → `DVLocalShell.open`.
  - New `DcmnormViewer.clearFrameIndexCache()`: clears the default IDB store and the session's own cache if the host gave one. Never rejects.
- `open-shell.js`: a small `wasmOptions(opts, base)` helper passes `frameIndexCache` to `DVStudySource.wasm` when given. These are localised one-line call-site changes, kept small for the phase 5 merge.
- `test/fixtures.mjs`:
  - `memEnv` accepts `{kind: "test-virtual", source}`: `syncSource` returns `source`, and `readWhole` throws "whole read of a virtual file".
  - New `virtualNative({frames, rows, cols, bitsAllocated})` with synthetic UIDs and patient.

## Tests
- RED (before implementation): 13 failing. These were all 5 in frame-index-cache, plus factsFromMetadata, header-pass frame index, indexFiles attaches, no ceiling, second open, stale, useOffsetTables false, and the alias test.
  - `truncated encapsulated file is listed unreadable` already passed: the old `encapsulatedComplete` covered it. It stays as a regression guard.
- GREEN: `npm test` 101/101. `npm run test:ui` 15/15. Built site (`build-site` + `DV_UITEST_SITE`) 15/15; the closure picks up frame-index-cache.js automatically.
- Privacy tests:
  - frame-index-cache.test: a put with header/metadata/path fields stores none of them.
  - local-wasm-source "second open hits the cache" inspects every stored record. It checks that the record keys are exactly `{usedAt, value}`, that the value keys are exactly the CachedFrameIndex fields, that each key is 64 hex characters, and that none of these strings appear: SYNTHETIC / SYN-A / SYN-B / ACC-LOCAL / birth date / study UID root / "DISC" / description.
- One-off Playwright check in Chromium, with real module workers and the real IndexedDB, run then deleted (not committed):
  - first open {cached 0, scanned 20};
  - second open {cached 19, scanned 1} — the uncacheable MPEG-2 fixture;
  - after `DcmnormViewer.clearFrameIndexCache()`, {cached 0, scanned 20};
  - the stored records contain no PHI strings.

## Decisions / deviations
- Added the `version` worker op, for the cache key. If it fails, the cache is skipped for that source.
- The "second open hits the cache" and "stale" tests use the fixture files without the video. Video indexes are `fragments_ambiguous` and are never cached by design, so a second open always rescans them.
- The tag check uses the cached `pixel.transferSyntaxUid` to pick the big-endian tag bytes.

## Concerns (minor)
- The key uses `wasm.version()` (the crate version, 0.26.0). An index_frames change without a version bump would keep old entries. The Pixel Data tag check guards encapsulated files; native files rely on size + mtime, as the brief accepts and the code notes.
- An encapsulated file with no BOT item at all comes back from Rust with `complete: false`, so it is now listed `truncated`. The old code could have opened it. This is malformed data and rare.
- docs/viewer.md ("Nothing about the study is stored", the host API) is not updated here; the plan's docs task does that.
- `stats.wholeReads` and `wholeRead: true` on header results are not added; the brief doesn't ask for them, and the global constraints place them with the later frame tasks.

## Fix round 1 (commit d889d9e)

1. **Cache I/O off the open path** (frame-index-cache.js, wasm-source.js `_readHeaders`).
   - All lookups for one header pass are one `getMany`: a single readonly transaction.
   - Recency touches (at most once a minute per record) and the scanned indexes go through one `putMany` readwrite transaction per call.
   - Those writes are chained in the background, and `ready` does not wait for them. `cache.idle()` waits for them (used by tests and the bench).
   - Eviction runs after the write, in the background: `count()`, then `deleteOldest(n)` with a cursor over a new `usedAt` index. No N gets.
   - Backends may implement `getMany`, `putMany`, `count`, `deleteOldest` and `salt`. The cache falls back to `get`/`put`/`keys` when a backend lacks them.
2. **Staleness guard on a hit** (file-index.js). The checks are `cachedStructureHolds` and `cachedMatchesHeader`.
   - `version === 1`.
   - The Pixel Data element at `pixelDataOffset`: its tag, and its declared length equal to `valueLength` (native) or 0xFFFFFFFF (encapsulated). Big-endian is honoured.
   - For encapsulated files, FE FF 00 E0 at `spans[0]`.
   - Then the header's readJson, which is read anyway and reused as the metadata, is compared on Rows, Columns, BitsAllocated, BitsStored, PixelRepresentation, SamplesPerPixel, PhotometricInterpretation, TransferSyntaxUID and NumberOfFrames.
   - RescaleSlope/Intercept are compared against frame 0's values, except for enhanced objects (functional groups) and objects with a Modality LUT.
   - Any mismatch → rescan, and the page replaces the entry.
3. **`indexedDB` detection** goes through `availableIndexedDB()` (try/catch → null), both in the WasmSource constructor and in `idbBackend`'s default. `factory.open` throwing → rejected → a miss.
4. **Per-profile salt**: 32 random bytes in its own `meta` store of the same DB.
   - It is read, or made, in one readwrite transaction, so two tabs agree on one salt.
   - The key hashes `[1, wasmVersion, path, size, lastModified, saltHex]`.
   - No salt (storage refused) → no keys → no cache.
   - `clear()` also drops the salt.
5. A Pixel Data value with no leading item (complete false, fragments 0, unsupported set) is listed as `unparseable`.
6. `openAt`: when `onsuccess` arrives after `onblocked` has already rejected, the late connection is closed.
7. and 8. **indexFrames refusals take the old header path.** Any indexFrames error other than IO or bad arguments (IMPOSSIBLE, INVALID) now returns to the pre-phase header path, restored verbatim, `encapsulatedComplete` included and used only there.
   - DV_FRAMES_IMPOSSIBLE files are listed again, with `frameIndex: null`. Frame 0 exports, as checked with exportFrameTexture.
   - Verified: a private TS UID is rejected by `datasetRead` as well, with "unsupported transfer syntax". It was `unparseable` before this phase and still is. A test pins this.
9. docs/viewer.md is not touched. **For the docs task:** the cache stores offsets and layout plus a last-used time (`usedAt`), and the keys are salted SHA-256 hashes (the salt is kept in the same IndexedDB database).

### Tests (RED → GREEN)
- RED with the old modules, swapped back via `git stash push -- <file>`:
  - file-index (3 fail): stale index edited in place; no leading item; files indexFrames refuses.
  - cache/source (6 fail): LRU/idle; salted keys; batched reads; second open; stale; throwing `indexedDB` getter.
- New tests:
  - every repo `test/files/*.dcm` whose fresh index is cacheable is a cache hit (≥ 20 files), so there are no needless rescans;
  - each mismatch kind: 14 field mutations, plus in-place same-size edits of Rows, NumberOfFrames and RescaleSlope, plus encapsulated first-span and length checks;
  - no leading item → unparseable;
  - IMPOSSIBLE → listed, and private TS → unparseable;
  - salted keys differ across two fresh backends;
  - one batched read;
  - a throwing `indexedDB` getter → opens with no cache.
- GREEN:
  - `npm test`: `# tests 108 / # pass 108 / # fail 0`.
  - `npm run test:ui`: `15 passed (12.9s)`.
  - `node scripts/build-site.mjs --out dist/site && DV_UITEST_SITE=dist/site npm run test:ui`: `15 passed (15.2s)`.
- One-off Chromium check of `idbBackend`, not committed: maxEntries 10 with 12 puts → count 10, the 2 oldest gone; the salt is 32 bytes and the same across two backends on the same DB; `clear()` → 0.

### Bench: 2000 small files (32x32 CT), Chromium, real module workers + IndexedDB
Harness: a scratch Playwright spec (not committed). It opens a `webkitdirectory` input with `createWasmSource({provider})` and times until `ready`. `flush` is `cache.idle()` after `ready`. Runs are in order: off, first, second, off, second.

| run | before fix (74775a4) | after fix, run A | after fix, run B (machine busier) |
|---|---|---|---|
| cache off | 796 / 868 ms | 777 / 689 ms | 1598 / 1165 ms |
| first open (cold cache) | **6922 ms** | 700 ms (+33 ms flush, after ready) | 1518 ms (+60 ms flush) |
| second open (warm cache) | 774 / 734 ms | 677 / 638 ms | 1219 / 1058 ms |

The first open now costs the same as running with the cache off, and its writes land within tens of ms after `ready`. For small native files the scan is cheap, so a warm cache saves only ~5–10%. The cache pays off on large encapsulated files, where the scan reads fragments.
