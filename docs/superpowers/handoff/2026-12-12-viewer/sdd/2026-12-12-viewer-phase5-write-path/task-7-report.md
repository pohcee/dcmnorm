# Task 7 report: key images as KOS

Status: DONE_WITH_CONCERNS. Commit: see `git log -1` on viewer/phase5 ("feat(viewer): key images saved as KOS and restored from the study's files").

## What
- `viewer/src/core/objects/kos.js` (new): `buildKos({facts, metadata, title, references, extraSeries?, by, user, supersedes, now?})` and
  `resolveKosReferences(metadata, references, {studyUid, anyClass?})`; both on `DVObjects`. TID 2010, observer PNAME, IMAGE items
  (frames of one instance merged, whole wins), evidence sequence, accession-only referenced request, marker `{set:"kos"}`; tombstone =
  no resolvable key image + `extraSeries` (COMPOSITE items), marker `empty: true`. Series = `seriesUidFor(metadata,"kos") || randomUid()`.
  Title/observer through sh/lo/pn (code-point clip, controls mapped, backslash mapped). Supersedes filtered to SOPs present in the study.
  References are resolved against the study (series and SOP class from metadata): not in study / other study / not an image / missing frame are skipped.
  Added CompletionFlag COMPLETE and VerificationFlag UNVERIFIED (required for SR Document General; see SafeBridge-applicable).
- `key-images.js`: pure `fromMetadata(metadata, user, {latestOwn})`, `KeyImages.restore(metadata, user)` (keeps an item's view/label when it is already shown).
- `viewer-main.js`: `viewerClientConfig(sink)` (+ `module.exports` guard for tests); `startViewer` uses it unless a host set `clientConfig`; `VIEWER_CLIENT_CONFIG` unchanged.
- `study-save.js`: `keyImages` part (registered at init when `KeyImages.isActive()`); optional part hooks `hydrate(metadata,{first})` and `onUser(key, previous)` (called from `hydrate()`/`becomeUser()`).
  dirty = resolvable key images or title differ from the newest own KOS (or from what this session stored last, until metadata shows it); empty set over an own KOS = tombstone; supersedes = `latestOwn(...,"kos")` sops; onStored -> `setStored`.
  Ownership by lower-cased user key only; `fromMetadata`/`restore` return nothing for an empty user. Skip texts added for the new reasons.
- Tests: `viewer/test/objects-kos.test.js` (7: round trip, supersede, tombstone, other user, reference filtering, text sanitising, permission follows sink); `write-path.spec.js` +4 (saves as KOS and comes back with tick, tombstone, draft survives reload, sink without kos hides key images).

## Evidence
- RED not captured: I implemented before running the tests (deviation from TDD). First full run: 6/7 pass, the 7th failed only on a cross-realm deepEqual in my test (fixed). The UI spec found a real bug on first run (see below).
- Bug found by the UI test: on reopen an empty list over a stored KOS read as "user cleared it", so nothing was restored. Fixed with a `loaded` flag (first hydrate restores unconditionally).
- GREEN: `npm test` 183/183; `npm run test:ui` 29/29; built-site (`dist/site`) test:ui 29/29.

## Decisions / concerns
- Draft handling: a draft containing the `keyImages` part (even with an empty list) is used as is and the stored KOS is not re-read (an empty list in a draft means a pending tombstone). The brief said "no key images in the draft -> restore"; I keyed it on part presence.
- Identity learned late: `onUser` merges the user's stored key images into a list marked before the name was known (not when a draft was restored); on a name change a clean list is replaced by the new user's KOS (or emptied), a dirty one is kept but loses its ticks.
- Title dropdown needs a non-null title: after hydrate it defaults to 113000 Of Interest when nothing is stored.
- KOS metadata is read from the instance's flat `ContentSequence`; ReferencedFrameNumber handled as array, number or "a\\b" string.
- No free-text description in the viewer's KOS (SafeBridge's `description` omitted); no dedicated node test for the study-save part beyond the UI specs.

## SafeBridge-applicable
- (WITHDRAWN in fix round 1: the KO IOD has no SR Document General module, so SafeBridge is right.) `src/api/sb-api/shared-server/reporting/render/kos.js` (whole `buildKos`, around lines 112-131, root content set at 118-131) never writes CompletionFlag (0040,A491) / VerificationFlag (0040,A493), type 1 in the SR Document General module a KOS uses; nor does dicom-common.js `baseDataset` (verified with grep on origin/main). Strict validators (dcmtk dcmchk, some PACS) reject such a KO.
- Minor, same file `groupInstances` (~line 78-92): references are not checked against the study's instances, so a frame beyond NumberOfFrames or a SOP the study does not have is written into the KOS.

## Fix round 1
1. Removed CompletionFlag/VerificationFlag from kos.js; test asserts they are absent. SafeBridge item 1 withdrawn.
2. Draft vs newer KOS: the part's draft records `base` (the kosSop it was made against). A single `sync(metadata, key)` (called by hydrate and onUser) tracks `knownSop`/`priorBase`: a newest own KOS the list didn't know replaces an unchanged list, or is merged (union, its items first) into a list with changes of its own (a restored draft always counts as changed). So a stale draft can no longer tombstone/supersede another tab's KOS. This also replaces my earlier "empty list over a stored KOS means cleared" heuristic (it was wrong when a KOS arrived later). "Behind" case: a KOS this session stored but the study doesn't show yet is no news.
3. 9 part-level node tests in study-save.test.js (dirty vs baseline incl. stored newer than metadata, unsavable references, tombstone via build, own-only supersedes, late identity, name change clean/dirty, draft-vs-newer-KOS, out-of-menu title). RED for #2 shown: with the draft reconcile disabled the "draft made before another tab saved" test fails ("tab B's key images are in the list"); restored, 33/33 pass. (An earlier version of that test passed under the old behaviour because the KOS arrived after init; fixed with a `preload` option on the viewer helper.)
4. Part-contract header documents that dirty key images survive a name change and are saved under the new user. Note: the new user's own stored key images are also merged into that list.
5. dirty() reports references resolveKosReferences skips as `unsavable` (and skipped()).
6. A frame reference to a single-frame image becomes a whole-image item (no ReferencedFrameNumber).
7. Titles outside the Key images menu normalise to the default on both sides: no change.
Results: npm test 191/191, test:ui 29/29, built-site test:ui 29/29.
