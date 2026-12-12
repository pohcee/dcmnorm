# Task 4 report
Status: DONE. Commit: see `git log -1` on viewer/phase5.
- wasm-source.js: import FileListProvider; "addObjects" in LOCAL_CAPABILITIES; readHeaders hoisted to `_readHeaders(items)` (_build calls it); new contiguous block with `addObjects` + `_mergeIndex` (placed right after _build). New instances are indexed through indexFiles with the same `_readHeaders`, so phase 3's frameIndex additions apply automatically.
- addObjects: ids re-keyed `added-<run>-<id>`, paths `added-<run>-<i>/<suggestedPath>`; known SOPs skipped; other patient/study skipped; drops `_loaded` for the study.
- study-store.js: reloadStudyMetadata (in place; event dv:study-metadata-changed). series-panel.js: refreshStudy(uid) rebuilds one study's thumb grid. viewer-main.js: listener calls it. study-source.js: doc.
- Tests: test/add-objects.test.js (5), RED before (all failed), GREEN after; npm test 130 pass; test:ui 16 pass.
- Test note: node env reads MemBlob only, so the test swaps global Blob around addObjects.
- "addObjects" not added to DV_SOURCE_CAPABILITIES (would make fake remote sources claim it).

## Fix round 1
- reloadStudyMetadata (study-store.js): rebuilt series list reuses old seriesInfo objects by id (changed series updated in place via Object.assign); selection.seriesIndex, entry.visibleSeries, queued lossy/lossless tasks (dropped if their series vanished) and in-flight lossless tasks remapped old->new index; cache-progress re-registered with unchanged series keeping their state (renumbered), new/changed ones registered and queued for prefetch; event detail carries seriesRemap.
- ViewportGrid.reindexStudySeries(uid) (panes follow controller.selectedSeries identity, then store selection and thumbnail highlights recomputed); viewer-main listener calls it before SeriesPanel.refreshStudy. Not remapped: activePresentationStateSeriesIndex and fusion-held indexes (concern).
- addObjects returns {added, skipped:[{sopInstanceUid,reason: present|other_study}], failed:[{sopInstanceUid,reason}]}; study-source.js doc updated.
- Tests (add-objects.test.js, 7): real series where the added series sorts before the viewed one (selection, visibleSeries, queue, cache state, remap, identity); decoded-bytes comparison (2 CTs + 2 MR frames) before/after add; failed vs skipped. Mutation check: disabling the selection remap fails test 6.
- `npm test`: pass 132 fail 0. `npm run test:ui`: 16 passed.
- Addendum: ViewportGrid.reindexStudySeries(uid, seriesRemap) now remaps each pane's activePresentationStateSeriesIndex through the store's seriesRemap (cleared to null if its series is gone); viewer-main passes event.detail.seriesRemap. Fusion holds the overlay as a seriesInfo object (PaneFusion.overlay.seriesInfo, no index), which stays valid because the store reuses unchanged series objects; the test asserts that identity. viewport-grid.js gained a guarded module.exports for the node test. New test: a PR series sorting ahead of the active PS's PR series. `npm test` 133 pass / 0 fail; `npm run test:ui` 16 passed.

## Fix round 2
- HangingController.remapStudySeries(uid, seriesRemap): activeSeriesIndex (current study only), mainPlan and secondaryPlans assignments (seriesIndex, fuse.seriesIndex; a cell whose series is gone becomes {empty:true}, a vanished overlay is dropped; other studies' cells untouched), priorStudy.seriesList refreshed from priorEntry (the store replaces the array).
- SurfaceManager.remapStudySeries: cached plan's seriesIndexes remapped (vanished -> null, which the fill loop skips).
- ViewportGrid.reindexStudySeries: also remaps controller.autoFillSeriesIndex. Concern: an auto-fill load already in flight (loadStudySeries(entry, oldIndex)) was started with the old index and is not redirected; only the occupied bookkeeping is corrected.
- viewer-main calls all three on dv:study-metadata-changed (grid, hanging, surfaces, then series panel).
- addObjects: a SOP twice in one batch -> skipped {reason: "duplicate"} (docs updated).
- Tests (add-objects.test.js, now 10): re-applied hanging assignments after a reload with a series sorting ahead (shown pane left alone, other pane activated with the remapped index), fuse, secondary plan, surface plan, auto-fill, vanished series; duplicate in batch. `npm test` 135 pass / 0 fail; `npm run test:ui` 16 passed.
