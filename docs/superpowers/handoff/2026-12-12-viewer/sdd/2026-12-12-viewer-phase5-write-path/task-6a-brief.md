### Task 6a: Save controller (no UI): parts, drafts, measurement save and re-read

**Files:**
- Create: `viewer/src/viewer/study-save.js`, global `DVStudySave`, a classic script.
- Modify:
  - `viewer/app/index.html`: `<script src="../src/viewer/study-save.js">` after `key-images.js` and `findings-panel.js`
    (F14b).
  - `viewer/src/viewer/measurement-save.js`: export `ownRecords()`, add the pure `planSeriesSave(own, storedOwn)`, and call
    `hydrate` from `study-save.js`.
  - `viewer/src/viewer/viewer-main.js` `initStudyTools()`: `DVStudySave.init(...)` after `KeyImages.init` and
    `DVFindingsPanel.init`, only when `DcmnormViewer.sink()` is non-null (F14).
- Test: `viewer/test/study-save.test.js`.

**Interfaces:**
- Consumes:
  - `DVObjects` (Tasks 1 and 5: `initObjects`, `encodeObject`, `latestOwn`, `planMeasurementGsps`, the `SeriesPlan` type);
  - `DcmnormViewer.sink()` / `identity()`, `DVIdentity.ensure`, `DVHooks.add` (Task 3);
  - `source.addObjects`, `studyStore.reloadStudyMetadata`, the `dv:study-metadata-changed` event (Task 4).
- Produces: `DVMeasurementSave.ownRecords() -> record[]` (the user's own store records; `workspaceRecords()` maps these).
- Produces: `DVMeasurementSave.planSeriesSave(own: record[], storedOwn: [{sop, series, ids: string[], images:
  EmptyImage[]}]) -> {plan: SeriesPlan, unsavable: {id, reason}[]}`. The `SeriesPlan` is exactly Task 5's type.
  - Series S is in `plan` when an own image-space, GSPS-able record in S has `gsps == null`, or when the id set of S's
    stored own GSPS differs from the current own GSPS-able ids in S.
  - `measurementGspsSkip` failures go to `unsavable` and never into `plan` (F6).
  - `storedOwn` comes from `DVObjects.latestOwn(metadata, user, "gsps:")`: the ids from `records.measurements`, the images
    from the GSPS's referenced images.
- Produces `DVStudySave`:
  - `init({studyUid, studyStore, grid, source, sink, identity}) -> boolean`.
  - `state() -> {dirty: {measurements: number, keyImages: boolean, report: boolean}, unsavable: number, saving: boolean,
    lastError: {kind, error} | null, downloadFallback: boolean}`.
    - `dirty.measurements` counts savable-unsaved plus unsavable records: this is the badge number.
  - `save({only?: string[]}) -> Promise<{stored, failed, skipped}>` (F12).
    - `only` limits the run to the named parts.
    - Concurrent calls share the run in progress, then run once more only if a part still has **savable** dirt, so
      unsavable records can never loop (F6).
    - It awaits `DVObjects.initObjects()` once before building (F9).
  - `storeObjects(objects, {supersedes}) -> Promise<result>`: for one-off actions (SC, REG). It also awaits `initObjects`,
    adds what was stored to the source, and reloads the metadata.
  - `downloadInstead() -> Promise<result>`: re-runs the last failed objects through a new `DownloadSink`.
  - `register(part)`, where `part = {name, dirty(): {savable: boolean | number, unsavable?: number}, build(ctx) ->
    {objects, skipped, onStored(result)}, draft(): unknown, restore(draft)}`.
    - This task adds the `measurements` part. Task 7 adds `keyImages`, and Task 12 adds `report`.
    - `ctx = {facts, metadata, user, by, now, saveId}`.
- Behaviour:
  - **Drafts:** `DVHooks.add("onMeasurementsChanged" | "onKeyImagesChanged", …)` plus parts' own change events debounce
    500 ms into `sink.saveDraft(studyUid, {v: 1, parts: {name: draft}})`.
    - A `DV_DRAFT_TOO_LARGE` rejection is shown on the status line ("Unsaved work is too large to keep as a draft; save it
      to the study") and the in-memory state is kept. It is never swallowed (F10).
    - On init, `loadDraft` → each part's `restore`.
    - A successful save that leaves no savable and no unsavable dirt calls `saveDraft(uid, null)`. Otherwise the draft is
      rewritten without the saved parts.
  - **Hydration:** `DVMeasurementSave.hydrate({me: user, knownSops: draft ? draft knownSops : [], keepOwn: !!draft})` once
    `entry.loadPromise` resolves at init, and again on every `dv:study-metadata-changed` (F13).
  - **Order of a save:** `DVIdentity.ensure` → `initObjects` → build the selected parts →
    `sink.store(objects, {supersedes: all marker supersedes})`. Then:
    - `DVMeasurementSave.applyStored({id: sop})` only for series whose object was stored;
    - `source.addObjects(stored objects)` when `source.can("addObjects")`, then `reloadStudyMetadata`.
  - **Failures:**
    - A failed object leaves its records unsaved (`gsps` stays null).
    - Because markers live inside the new object, a failed object can't supersede anything.
    - The status text says what happened, for example "Saved 2 objects; 3 measurements not saved (MPR or colour images);
      1 failed (permission)".
    - `lastError.kind` is the failed object's kind. `downloadFallback` becomes true when a `directory` sink failed.

- [ ] **Step 1: Failing tests** `study-save.test.js`, with node and fake sink, store, source and identity objects:
  - `planSeriesSave`: an unsaved record → in plan; all saved with the same ids → empty plan; a stored id removed → in plan
    with `supersedesSops` = that GSPS and `emptyImages` from it; an MPR record → `unsavable`.
  - `two saves at once make one set`: `save()` twice before the fake sink resolves → `sink.store` is called once with one
    object per planned series.
  - `skipped stay in the draft and don't loop`: only an MPR record and a US record →
    - `sink.store` is called **zero** times, and `save()` resolves;
    - `skipped.length === 2`, and both are still in the draft `saveDraft` received;
    - `state().dirty.measurements === 2` and `state().unsavable === 2`;
    - the status text matches `/2 measurements not saved/`.
  - `partial failure`: the sink fails the CT GSPS and stores the MR one. Only the MR records get `gsps`; the draft is
    kept; `lastError.kind === "gsps"`.
  - `permission denied on a directory sink`: every object fails with `"permission"`; `downloadFallback === true`; and
    `downloadInstead()` passes the same objects to a DownloadSink.
  - `draft too large is surfaced`: `saveDraft` rejects with `DV_DRAFT_TOO_LARGE` → the status text matches
    `/too large to keep as a draft/`, and the records are unchanged.
  - `only`: with dirty measurements and a dirty fake `report` part, `save({only: ["report"]})` builds only the report
    part.
  - `wasm initialised once`: two saves call `initObjects` once.
  - `identity cancelled`: nothing is stored, and the draft is unchanged.
- [ ] **Step 2:** `node --test test/study-save.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): save controller: measurement GSPS through the sink, drafts, re-read as editable`.

