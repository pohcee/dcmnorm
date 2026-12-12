### Task 4: Saved objects appear at once: `addObjects` on the source, metadata reload in the store

**Files:**
- Modify `viewer/src/core/decode/wasm-source.js`:
  - add `"addObjects"` to `LOCAL_CAPABILITIES`;
  - hoist the `readHeaders` closure out of `_build` into a `this._readHeaders(items)` method, which `_build` now calls
    (F1);
  - add `addObjects(objects)` and a private `_mergeIndex(studyUid, index)`.
  - This is the phase-3 rebase point: whichever phase lands second re-applies these.
- Modify `viewer/src/viewer/study-store.js`: `reloadStudyMetadata(studyUid)`.
- Modify `viewer/src/viewer/viewer-main.js`: on `dv:study-metadata-changed`, re-render only that study's series panel
  (through the existing series-panel render path). Hydration hooks are added by Tasks 6a and 7, not here (F13).
- Modify `viewer/src/viewer/study-source.js`: document `addObjects` as an optional source method gated on
  `can("addObjects")`.
- Test: `viewer/test/add-objects.test.js`.

**Interfaces:**
- Produces: `source.addObjects(objects: StoredObject[]) -> Promise<{added: string[]}>` (F1):
  - It indexes `new Blob([obj.bytes])` entries with `indexFiles(new FileListProvider(files), {readHeaders: (items) =>
    this._readHeaders(items)})`.
  - Before merging, every new item's id is re-keyed `added-<n>-<id>`, with `n` a per-source counter, and its path
    likewise. The new run's ids `"0"`, `"1"`, … therefore can't collide with the open index's file ids or `files` map keys.
  - A SOP already present in the study is skipped, so a re-add is a no-op.
  - It merges the instances (and any new series) into the open patient's study, and drops `_loaded.get(studyUid)` so the
    next `studies.metadata` rebuilds.
  - An object of another patient or study is skipped.
- Produces: `StudyStore.reloadStudyMetadata(studyUid) -> Promise<entry>`.
  - It re-requests `studies.metadata` and updates the same entry object in place (`metadata`, `seriesList`).
  - It then dispatches `document` `CustomEvent("dv:study-metadata-changed", {detail: {studyInstanceUID}})`.
  - It does not reset selections or textures.

- [ ] **Step 1: Failing tests** `add-objects.test.js`, with WasmSource over `makeLocalFixtures` in node as
  `local-wasm-source.test.js` does:
  - `adds a saved object`:
    - build a minimal GSPS with `DVObjects` (`baseDataset` + ContentLabel, marker) for study A1, then
      `await source.addObjects([obj])`;
    - `studies.metadata` for A1 now lists the GSPS SOP in a series with the object's seriesUid;
    - the CT instances are unchanged.
  - `no id collision`: after the add, an `imageTexture` request for the first CT instance and a `studies.metadata` read of
    the added instance both succeed. The CT decodes its own bytes, not the added object's.
  - `re-add is a no-op`: the same object again gives `added: []` and the same instance count.
  - `other study skipped`: a study-B1 object adds nothing to A1, and `added` is `[]`.
  - `reloadStudyMetadata` with a fake source and a fake `document`:
    - the entry object is the same identity before and after;
    - `entry.metadata` is the new one;
    - one `dv:study-metadata-changed` event fires with `studyInstanceUID`.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): saved objects join the open study (source.addObjects, metadata reload)`.

