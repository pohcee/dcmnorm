# Task 5 report: SB -> DV rename, storage migration, creator-based private tags

Status: DONE (with concerns). Commit e654a2b on viewer/design (not pushed).
Tests: `npm test` 60 pass (51 + 9 new), `npm run test:ui` 7 pass (6 + 1 new).

## What SafeBridge really wrote
dicom-common.js at b7e3ed3dd339: PRIVATE_CREATOR "SAFEBRIDGE" at (0099,0020) -> block 0x20; reports use (0099,2001..2003),
the viewer workspace marker is (0099,2011) UT. The measurement GSPS JSON is (0099,2010) UT, ContentLabel SB_MEASURE.
The brief's example (creator at (0099,0010), records at (0099,1010)) is not what SafeBridge wrote; compat.test.js tests the
real layout (0020 / 2010 / 2011) AND the brief's layout (0010 / 1010), plus DCMNORM VIEWER at block 0x20.
readJson (flat) gives private elements as `{"Value": "<string>", "vr": "LO|UT"}` (Value a string, not an array), creators
included; writeJson takes `{vr, Value:"string"}` for private tags (an array Value for LO is rejected). privateText/textOf accept
string, array and object forms.

## TDD
RED: rename.test.js / compat.test.js failed with "Cannot find module private-tags.js / storage-migrate.js" (0 pass, 2 fail files).
GREEN after implementation; intermediate failures fixed: creator key was built as 0099+block (needs 0099 00 block), a param
shadowed a helper, vm-context tests (seam, local-texture-first) needed DVPrivateTags in their context.

## Implementation
- app/js/viewer/private-tags.js (new, global DVPrivateTags + module.exports): CREATORS, findPrivateBlock(dataset, group, creators),
  privateElementTag, privateText, ELEMENT_RECORDS 0x10, ELEMENT_MARKER 0x11.
- app/js/viewer/storage-migrate.js (new, DVStorageMigrate): migrateLocalStorage; auto-runs in the page; loaded right after
  local-mode.js. Old sb-* keys are left in place. Never throws.
- measurement-save.js / study-store.js: hard-coded 00992010/00992011 replaced by creator lookup; CONTENT_LABEL "DV_MEASURE",
  CONTENT_LABELS also accepts SB_MEASURE. `JSON_TAG` export removed (nothing used it). private-tags.js loaded before study-source.js in index.html.
- Comment repairs listed in the brief all done (gpu-volume-renderer, hanging-protocol x2, fixtures, run lines in two tests,
  viewport-controller, mpr-controller, registration-controller, the two trailing `//` after onBaseSeriesChanged()).
- Playwright: new test seeds localStorage `sb-hanging-protocols:local` before load; the protocol shows in the menu and dv-* keys exist.

## Rename script (perl, per line, skipping lines marked "compat: SafeBridge"; run over app/ and test/ minus vendor, branding/rename/compat tests)
    s/\bSB_MEASURE\b/<protect>/g;  s/\bSB([A-Z][A-Za-z]+)\b/DV$1/g;  s/\bSB_/DV_/g;
    s/(?<![A-Za-z0-9])sb-(?!website|api\b)/dv-/g;  s/\b__sb([A-Z])/__dv$1/g;  s/\bsb([A-Z][A-Za-z]*)/dv$1/g;
(Copy kept at the scratchpad: $SCRATCH/rename.pl.) Plus by hand: sw.js `__SB_BUILD__`/`__SB_PRECACHE__`
-> `__DV_*__`, and reworded "SB Measurements"/"SB Key Images" comments.

## `compat: SafeBridge` lines added
private-tags.js:14 (CREATORS), study-store.js:496 (MEASURE_LABELS), measurement-save.js:11 and :31 (labels), storage-migrate.js:2 and :19
(old prefix), local-viewer.spec.js:148 (seed), plus the compat/rename test lines (test/compat.test.js, test/rename.test.js).
rename.test.js's pattern is assembled from pieces so it does not trip itself.

## Concerns
1. `window.DV_DISC_CONTENT` / `DV_DISC` / `DV_DISC_WORKER` / `DV_PDFJS_LOADER` were renamed. SafeBridge-produced patient discs
   inject `SB_DISC_CONTENT` into their own viewer files (local-shell.js parses `window.SB_DISC_CONTENT = {...}` out of disc
   content). Discs already written by SafeBridge would no longer be recognised via that path. Not in the brief; a read-compat
   regex for the old name would be a small follow-up if those discs matter.
2. "SBR-1" (SafeBridge's report-model reference format) appears in ~10 comments and was NOT renamed (the brief's regex does not match it).
3. Old service-worker caches `sb-local-viewer-*` are not cleaned up (new product, so a new origin in practice).
4. Comment paths like `src/api/sb-api/...`, `src/web/sb-website/...` (hanging-protocol.js:15, spec header) remain; they are source pointers, not identifiers.
