### Task 7: Key images as KOS (port of `SBR:kos.js`) and `KeyImages.fromMetadata`

**Files:**
- Create: `viewer/src/core/objects/kos.js`, a port of `buildKos` without the report, version, `derivedUid` or
  `referencedRequest(study, procedure)` report paths. `referencedRequest` keeps the accession number only.
- Modify `viewer/src/viewer/key-images.js`:
  - `fromMetadata(metadata, user, {latestOwn = globalThis.DVObjects.latestOwn} = {}) -> {items: ref[], title, kosSop} |
    null` (pure, F8);
  - `KeyImages.restore(metadata, user)`, which applies `fromMetadata` with `setItems`, `setTitle` and `setStored`.
- Modify `viewer/src/viewer/viewer-main.js` (F14):
  - `startViewer` builds `clientConfig = {...VIEWER_CLIENT_CONFIG, Permissions: [...VIEWER_CLIENT_CONFIG.Permissions,
    ...(sink && sink.capabilities.has("kos") ? ["study.key_images"] : [])]}`;
  - the frozen `VIEWER_CLIENT_CONFIG` constant is unchanged, and a host-set `clientConfig` is kept as before;
  - without that permission, key images stay hidden as today.
- Modify `viewer/src/viewer/study-save.js`: the `keyImages` part.
  - Its init (after `KeyImages.init`, Task 6a order) restores key images from the draft. With no key images in the
    draft, it waits for `entry.loadPromise` and calls `KeyImages.restore(metadata, user)`.
  - It calls that again on `dv:study-metadata-changed` when the part isn't dirty.
- Test: `viewer/test/objects-kos.test.js`; additions to `write-path.spec.js`.

**Interfaces:**
- Consumes: Task 1 `latestOwn`, `seriesUidFor`; Task 6a `register(part)` / `ctx`.
- Produces: `buildKos({facts, metadata, title, references, extraSeries?, by, user, supersedes, now?}) -> {kind: "kos",
  dataset, sopInstanceUid, seriesInstanceUid}`.
  - The series comes from `seriesUidFor(metadata, "kos") || randomUid()`.
  - The marker is `{set: "kos"}`.
  - The tombstone is `references: []` with the replaced KOS in `extraSeries` (a COMPOSITE item) and the marker
    `empty: true`.
- Produces: the `keyImages` save part:
  - its `dirty()` is `{savable: items or title differ from the last stored KOS}`;
  - its `supersedes` is `latestOwn(metadata, user, "kos")` sops;
  - `onStored` calls `KeyImages.setStored({"sop:frame": kosSop})`.
- `fromMetadata` takes `latestOwn(metadata, user, "kos")[0]` (newest by marker `savedAt`, either creator). It reads that
  KOS's IMAGE items from `ContentSequence` in the instance metadata, the way the study-store KOS rule reads them, and the
  title from `ConceptNameCodeSequence`.

- [ ] **Step 1: Failing tests:**
  - `objects-kos.test.js`:
    - `round trip`: two CT images plus MR frame 3, title 113004 "For Teaching" → `addObjects` → `fromMetadata(metadata,
      "ana")` gives the three refs (the MR with `frame: 3`) and title value `113004`.
    - `readJson` shows template `2010`, an observer PNAME `Ana`, and an evidence sequence with two series.
    - `tombstone hides the old note`: `fromMetadata` is then `null`.
    - `another user's KOS isn't restored as mine`.
    - `permission follows the sink`: the `clientConfig` builder (exported for tests as `viewerClientConfig(sink)`)
      gives `study.key_images` only for a sink whose `capabilities.has("kos")`, and `VIEWER_CLIENT_CONFIG` stays frozen
      and unchanged.
  - `write-path.spec.js` `key image saves as KOS and comes back`: press `K` on the CT → Save → after reopen, the Key images
    strip shows one tile with the stored tick.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): key images saved as KOS and restored from the study's files`.

