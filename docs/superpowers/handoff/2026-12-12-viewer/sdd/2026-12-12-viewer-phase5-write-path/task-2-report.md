# Task 2 report
Status: DONE. Added sinks (directory.js, download.js, zip-writer.js, drafts.js, index.js), checkedObjectPath in path.js, fake-fs-handle.js (CommonJS, required by sinks.test.js), the script tag in app/index.html.
Carried items: clip() now truncates by code point (test with an astral char at the limit). encodeObject now also returns `dataset`; sinks use checkedObjectPath, which rejects "UID mismatch: sop|series" when obj.dataset is present (tested on both sinks).
Tests: RED = 16 sinks/objects tests failing before implementation (module missing / duplicate export); GREEN = npm test 103/103, test:ui 15/15 source and built site.
Decisions: zip entries use objectPath paths; DownloadSink never rejects; aborted signal yields error "aborted"; sinks.test fake doc stubs URL.createObjectURL.

## Fix round 1
1. DirectorySink: a failed write/close now removeEntry()s the (empty) file and reports the original error; an existing zero-byte file is replaceable, non-empty is "exists". Fake now creates an empty file at once, has getFile/removeEntry. Tests: failed write leaves no file and retry works; zero-byte replaced; zero-byte unwritable removed.
2. localDrafts looks storage up lazily with try/catch; constructors no longer throw. saveDraft rejects DV_DRAFTS_UNAVAILABLE, loadDraft returns null; store() still works (test with throwing localStorage getter).
3. Quota -> DV_DRAFT_QUOTA; other storage errors -> DV_DRAFTS_UNAVAILABLE (tests).
4. DownloadSink fails a duplicate path in a batch with "exists" (test).
Commands: `npm test` -> pass 108 fail 0; `npm run test:ui` -> 15 passed.
