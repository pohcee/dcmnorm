# Task 6a report: save controller (no UI)

**Status:** DONE_WITH_CONCERNS
**Commit:** 4152bb7 `feat(viewer): save controller: measurement GSPS through the sink, drafts, re-read as editable` (base 793e97b)

## What was done

- **New `viewer/src/viewer/study-save.js`** (global `DVStudySave`, a classic script with a `module.exports` guard).
  - API: `init`, `ready`, `state`, `save({only})`, `storeObjects`, `downloadInstead`, `register`, `part(name)`, `changed`, `flushDraft`, `close` and `isActive`.
  - It registers the built-in `measurements` part.
  - Dependencies are globals in the page. Tests inject them through `init({deps: {objects, measurementSave, identityApi, hooks, DownloadSink, doc, debounceMs}})`.
  - `init` also takes `setStatus`; viewer-main passes `setStatusText`.
  - `state()` has the brief's shape plus a `status` field that holds the last status text.
- **`measurement-save.js`:**
  - exports `ownRecords()` and `sopIndex`;
  - adds the pure `planSeriesSave(own, storedOwn, {metadataFor, skip})`, which returns `{plan, unsavable, pending}`;
  - adds `storedOwnFrom(latestOwn(...), {metadataFor})`, which builds storedOwn as `[{sop, series, ids, images}]`;
  - updates the header doc.
- **MUST-FIX: `common.js latestOwn`** now returns every object of the newest save per set.
  - An object belongs to that save when it has the same marker `savedAt` and the same records `saveId`.
  - Objects without a `saveId` are never grouped, so the old tie rule and its tests still hold.
  - If the newest object is a tombstone, the set has no entry. Superseded objects are left out one by one.
- **Carried Task 5 item: an entry whose measurements are all skipped but which has `supersedesSops`.** `gsps.js planMeasurementGsps` now writes a tombstone over `emptyImages` and reports the skipped measurements.
  - SafeBridge's workspace did the same: `planMeasurements` decided on storable measurements only, and wrote a tombstone when none were left.
  - The skipped records stay in the draft, marked unsavable.
  - `planSeriesSave` already filters skips out before planning, so the builder only meets this case through a direct caller. Either way the old GSPS never stays visible without a report.
- **`viewer-main.js initStudyTools()`:**
  - calls `DVStudySave.init(...)` after KeyImages, FindingsPanel and DVMeasurementSave are initialised, and only when `DcmnormViewer.sink()` is non-null;
  - `teardown` calls `DVStudySave.close()`.
- **`index.html`:** `<script src="../src/viewer/study-save.js">` goes right after `findings-panel.js`, which itself follows `key-images.js`.

## Behaviour notes and decisions

- **Order of a save:**
  1. Parts with savable dirt are chosen. If there are none, the unsavable ones are reported and the draft is kept. The identity prompt is not shown and the sink is not called.
  2. `DVIdentity.ensure`. On cancel, `save()` resolves `{stored: [], failed: [], skipped: [], cancelled: true}` and the draft is left untouched.
  3. `initObjects`, memoised per controller.
  4. The parts are built and then encoded.
  5. `sink.store(objects, {supersedes: union of the markers' supersedes})`.
  6. Each part's `onStored` gets only its own SOPs.
  7. `source.addObjects(stored)` runs when `can("addObjects")`, then `reloadStudyMetadata`. The reload runs even when the source can't add objects, so a host source can re-read.
  8. Status text, then the draft: it is cleared when nothing is left, with `DV_DRAFTS_UNAVAILABLE` silent; otherwise it is rewritten with the parts that are still dirty.
- **`save()` never rejects.** Concurrent calls share the run in progress. A single follow-up run happens only if `hasSavable(only)`.
- **What `onStored` does to the measurement records:**
  - Records in stored objects get `gsps` = the new SOP, but only if their signature (type, points, text, sop, series, frame, cal) is unchanged since the build. An edit made during the save stays unsaved.
  - Records in failed objects get `gsps = null` only when another object of the same image series was stored, because that one superseded the old GSPS (the split case). Otherwise they keep what they had.
  - Stored SOPs are added to `knownSops`.
- **Dirty count:** `pending` = unsaved records plus deleted stored ids, and at least 1 per plan entry. `dirty.measurements = pending + unsavable`.
- **Draft of the measurements part:** `{records: workspaceRecords(), gsps: {id: sop}, knownSops}`.
  - `restore` = `applyRecords`, then `applyStored(gsps)`, then merging `knownSops`.
  - `gsps` is kept so that restored records that were already saved are not counted dirty. If the stored GSPS has changed since, `planSeriesSave`'s id comparison still catches it.
  - A part that registers after the draft has loaded (Tasks 7 and 12) is restored when it registers.
- **Hydration:**
  - At init: load the draft, restore it, take the user key from `identity.current()` without prompting, wait for the entry and its `loadPromise` (polling, since init runs before the load starts), then `hydrate`. That call uses `knownSops` and `keepOwn: !!draft` when there is a draft, and `knownSops: []` with `keepOwn: false` when there is none.
  - On every `dv:study-metadata-changed`: `hydrate({keepOwn: true, knownSops: the tracked set})`, then the current own SOPs are added to the tracked set.
  - This is a deliberate deviation from the brief's literal `draft ? draft.knownSops : []` on re-hydration. Passing `[]` there would bring back a saved measurement the user had deleted but not yet saved, whenever any other object reloaded the metadata.
- **storedOwn images:** taken from the stored GSPS's records (`sop`/`sopClass` of each measurement, with facts from `imageFacts(metadata)`). These are exactly the images the GSPS references, and this avoids parsing nested sequences from the flat metadata.
- **Status text:**
  - The verb is "Saved", or "Downloaded" when the sink's kind is `download` (carried Task 2 item).
  - Examples: "Saved 2 objects; 3 measurements not saved (MPR or colour images); 1 failed (permission)". With nothing dirty: "Nothing to save".
  - Draft errors show "Unsaved work is too large to keep as a draft; save it to the study" (`DV_DRAFT_TOO_LARGE`) or a matching quota message. Both set `lastError.kind = "draft"`, and the in-memory work is kept.
  - `DV_DRAFTS_UNAVAILABLE` during a change-triggered write is shown once. While clearing it is silent.
- **`lastError` and fallback:**
  - `lastError.kind` is the failed object's kind (e.g. `"gsps"`), or `"identity"`, `"objects"` or `"draft"` for those failures.
  - `downloadFallback` is set when a `directory` sink failed any object.
- **`downloadInstead()`** sends the last failed encoded objects, as the same instances, through `new DownloadSink({doc})`.
  - What downloads counts as stored: `onStored`, `addObjects` and the reload all run, as in a session that uses a DownloadSink.
  - This was my decision. The brief only says "re-runs the last failed objects".
- **`storeObjects`** awaits `initObjects`, encodes, stores, adds to the source, reloads, and records failures for `downloadInstead`.

## Tests (TDD)

- **RED:**
  - `test/objects-common.test.js`: "latestOwn returns every object of the newest save…" failed (`not ok 12`).
  - `test/objects-gsps.test.js`: "every measurement of an entry skipped… a tombstone" failed (`not ok 4`).
  - `test/study-save.test.js`: all 16 tests failed because the module did not exist.
  - I also confirmed the split-series controller test fails when `common.js` is reverted to HEAD.
- **GREEN:** `npm test` 166/166. `npm run test:ui` 16/16 from src, and 16/16 against the built site (`DV_UITEST_SITE=dist/site`).
- **`study-save.test.js` setup:** a real WasmSource over the synthetic fixtures, the real `DVObjects`, `MeasurementStore`, `DVHooks` and `DVIdentity`, and a fake sink, fake DownloadSink and a fake study store whose reload re-reads the source and fires the event on an `EventTarget`.
- **What it covers:**
  - every case the brief asks for: `planSeriesSave` (4 cases plus a tombstone entry), two saves at once, skipped don't loop, partial failure, permission plus `downloadInstead`, draft too large, `only`, wasm init once, identity cancelled;
  - a full round trip: save, read back as own records, a second save is a no-op, an edit supersedes, a delete writes a tombstone;
  - DownloadSink wording, a silent draft clear when drafts are unavailable;
  - the split series (MUST-FIX): no spurious re-save, and the second save supersedes both SOPs;
  - draft restore at init (the delete stands, the edit is back) and hydration of own versus another user's records.

## Concerns

1. **Not tested in a real browser.** The Playwright suite passes with the controller loaded (no console errors), but no spec saves from the page; 6b's specs will. That includes the `DVIdentity` modal path and the real DirectorySink.
2. **`dirty()` cost.** The measurements part recomputes `latestOwn` and `planSeriesSave` over the whole metadata on every `state()`, draft write or `hasSavable` call. This is fine for typical studies, but the 6b badge should not poll it in a tight loop; cache it if needed.
3. **Downloads count as saved.** With a DownloadSink (the default when no folder can be written) or after "Download instead", saved records count as saved and the draft is cleared, even though the files only exist in the user's downloads until they put them next to the study. This matches treating the sink's `stored` as authoritative, but the 6b UI should make it clear.
4. **Identity unknown at init.** If no identity is known at init (a local name was never set), the user's own stored GSPS hydrate as read-only for that session. Saving sets the user key, but it doesn't convert records already hydrated.
5. **The brief's `draft ? draft.knownSops : []` on re-hydration** is replaced by a tracked known-SOP set (see Hydration above). That deviation is deliberate.

## Fix round 1

**Commit:** 5a24c77 `fix(viewer): save controller claims the user's read-only records, keeps the draft after downloads, coalesces follow-up parts`

1. **CRITICAL: identity unknown at open.**
   - **Claim** (`measurement-save.js claimOwn(me)`): it clears `readOnly` on store records whose `owner === me`. The update is silent: no store event and no hooks, and `gsps` is kept. It returns their GSPS SOPs.
   - **`study-save.js becomeUser(c, key)`:** when the key is new, it claims and adds those SOPs to `knownSops`. It runs at init with `identity.current()`, after `ensure()` in `runSave` before anything is built, and before every re-hydration on `dv:study-metadata-changed`. Re-hydration re-reads `identity.current()`, so a host identity that resolves late is picked up.
   - **Defensive** (`planNow`): records of the user's own stored GSPS that are still read-only in the store are passed into `planSeriesSave` as present. They are never taken for a delete and never dropped from a supersede.
   - This needed a new `MS.studyRecords()`.
2. **Downloads keep the draft.**
   - After a store with `sink.kind === "download"`, or a successful `downloadInstead`, `c.downloaded` is set.
   - `finishDraft` then rewrites the draft with every part and `downloaded: true` instead of clearing it. `state().downloaded` exposes the flag.
   - A later session restores the flag from the draft. After each hydration, if nothing is dirty, the flag and the draft are cleared.
   - That check is skipped in the session that downloaded, because there the objects were only added to this page's source.
3. **Sink contract documented** in `docs/viewer.md` (a new "Sinks" paragraph under the host API), in the `sinks/index.js` header and in the `study-save.js` header.
   - `supersedes` is the union of every object's marker supersedes in one call, and a sink must apply it only for the objects it actually stored.
   - `kind: "download"` means the objects are not next to the study.
4. **`close()` mid-save:** after the store, `runSave`, `storeObjects` and `downloadInstead` return early if the context has changed: no `tellParts`, `joinStudy` or draft write.
5. **Follow-up `only`:** the coalesced follow-up uses the union of the waiting requests' `only`, or all parts if any request asked for all.

**Tests added** (`test/study-save.test.js`, 6 new):
- the probe scenario as a real test: identity unknown at open, then saving on MR writes one object for MR with no supersede and no tombstone; `x` is claimed (editable, `gsps` kept), and an edit then supersedes the old CT GSPS;
- the defensive path, with a `claimOwn` stand-in that claims nothing: still no CT object;
- a download keeps the draft: reopened without the files it is still dirty and the draft is untouched; with the files it clears;
- `downloadInstead` keeps the draft, flagged;
- `close()` during a save;
- the follow-up covers p2 and p3.

**RED:** the new tests run against the previous commit's `study-save.js` and `measurement-save.js`:
```
not ok 17 - identity unknown at open: a save elsewhere neither supersedes nor tombstones the old GSPS; its records become editable
not ok 18 - a stored own record still read-only in the store never reads as deleted (no claim)
not ok 19 - a download keeps the draft, flagged downloaded; reopened without the files it is still dirty, with them it clears
not ok 20 - Download instead keeps the draft, flagged downloaded
not ok 21 - close() during a save: the parts and the study are not touched afterwards
not ok 22 - the follow-up save covers every waiting request's parts
# pass 16
# fail 6
```
**GREEN:**
```
$ node --test test/study-save.test.js      -> # pass 22 # fail 0
$ npm test                                 -> # tests 172 # pass 172 # fail 0
$ npm run test:ui                          -> 16 passed
$ node scripts/build-site.mjs --out dist/site && DV_UITEST_SITE=dist/site npm run test:ui -> 16 passed
```
**Concerns from round 0 that change:**
- #3 (downloads count as saved) is now mitigated: the draft is kept, and `state().downloaded` lets 6b say so.
- #4 (identity unknown at open) is fixed.
