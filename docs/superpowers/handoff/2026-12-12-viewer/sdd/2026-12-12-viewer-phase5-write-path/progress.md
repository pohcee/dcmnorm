# SDD ledger — plan: docs/superpowers/plans/2026-12-12-viewer-phase5-write-path.md
Worktree $P5_WORKTREE, branch viewer/phase5 (off viewer/design 6970bdc); runs in parallel with phase 3 on viewer/design; merged back locally.
Preflight: table + 26 findings in preflight.md (40 pair rows, 14 task rows).
Ruling: accept all 26 preflight proposed rulings as written in preflight.md; plan author amends the plan text before Task 1 so briefs carry them — cost if wrong: re-amend a task.
Ruling: F5 REG after save — pane shows the saved REG; further edits re-enable Save and store a new REG that supersedes the previous one (SafeBridge parity) — cost if wrong: UI behaviour tweak.
Task 1: dispatched (base 2c44a1f)
Task 1: implementer DONE (21b24a2; 86/86, ui 15/15)
Task 1: minor (carried → Task 2): clip() truncates by UTF-16 unit (lone surrogate) → truncate by code point; sinks assert encodeObject UIDs match dataset 00080018/0020000E
Task 1: minor (deferred): safeUidSegment accepts trailing-dot segments (spec-permitted; Windows collision theoretical)
Task 1: complete (commits 2c44a1f..21b24a2, review clean)
Task 2: dispatched (base 21b24a2)
Task 2: implementer DONE (f303082; 103/103, ui 15/15 src+site)
Task 2: review: Needs fixes — 3 Important (0-byte file on failed write blocks retry; sink ctor throws when localStorage blocked; draft QuotaExceeded/SecurityError unclassified)
Ruling: on a failed write DirectorySink removes the file only if this same call created it (it did not exist before) — narrow exception to "nothing is ever deleted"; an existing 0-byte .dcm is treated as not-a-DICOM and may be replaced — cost if wrong: one removeEntry on a file we just made.
Task 2: minor (carried → fix round): DownloadSink duplicate sop in one batch → second fails "exists"
Task 2: minor (carried → Task 3/6a): delete draft after successful store; UI wording "downloaded" for DownloadSink; sink doesn't index new files — Task 4 addObjects does
Task 2: fix round 1 implemented (413e4bb; 108/108, ui 15/15); loadDraft returns null when storage unavailable (implementer choice, accepted)
Task 2: fix round 1/5 (4 addressed, 0 open; commits f303082..413e4bb)
Task 2: minor (carried → Task 3): DirectorySink cleanup should track an explicit "created by this call" flag
Task 2: minor (carried → Task 6a): clearing a draft after save must tolerate DV_DRAFTS_UNAVAILABLE silently; loadDraft null can't signal blocked storage
Task 2: complete (commits 21b24a2..413e4bb, review clean)
Task 3: dispatched (base 413e4bb)
Task 3: implementer DONE_WITH_CONCERNS (1daf724; 121/121, ui 15/15 src+site); identity modal not browser-tested → carry to 6b; identity/hooks tests written after code
Task 3: review: Needs fixes — 2 Important (identity modal dismissed by Esc/backdrop leaves ensure() hanging; DVHooks getter/setter asymmetry → chained assignment recursion)
Ruling: DirectorySink `created` true only on NotFound; a pre-existing 0-byte file is replaced on success but left in place on failure (honours "nothing is ever deleted" for files we didn't make) — cost if wrong: a stale 0-byte file can remain after a failed save over one.
Task 3: fix round 1 implemented (a96f3be; 125/125, ui 16/16)
Task 3: fix round 1/5 (4 addressed, 0 open; commits 1daf724..a96f3be)
Task 3: minor (carried → Task 14 docs): direct call of a read-back assigned hook skips added listeners; hosts must use DVHooks.call/add
Task 3: minor (deferred): ensure() re-asked within ~300 ms of a prior Bootstrap hide could see a stale hidden.bs.modal
Task 3: complete (commits 413e4bb..a96f3be, review clean)
Task 4: dispatched (base a96f3be)
Task 4: implementer DONE (fe6e472; 130/130, ui 16/16); addObjects not exercised in a real browser (6b specs will)
Task 4: review: Needs fixes — 1 Important (reloadStudyMetadata rebuilds seriesList; positional selection/prefetch indices and seriesInfo refs drift; vacuous test)
Task 4: fix round 1 implemented (6f01385, 07460b0; 133/133, ui 16/16); save→reload path covered by node tests only → carry a browser check to 6b
Task 4: fix round 1/5 (2 minors resolved; Important partially: hanging-controller activeSeriesIndex/secondaryPlans, surface-manager plan, autoFillSeriesIndex not remapped)
Task 4: minor (deferred): lossless lane keys "study|idx" self-heal; changed-series cache progress under-reports until re-marked
Task 4: fix round 2 implemented (b297915; 135/135, ui 16/16)
Task 4: fix round 2/5 (all addressed, 0 open; commits fe6e472..b297915)
Task 4: complete (commits a96f3be..b297915, review clean)
Task 5: dispatched (base b297915)
Task 5: implementer DONE_WITH_CONCERNS (394d3a7; 141/141, ui 16/16 src+site; dcmpschk passes)
Task 5: minor (carried → Task 14): PORTED_FROM.md entries for objects/gsps ports
Task 5: review: Needs fixes — 1 Important plan-mandated (PresentationPixelAspectRatio hard-coded 1\1, inherited from SafeBridge)
Ruling: fix the aspect ratio now (derive from PixelSpacing row/col, else PixelAspectRatio; never from user calibration; part of the displayed-area grouping key) — deviates from SafeBridge output for non-square images only; other viewers otherwise distort those images — cost if wrong: none for square pixels.
Ruling: promote T5 minors 1-4 and 6 into the fix round (cheap; 2 and 3 guard cross-series/mixed-modality correctness)
Task 5: minor (carried → Task 6a): plan entries whose measurements are all skipped but carry supersedesSops; frame-restricted Displayed Area/VOI items (deferred)
Task 5: fix round 1 implemented (793e97b; 148/148, ui 16/16 src+site; dcmpschk non-square passes)
Task 5: MUST-FIX (carried → Task 6a): latestOwn keeps only newest object per set; a series split into presentation groups loses the other group's records → re-save every run + supersedes misses a SOP. latestOwn must return every object of the newest save (same saveId) per set.
Task 5: fix round 1/5 (6 addressed, 0 open; commits 394d3a7..793e97b)
Task 5: minor (deferred): ut() keeps C1 controls unlike st()
Task 5: complete (commits b297915..793e97b, review clean)
Task 6a: dispatched (base 793e97b)
Task 6a: implementer DONE_WITH_CONCERNS (4152bb7; 166/166, ui 16/16 src+site)
Task 6a: review: Needs fixes — 1 Critical (identity unknown at open → own stored records hydrate readOnly → next save tombstones/supersedes them: data loss, probe-confirmed), 1 Important (download saves clear the draft)
Ruling: download saves keep the draft, flagged downloaded:true (files aren't in the folder until the user copies them) — cost if wrong: a stale "unsaved" indicator until the files are added.
Note: Critical 1 not filed to SafeBridge — SafeBridge identity is always known at open (logged-in user).
Task 6a: fix round 1 implemented (5a24c77; study-save 22/22, 172/172, ui 16/16 src+site)
Task 6a: fix round 1/5 (5 addressed, 0 open; commits 4152bb7..5a24c77; probe re-run passes)
Task 6a: minor (carried → Task 6b): identity switch (bob→ana via Save menu "change name") must release the old user's claimed records back to readOnly (else re-saved under the new name); close() during joinStudy's reload clears the closed study's draft (add ctx!==c check in finishDraft); late-hydrated own records after becomeUser stay unclaimed (re-claim after each hydrate)
Task 6a: complete (commits 793e97b..5a24c77, review clean)
Task 6b: dispatched (base 5a24c77)
Task 6b: implementer DONE_WITH_CONCERNS (a687c4c; 175/175, ui 25/25 src+site); series-shift only reproducible in node (GSPS rank sorts last)
Task 6b: review: Needs fixes — 1 Important (record saved this session then edited has no owner/gsps → escapes releaseOwn on name change)
Task 6b: fix round 1 implemented (6055afa; 176/176, ui 25/25 src+site)
Task 6b: fix round 1/5 (5 addressed, 0 open; commits a687c4c..6055afa)
Task 6b: minor (carried → Task 14): Download item lacks aria-disabled while saving; rename modal opened before an API-started save can release records mid-save
Task 6b: complete (commits 5a24c77..6055afa, review clean)
Task 7: dispatched (base 6055afa)
Task 7: implementer DONE_WITH_CONCERNS (ef90aa5; 183/183, ui 29/29 src+site; no RED capture; added part hooks hydrate/onUser; added CompletionFlag/VerificationFlag — questionable for KOS IOD)
Task 7: review: Needs fixes — 2 Important (CompletionFlag/VerificationFlag not in KOS IOD A.35.4 — remove; draft hides a newer own KOS saved from another tab → silent supersede/tombstone), + part-level unit tests missing
Note: implementer's "SafeBridge-applicable" flags claim rejected (KOS IOD has no SR Document General module) — not filed.
Task 7: fix round 1 implemented (40f1d73; 191/191, ui 29/29 src+site; RED shown for draft merge)
Task 7: fix round 1/5 (7 addressed, 0 open; commits ef90aa5..40f1d73)
Task 7: complete (commits 6055afa..40f1d73, review clean)
Task 8: dispatched (base 40f1d73)
Task 8: implementer DONE (49442d3; 192/192, ui 30/30; gate exposed missing notify() on downloaded-flag clear — fixed)
Task 8: review: Approved
Task 8: minor (carried → Task 9): zip entry check → parse EOCD/central directory, exactly 2 anchored names; reopen-without-zip asserts #dv-save-note visible (⚠ start() may not notify when the draft only restores downloaded:true — fix if the assert fails); drop redundant page.reload before openPicked
Task 8: complete (commits 40f1d73..49442d3, review clean)
Task 9: dispatched (base 49442d3)
Task 9: implementer DONE_WITH_CONCERNS (cf49bba; 197/197, ui 33/33 src+site; no clean RED; 2 SafeBridge sc.js candidates)
Task 9: review: Needs fixes — 1 Important (context menu shows disabled "Save as DICOM" without sink/sc, against F4)
Ruling: SC LossyImageCompression propagates 01 from a lossy source (PS3.3 C.7.6.1.1.5) — overrides the plan's fixed 00 — cost if wrong: SC labelled lossy unnecessarily (safe direction).
SafeBridge: filed pohcee/safebridge#1582 (SC ReferencedFrameNumber single-frame + LossyImageCompression); commented #1580 (sc.js:119 ImageComments).
Task 9: fix round 1 implemented (8092039; 201/201, ui 35/35 src+site)
Task 9: fix round 1 re-review: 6 resolved, 1 partial (Ratio/Method multi-value read as arrays; metadata is backslash strings)
Task 9: fix round 2 implemented (aa8246c; 201/201, ui 35/35 src)
Task 9: fix round 2/5 (3 addressed, 0 open; commits 8092039..aa8246c)
Task 9: minor (carried → Task 14): no spec for SaveDICOM button late activation; LOSSY_TS doc should say it's also the SC lossy flag
Task 9: complete (commits 49442d3..aa8246c, review clean)
Task 10: dispatched (base aa8246c)
Task 10: implementer DONE_WITH_CONCERNS (c73c45b; spatial_registration 14/14, wasm registration 4/4, clippy/fmt clean, wasm build+smoke ok, npm 201/201, ui 35/35) — REVIEW NOT YET RUN
Task 10: concerns: wasm32 clippy dead code in dcmnorm-jpeg (pre-existing); copyFrom accepts tiny junk as an empty dataset
HANDOFF 2026-12-12: work moving to claude-dev server; next step = review Task 10 (base aa8246c..c73c45b), then Tasks 11-14. Commits must carry NO Claude attribution.
