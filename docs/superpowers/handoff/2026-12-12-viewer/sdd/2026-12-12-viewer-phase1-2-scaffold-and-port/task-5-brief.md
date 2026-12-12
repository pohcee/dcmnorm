### Task 5: Rename `SB*` → `DV*`, with localStorage migration and read compatibility

**Files:**
- Modify: every file under `app/` (globals `SB*` → `DV*`, CSS classes and ids `sb-` → `dv-`, `localStorage` keys `sb-*` → `dv-*`).
- Create: `app/js/viewer/storage-migrate.js`: `migrateLocalStorage(storage = localStorage): string[]` copies each `sb-*`
  key to `dv-*` only when the `dv-*` key is absent, sets `dv-migrated-v1`, and returns the migrated keys. It runs once
  before anything reads storage (first script after `local-mode.js`).
- Modify:
  - `measurement-save.js`, `study-store.js`, `dicom-common`-style constants: private creator lookup
    `findPrivateBlock(elements, group 0x0099, creators: ["DCMNORM VIEWER", "SAFEBRIDGE"])`, replacing the hard-coded
    `00992010` / `00992011`.
  - ContentLabel accepted: `DV_MEASURE` and `SB_MEASURE` (compat).
- Test: `viewer/test/rename.test.js`, `viewer/test/compat.test.js`.

**Interfaces:**
- Produces: `findPrivateBlock(dataset, group, creators) -> number | null` (the block byte, e.g. `0x20`), exported from
  `app/js/viewer/private-tags.js` (classic script + `module.exports` guard, as `study-source.js` does).

- [ ] **Step 1: Failing tests:**
  - `rename.test.js` `no SB identifiers`: no `/\bSB[A-Z][A-Za-z]+\b|["'.#]sb-/` outside `compat: SafeBridge` lines.
  - `migrateLocalStorage copies once`: a Map-backed storage with `sb-hanging-protocols:local = "x"` and
    `dv-hanging-protocols:local = "y"` keeps `"y"`, and migrates the others. A second call returns `[]`.
  - `compat.test.js` `SafeBridge GSPS still recognised`: build, with `writeJson`, a GSPS whose `(0099,0010)` = `SAFEBRIDGE`
    and whose `(0099,1010)` holds a record JSON `{v:1, by:"x", records:[…]}`. `recordsFromMetadata` returns its records.
    The same holds with creator `DCMNORM VIEWER` at block `0x20`.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Apply the renames: mechanical, by script, then review the diff. Add migration and private-block lookup.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS. The spec adds a test that `localStorage` seeded with
  `sb-hanging-protocols:local` before load lists that protocol in the hanging dialog.
- [ ] **Step 5: Commit** `refactor(viewer): DV namespace, storage migration, creator-based private tags`.

