### Task 6b: Save button and menu, with the end-to-end write specs

**Files:**
- Modify: `viewer/app/index.html`:
  - top-bar `#dv-btn-save` ("Save", a `.badge` with `state().dirty` totals, a caret menu);
  - the menu has `#dv-save-name` ("Saving as Ana · Change…") and `#dv-save-download` ("Download instead"; shown when
    `state().downloadFallback`);
  - the button is hidden when `DcmnormViewer.sink()` is null.
- Modify: `viewer/src/viewer/study-save.js`: wire the button, the badge, and the menu items to `save()`,
  `DVIdentity.local().set` (through the modal) and `downloadInstead()`.
- Modify: `viewer/app/css/local.css`: button and badge styles.
- Test: a new spec file `viewer/test/ui/write-path.spec.js`.

**Interfaces:**
- Consumes: Task 6a `DVStudySave` (`state`, `save`, `downloadInstead`) and Task 3 `DVIdentity`.
- Produces: the spec helpers that Tasks 7-13 reuse, in `write-path.spec.js`:
  - `opfsStudy(page, folderName) -> handle path`: in the page, copy the fixture files from a hidden
    `<input webkitdirectory>` into `navigator.storage.getDirectory()/<folderName>`.
  - `startOnOpfs(page, folderName)`: autostart off, then `DcmnormViewer.start({provider: new
    DVProviders.DirectoryProvider(dirHandle)})`.
  - `addLength(page)`: `studyStore.getMeasurementStore().add(...)` on the open CT image.
  - The init script sets `localStorage["dv-identity-name"] = "Ana"`, except where a test removes it.

- [ ] **Step 1: Failing specs** `write-path.spec.js`:
  - `save writes a GSPS file and it re-opens editable`:
    - `addLength` → the Save badge shows 1 → click Save;
    - OPFS holds `<folder>/dcmnorm-viewer/<series>/<sop>.dcm`;
    - a PR thumbnail appears without a reload;
    - reload and `startOnOpfs` again → the Findings tab lists the length as own (an `x` button is present, not
      read-only), and the badge is empty.
  - `an edit supersedes`: move a point, Save → a second file exists; after reopen the Findings list shows one length (the
    new points), and the series panel shows one PR, not two.
  - `the draft survives a reload`: `addLength`, reload without saving → after start it is listed and the badge shows 1.
  - `first save asks for a name`: no `dv-identity-name` → the modal shows; Cancel writes nothing; entering "Bo" saves
    with ContentCreatorName `Bo` (check the file through `readJson` in the page).
  - `a refused save offers Download instead`:
    - start with a host `sink` whose `store` fails everything with `"permission"` and whose `kind` is `"directory"`;
    - Save → the status line names the failure, and `#dv-save-download` is visible;
    - clicking it fires one `download` event.
- [ ] **Step 2:** `npx playwright test test/ui/write-path.spec.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): Save button, name and Download-instead menu, write-path specs`.

