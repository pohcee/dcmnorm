# Task 1 report: object foundation

Files: viewer/src/core/objects/{common,encode,index}.js, viewer/src/core/sinks/path.js, viewer/test/objects-common.test.js, viewer/app/index.html (module script before open-shell.js).

Tests: RED first (all tests failed, "Cannot find module .../objects/common.js"); GREEN 10/10 in objects-common.test.js. Full `npm test` 86 pass / 0 fail; `npm run test:ui` 15 passed.

Decisions:
- studyFacts returns {studyUid, values: {<tag>: string}}; baseDataset takes it as `facts`.
- latestOwn uses globalThis.supersededSopUids (a top-level function of the classic study-store.js, global in the page); node tests set it from require("../src/viewer/study-store.js"). It throws a clear error if missing.
- Newest is chosen first, then dropped if superseded or tombstone (so a newest-but-superseded object yields nothing).
- DVObjects also exposes nextInstanceNumber.
- encodeObject clones the dataset when bulk is given (input not mutated); exactly one OB element with BulkDataURI is required.
- Registration modality written as "REG"; reg SOP class added to isImageClass exclusions (66 and 66.x).

Concerns: none. built-site run (build-site + DV_UITEST_SITE) not run.
