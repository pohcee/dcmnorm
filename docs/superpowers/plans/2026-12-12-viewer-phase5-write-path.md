# dcmnorm Viewer, phase 5: the write path — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The viewer saves what the user makes (measurement GSPS, key-image KOS, snapshot SC, Spatial Registration, a
basic report SR and its PDF) as DICOM files built in the browser. They go through a pluggable `StudySink`, show up at once,
and re-open as editable from the same folder.

**Architecture:**
- Object builders are pure ES modules in `viewer/src/core/objects/`. They are ported from SafeBridge's server builders and
  emit standard DICOM JSON, which dcmnorm-wasm `writeJson` turns into Part 10 bytes.
- REG is the exception. It is built in Rust (`build_spatial_registration`), reached through a new wasm export.
- Sinks (`DirectorySink`, `DownloadSink`) live in `viewer/src/core/sinks/` and only store bytes.
- A classic-script save controller (`src/viewer/study-save.js`) turns the viewer's state into objects, stores them, keeps
  drafts, and hands new files back to the source, so they appear without a reopen.
- Supersession uses the private marker that SafeBridge's reader already understands. Nothing is ever deleted.

**Tech Stack:**
- Plain ES modules and classic scripts (no bundler); dcmnorm-wasm 0.26.0 built from `bindings/wasm`.
- Rust (core crate `dcmnorm`, `bindings/wasm` via wasm-bindgen).
- Node 22 `node --test`; `@playwright/test` 1.64.1 (Chromium); File System Access API / OPFS.

**Spec:** `docs/superpowers/specs/2026-12-11-browser-viewer-design.md`. The core sections are §5.3 (write seam, DirectorySink
UID rule), §5.4 (plugins), §6 (objects), §7 item 5 (`writeSpatialRegistration`) and §13 (record schema, `(0099,xx10/11)`,
`DV_MEASURE`, the SafeBridge reader).
- SafeBridge builders are read with `git -C ~/code/safebridge show b7e3ed3dd339:<path>`.
- `SBR:` below means `src/api/sb-api/shared-server/reporting/render/`.
- Phase 3/4 internals are not used. Only the existing `StudySource` / provider / `DcmnormViewer.start()` API (docs/viewer.md)
  and the files named below are.

## Global Constraints

- Everything under `viewer/` is Apache-2.0. No new third-party code is vendored: the zip writer and the PDF writer are our
  own.
- No request may leave the page's origin. The Playwright fixture's off-origin and console-error checks stay on for every new
  test.
- No `SafeBridge` / `SB_` / `sb-` names under `viewer/`, except lines marked `// compat: SafeBridge`. `branding.test.js`
  enforces this. The SafeBridge hand-off note therefore lives in `docs/`, not `viewer/`.
- **Writer identity:**
  - private creator `DCMNORM VIEWER`, written at `(0099,0020)`;
  - so records go to `(0099,2010)` (UT JSON) and the supersede marker to `(0099,2011)` (UT JSON);
  - GSPS ContentLabel `DV_MEASURE`.
  - Readers find the block through the creator (`src/viewer/private-tags.js`), never by slot.
- **Record schema:** the GSPS record JSON keeps SafeBridge's: `{v: 1, saveId, savedAt, by, series, measurements[]}`. The
  marker is `{v: 1, user, set, supersedes: [SOP UIDs], savedAt, empty?: true}`.
- **UIDs:** new UIDs are `2.25.<decimal of a random 128-bit value>`, from `crypto.getRandomValues`. No derived/SHA-1 UIDs.
- **Writes:** DirectorySink writes only `<opened folder>/dcmnorm-viewer/<SeriesInstanceUID>/<SOPInstanceUID>.dcm`.
  - Each UID segment must match `^[0-9.]{1,64}$` and must not be `.` or `..`. Anything else fails that object; it is never
    rewritten.
  - An existing file is never overwritten, and nothing is ever deleted.
- **Dates:** objects carry UTC DA/TM with TimezoneOffsetFromUTC `+0000` and SpecificCharacterSet `ISO_IR 192`, as the
  SafeBridge builders do.
- **Plugins:** a plugin the host didn't give hides its UI. `sink: null` passed to `start()` hides every save action.
- **Browsers:** Chromium is the tested browser. Firefox/Safari must still load and save through DownloadSink. Use feature
  detection (`showDirectoryPicker`, `FileSystemFileHandle.prototype.createWritable`), never UA checks.
- **Every task ends green:** `cd viewer && npm run sync-wasm && npm test && npm run test:ui`, plus
  `cargo test -p dcmnorm spatial_registration` for the Rust task.

## Review Focus

1. **Unsafe UIDs from metadata.** A Series or SOP UID such as `../x`, `1.2/3`, `..`, `1.2\3`, `""`, 66 digits, or one with a
   NUL makes that object fail with a reason. Nothing is written anywhere, and the other objects of the same `store()` still
   save. Test in Task 2.
2. **Measurements that can't become a GSPS** (MPR / patient-space, colour images, unknown SOP class or size) are never
   silently dropped. They stay in the draft, stay marked unsaved, and the save's status line says how many weren't saved
   and why. Test in Task 6.
3. **Save clicked again while a save runs** (or twice quickly) makes one set of objects, not two. The second click waits
   for the first and then saves only what is still dirty. Test in Task 6.
4. **Write refused or failing midway** (permission denied, a quota error on one file):
   - the objects that failed stay unsaved and in the draft;
   - the message says which kind failed;
   - a marker never supersedes an object whose replacement failed;
   - the page offers "Download instead".

   Test in Task 6.
5. **Non-ASCII patient and study attributes** (`Müller^Jörg`, `山田^太郎`, a description with `\`). They are written
   VR-safe under ISO_IR 192 and read back unchanged (apart from the documented `\`→`/`). The PDF prints Latin-1 and puts `?`
   for the rest without throwing. Tests in Task 1 and Task 13.

---

### Task 1: Object foundation: DICOM JSON helpers, study facts, encoding to bytes

**Files:**
- Create: `viewer/src/core/objects/common.js`, a port of `SBR:dicom-common.js` without `crypto`, `overrides` or report
  tags.
- Create: `viewer/src/core/objects/encode.js`.
- Create: `viewer/src/core/objects/index.js`, a module bridge that registers `globalThis.DVObjects`. Later tasks add their
  builders to it.
- Modify: `viewer/app/index.html`, adding `<script type="module" src="../src/core/objects/index.js">` before `open-shell.js`.
- Test: `viewer/test/objects-common.test.js`.

**Interfaces:**
- Produces (`common.js`):
  - `SOP_CLASS` = the SafeBridge table plus `REG: "1.2.840.10008.5.1.4.1.1.66.1"`.
  - `SERIES`:
    - `measurements` {9907, "Measurements", PR}
    - `kos` {9903, "Key Images", KO}
    - `sr` {9902, "Report", SR}
    - `sc` {9904, "Saved Images", OT}
    - `pdf` {9906, "Report PDF", DOC}
    - `reg` {9908, "Registration", REG}
  - `PRIVATE = {creator: "DCMNORM VIEWER", creatorTag: "00990020", recordsTag: "00992010", markerTag: "00992011"}`.
  - `EQUIPMENT_DEFAULT = {manufacturer: "dcmnorm", model: "dcmnorm Viewer"}`.
  - `randomUid(): string`.
  - Element helpers: `el`, `empty`, `seq`, `code`, `codeSeq`.
  - Time: `daOf`, `tmOf`, `dtOf` (UTC).
  - VR-safe text: `lo`, `sh`, `cs`, `st`, `ut`, `pn` (the same rules as SafeBridge).
  - `studyFacts(instanceMetadata): StudyFacts` reads one source instance's flat viewer metadata (PatientName, PatientID,
    IssuerOfPatientID, PatientBirthDate, PatientSex, StudyInstanceUID, StudyDate, StudyTime, AccessionNumber,
    ReferringPhysicianName, StudyID, StudyDescription; PN given as a string or `{Alphabetic}`).
  - `baseDataset({facts, sopClass, sopInstanceUid, seriesInstanceUid, series, instanceNumber, now, equipment?}): object`.
    It also writes the file meta `00020001/2/3`, as SafeBridge does.
  - `privateRecords(ds, json)` and `privateMarker(ds, {user, set, supersedes, savedAt, empty?})`.
  - `sopRefItem`, `evidenceSequence`, `isUid`, `isImageClass`.
  - `seriesUidFor(metadata, kind): string | null`: the SeriesInstanceUID of an instance in the study whose marker `set` is
    of `kind`. Kind is the set's prefix before `:`, and `gsps` maps to `measurements`. Reusing it keeps one series per kind.
  - `nextInstanceNumber(metadata, seriesUid): number`.
- Produces (`encode.js`):
  - `await initObjects(wasmModule?)`, which delegates to `src/core/import/dicom.js` `initDicom`.
  - `encodeObject({kind, dataset, bulk?: Uint8Array}): StoredObject`, the spec §5.3 shape:
    `{kind, sopInstanceUid, studyUid, seriesUid, bytes, suggestedPath: "dcmnorm-viewer/<series>/<sop>.dcm"}`.
  - With `bulk`, exactly one element of `dataset` carries `BulkDataURI: "?offset=0&length=<bulk.length>"`, and it is passed
    as `writeJson(..., {format: "standard", bulkDataSource: bulk})`.
- Produces: `globalThis.DVObjects = {initObjects, encodeObject, studyFacts, ...builders}` (classic scripts call through
  this).

- [ ] **Step 1: Failing tests** `objects-common.test.js` (wasm via `test/fixtures.mjs` `loadWasm`):
  - `randomUid`: 1000 calls match `/^2\.25\.(0|[1-9]\d*)$/`, are at most 64 characters, and are all distinct.
  - `VR helpers`: `lo("a\\b\u0001c")` is `"a/b c"`; `cs("de-rived")` is `"DE_RIVED"`; `pn("x=y")` is `"x-y"`; `ut` keeps
    `\n`.
  - `baseDataset round-trips`: build from `studyFacts` of `{PatientName: "Müller^Jörg", PatientID: "P1", StudyInstanceUID:
    "1.2.3", StudyDescription: "Thorax \\ CT"}`, then add `privateRecords(ds, {v: 1, x: "山田"})` and
    `privateMarker(ds, {user: "u", set: "kos", supersedes: [], savedAt: "2026-12-12T00:00:00Z"})`. After `encodeObject` →
    `readJson(bytes)` (flat):
    - PatientName `Müller^Jörg`;
    - StudyDescription `Thorax / CT`;
    - SpecificCharacterSet `ISO_IR 192`;
    - `DVPrivateTags.privateText(json, 0x10)` parses to `{v: 1, x: "山田"}`, and `findPrivateBlock` is `0x20`.
  - `encodeObject with bulk`: a dataset whose `7FE00010` is a BulkDataURI, with a 7-byte bulk. The bytes read back hold
    those 7 bytes, padded to 8.
  - `seriesUidFor` / `nextInstanceNumber` on hand-written metadata (one marked GSPS in series S with InstanceNumber 3):
    give `S` and `4`; with no marked instance, `null` and `1`.
- [ ] **Step 2:** `cd viewer && node --test test/objects-common.test.js`. Expected: FAIL (modules missing).
- [ ] **Step 3:** Implement `common.js`, `encode.js` and `index.js`; add the script tag.
- [ ] **Step 4:** `npm test && npm run test:ui`. Expected: PASS. The closure test picks up the new module.
- [ ] **Step 5: Commit** `feat(viewer): object foundation: DICOM JSON helpers, study facts, writeJson encoding`.

### Task 2: Sinks: DirectorySink, DownloadSink, drafts, the zip writer

**Files:**
- Create in `viewer/src/core/sinks/`:
  - `path.js`;
  - `directory.js`;
  - `download.js`;
  - `zip-writer.js` (store-only zip, CRC-32);
  - `drafts.js` (localStorage drafts);
  - `index.js` (registers `globalThis.DVSinks`).
- Modify: `viewer/app/index.html` (the module script tag).
- Test: `viewer/test/sinks.test.js`.

**Interfaces:**
- Produces:
  - `safeUidSegment(uid: string): string | null` (null when it fails the spec rule).
  - `objectPath(obj: StoredObject): {dir: string[], name: string} | {error: string}`, with
    `dir = ["dcmnorm-viewer", series]` and `name = sop + ".dcm"`.
- Produces `class DirectorySink`:
  - `constructor(handle: FileSystemDirectoryHandle, {drafts?})`, with `kind: "directory"` and capabilities
    `{gsps, kos, reg, sr, sc, pdf, draft}`.
  - `store(objects, {supersedes?, signal?}) -> {stored: string[], failed: {sopInstanceUid, error}[]}`. It never rejects.
  - It asks `handle.requestPermission({mode: "readwrite"})` once per sink, on the first `store()`, when `queryPermission`
    isn't `"granted"`. If refused, every object fails with `error: "permission"`.
  - It creates the directories, refuses an existing file (`error: "exists"`), and writes with `createWritable()` then
    `close()`.
  - `supersedes` is accepted and ignored: the markers are in the files.
- Produces `class DownloadSink`:
  - `constructor({doc?, drafts?})`, with `kind: "download"` and the same capabilities.
  - `store` downloads one object as `<sop>.dcm`, or several as one `dcmnorm-viewer-<yyyymmdd-hhmmss>.zip` whose entries are
    the objects' safe paths. Unsafe UIDs fail the same way as in DirectorySink.
- Produces `localDrafts(storage = localStorage)`:
  - `{saveDraft(studyUid, draft), loadDraft(studyUid)}` under the key `dv-draft-v1:<studyUid>`. Keys use only safe UIDs; any
    other `studyUid` is a no-op / `null`.
  - A draft over 2,000,000 characters of JSON is refused by rejecting with `code: "DV_DRAFT_TOO_LARGE"`.
  - `saveDraft(uid, null)` removes it.
- Produces `defaultSinkFor(provider, win = globalThis): StudySink`, the main seam decision: a `DirectorySink` when
  `provider.directoryHandle` exists and the window has `FileSystemFileHandle.prototype.createWritable`, else a
  `DownloadSink`.
- Produces: `globalThis.DVSinks = {DirectorySink, DownloadSink, localDrafts, defaultSinkFor, safeUidSegment}`.

- [ ] **Step 1: Failing tests** `sinks.test.js`. A small in-memory fake of `FileSystemDirectoryHandle` lives in
  `test/fake-fs-handle.js`: `getDirectoryHandle(name, {create})`, `getFileHandle(name, {create})`, `createWritable`,
  `queryPermission`, `requestPermission` (configurable answer), and a write that can be made to throw for a named file.
  - `safeUidSegment`: accepts `"1.2.840.10008"`. Returns `null` for `".."`, `"."`, `""`, `"1.2/3"`, `"..\\x"`, `"1.2\u00003"`,
    `"1a.2"`, `" 1.2"`, and a 65-character string.
  - `DirectorySink writes under dcmnorm-viewer/<series>/<sop>.dcm`: the fake tree holds exactly that path with the bytes.
  - `unsafe UID fails only that object`: two objects, one with seriesUid `"../etc"`. The result is
    `stored: [good]`, `failed: [{sopInstanceUid: bad, error: /unsafe UID/}]`, and the tree has nothing outside
    `dcmnorm-viewer/<good series>/`.
  - `never overwrites`: storing the same SOP twice gives `failed[0].error === "exists"`, and the first bytes are kept.
  - `permission refused`: `requestPermission` → `"denied"` fails every object with `"permission"` and writes nothing.
  - `one write throwing`: the other objects are still stored.
  - `DownloadSink`:
    - with a fake `doc` capturing `<a download>` clicks, one object gives one click named `<sop>.dcm`;
    - three objects give one `.zip`, which `ZipProvider` (src/core/providers/zip.js) lists back as the three safe paths
      with identical bytes.
  - `localDrafts`: round-trips; returns `null` after `saveDraft(uid, null)`; rejects an oversize draft with
    `DV_DRAFT_TOO_LARGE`; ignores a studyUid of `"../x"`.
  - `defaultSinkFor`: a provider with `directoryHandle`, on a window with `createWritable`, gives `"directory"`; without
    either, `"download"`.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): write seam: DirectorySink (UID-sanitised paths), DownloadSink, drafts`.

### Task 3: `start()` wiring: the default sink, the identity plugin, real plugin gating

**Files:**
- Create: `viewer/src/viewer/identity.js`, global `DVIdentity`, a classic script.
- Modify:
  - `viewer/src/start.js`:
    - `sink`: `undefined` means the default (`DVSinks.defaultSinkFor(provider)` once the shell has opened); `null` means
      none; an object is the host's own;
    - `DcmnormViewer.sink()` returns the sink in effect;
    - `DcmnormViewer.identity()`.
  - `viewer/src/viewer/open-shell.js`: `opened` resolves `{source, studyUid, provider}` (`provider` null for a host
    source).
  - `viewer/src/viewer/hooks.js`: each hook call is wrapped in try/catch (the deferred phase 1-2 ledger item) through
    `DVHooks.call(name, ...args)`.
  - `viewer/app/index.html`: the identity modal markup (`#dv-identity-modal`: one text input `#dv-identity-name`, Save and
    Cancel).
- Test: `viewer/test/identity.test.js`; additions to `viewer/test/seam.test.js`.

**Interfaces:**
- Produces: the `identity` plugin contract (spec §5.4): `{ current(): {name: string, id?: string} | null |
  Promise<...> }`.
- Produces: `DVIdentity.local(storage) -> {current(), set(name), clear()}`, backed by localStorage key `dv-identity-name`.
- Produces: `DVIdentity.ensure(identity, {doc}) -> Promise<{name, id?, key}>`.
  - It returns the current identity, or else shows `#dv-identity-modal` and resolves after the user saves a non-empty name
    (trimmed, at most 64 characters).
  - It rejects with `AbortError` on Cancel.
  - `key` is `(id || name).toLowerCase()`: the `by` / marker `user`.
- Produces: `DVIdentity.forSession()`, the host's identity plugin when `DcmnormViewer.can("identity")`, else the local one.
- Produces: `DcmnormViewer.sink(): StudySink | null` and `DcmnormViewer.identity(): identity`.
- Produces: `DVHooks.call(name, ...args)`.

- [ ] **Step 1: Failing tests:**
  - `identity.test.js`:
    - `local identity` with a fake storage: `current()` is `null`, then after `set("  Ana  ")` it is `{name: "Ana"}`.
    - `ensure` with a fake doc whose modal "Save" is triggered resolves `{name: "Ana", key: "ana"}`.
    - Cancel rejects with `AbortError`.
    - A host identity `{current: () => ({name: "X", id: "U-1"})}` gives key `"u-1"` without opening the modal.
  - `seam.test.js`:
    - `default sink`: a stubbed `DVLocalShell.open` resolving `{provider: {directoryHandle: {}}}` with `createWritable`
      present gives `DcmnormViewer.sink().kind === "directory"`;
    - `start({sink: null})` gives `sink() === null`;
    - a host sink object is returned as is.
    - `hooks`: a host hook that throws doesn't stop the next one, and `console.error` gets one call.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement. The sink is chosen once `shell.opened` resolves, before `startViewer`.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS. The existing host-provider specs are unchanged.
- [ ] **Step 5: Commit** `feat(viewer): default sink per provider, identity plugin, hooks isolated`.

### Task 4: Saved objects appear at once: `addObjects` on the source, metadata reload in the store

**Files:**
- Modify:
  - `viewer/src/core/decode/wasm-source.js`:
    - add `"addObjects"` to `LOCAL_CAPABILITIES`;
    - add `addObjects(objects)`.
  - `viewer/src/viewer/study-store.js`: `reloadStudyMetadata(studyUid)`.
  - `viewer/src/viewer/viewer-main.js`: on `dv:study-metadata-changed`, re-render that study's series panel (the existing
    series-panel render path) and re-run `DVMeasurementSave`/`KeyImages` hydration (added in Tasks 6 and 7).
  - `viewer/src/viewer/study-source.js`: document `addObjects` as an optional source method gated on
    `can("addObjects")`.
- Test: `viewer/test/add-objects.test.js`.

**Interfaces:**
- Produces: `source.addObjects(objects: StoredObject[]) -> Promise<{added: string[]}>`.
  - It indexes `new Blob([obj.bytes])` entries through the public `indexFiles(new FileListProvider(files), {readHeaders})`.
    No other `file-index.js` internal is touched, to limit clashes with phase 3.
  - It merges the instances (and any new series) into the open patient's study.
  - It drops `_loaded.get(studyUid)` so the next `studies.metadata` rebuilds.
  - An object of another patient or study is skipped.
- Produces: `StudyStore.reloadStudyMetadata(studyUid) -> Promise<entry>`.
  - It re-requests `studies.metadata` and updates the same entry object in place (`metadata`, `seriesList`).
  - It then dispatches `document` `CustomEvent("dv:study-metadata-changed", {detail: {studyInstanceUID}})`.
  - It does not reset selections or textures.

- [ ] **Step 1: Failing test** `add-objects.test.js`, with WasmSource over `makeLocalFixtures` in node as
  `local-wasm-source.test.js` does:
  - Build a minimal GSPS with `DVObjects` (`baseDataset` + ContentLabel, marker) for study A1.
  - `await source.addObjects([obj])`.
  - `studies.metadata` for A1 now lists the GSPS SOP in a series with the object's seriesUid.
  - The CT instances are unchanged.
  - A second `addObjects` with a study-B1 object adds nothing to A1, and `added` is `[]`.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): saved objects join the open study (source.addObjects, metadata reload)`.

### Task 5: Measurement GSPS builder (port of `SBR:gsps.js` measurement part)

**Files:**
- Create: `viewer/src/core/objects/gsps.js`.
  - Port `planMeasurementGsps`, `buildMeasurementGsps`, `measurementShapes`, `measurementGspsSkip`, `textBox`, `storedRecord`
    and their helpers from `SBR:gsps.js` lines 300-584.
  - Leave out the snapshot GSPS (`buildSnapshotGsps` and friends).
- Modify: `viewer/src/core/objects/index.js` (export).
- Test: `viewer/test/objects-gsps.test.js`.

**Interfaces:**
- Consumes: Task 1 `common.js`.
- Produces: `planMeasurementGsps({facts, metadata, saveId, measurements, by, user, supersedesBySeries, now?}) ->
  {objects: {kind: "gsps", dataset, sopInstanceUid, seriesInstanceUid, seriesUid}[], skipped: {id, reason}[]}`.
  - `measurements` are `DVMeasurementSave.toRequestMeasurement` outputs.
  - `supersedesBySeries: {[imageSeriesUid]: {sops: string[], emptyImages?: [{sop, sopClass, image}]}}`. A series listed
    there with no measurements left becomes a tombstone (SafeBridge's `emptyImages` path).
- The differences from SafeBridge are exactly these:
  - SOP UID: `randomUid()`.
  - Series UID: `seriesUidFor(metadata, "measurements") || randomUid()`, shared by every object of the save.
  - InstanceNumber: from `nextInstanceNumber`.
  - Layer `DV MEASUREMENTS`, layer description `Measurements`, ContentLabel `DV_MEASURE`.
  - Records go to `PRIVATE.recordsTag`.
  - Every object gets a marker `{user, set: "gsps:<imageSeriesUid>", supersedes, savedAt}`.
  - ContentCreatorName and OperatorsName `(0008,1070)` are `pn(by)`.
  - The modality comes from `facts`, not `study.T00080060`.

- [ ] **Step 1: Failing tests** `objects-gsps.test.js`. The measurements come from records over the `makeLocalFixtures` CT
  and MR facts:
  - `round trip`: a length, an ellipse and a text on CT series 1, plus an angle on MR frame 2:
    - this gives two GSPS objects;
    - `encodeObject` → `addObjects` on a WasmSource (Task 4) → `recordsFromMetadata(metadata, A1)` returns the four ids, with
      the same points, frame, `owner === "ana"` and `gsps` = the new SOP;
    - `readJson` shows ContentLabel `DV_MEASURE`, creator `DCMNORM VIEWER` at `00990020`, ContentCreatorName `Ana`, and a
      GraphicAnnotationSequence with POLYLINE, ELLIPSE and TEXT.
  - `skips`: these are in `skipped` with reasons `colour_image`, `mpr` and `sop_class_unknown`, and no object is built for
    them:
    - a record on the RGB US;
    - a patient-space record;
    - a record without sopClass.
  - `tombstone`: `measurements: []` with `supersedesBySeries` for CT series 1 gives one object whose marker has
    `empty: true` and `supersedes: [old]`. After `addObjects`, `supersededSopUids` hides both the old one and the tombstone.
  - `series reuse`: a second plan on metadata that already holds a DV GSPS reuses its SeriesInstanceUID.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Port.
- [ ] **Step 4:** `npm test`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): measurement GSPS builder (DV_MEASURE, DCMNORM VIEWER records and marker)`.

### Task 6: Save controller, Save button, drafts and re-read of measurements

**Files:**
- Create: `viewer/src/viewer/study-save.js`, global `DVStudySave`, a classic script loaded after `key-images.js`.
- Modify:
  - `viewer/src/viewer/measurement-save.js`:
    - export `ownRecords()`;
    - add the pure `planSeriesSave(ownRecords, storedOwn)`;
    - `hydrate` is now called (by `study-save.js`).
  - `viewer/src/viewer/viewer-main.js` `initStudyTools()`: `DVStudySave.init(...)` when `DcmnormViewer.sink()` is non-null.
  - `viewer/app/index.html`:
    - top-bar `#dv-btn-save` ("Save", a `.badge` with the unsaved count, a caret menu);
    - the menu has `#dv-save-name` ("Saving as Ana · Change…") and `#dv-save-download` ("Download instead"; shown only
      after a DirectorySink failure);
    - the button is hidden when there is no sink.
  - `viewer/app/css/local.css`: button and badge styles.
- Test: `viewer/test/study-save.test.js`; a new spec file `viewer/test/ui/write-path.spec.js`.

**Interfaces:**
- Consumes: `DVObjects` (Tasks 1 and 5), `DcmnormViewer.sink()` / `identity()` (Task 3), `source.addObjects` /
  `studyStore.reloadStudyMetadata` (Task 4).
- Produces: `DVMeasurementSave.planSeriesSave(own: record[], storedOwn: {sop, series, ids: string[], images}[]) ->
  {[seriesUid]: {records, supersedes: string[], emptyImages}}`.
  - Series S is dirty when an own image-space record in S has `gsps == null`, or when the id set of S's stored own GSPS
    differs from the current own ids in S.
- Produces: `DVStudySave.latestOwn(metadata, user, setPrefix) -> [{sop, series, set, ids, images}]`, a pure function. It
  reads the newest non-superseded own object per `set`, using markers and `privateText`.
- Produces `DVStudySave`:
  - `init({studyUid, studyStore, grid, source, sink, identity}) -> boolean`.
  - `state() -> {dirty: {measurements: number, keyImages: boolean, report: boolean}, saving: boolean, lastError}`.
  - `save() -> Promise<{stored, failed, skipped}>`. Concurrent calls share the run in progress, then run once more if
    something is still dirty.
  - `storeObjects(objects, {supersedes}) -> Promise<result>`: for one-off actions (SC, REG, report). It adds what was
    stored to the source and reloads the metadata.
  - `register(part)`, where `part = {name, dirty(): boolean | number, build(ctx) -> {objects, skipped, onStored(result)},
    draft(): unknown, restore(draft)}`. Tasks 7 and 12 add `keyImages` and `report` parts; this task adds `measurements`.
  - `ctx = {facts, metadata, user, by, now, saveId}`.
- Behaviour:
  - **Drafts:** every hook change debounces 500 ms into `sink.saveDraft(studyUid, {v: 1, parts: {name: draft}})`. On
    init, `loadDraft` → each part's `restore`. A successful save with nothing dirty left calls `saveDraft(uid, null)`.
  - **Hydration:** `DVMeasurementSave.hydrate({me: user, knownSops: draft ? draft knownSops : [], keepOwn: !!draft})` on
    init and on `dv:study-metadata-changed`.
  - **Order of a save:** `DVIdentity.ensure` → build every part → `sink.store(objects, {supersedes: all marker
    supersedes})`. Then:
    - `DVMeasurementSave.applyStored({id: sop})` only for series whose object was stored;
    - `source.addObjects(stored objects)` when `source.can("addObjects")`, then `reloadStudyMetadata`.
  - **Failures:**
    - A failed object leaves its records unsaved (`gsps` stays null).
    - Because markers live inside the new object, a failed object can't supersede anything.
    - The status line says what happened, for example "Saved 2 objects; 3 measurements not saved (MPR or colour images);
      1 failed (permission)".
    - On a DirectorySink failure, `#dv-save-download` re-runs the same objects through a `DownloadSink`.

- [ ] **Step 1: Failing tests:**
  - `study-save.test.js`, with node and fake sink, store, source and identity objects:
    - `planSeriesSave`: an unsaved record → dirty; all saved with the same ids → clean; a stored id removed → dirty, with
      `supersedes` = that GSPS.
    - `two saves at once make one set`: `save()` twice before the fake sink resolves → `sink.store` is called once with one
      object per dirty series.
    - `skipped stay in the draft`: an MPR record and a US record give `skipped.length === 2`; they are still in the draft
      `saveDraft` received; `state().dirty.measurements === 2`; the status text matches `/2 measurements not saved/`.
    - `partial failure`: the sink fails the CT GSPS and stores the MR one. Only the MR records get `gsps`; the draft is
      kept; `lastError.kind === "gsps"`.
    - `identity cancelled`: nothing is stored, and the draft is unchanged.
  - `write-path.spec.js` (Playwright). Helpers:
    - `opfsStudy(page, folderName)`: in the page, copy the fixture files from a hidden `<input webkitdirectory>` into
      `navigator.storage.getDirectory()/<folderName>`.
    - Start with `DcmnormViewer.start({provider: new DVProviders.DirectoryProvider(dirHandle)})` and autostart off.
    - Set `localStorage["dv-identity-name"] = "Ana"` in an init script.
    - Add measurements with `studyStore.getMeasurementStore().add(...)` on the open CT image.

    Cases:
    - `save writes a GSPS file and it re-opens editable`:
      - add a length → the Save badge shows 1 → click Save;
      - OPFS holds `<folder>/dcmnorm-viewer/<series>/<sop>.dcm`;
      - a PR thumbnail appears without a reload;
      - reload and start again on the same OPFS folder → the Findings tab lists the length as own (an `x` button is
        present, not read-only), and the badge is empty.
    - `an edit supersedes`: move a point, Save → a second file exists; after reopen the Findings list shows one length (the
      new points), and the series panel shows one PR, not two.
    - `the draft survives a reload`: add a length, reload without saving → after start it is listed and the badge shows 1.
    - `first save asks for a name`: no `dv-identity-name` → the modal shows; Cancel writes nothing; entering "Bo" saves
      with ContentCreatorName `Bo` (check the file through `readJson` in the page via `DVObjects`).
- [ ] **Step 2:** Run `node --test test/study-save.test.js` and `npx playwright test test/ui/write-path.spec.js`. Expected:
  FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): Save to study: measurement GSPS through the sink, drafts, re-read as editable`.

### Task 7: Key images as KOS (port of `SBR:kos.js`) and `KeyImages.fromMetadata`

**Files:**
- Create: `viewer/src/core/objects/kos.js`, a port of `buildKos` without the report, version, `derivedUid` or
  `referencedRequest(study, procedure)` report paths. `referencedRequest` keeps the accession number only.
- Modify:
  - `viewer/src/viewer/key-images.js`:
    - `fromMetadata(metadata, user) -> {items: ref[], title, kosSop} | null` (pure);
    - `init` restores from it when no draft has key images.
  - `viewer/src/viewer/viewer-main.js`: `clientConfig.Permissions` gains `"study.key_images"` when `DcmnormViewer.sink()`
    has the `"kos"` capability. Without it, key images stay hidden as today.
  - `viewer/src/viewer/study-save.js`: the `keyImages` part.
- Test: `viewer/test/objects-kos.test.js`; additions to `write-path.spec.js`.

**Interfaces:**
- Produces: `buildKos({facts, metadata, title, references, extraSeries?, by, user, supersedes, now?}) -> {kind: "kos",
  dataset, sopInstanceUid, seriesInstanceUid}`.
  - The series comes from `seriesUidFor(metadata, "kos") || randomUid()`.
  - The marker is `{set: "kos"}`.
  - The tombstone is `references: []` with the replaced KOS in `extraSeries` (a COMPOSITE item) and the marker
    `empty: true`.
- Produces: the `keyImages` save part:
  - dirty when the items or the title differ from the last stored KOS;
  - `onStored` calls `KeyImages.setStored({"sop:frame": kosSop})`.
- `fromMetadata` picks the newest non-superseded KOS whose marker user equals `user`, from either creator. It reads its
  IMAGE items from `ContentSequence` in the instance metadata, the way the study-store KOS rule reads them, and the title
  from `ConceptNameCodeSequence`.

- [ ] **Step 1: Failing tests:**
  - `objects-kos.test.js`:
    - `round trip`: two CT images plus MR frame 3, title 113004 "For Teaching" → `addObjects` → `fromMetadata(metadata,
      "ana")` gives the three refs (the MR with `frame: 3`) and title value `113004`.
    - `readJson` shows template `2010`, an observer PNAME `Ana`, and an evidence sequence with two series.
    - `tombstone hides the old note`.
    - `another user's KOS isn't restored as mine`.
  - `write-path.spec.js` `key image saves as KOS and comes back`: press `K` on the CT → Save → after reopen, the Key images
    strip shows one tile with the stored tick.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): key images saved as KOS and restored from the study's files`.

### Task 8: DownloadSink end to end

**Files:**
- Modify: `viewer/test/ui/write-path.spec.js` only, plus any fix it exposes in `download.js` or `study-save.js`.

**Interfaces:**
- Consumes: Tasks 2 and 6.

- [ ] **Step 1: Failing spec** `files picked without a folder save as a download and re-open together`:
  - open the `alpha` fixture through the files input (FileListProvider, no handle), so `DcmnormViewer.sink().kind` is
    `"download"`;
  - add a length and mark a key image, then Save;
  - `page.waitForEvent("download")` gives a `.zip` with two `dcmnorm-viewer/<series>/<sop>.dcm` entries;
  - the PR and KO thumbnails appear without a reload;
  - reload, then open the fixture files plus the zip's extracted files → the length is own and editable, and the key image
    is stored.
  - Also `download name is safe`: the suggested filename matches `/^dcmnorm-viewer-\d{8}-\d{6}\.zip$/`.
- [ ] **Step 2:** Run; FAIL if anything is missing. Otherwise it is already green; record that in the commit.
- [ ] **Step 3:** Fix what it exposes.
- [ ] **Step 4:** `npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `test(viewer): DownloadSink save and re-open end to end`.

### Task 9: Secondary Capture: "Save image as DICOM" (port of `SBR:sc.js`)

**Files:**
- Create: `viewer/src/core/objects/sc.js`.
- Modify:
  - `viewer/src/viewer/viewport-controller.js`: `captureRgb() -> Promise<{rgb: Uint8Array, width, height, ref} | null>`.
    - It builds on `_composeViewportCanvas({scale: 1})` and `getImageData`, dropping alpha.
    - `ref` is the shown image `{series, sop, sopClass, frame?}`.
  - `viewer/app/index.html`: `#btn-save-image` becomes a split button. Its menu has "Save as PNG" (today's action) and
    "Save as DICOM" (`#btn-save-image-dicom`).
  - `viewer/src/viewer/viewport-context-menu.js`: add a `save-image-dicom` item next to `save-image`.
  - Both new items are shown only when the sink has `"sc"`.
- Test: `viewer/test/objects-sc.test.js`; `write-path.spec.js`.

**Interfaces:**
- Produces: `buildSecondaryCapture({facts, metadata, rgb, width, height, source?: ref, caption?, by, user, now?}) ->
  {kind: "sc", dataset, bulk: rgb, sopInstanceUid, seriesInstanceUid}`.
  - Single-frame RGB8, PlanarConfiguration 0, ConversionType WSD, BurnedInAnnotation YES, LossyImageCompression 00,
    ImageType DERIVED\SECONDARY, SourceImageSequence from `source`.
  - Device manufacturer and model come from `EQUIPMENT_DEFAULT`.
  - Marker `{set: "sc", supersedes: []}`.
  - PixelData is the bulk.
  - It throws on a size of 0 or over 65535.
- Produces: `DVStudySave.saveImage(controller) -> Promise<result>`, which goes through `storeObjects`.

- [ ] **Step 1: Failing tests:**
  - `objects-sc.test.js`: a 3×2 RGB ramp → encode → `readJson` shows Rows 2, Columns 3, SamplesPerPixel 3, and the
    PixelData bulk equals the 18 bytes. SourceImageSequence references the CT SOP. Width 0 throws.
  - Spec `save image as DICOM`: on the CT, "Save as DICOM" → a new "Saved Images" series thumbnail appears and renders
    (no console error). After reopen it is still there.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): Save image as DICOM (Secondary Capture)`.

### Task 10: Rust: Spatial Registration builder on wasm32, and the `writeSpatialRegistration` wasm export

**Files:**
- Modify: `src/dicom_io/spatial_registration.rs`.
  - Add `pub struct RegistrationBuildEnv<'a> { pub date: String, pub time: String, pub new_uid: Option<&'a dyn Fn() ->
    String> }`.
  - Add `pub fn build_spatial_registration_in(spec: &Json, copy_from: Option<&DefaultDicomObject>, env:
    &RegistrationBuildEnv) -> Result<DefaultDicomObject, SpatialRegistrationError>`. It is the current body, with
    `now_date_time()` replaced by `env.date` / `env.time`, and `generate_uid()` replaced by `env.new_uid`. With `None` and
    no `sopInstanceUid` / `seriesInstanceUid` in the spec, it returns
    `InvalidSpec("sopInstanceUid is required here (no UID generator)")`, and the same for the series.
  - It validates `date` against `^\d{8}$` and `time` against `^\d{6}$`, else returns `InvalidSpec`.
  - `build_spatial_registration` (signature unchanged) stays `#[cfg(not(target_arch = "wasm32"))]` and calls `_in` with
    `RegistrationBuildEnv::system()` (`SystemTime` + `generate_uid`). The `SystemTime` and `volume_export` imports move
    under that cfg.
- Modify: `src/dicom_io/mod.rs`. `mod spatial_registration` and its `pub use` (`read_spatial_registration`,
  `validate_spatial_registration`, `build_spatial_registration_in`, `RegistrationBuildEnv`, `format_ds`,
  `is_spatial_registration_sop_class`, `SpatialRegistrationError`) compile on every target. `build_spatial_registration`
  keeps its gate, and the tests module stays non-wasm.
- Create: `bindings/wasm/src/registration.rs`, with `mod registration;` and `pub use` in `lib.rs`.
- Modify: `bindings/wasm/test/smoke.mjs`, `bindings/wasm/README.md` (export list),
  `src/dicom_io/spatial_registration_tests.rs`.

**Interfaces:**
- Produces (Rust, natively testable): `pub fn write_spatial_registration_impl(spec_json: &str, copy_from: Option<&[u8]>,
  date: &str, time: &str) -> Result<WrittenRegistration, String>`.
  - `WrittenRegistration { json: String, dataset: String /* standard DICOM JSON, hex keys */, sop_instance_uid: String,
    series_instance_uid: String, data: Vec<u8> }`.
  - `new_uid: None`: the browser caller supplies the UIDs.
- Produces (JS): `writeSpatialRegistration(specJson: string, copyFrom?: Uint8Array) -> { json: string, dataset: string,
  sopInstanceUid: string, seriesInstanceUid: string, data: Uint8Array }`.
  - The date and time are UTC, from `js_sys::Date`.
  - The TypeScript type `WrittenSpatialRegistration` is declared in the custom section, the way `RenderedFrame` is.
  - A bad spec throws a `JsError` carrying the `InvalidSpec` message.

- [ ] **Step 1: Failing Rust tests:**
  - In `spatial_registration_tests.rs`:
    - `build_in_uses_given_clock_and_uids`: env date `20261212`, time `101500`, `new_uid: None`, spec with both UIDs →
      InstanceCreationDate `20261212`, ContentTime `101500`, the SOP UID is the spec's.
    - `build_in_without_uid_generator_requires_uids`: no `sopInstanceUid` → `InvalidSpec` naming `sopInstanceUid`.
    - `build_in_rejects_bad_clock`: date `2026-12-12` → `InvalidSpec`.
    - `build_matches_build_in`: the existing `spec()` through both functions gives the same `read_spatial_registration`
      JSON, ignoring UIDs and dates.
  - In `bindings/wasm/src/registration.rs` `#[cfg(test)]`:
    - `impl_round_trips`: `write_spatial_registration_impl` → `read_dicom_bytes(&data)` →
      `read_spatial_registration` has 2 registrations, the moving item's matrix equals the spec's, and `dataset` parses as
      JSON with `"00080016"` = the REG SOP class.
    - `impl_rejects_same_frame`: one FoR for both → Err containing "already registered".
- [ ] **Step 2:** `cargo test -p dcmnorm spatial_registration` and `cargo test -p dcmnorm-wasm registration`. Expected:
  FAIL (does not compile).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Verify:
  - `cargo test -p dcmnorm spatial_registration` and `cargo test -p dcmnorm-wasm registration`: PASS.
  - `cargo clippy -p dcmnorm -p dcmnorm-wasm --all-targets -- -D warnings`: clean.
  - `cargo build -p dcmnorm-wasm --target wasm32-unknown-unknown --profile wasm-release`: builds.
  - Then `bindings/wasm/build.sh && (cd bindings/wasm && npm test)`, with `smoke.mjs` extended: `writeSpatialRegistration`
    of a two-FoR spec → `readJson(data)` has SOPClassUID `1.2.840.10008.5.1.4.1.1.66.1`; the same FoR throws.
  - `cd viewer && npm run sync-wasm && npm test`: PASS.
- [ ] **Step 5: Commit** `feat(wasm): writeSpatialRegistration (Spatial Registration builder on wasm32)`.

### Task 11: Registrations saved as REG through the sink

**Files:**
- Create: `viewer/src/core/objects/reg.js`.
- Modify:
  - `viewer/src/viewer/registration-controller.js`:
    - `frCreateMemoryRegistrationStore({storeReg?})`: when given `storeReg(record, {fixedInstances, movingInstances})`,
      its `store()` uses it and answers `{status: 200, body: record}` / `{status: 422}` / `{status: 500}`;
    - `canStoreToStudy` is also true when the sink has `"reg"`;
    - DICOM REG edges read from metadata skip SOPs in `supersededSopUids(metadata)`.
  - `viewer/src/viewer/study-save.js`: `storeRegistration(record, instances)`. It builds the spec from the record (`fixed` /
    `moving` FoR, study and series; the matrix; `registrationType`: `manual` for manual or captured, `auto` for rigid or
    auto) and the study facts (`patient`, `study`).
  - The "Save registration to study" status copy says "saved to the study's folder" or "downloaded" by sink kind.
- Test: `viewer/test/objects-reg.test.js`; additions to `registration-save.test.js`.

**Interfaces:**
- Consumes: wasm `writeSpatialRegistration` (Task 10), reached through `initDicom`'s module.
- Produces: `buildRegistration({facts, metadata, record, fixedInstances, movingInstances, by, user, supersedes, now?}) ->
  {kind: "reg", dataset, sopInstanceUid, seriesInstanceUid}`.
  - It calls wasm with `sopInstanceUid` and `seriesInstanceUid` (`seriesUidFor(metadata, "reg") || randomUid()`),
    `seriesNumber` 9908, `contentCreatorName`, and `manufacturer: "dcmnorm"`.
  - It then parses `dataset`, adds `privateMarker({set: "reg:<movingFor>|<fixedFor>"})`, and leaves re-encoding to
    `encodeObject`.
  - `supersedes` is the user's previous REG of that pair (`latestOwn`).

- [ ] **Step 1: Failing tests:**
  - `objects-reg.test.js`:
    - a record with a translation matrix → encode → `readJson` has the REG SOP class, ContentCreatorName `Ana`, PatientName
      from the facts, and a marker set `reg:<m>|<f>`;
    - a second save of the same pair lists the first in `supersedes`, and `supersededSopUids` hides it.
  - `registration-save.test.js`:
    - `the page store saves through a sink with reg`: with `DcmnormViewer.sink()` faked to capabilities `{reg}`, the menu
      offers `save`, and `saveToStudy` → `sink.store` receives one `kind: "reg"` object;
    - `no sink: not offered` (the existing behaviour is kept);
    - `a superseded REG is not an edge`.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): Save registration to study writes a DICOM REG through the sink`.

### Task 12: Report SR and the basic report panel

**Files:**
- Create: `viewer/src/core/objects/sr.js`. It is a trimmed port of `SBR:sr.js`: the TID 2000 document plus
  `buildMeasurementGroup` / `scoordOf` and its unit and concept tables. It has no versions, signing, addenda,
  canonical-text renderer or snapshots.
- Create: `viewer/src/viewer/report-panel.js`, global `DVReportPanel`, a classic script.
- Modify:
  - `viewer/app/index.html`: a third sidebar tab `#sidebar-tab-report` ("Report") and pane `#sidebar-pane-report`, with:
    - `#dv-report-findings` and `#dv-report-impression` (textareas);
    - `#dv-report-measurements` (checkbox list of the study's measurements, own ones checked);
    - `#dv-report-pdf` (checkbox "Also save a PDF", wired in Task 13);
    - `#dv-report-save` ("Save report");
    - `#dv-report-state` ("Saved 14:02 by Ana" / "Unsaved changes").
  - `viewer/src/viewer/findings-panel.js`: `TABS` gains `"report"`.
  - `viewer/src/viewer/study-save.js`: the `report` part.
- Test: `viewer/test/objects-sr.test.js`; `write-path.spec.js`.

**Interfaces:**
- Produces: `buildReportSr({facts, metadata, report: {findings, impression}, measurements: requestMeasurement[], by, user,
  supersedes, predecessor?: {series, sop}, now?}) -> {kind: "sr", dataset, sopInstanceUid, seriesInstanceUid}`.
  - SOP class Comprehensive SR. CompletionFlag `COMPLETE`, VerificationFlag `UNVERIFIED`.
  - Root CONTAINER (LN 18748-4) with template DCMR 2000, the language code, and the observer context (person `by`).
  - CONTAINER (DCM 121070 "Findings") holds one TEXT (DCM 121071) per non-empty paragraph, then one measurement group per
    measurement.
  - CONTAINER (DCM 121072 "Impression") holds TEXT items (DCM 121073).
  - CurrentRequestedProcedureEvidenceSequence covers every referenced image. PredecessorDocumentsSequence holds the
    superseded SR.
  - Records: `{v: 1, kind: "report", findings, impression, measurementIds, savedAt, by}`.
  - Marker `{set: "sr"}`.
- Produces: `DVReportPanel.init({studyUid, studyStore}) -> boolean`.
  - The tab is shown only when the sink has `"sr"` and the host gave no `reporting` plugin.
  - On init and on `dv:study-metadata-changed` it fills the fields from the newest own SR's record (`latestOwn(..., "sr")`)
    unless a draft has them.
  - Its save part is dirty when the text or the checked ids differ from the stored record.
  - "Save report" calls `DVStudySave.save()` for the report part.

- [ ] **Step 1: Failing tests:**
  - `objects-sr.test.js`:
    - findings "Two nodules.\n\nNo effusion.", impression "Stable.", one CT length → `readJson`: three TEXT items under the
      right containers, a measurement group with a SCOORD POLYLINE selected from the CT SOP and a NUM in mm;
    - the record round-trips through `privateText`;
    - a findings text of `Müller` survives.
    - A second SR with `predecessor` has a PredecessorDocumentsSequence, and the first is hidden by `supersededSopUids`.
  - Spec `report saves as SR and re-opens in the panel`: type findings, Save report → an SR series thumbnail appears; the
    SR renders in a pane (the viewer's SR display, no console error); after reopen the panel holds the same text and the
    state reads "Saved … by Ana".
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): basic report panel saved as Comprehensive SR`.

### Task 13: Encapsulated PDF of the report (own minimal PDF writer)

**Files:**
- Create: `viewer/src/core/objects/pdf-writer.js`.
  - PDF 1.4, base-14 Helvetica and Helvetica-Bold with WinAnsiEncoding, A4 or Letter, word wrap, page breaks, and a
    correct xref.
  - Uncompressed content streams; about 250 lines.
- Create: `viewer/src/core/objects/pdf.js`.
- Modify: `viewer/src/viewer/study-save.js` (the report part adds the PDF when `#dv-report-pdf` is checked).
- Test: `viewer/test/objects-pdf.test.js`; `write-path.spec.js`.

**Interfaces:**
- Produces: `writePdf({pages: "a4" | "letter", title, blocks: ({h: string} | {p: string} | {table: string[][]})[], header:
  string[], footer: (i, n) => string, creationDate: Date}) -> Uint8Array`.
  - It is deterministic for the same input. `/ID` is the SHA-less byte hash of the content (FNV-1a).
  - Characters outside WinAnsi become `?`.
- Produces: `renderReportPdf({facts, report, measurements, by, savedAt, branding}) -> Uint8Array`.
  - The header is patient name, ID, DOB and sex, then accession, study date and description.
  - Then the FINDINGS and IMPRESSION sections, and a MEASUREMENTS table (label, value, series, image).
  - The footer is "`<branding.notice>` · `<branding.name>` · Page i of N".
- Produces: `buildEncapsulatedPdf({facts, metadata, pdf: Uint8Array, title, by, user, supersedes, now?}) -> {kind: "pdf",
  dataset, bulk: pdf, ...}`.
  - SOP class 104.1, Modality DOC, MIMETypeOfEncapsulatedDocument `application/pdf`, DocumentTitle,
    ConceptNameCodeSequence LN 18748-4, BurnedInAnnotation YES.
  - EncapsulatedDocumentLength is the true length; EncapsulatedDocument is the bulk.
  - Marker `{set: "pdf"}`.

- [ ] **Step 1: Failing tests:**
  - `objects-pdf.test.js`:
    - the output starts with `%PDF-1.4`, ends with `%%EOF\n`, and every xref offset points at `n 0 obj`;
    - two calls give identical bytes;
    - 300 paragraphs make more than one page, with "Page 1 of N" in the first content stream;
    - `山田` becomes `??` and does not throw;
    - an encapsulated object round-trips with its EncapsulatedDocument bytes equal to the PDF, and
      EncapsulatedDocumentLength equal to its length (odd lengths included).
  - Spec `report with PDF`: tick "Also save a PDF", Save report → a "Report PDF" series appears, and the viewer's PDF view
    (pdf.js) renders page 1 without a console error.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`, then the built site:
  `node scripts/build-site.mjs --out dist/site && DV_UITEST_SITE=dist/site npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): encapsulated PDF of the report (in-browser PDF writer)`.

### Task 14: Docs, the SafeBridge reader hand-off, ledger cleanups

**Files:**
- Modify: `docs/viewer.md`.
  - Replace "Current limits: View only" with a "Saving" section covering:
    - where files go;
    - DirectorySink vs DownloadSink;
    - drafts in localStorage (`dv-draft-v1:*`) and what they hold;
    - the identity name;
    - supersession (nothing deleted);
    - what can't be saved (MPR and colour measurements stay drafts).
  - Host API: `sink` (`undefined` / `null` / own), the `StudySink` contract, `identity`, `source.addObjects`.
  - The "nothing about the study is stored" sentence becomes accurate: drafts are the exception.
- Modify: `viewer/PORTED_FROM.md`. Add rows for `SBR:{dicom-common,gsps,kos,sc,sr}.js` → `src/core/objects/*`, the
  trimmed parts, and "pdfkit replaced by `pdf-writer.js`".
- Create: `docs/viewer-safebridge-handoff.md`. It is a note for the SafeBridge repo; nothing is changed there. It holds the
  exact patch to SafeBridge's reader at `b7e3ed3dd339`:
  - `js/viewer/measurement-save.js`: `CONTENT_LABEL` → accept `["SB_MEASURE", "DV_MEASURE"]`. `JSON_TAG` → find the block
    by creator `["SAFEBRIDGE", "DCMNORM VIEWER"]`; copy `private-tags.js`.
  - `js/viewer/study-store.js`: `WORKSPACE_MARKER_TAG` and the `"SB_MEASURE"` check do the same.
  - A test to port: `viewer/test/compat.test.js` in reverse.
  - Why it is small: DV writes its block at `(0099,0020)`, so the slots are SafeBridge's.
  - Then the StudySink a SafeBridge "server" sink implements (`store` bytes to a STOW-like route; `supersedes` passed
    through), and the identity plugin mapping (user id → `id`).
- Modify (the ledger's deferred phase-5 items):
  - remove the dead reading-bar CSS from `app/css/viewer.css` / `local.css`;
  - remove the `ToolbarMirror` reading-bar id in `src/viewer/toolbar-mirror.js`;
  - `viewer-main.js` header: plugins are no longer nominal.
- Test: additions to `branding.test.js` (no new SafeBridge string under `viewer/`; `docs/` is outside its walk) and
  `closure.test.js` (every new module is in the closure).

- [ ] **Step 1: Failing test** `closure.test.js` `write path modules are in the page closure`. The closure contains
  `src/core/objects/{index,common,encode,gsps,kos,sc,reg,sr,pdf,pdf-writer}.js`, `src/core/sinks/*.js` and
  `src/viewer/{identity,study-save,report-panel}.js`.
- [ ] **Step 2:** Run; FAIL if anything is missing.
- [ ] **Step 3:** Write the docs and do the cleanups.
- [ ] **Step 4:** Verify:
  - `npm test && npm run test:ui`;
  - the built-site UI run;
  - `node bench/run.mjs --smoke`;
  - `cargo test -p dcmnorm spatial_registration`.

  All PASS.
- [ ] **Step 5: Commit** `docs(viewer): saving, host sink/identity API, SafeBridge reader hand-off`.

---

## Decisions made by the planner

1. **Port JS, except REG.** GSPS, KOS, SC, SR and PDF stay JS that emits DICOM JSON, so `writeJson` stays the one encoder
   and the SafeBridge diff stays readable. REG uses Rust, because the builder and its IOD checks already exist there
   (spec §7.5).
2. **The writer's private block is `(0099,0020)`.** Records go to `(0099,2010)` and the marker to `(0099,2011)`. Readers
   still go by creator. The SafeBridge patch then only needs to accept the new label and creator.
3. **Every viewer-made object carries the supersede marker.** Its `set` names the kind: `gsps:<series>`, `kos`, `sr`,
   `pdf`, `sc`, `reg:<moving>|<fixed>`. Supersession, `latestOwn` and series reuse all read the marker, and the existing
   `supersededSopUids` works unchanged. The sink's `supersedes` option is informational for DirectorySink and DownloadSink.
4. **Explicit Save button, with autosaved drafts.** SafeBridge autosaved to a server working set, but writing files on
   every edit would fill the folder with superseded objects. Drafts in localStorage cover reloads.
5. **Default identity.** It is a name asked for on the first save (modal), stored at `dv-identity-name`, and changeable from
   the Save menu. The "Settings" of spec §5.4 is that menu item. The user key is the lower-cased id or name.
6. **One series per object kind per study.** It is reused through the marker, with SafeBridge's series numbers
   (9902-9907, plus 9908 for REG) and plain descriptions without a product name.
7. **`source.addObjects` is an optional StudySource method** gated by `can("addObjects")`. A host source without it still
   saves. Its objects then appear on its own refresh.
8. **Measurements that can't become a GSPS** (MPR, colour) stay draft-only, with a status line saying so. There is no
   other DICOM home for them in v1.
9. **Key images are on only when the sink can store a KOS.** They need the `study.key_images` permission, as in
   SafeBridge.
10. **The report panel is a third sidebar tab** (Findings / Impression text, measurement checklist, optional PDF). It is
    hidden when a host gives `reporting`.
11. **The PDF writer is our own** (about 250 lines, base-14 fonts, Latin-1). It vendors nothing, so the licence and size
    stay small. Non-Latin-1 text prints as `?`, which is documented. Embedding a font and snapshots in the PDF are later
    work.
12. **SC and PDF bytes go through `writeJson`'s `bulkDataSource`**, not base64 `InlineBinary`.
13. **Wasm UIDs.** The wasm REG export takes UIDs from the caller (`crypto.getRandomValues` in the page) instead of making
    `uuid`/`getrandom` work on `wasm32-unknown-unknown`. The time comes from `js_sys::Date`, because `SystemTime` panics
    there.
14. **Playwright drives DirectorySink with an OPFS directory handle** through the host `provider` API, since
    `showDirectoryPicker` can't be automated. Measurements are added through the measurement store, not by mouse drags.

## Interfaces other phases depend on

- `StudySink` (spec §5.3) with `DirectorySink`, `DownloadSink`, `defaultSinkFor`, `localDrafts` (`globalThis.DVSinks`).
- `DcmnormViewer.sink()` / `identity()`; `start({sink: undefined | null | StudySink})`.
- `source.addObjects(objects)` plus `can("addObjects")`; `StudyStore.reloadStudyMetadata` and
  `dv:study-metadata-changed`. Phase 4's WSI measurements save as GSPS through `DVStudySave`'s `measurements` part.
- wasm `writeSpatialRegistration(specJson, copyFrom?)` and Rust `build_spatial_registration_in`.

## Open risks

- **Phase 3 overlap:**
  - phase 3 rewrites `wasm-source.js` / `file-index.js` (frame index, IndexedDB cache);
  - `addObjects` (Task 4) uses only `indexFiles` and the index's study map, but whichever phase lands second must rebase
    that method.
- **OPFS handles and `requestPermission`:** if Chromium's OPFS handle lacks `requestPermission`, DirectorySink must treat
  "no `requestPermission`, `queryPermission` absent" as granted.
- **SR display:** the viewer's existing SR display may not render every TID 2000 construct written here. Task 12's spec
  test catches a crash, not fidelity.
