### Task 2: Sinks: DirectorySink, DownloadSink, drafts, the zip writer

**Files:**
- Create in `viewer/src/core/sinks/`:
  - `directory.js`;
  - `download.js`;
  - `zip-writer.js` (store-only zip, CRC-32);
  - `drafts.js` (localStorage drafts);
  - `index.js` (registers `globalThis.DVSinks`).
- Modify: `viewer/app/index.html` (the module script tag).
- Test: `viewer/test/sinks.test.js`; helper `viewer/test/fake-fs-handle.js` (not a `*.test.js`, so it isn't run as a test).

**Interfaces:**
- Consumes: Task 1 `sinks/path.js` `objectPath` / `safeUidSegment`. Sinks never trust `suggestedPath`; they call
  `objectPath` themselves.
- Produces: both sinks have `capabilities = new Set(["gsps", "kos", "reg", "sr", "sc", "pdf", "draft"])`, a `ReadonlySet`
  checked with `.has` (F11).
- Produces: both sinks implement `saveDraft(studyUid, draft)` and `loadDraft(studyUid)` by delegating to their `drafts`
  (default `localDrafts()`) (F10).
- Produces `class DirectorySink`:
  - `constructor(handle: FileSystemDirectoryHandle, {drafts?})`, with `kind: "directory"`.
  - `store(objects, {supersedes?, signal?}) -> {stored: string[], failed: {sopInstanceUid, error}[]}`. It never rejects.
  - **Permission:** asked once per sink, on the first `store()`.
    - When the handle has `queryPermission`/`requestPermission`: if `queryPermission({mode: "readwrite"})` isn't
      `"granted"`, it calls `requestPermission({mode: "readwrite"})`. If refused, every object fails with
      `error: "permission"`.
    - **A handle without those methods counts as granted (F7).** Some OPFS handles lack them, and the Playwright tests
      use OPFS.
  - It creates the directories, refuses an existing file (`error: "exists"`), and writes with `createWritable()` then
    `close()`.
  - `supersedes` is accepted and ignored: the markers are in the files.
- Produces `class DownloadSink`:
  - `constructor({doc?, drafts?})`, with `kind: "download"`.
  - `store` downloads one object as `<sop>.dcm`, or several as one `dcmnorm-viewer-<yyyymmdd-hhmmss>.zip` whose entries are
    the objects' `objectPath(...).path`. Unsafe UIDs fail the same way as in DirectorySink.
- Produces `localDrafts(storage = localStorage)`:
  - `{saveDraft(studyUid, draft), loadDraft(studyUid)}` under the key `dv-draft-v1:<studyUid>`. Keys use only
    `safeUidSegment` UIDs; any other `studyUid` is a no-op / `null`.
  - A draft over 2,000,000 characters of JSON is refused by rejecting with an Error whose `code` is
    `"DV_DRAFT_TOO_LARGE"`.
  - `saveDraft(uid, null)` removes it.
- Produces `defaultSinkFor(provider, win = globalThis): StudySink`: a `DirectorySink` when `provider.directoryHandle`
  exists and the window has `FileSystemFileHandle.prototype.createWritable`, else a `DownloadSink`. Task 3 calls it only
  when a provider was opened.
- Produces: `globalThis.DVSinks = {DirectorySink, DownloadSink, localDrafts, defaultSinkFor, safeUidSegment}`.

- [ ] **Step 1: Failing tests** `sinks.test.js`. `test/fake-fs-handle.js` is a small in-memory fake of
  `FileSystemDirectoryHandle`:
  - `getDirectoryHandle(name, {create})`, `getFileHandle(name, {create})`, `createWritable`;
  - optional `queryPermission` / `requestPermission` with a configurable answer, or none at all;
  - a write that can be made to throw for a named file.

  Cases:
  - `DirectorySink writes under dcmnorm-viewer/<series>/<sop>.dcm`: the fake tree holds exactly that path with the bytes.
  - `unsafe series UID fails only that object`: two objects, one with seriesUid `"../etc"`. The result is
    `stored: [good]`, `failed: [{sopInstanceUid: bad, error: /unsafe UID/}]`, and the tree has nothing outside
    `dcmnorm-viewer/<good series>/`.
  - `unsafe SOP UID fails only that object`: sopInstanceUid `"1.2/3"` gives the same behaviour.
  - `never overwrites`: storing the same SOP twice gives `failed[0].error === "exists"`, and the first bytes are kept.
  - `permission refused`: `requestPermission` → `"denied"` fails every object with `"permission"` and writes nothing.
  - `no permission methods = granted`: a fake without `queryPermission`/`requestPermission` stores normally.
  - `one write throwing`: the other objects are still stored.
  - `capabilities is a Set`: `sink.capabilities.has("kos") === true`, `has("x") === false`, on both sinks.
  - `sinks keep drafts`: `new DirectorySink(h, {drafts: localDrafts(fake)}).saveDraft("1.2", {a: 1})`, then `loadDraft`
    gives it back; the same for DownloadSink.
  - `DownloadSink`:
    - with a fake `doc` capturing `<a download>` clicks, one object gives one click named `<sop>.dcm`;
    - three objects give one `.zip`, which `ZipProvider` (src/core/providers/zip.js) lists back as the three safe paths
      with identical bytes.
  - `localDrafts`: round-trips; returns `null` after `saveDraft(uid, null)`; rejects an oversize draft with
    `code === "DV_DRAFT_TOO_LARGE"`; ignores a studyUid of `"../x"`.
  - `defaultSinkFor`: a provider with `directoryHandle`, on a window with `createWritable`, gives `"directory"`; without
    either, `"download"`.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): write seam: DirectorySink (UID-sanitised paths), DownloadSink, drafts`.

