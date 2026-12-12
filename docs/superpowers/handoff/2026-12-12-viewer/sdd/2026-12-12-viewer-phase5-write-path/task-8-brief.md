### Task 8: DownloadSink end to end

**Files:**
- Modify: `viewer/test/ui/write-path.spec.js` only, plus any fix it exposes in `download.js` or `study-save.js`.

**Interfaces:**
- Consumes: Tasks 2, 6a, 6b and 7.

- [ ] **Step 1: Spec** `files picked without a folder save as a download and re-open together`:
  - open the `alpha` fixture through the files input (FileListProvider, no handle), so `DcmnormViewer.sink().kind` is
    `"download"`;
  - `addLength` and mark a key image, then Save;
  - `page.waitForEvent("download")` gives a `.zip` with two `dcmnorm-viewer/<series>/<sop>.dcm` entries, saved to a temp
    path;
  - the PR and KO thumbnails appear without a reload;
  - reload, then open the fixture files **plus the downloaded `.zip` itself** in one pick. The FileListProvider opens an
    archive among picked files, so there is no unzip step (F24). The length is own and editable, and the key image is
    stored.
  - Also `download name is safe`: the suggested filename matches `/^dcmnorm-viewer-\d{8}-\d{6}\.zip$/`.

  This task is a gate. If the spec passes on its first run, the commit says so.
- [ ] **Step 2:** Run.
- [ ] **Step 3:** Fix what it exposes.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `test(viewer): DownloadSink save and re-open end to end`.

