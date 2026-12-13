# dcmnorm Viewer, phase 5: the write path — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The viewer saves what the user makes (measurement GSPS, key-image KOS, snapshot SC, Spatial Registration, a
basic report SR and its PDF) as DICOM files built in the browser. They go through a pluggable `StudySink`, show up at once,
and re-open as editable from the same folder.

**Architecture:**
- Object builders are pure ES modules in `viewer/src/core/objects/`. They are ported from SafeBridge's server builders and
  emit standard DICOM JSON, which dcmnorm-wasm `writeJson` turns into Part 10 bytes.
- REG is the exception. It is built in Rust (`build_spatial_registration_in`), reached through a new wasm export.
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
- **Pre-flight:** the plan was amended per
  `.superpowers/sdd/2026-12-12-viewer-phase5-write-path/preflight.md` (findings F1-F26; the owner accepted every ruling).
  - Task 6 is split into **6a** (controller) and **6b** (UI). The other task numbers are unchanged.
  - Each fix is written into the task it binds.

## Global Constraints

- Everything under `viewer/` is Apache-2.0. No new third-party code is vendored: the zip writer and the PDF writer are our
  own.
- No request may leave the page's origin. The Playwright fixture's off-origin and console-error checks stay on for every new
  test.
- No `SafeBridge` / `SB_` / `sb-` names under `viewer/`, except lines marked `// compat: SafeBridge`. `branding.test.js`
  enforces part of this. The SafeBridge hand-off note therefore lives in `docs/`, not `viewer/`.
- **Writer identity:**
  - private creator `DCMNORM VIEWER`, written at `(0099,0020)`;
  - so records go to `(0099,2010)` (UT JSON) and the supersede marker to `(0099,2011)` (UT JSON);
  - GSPS ContentLabel `DV_MEASURE`.
  - Readers find the block through the creator (`src/viewer/private-tags.js`, global `DVPrivateTags`), never by slot.
- **Record schema:** the GSPS record JSON keeps SafeBridge's: `{v: 1, saveId, savedAt, by, series, measurements[]}`. The
  marker is `{v: 1, user, set, supersedes: [SOP UIDs], savedAt, empty?: true}`.
- **UIDs:** new UIDs are `2.25.<decimal of a random 128-bit value>`, from `crypto.getRandomValues`. No derived/SHA-1 UIDs.
- **Writes:** DirectorySink writes only `<opened folder>/dcmnorm-viewer/<SeriesInstanceUID>/<SOPInstanceUID>.dcm`.
  - Each UID segment must match `^[0-9]+(\.[0-9]+)*$` and be at most 64 characters: digit components joined by single
    dots, so never `.` or `..` (amended from `^[0-9.]{1,64}$`, which let a trailing or doubled dot through). Anything
    else fails that object; it is never rewritten.
  - An existing file is never overwritten, and nothing is ever deleted.
- **Dates and text:** objects carry the source's TimezoneOffsetFromUTC when it has one, with their own DA/TM in that
  offset; without one, no offset and local DA/TM (superseded the original "UTC with `+0000`", which relabelled the copied
  StudyDate/StudyTime; see docs/viewer.md "Details of the objects").
  - SpecificCharacterSet `ISO_IR 192` is always set: `writeJson` throws on non-ASCII text without it.
  - Bulk values (SC PixelData, EncapsulatedDocument) are VR `OB`: `writeJson` rejects odd-length `OW` bulk.
- **Builder outputs** are `{kind, dataset, sopInstanceUid, seriesInstanceUid, bulk?}`. Only `StoredObject` (spec §5.3,
  made by `encodeObject`) has `seriesUid` (F17).
- **Sink capabilities** are a `ReadonlySet` (spec §5.3), tested with `sink.capabilities.has("kos")` (F11).
- **Plugins:** a plugin the host didn't give hides its UI.
  - `sink: null`, or a host `source` without a `sink`, hides every save action (F4).
- **Browsers:** Chromium is the tested browser. Firefox/Safari must still load and save through DownloadSink. Use feature
  detection (`showDirectoryPicker`, `FileSystemFileHandle.prototype.createWritable`), never UA checks.
- **Every task ends green:** `cd viewer && npm run sync-wasm && npm test && npm run test:ui`.
  - Tasks 10 and 11 first rebuild the wasm (`bindings/wasm/build.sh`; the vendored copy is gitignored).
  - Task 10 also runs `cargo test -p dcmnorm spatial_registration`.

## Review Focus

1. **Unsafe UIDs from metadata.** A Series or SOP UID such as `../x`, `1.2/3`, `..`, `1.2\3`, `""`, 66 digits, or one with a
   NUL makes that object fail with a reason. Nothing is written anywhere, and the other objects of the same `store()` still
   save. Tests in Task 1 (`safeUidSegment`) and Task 2.
2. **Measurements that can't become a GSPS** (MPR / patient-space, colour images, unknown SOP class or size) are never
   silently dropped. They stay in the draft and are counted on the badge, and the save's status line says how many weren't
   saved and why. They never cause a re-save loop. Test in Task 6a.
3. **Save clicked again while a save runs** (or twice quickly) makes one set of objects, not two. The second click waits
   for the first and then saves only what is still savable and dirty. Test in Task 6a.
4. **Write refused or failing midway** (permission denied, a quota error on one file):
   - the objects that failed stay unsaved and in the draft;
   - the message says which kind failed;
   - a marker never supersedes an object whose replacement failed;
   - the page offers "Download instead".

   Tests in Task 6a (logic) and Task 6b (button).
5. **Non-ASCII patient and study attributes** (`Müller^Jörg`, `山田^太郎`, a description with `\`). They are written
   VR-safe under ISO_IR 192 and read back unchanged (apart from the documented `\`→`/`). The PDF prints Latin-1 and puts `?`
   for the rest without throwing. Tests in Task 1 and Task 13.

---

### Task 1: Object foundation: DICOM JSON helpers, study facts, marker scan, safe paths, encoding to bytes

**Files:**
- Create: `viewer/src/core/objects/common.js`, a port of `SBR:dicom-common.js` without `crypto`, `overrides` or report
  tags.
- Create: `viewer/src/core/objects/encode.js`.
- Create: `viewer/src/core/sinks/path.js` (the one place UID path segments are checked and paths built; Task 2's sinks use
  it, F18).
- Create: `viewer/src/core/objects/index.js`, a module bridge that registers `globalThis.DVObjects`. Later tasks add their
  builders to it.
- Modify: `viewer/app/index.html`, adding `<script type="module" src="../src/core/objects/index.js">` before `open-shell.js`.
- Test: `viewer/test/objects-common.test.js`.

**Interfaces:**
- Produces (`sinks/path.js`):
  - `safeUidSegment(uid: string): string | null`. It returns null unless the UID matches `^[0-9]+(\.[0-9]+)*$` and is at
    most 64 characters.
  - `objectPath({seriesUid, sopInstanceUid}): {dir: ["dcmnorm-viewer", series], name: sop + ".dcm", path: string} | {error:
    "unsafe UID: <which>"}`.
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
    It always writes `00080005` `ISO_IR 192` and the file meta `00020001/2/3`, as SafeBridge does.
  - `privateRecords(ds, json)` and `privateMarker(ds, {user, set, supersedes, savedAt, empty?})`.
  - `sopRefItem`, `evidenceSequence`, `isUid`, `isImageClass`.
- Produces the single marker scanner (F8). Every later use goes through these functions, and no task writes its own.
  - Private elements are read with `globalThis.DVPrivateTags.privateText`. The page loads it as a classic script before
    modules run; node tests set `globalThis.DVPrivateTags = require("../src/viewer/private-tags.js")`.
  - `markerOf(instance): marker | null`.
  - `recordsOf(instance): object | null`, the parsed `(0099,xx10)` JSON.
  - `latestOwn(metadata, user, setPrefix) -> [{sop, series, set, instance, marker, records}]`:
    - one entry per distinct `set` starting with `setPrefix`;
    - the newest own object of that set (marker `user` equals `user`, compared lower-case), left out when
      `supersededSopUids` hides it or when it is a tombstone;
    - "newest" is the greatest marker `savedAt` (ISO string compare), ties broken by the greater InstanceNumber.
  - `seriesUidFor(metadata, kind): string | null`: the SeriesInstanceUID of an instance whose marker `set` is of `kind`.
    Kind is the set's prefix before `:`, and `gsps` maps to `measurements`. Reusing it keeps one series per kind.
  - `nextInstanceNumber(metadata, seriesUid): number`.
- Produces (`encode.js`):
  - `await initObjects(wasmModule?)`, which delegates to `src/core/import/dicom.js` `initDicom` and is idempotent. Its
    page caller is Task 6a (F9).
  - `encodeObject({kind, dataset, sopInstanceUid, seriesInstanceUid, bulk?: Uint8Array}): StoredObject`, the spec §5.3
    shape `{kind, sopInstanceUid, studyUid, seriesUid, bytes, suggestedPath}`.
    - `seriesUid = seriesInstanceUid`.
    - `suggestedPath = objectPath(...).path`, or `""` for an unsafe UID: the sink fails it.
    - With `bulk`, exactly one OB element of `dataset` carries `BulkDataURI: "?offset=0&length=<bulk.length>"`, passed as
      `writeJson(..., {format: "standard", bulkDataSource: bulk})`.
    - It throws when `initObjects` hasn't run.
- Produces: `globalThis.DVObjects = {initObjects, encodeObject, studyFacts, latestOwn, markerOf, recordsOf, seriesUidFor,
  ...builders}`. Classic scripts call through this.

- [ ] **Step 1: Failing tests** `objects-common.test.js` (wasm via `test/fixtures.mjs` `loadWasm`, then
  `initObjects(module)`):
  - `randomUid`: 1000 calls match `/^2\.25\.(0|[1-9]\d*)$/`, are at most 64 characters, and are all distinct.
  - `VR helpers`: `lo("a\\b\u0001c")` is `"a/b c"`; `cs("de-rived")` is `"DE_RIVED"`; `pn("x=y")` is `"x-y"`; `ut` keeps
    `\n`.
  - `safeUidSegment` accepts `"1.2.840.10008"`. It returns `null` for `".."`, `"."`, `""`, `"1.2/3"`, `"..\\x"`,
    `"1.2\u00003"`, `"1a.2"`, `" 1.2"`, and a 65-character string. `objectPath` names which UID is unsafe.
  - `baseDataset round-trips`: build from `studyFacts` of `{PatientName: "Müller^Jörg", PatientID: "P1", StudyInstanceUID:
    "1.2.3", StudyDescription: "Thorax \\ CT"}`, then add `privateRecords(ds, {v: 1, x: "山田"})` and
    `privateMarker(ds, {user: "u", set: "kos", supersedes: [], savedAt: "2026-12-12T00:00:00Z"})`. After `encodeObject` →
    `readJson(bytes)` (flat):
    - PatientName `Müller^Jörg`;
    - StudyDescription `Thorax / CT`;
    - SpecificCharacterSet `ISO_IR 192`;
    - `DVPrivateTags.privateText(json, 0x10)` parses to `{v: 1, x: "山田"}`, and `findPrivateBlock` is `0x20`;
    - `suggestedPath` is `dcmnorm-viewer/<series>/<sop>.dcm`.
  - `encodeObject with bulk`: a dataset whose `7FE00010` is an OB BulkDataURI, with a 7-byte bulk. The bytes read back
    hold those 7 bytes, padded to 8.
  - `latestOwn`, on hand-written metadata, picks:
    - of three marked KOS of user `ana` with savedAt `…T10`, `…T12` and `…T11`: the `…T12` one;
    - with two at the same savedAt: the one with the higher InstanceNumber;
    - another user's never, and nothing when the newest is a tombstone or is superseded.
  - `seriesUidFor` / `nextInstanceNumber` on hand-written metadata (one marked GSPS in series S with InstanceNumber 3):
    give `S` and `4`; with no marked instance, `null` and `1`.
- [ ] **Step 2:** `cd viewer && node --test test/objects-common.test.js`. Expected: FAIL (modules missing).
- [ ] **Step 3:** Implement `common.js`, `encode.js`, `sinks/path.js` and `index.js`; add the script tag.
- [ ] **Step 4:** `npm test && npm run test:ui`. Expected: PASS. The closure test picks up the new module.
- [ ] **Step 5: Commit** `feat(viewer): object foundation: DICOM JSON helpers, marker scan, safe paths, writeJson encoding`.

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

### Task 3: `start()` wiring: the default sink, the identity plugin, hooks as listener lists

**Files:**
- Create: `viewer/src/viewer/identity.js`, global `DVIdentity`, a classic script.
- Modify:
  - `viewer/src/start.js`:
    - `sink`: an object is the host's own; `null` means none;
    - `undefined` with an opened **provider** (the pickers or a host `provider`) means `DVSinks.defaultSinkFor(provider)`,
      chosen once `shell.opened` resolves and before `startViewer`;
    - `undefined` with a host **source** means none (F4);
    - `DcmnormViewer.sink()` returns the sink in effect, and `DcmnormViewer.identity()` the identity.
  - `viewer/src/viewer/open-shell.js`: `opened` resolves `{source, studyUid, provider}` (`provider` null for a host
    source).
  - `viewer/src/viewer/hooks.js` (F3):
    - `DVHooks.add(name, fn) -> off` and `DVHooks.call(name, ...args)`. `call` runs every registered function, each in its
      own try/catch, and a throw is logged with one `console.error`.
    - Assigning `DVHooks.onMeasurementsChanged = fn` (a setter) still works: it replaces the one "assigned" listener and
      keeps `add`ed ones. A function assigned before the script ran is adopted the same way.
  - `viewer/src/viewer/key-images.js` (line ~218) and `viewer/src/viewer/measurement-save.js` (line ~351): call
    `DVHooks.call("onKeyImagesChanged", ...)` / `DVHooks.call("onMeasurementsChanged", ...)` instead of the slot.
  - `viewer/app/index.html`:
    - `<script src="../src/viewer/identity.js">` after `hooks.js` (F14b);
    - the identity modal markup (`#dv-identity-modal`: one text input `#dv-identity-name`, Save and Cancel).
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
- Produces: `DVHooks.add(name, fn) -> off()`, `DVHooks.call(name, ...args)`, and the assignable
  `DVHooks.onMeasurementsChanged` / `onKeyImagesChanged`.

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
    - a host sink object is returned as is;
    - `a host source without a sink has none`: stubbed `opened` with `provider: null` from `start({source})` gives
      `sink() === null`.
    - `hooks`:
      - with two `add`ed listeners and an assigned one, a throwing first listener doesn't stop the other two, and
        `console.error` gets one call;
      - `off()` removes a listener;
      - assigning `DVHooks.onMeasurementsChanged = fn` twice keeps one assigned listener, and the `add`ed ones survive.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS. The existing host-provider specs are unchanged.
- [ ] **Step 5: Commit** `feat(viewer): default sink per provider, identity plugin, hooks as isolated listener lists`.

### Task 4: Saved objects appear at once: `addObjects` on the source, metadata reload in the store

**Files:**
- Modify `viewer/src/core/decode/wasm-source.js`:
  - add `"addObjects"` to `LOCAL_CAPABILITIES`;
  - hoist the `readHeaders` closure out of `_build` into a `this._readHeaders(items)` method, which `_build` now calls
    (F1);
  - add `addObjects(objects)` and a private `_mergeIndex(studyUid, index)`.
  - This is the phase-3 rebase point: whichever phase lands second re-applies these.
- Modify `viewer/src/viewer/study-store.js`: `reloadStudyMetadata(studyUid)`.
- Modify `viewer/src/viewer/viewer-main.js`: on `dv:study-metadata-changed`, re-render only that study's series panel
  (through the existing series-panel render path). Hydration hooks are added by Tasks 6a and 7, not here (F13).
- Modify `viewer/src/viewer/study-source.js`: document `addObjects` as an optional source method gated on
  `can("addObjects")`.
- Test: `viewer/test/add-objects.test.js`.

**Interfaces:**
- Produces: `source.addObjects(objects: StoredObject[]) -> Promise<{added: string[]}>` (F1):
  - It indexes `new Blob([obj.bytes])` entries with `indexFiles(new FileListProvider(files), {readHeaders: (items) =>
    this._readHeaders(items)})`.
  - Before merging, every new item's id is re-keyed `added-<n>-<id>`, with `n` a per-source counter, and its path
    likewise. The new run's ids `"0"`, `"1"`, … therefore can't collide with the open index's file ids or `files` map keys.
  - A SOP already present in the study is skipped, so a re-add is a no-op.
  - It merges the instances (and any new series) into the open patient's study, and drops `_loaded.get(studyUid)` so the
    next `studies.metadata` rebuilds.
  - An object of another patient or study is skipped.
- Produces: `StudyStore.reloadStudyMetadata(studyUid) -> Promise<entry>`.
  - It re-requests `studies.metadata` and updates the same entry object in place (`metadata`, `seriesList`).
  - It then dispatches `document` `CustomEvent("dv:study-metadata-changed", {detail: {studyInstanceUID}})`.
  - It does not reset selections or textures.

- [ ] **Step 1: Failing tests** `add-objects.test.js`, with WasmSource over `makeLocalFixtures` in node as
  `local-wasm-source.test.js` does:
  - `adds a saved object`:
    - build a minimal GSPS with `DVObjects` (`baseDataset` + ContentLabel, marker) for study A1, then
      `await source.addObjects([obj])`;
    - `studies.metadata` for A1 now lists the GSPS SOP in a series with the object's seriesUid;
    - the CT instances are unchanged.
  - `no id collision`: after the add, an `imageTexture` request for the first CT instance and a `studies.metadata` read of
    the added instance both succeed. The CT decodes its own bytes, not the added object's.
  - `re-add is a no-op`: the same object again gives `added: []` and the same instance count.
  - `other study skipped`: a study-B1 object adds nothing to A1, and `added` is `[]`.
  - `reloadStudyMetadata` with a fake source and a fake `document`:
    - the entry object is the same identity before and after;
    - `entry.metadata` is the new one;
    - one `dv:study-metadata-changed` event fires with `studyInstanceUID`.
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
- Defines the shared save-plan type (F6). Task 6a's `planSeriesSave` produces it, and this task consumes it unchanged:
  - `SeriesPlan = {[imageSeriesUid]: {measurements: RequestMeasurement[], supersedesSops: string[], emptyImages:
    EmptyImage[]}}`;
  - `EmptyImage = {sop, sopClass, image}` (`image` is the `imageFacts` object);
  - `RequestMeasurement` = `DVMeasurementSave.toRequestMeasurement` output.
- Produces: `planMeasurementGsps({facts, metadata, saveId, plan: SeriesPlan, by, user, now?}) -> {objects: {kind: "gsps",
  dataset, sopInstanceUid, seriesInstanceUid, imageSeriesUid}[], skipped: {id, reason}[]}`.
  - A plan entry with `measurements: []` and non-empty `supersedesSops` becomes a tombstone built from its `emptyImages`
    (SafeBridge's path).
  - `imageSeriesUid` is the measured series the object covers. It is not a builder-output `seriesUid` (F17).
- The differences from SafeBridge are exactly these:
  - `study` becomes `facts`.
  - SafeBridge's `marker` argument is computed here.
  - `instanceStart` becomes `nextInstanceNumber(metadata, seriesInstanceUid)`.
  - SOP UID: `randomUid()`.
  - Series UID: `seriesUidFor(metadata, "measurements") || randomUid()`, shared by every object of the save.
  - Layer `DV MEASUREMENTS`, layer description `Measurements`, ContentLabel `DV_MEASURE`.
  - Records go to `PRIVATE.recordsTag`.
  - Every object gets a marker `{user, set: "gsps:<imageSeriesUid>", supersedes: plan[series].supersedesSops, savedAt}`.
  - ContentCreatorName and OperatorsName `(0008,1070)` are `pn(by)`.
  - The modality comes from `facts`.
  - The skip reasons are kept: `mpr`, `sop_class_unknown`, `image_size_unknown`, `colour_image`, `not_drawable`.

- [ ] **Step 1: Failing tests** `objects-gsps.test.js`. The measurements come from records over the `makeLocalFixtures` CT
  and MR facts:
  - `round trip`: a length, an ellipse and a text on CT series 1, plus an angle on MR frame 2:
    - this gives two GSPS objects;
    - `encodeObject` → `addObjects` on a WasmSource (Task 4) → `recordsFromMetadata(metadata, A1)` returns the four ids, with
      the same points, frame, `owner === "ana"` and `gsps` = the new SOP;
    - `readJson` shows ContentLabel `DV_MEASURE`, creator `DCMNORM VIEWER` at `00990020`, ContentCreatorName `Ana`, and a
      GraphicAnnotationSequence with POLYLINE, ELLIPSE and TEXT.
  - `skips`: these are in `skipped` with reasons `colour_image`, `mpr`, `sop_class_unknown` and `image_size_unknown`, and
    no object is built for them:
    - a record on the RGB US;
    - a patient-space record;
    - a record without sopClass;
    - a record whose image has no Rows.
  - `tombstone`: plan `{[ct1]: {measurements: [], supersedesSops: [old], emptyImages: [one CT image]}}` gives one object
    whose marker has `empty: true` and `supersedes: [old]`. After `addObjects`, `supersededSopUids` hides both the old one
    and the tombstone.
  - `series reuse`: a second plan on metadata that already holds a DV GSPS reuses its SeriesInstanceUID.
  - `output shape`: every object has `seriesInstanceUid` and no `seriesUid` key.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Port.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): measurement GSPS builder (DV_MEASURE, DCMNORM VIEWER records and marker)`.

### Task 6a: Save controller (no UI): parts, drafts, measurement save and re-read

**Files:**
- Create: `viewer/src/viewer/study-save.js`, global `DVStudySave`, a classic script.
- Modify:
  - `viewer/app/index.html`: `<script src="../src/viewer/study-save.js">` after `key-images.js` and `findings-panel.js`
    (F14b).
  - `viewer/src/viewer/measurement-save.js`: export `ownRecords()`, add the pure `planSeriesSave(own, storedOwn)`, and call
    `hydrate` from `study-save.js`.
  - `viewer/src/viewer/viewer-main.js` `initStudyTools()`: `DVStudySave.init(...)` after `KeyImages.init` and
    `DVFindingsPanel.init`, only when `DcmnormViewer.sink()` is non-null (F14).
- Test: `viewer/test/study-save.test.js`.

**Interfaces:**
- Consumes:
  - `DVObjects` (Tasks 1 and 5: `initObjects`, `encodeObject`, `latestOwn`, `planMeasurementGsps`, the `SeriesPlan` type);
  - `DcmnormViewer.sink()` / `identity()`, `DVIdentity.ensure`, `DVHooks.add` (Task 3);
  - `source.addObjects`, `studyStore.reloadStudyMetadata`, the `dv:study-metadata-changed` event (Task 4).
- Produces: `DVMeasurementSave.ownRecords() -> record[]` (the user's own store records; `workspaceRecords()` maps these).
- Produces: `DVMeasurementSave.planSeriesSave(own: record[], storedOwn: [{sop, series, ids: string[], images:
  EmptyImage[]}]) -> {plan: SeriesPlan, unsavable: {id, reason}[]}`. The `SeriesPlan` is exactly Task 5's type.
  - Series S is in `plan` when an own image-space, GSPS-able record in S has `gsps == null`, or when the id set of S's
    stored own GSPS differs from the current own GSPS-able ids in S.
  - `measurementGspsSkip` failures go to `unsavable` and never into `plan` (F6).
  - `storedOwn` comes from `DVObjects.latestOwn(metadata, user, "gsps:")`: the ids from `records.measurements`, the images
    from the GSPS's referenced images.
- Produces `DVStudySave`:
  - `init({studyUid, studyStore, grid, source, sink, identity}) -> boolean`.
  - `state() -> {dirty: {measurements: number, keyImages: boolean, report: boolean}, unsavable: number, saving: boolean,
    lastError: {kind, error} | null, downloadFallback: boolean}`.
    - `dirty.measurements` counts savable-unsaved plus unsavable records: this is the badge number.
  - `save({only?: string[]}) -> Promise<{stored, failed, skipped}>` (F12).
    - `only` limits the run to the named parts.
    - Concurrent calls share the run in progress, then run once more only if a part still has **savable** dirt, so
      unsavable records can never loop (F6).
    - It awaits `DVObjects.initObjects()` once before building (F9).
  - `storeObjects(objects, {supersedes}) -> Promise<result>`: for one-off actions (SC, REG). It also awaits `initObjects`,
    adds what was stored to the source, and reloads the metadata.
  - `downloadInstead() -> Promise<result>`: re-runs the last failed objects through a new `DownloadSink`.
  - `register(part)`, where `part = {name, dirty(): {savable: boolean | number, unsavable?: number}, build(ctx) ->
    {objects, skipped, onStored(result)}, draft(): unknown, restore(draft)}`.
    - This task adds the `measurements` part. Task 7 adds `keyImages`, and Task 12 adds `report`.
    - `ctx = {facts, metadata, user, by, now, saveId}`.
- Behaviour:
  - **Drafts:** `DVHooks.add("onMeasurementsChanged" | "onKeyImagesChanged", …)` plus parts' own change events debounce
    500 ms into `sink.saveDraft(studyUid, {v: 1, parts: {name: draft}})`.
    - A `DV_DRAFT_TOO_LARGE` rejection is shown on the status line ("Unsaved work is too large to keep as a draft; save it
      to the study") and the in-memory state is kept. It is never swallowed (F10).
    - On init, `loadDraft` → each part's `restore`.
    - A successful save that leaves no savable and no unsavable dirt calls `saveDraft(uid, null)`. Otherwise the draft is
      rewritten without the saved parts.
  - **Hydration:** `DVMeasurementSave.hydrate({me: user, knownSops: draft ? draft knownSops : [], keepOwn: !!draft})` once
    `entry.loadPromise` resolves at init, and again on every `dv:study-metadata-changed` (F13).
  - **Order of a save:** `DVIdentity.ensure` → `initObjects` → build the selected parts →
    `sink.store(objects, {supersedes: all marker supersedes})`. Then:
    - `DVMeasurementSave.applyStored({id: sop})` only for series whose object was stored;
    - `source.addObjects(stored objects)` when `source.can("addObjects")`, then `reloadStudyMetadata`.
  - **Failures:**
    - A failed object leaves its records unsaved (`gsps` stays null).
    - Because markers live inside the new object, a failed object can't supersede anything.
    - The status text says what happened, for example "Saved 2 objects; 3 measurements not saved (MPR or colour images);
      1 failed (permission)".
    - `lastError.kind` is the failed object's kind. `downloadFallback` becomes true when a `directory` sink failed.

- [ ] **Step 1: Failing tests** `study-save.test.js`, with node and fake sink, store, source and identity objects:
  - `planSeriesSave`: an unsaved record → in plan; all saved with the same ids → empty plan; a stored id removed → in plan
    with `supersedesSops` = that GSPS and `emptyImages` from it; an MPR record → `unsavable`.
  - `two saves at once make one set`: `save()` twice before the fake sink resolves → `sink.store` is called once with one
    object per planned series.
  - `skipped stay in the draft and don't loop`: only an MPR record and a US record →
    - `sink.store` is called **zero** times, and `save()` resolves;
    - `skipped.length === 2`, and both are still in the draft `saveDraft` received;
    - `state().dirty.measurements === 2` and `state().unsavable === 2`;
    - the status text matches `/2 measurements not saved/`.
  - `partial failure`: the sink fails the CT GSPS and stores the MR one. Only the MR records get `gsps`; the draft is
    kept; `lastError.kind === "gsps"`.
  - `permission denied on a directory sink`: every object fails with `"permission"`; `downloadFallback === true`; and
    `downloadInstead()` passes the same objects to a DownloadSink.
  - `draft too large is surfaced`: `saveDraft` rejects with `DV_DRAFT_TOO_LARGE` → the status text matches
    `/too large to keep as a draft/`, and the records are unchanged.
  - `only`: with dirty measurements and a dirty fake `report` part, `save({only: ["report"]})` builds only the report
    part.
  - `wasm initialised once`: two saves call `initObjects` once.
  - `identity cancelled`: nothing is stored, and the draft is unchanged.
- [ ] **Step 2:** `node --test test/study-save.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): save controller: measurement GSPS through the sink, drafts, re-read as editable`.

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

### Task 7: Key images as KOS (port of `SBR:kos.js`) and `KeyImages.fromMetadata`

**Files:**
- Create: `viewer/src/core/objects/kos.js`, a port of `buildKos` without the report, version, `derivedUid` or
  `referencedRequest(study, procedure)` report paths. `referencedRequest` keeps the accession number only.
- Modify `viewer/src/viewer/key-images.js`:
  - `fromMetadata(metadata, user, {latestOwn = globalThis.DVObjects.latestOwn} = {}) -> {items: ref[], title, kosSop} |
    null` (pure, F8);
  - `KeyImages.restore(metadata, user)`, which applies `fromMetadata` with `setItems`, `setTitle` and `setStored`.
- Modify `viewer/src/viewer/viewer-main.js` (F14):
  - `startViewer` builds `clientConfig = {...VIEWER_CLIENT_CONFIG, Permissions: [...VIEWER_CLIENT_CONFIG.Permissions,
    ...(sink && sink.capabilities.has("kos") ? ["study.key_images"] : [])]}`;
  - the frozen `VIEWER_CLIENT_CONFIG` constant is unchanged, and a host-set `clientConfig` is kept as before;
  - without that permission, key images stay hidden as today.
- Modify `viewer/src/viewer/study-save.js`: the `keyImages` part.
  - Its init (after `KeyImages.init`, Task 6a order) restores key images from the draft. With no key images in the
    draft, it waits for `entry.loadPromise` and calls `KeyImages.restore(metadata, user)`.
  - It calls that again on `dv:study-metadata-changed` when the part isn't dirty.
- Test: `viewer/test/objects-kos.test.js`; additions to `write-path.spec.js`.

**Interfaces:**
- Consumes: Task 1 `latestOwn`, `seriesUidFor`; Task 6a `register(part)` / `ctx`.
- Produces: `buildKos({facts, metadata, title, references, extraSeries?, by, user, supersedes, now?}) -> {kind: "kos",
  dataset, sopInstanceUid, seriesInstanceUid}`.
  - The series comes from `seriesUidFor(metadata, "kos") || randomUid()`.
  - The marker is `{set: "kos"}`.
  - The tombstone is `references: []` with the replaced KOS in `extraSeries` (a COMPOSITE item) and the marker
    `empty: true`.
- Produces: the `keyImages` save part:
  - its `dirty()` is `{savable: items or title differ from the last stored KOS}`;
  - its `supersedes` is `latestOwn(metadata, user, "kos")` sops;
  - `onStored` calls `KeyImages.setStored({"sop:frame": kosSop})`.
- `fromMetadata` takes `latestOwn(metadata, user, "kos")[0]` (newest by marker `savedAt`, either creator). It reads that
  KOS's IMAGE items from `ContentSequence` in the instance metadata, the way the study-store KOS rule reads them, and the
  title from `ConceptNameCodeSequence`.

- [ ] **Step 1: Failing tests:**
  - `objects-kos.test.js`:
    - `round trip`: two CT images plus MR frame 3, title 113004 "For Teaching" → `addObjects` → `fromMetadata(metadata,
      "ana")` gives the three refs (the MR with `frame: 3`) and title value `113004`.
    - `readJson` shows template `2010`, an observer PNAME `Ana`, and an evidence sequence with two series.
    - `tombstone hides the old note`: `fromMetadata` is then `null`.
    - `another user's KOS isn't restored as mine`.
    - `permission follows the sink`: the `clientConfig` builder (exported for tests as `viewerClientConfig(sink)`)
      gives `study.key_images` only for a sink whose `capabilities.has("kos")`, and `VIEWER_CLIENT_CONFIG` stays frozen
      and unchanged.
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

### Task 9: Secondary Capture: "Save image as DICOM" (port of `SBR:sc.js`)

**Files:**
- Create: `viewer/src/core/objects/sc.js`.
- Modify `viewer/src/viewer/viewport-controller.js`:
  - `captureRgb() -> Promise<{rgb: Uint8Array, width, height, ref} | null>`. It builds on
    `_composeViewportCanvas({scale: 1})` and `getImageData`, dropping alpha. `ref` is the shown image
    `{series, sop, sopClass, frame?}`.
  - Wherever `#btn-save-image` is shown or hidden (about lines 2561, 2581, 2613 and 2999), also show or hide
    `#btn-save-image-dicom`, which needs the sink to have `"sc"` too.
- Modify `viewer/app/index.html` (F15): keep `#btn-save-image` (PNG) exactly as it is, and add a sibling button
  `#btn-save-image-dicom` ("Save as DICOM", glyphicon `floppy-disk`) right after it.
- Modify `viewer/src/viewer/viewport-grid.js`: next to the existing `#btn-save-image` click handler (about line 351), the new
  button calls `DVStudySave.saveImage(activeController)`.
- Modify `viewer/src/viewer/toolbar-overflow.js`: add the new button beside the `btn-save-image` entry (about line 28).
- Modify `viewer/src/viewer/viewport-context-menu.js`: add a `save-image-dicom` item after `save-image`, enabled when the
  sink has `"sc"`.
- Modify `viewer/test/ui/local-viewer.spec.js`: in the "no server-only UI" click-every-button loop (about line 360), add
  `btn-save-image-dicom` to the skipped ids. It starts a download.
- Modify `viewer/src/viewer/study-save.js`: `saveImage`.
- Test: `viewer/test/objects-sc.test.js`; `write-path.spec.js`.

**Interfaces:**
- Produces: `buildSecondaryCapture({facts, metadata, rgb, width, height, source?: ref, caption?, by, user, now?}) ->
  {kind: "sc", dataset, bulk: rgb, sopInstanceUid, seriesInstanceUid}`.
  - Single-frame RGB8, PlanarConfiguration 0, ConversionType WSD, BurnedInAnnotation YES, LossyImageCompression 00,
    ImageType DERIVED\SECONDARY, SourceImageSequence from `source`.
  - Device manufacturer and model come from `EQUIPMENT_DEFAULT`.
  - Marker `{set: "sc", supersedes: []}`.
  - PixelData is VR `OB` bulk.
  - It throws on a size of 0 or over 65535.
- Produces: `DVStudySave.saveImage(controller) -> Promise<result>`, which goes through `storeObjects`.

- [ ] **Step 1: Failing tests:**
  - `objects-sc.test.js`: a 3×2 RGB ramp → encode → `readJson` shows Rows 2, Columns 3, SamplesPerPixel 3, and the
    PixelData bulk equals the 18 bytes. SourceImageSequence references the CT SOP. Width 0 throws.
  - Spec `save image as DICOM`: on the CT, `#btn-save-image-dicom` → a new "Saved Images" series thumbnail appears and
    renders (no console error). `#btn-save-image` still downloads a PNG. After reopen the SC is still there.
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
    `now_date_time()` (its only use, about line 1082) replaced by `env.date` / `env.time`, and `generate_uid()` (about lines
    1056 and 1060) replaced by `env.new_uid`. With `None` and no `sopInstanceUid` / `seriesInstanceUid` in the spec, it
    returns `InvalidSpec("sopInstanceUid is required here (no UID generator)")`, and the same for the series.
  - It validates `date` against `^\d{8}$` and `time` against `^\d{6}$`, else returns `InvalidSpec`.
  - `build_spatial_registration` (signature unchanged) stays `#[cfg(not(target_arch = "wasm32"))]` and calls `_in` with
    `RegistrationBuildEnv::system()` (`SystemTime` + `generate_uid`). The `SystemTime` and `volume_export` imports move
    under that cfg.
- Modify: `src/dicom_io/mod.rs`. `mod spatial_registration` and its `pub use` (`read_spatial_registration`,
  `validate_spatial_registration`, `build_spatial_registration_in`, `RegistrationBuildEnv`, `format_ds`,
  `is_spatial_registration_sop_class`, `SpatialRegistrationError`) compile on every target. `build_spatial_registration`
  keeps its gate, and the tests module stays non-wasm.
- Create: `bindings/wasm/src/registration.rs`, with `mod registration;` and `pub use` in `bindings/wasm/src/lib.rs`. This
  is a shared hot spot with phase 3's exports, so keep the `lib.rs` edit to those two lines plus the TS custom section
  entry.
- Modify: `bindings/wasm/test/smoke.mjs`.
- Modify: `bindings/wasm/README.md`. Add the export to the list, with the note "signature differs from the design sketch
  `(spec, sourceJson)`: it takes the spec JSON and optional DICOM bytes of a fixed-study instance" (F19).
- Modify: `src/dicom_io/spatial_registration_tests.rs`.

**Interfaces:**
- Produces (Rust, natively testable): `pub fn write_spatial_registration_impl(spec_json: &str, copy_from: Option<&[u8]>,
  date: &str, time: &str) -> Result<WrittenRegistration, String>`.
  - `WrittenRegistration { dataset: String /* standard DICOM JSON, hex keys */, sop_instance_uid: String,
    series_instance_uid: String }`. There are no `json` or `data` fields (F16): the viewer re-encodes `dataset` after
    adding its marker.
  - `new_uid: None`: the browser caller supplies the UIDs.
- Produces (JS): `writeSpatialRegistration(specJson: string, copyFrom?: Uint8Array) -> { dataset: string, sopInstanceUid:
  string, seriesInstanceUid: string }`.
  - The date and time are UTC, from `js_sys::Date`.
  - The TypeScript type `WrittenSpatialRegistration` is declared in the custom section, the way `RenderedFrame` is.
  - A bad spec throws a `JsError` carrying the `InvalidSpec` message.

- [ ] **Step 1: Check, then write the failing Rust tests:**
  - First run `cargo test -p dcmnorm-wasm --no-run` (F20).
    - If it links natively, the `impl` tests below go in `bindings/wasm/src/registration.rs` `#[cfg(test)]`.
    - If not, they go in `src/dicom_io/spatial_registration_tests.rs`, calling `build_spatial_registration_in` + the
      JSON writer the impl uses, and `registration.rs` stays a thin wrapper.
    - Record which in the commit message.
  - In `spatial_registration_tests.rs`:
    - `build_in_uses_given_clock_and_uids`: env date `20261212`, time `101500`, `new_uid: None`, spec with both UIDs →
      InstanceCreationDate `20261212`, ContentTime `101500`, the SOP UID is the spec's.
    - `build_in_without_uid_generator_requires_uids`: no `sopInstanceUid` → `InvalidSpec` naming `sopInstanceUid`.
    - `build_in_rejects_bad_clock`: date `2026-12-12` → `InvalidSpec`.
    - `build_matches_build_in`: the existing `spec()` through both functions gives the same `read_spatial_registration`
      JSON, ignoring UIDs and dates.
  - Impl tests:
    - `impl_round_trips`: `write_spatial_registration_impl` → `dataset` parsed with `read_dicom_json_with_options`
      (standard) → `read_spatial_registration` has 2 registrations; the moving item's matrix equals the spec's;
      `"00080016"` is the REG SOP class.
    - `impl_rejects_same_frame`: one FoR for both → Err containing "already registered".
- [ ] **Step 2:** `cargo test -p dcmnorm spatial_registration` (and `cargo test -p dcmnorm-wasm registration` if used).
  Expected: FAIL (does not compile).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Verify:
  - `cargo test -p dcmnorm spatial_registration` (and `-p dcmnorm-wasm registration`): PASS.
  - `cargo clippy -p dcmnorm -p dcmnorm-wasm --all-targets -- -D warnings`: clean.
  - `cargo build -p dcmnorm-wasm --target wasm32-unknown-unknown --profile wasm-release`: builds.
  - `bindings/wasm/build.sh && (cd bindings/wasm && npm test)`, with `smoke.mjs` extended: `writeSpatialRegistration` of a
    two-FoR spec → `writeJson(dataset, {format: "standard"})` → `readJson` has SOPClassUID `1.2.840.10008.5.1.4.1.1.66.1`;
    the same FoR throws.
  - `cd viewer && npm run sync-wasm && npm test && npm run test:ui`: PASS.
- [ ] **Step 5: Commit** `feat(wasm): writeSpatialRegistration (Spatial Registration builder on wasm32)`.

### Task 11: Registrations saved as REG through the sink

**Files:**
- Create: `viewer/src/core/objects/reg.js`.
- Modify `viewer/src/viewer/registration-controller.js` (F5):
  - `frCreateMemoryRegistrationStore({storeReg?})`. Its `store(id, {version, fixedInstances, movingInstances})` keeps
    today's signature (called at about line 749). With `storeReg`, it looks the record up by `id` in its `records` map and
    calls `storeReg(record, {fixedInstances, movingInstances})`.
    - Success answers `{status: 200, body: record}`.
    - A missing frame of reference or an unknown id answers `{status: 422}`.
    - A failed store answers `{status: 500}`.
    - Without `storeReg`, it answers 404 as today.
  - `PaneRegistration` constructor: when there is no `api` and no host `registrationStore`, but `DcmnormViewer.sink()` has
    `"reg"`, it uses `frCreateMemoryRegistrationStore({storeReg: (r, i) => DVStudySave.storeRegistration(r, i)})` and sets
    `canStoreToStudy = true`.
  - **Own REG edges and later edits** (coordinator ruling on F5):
    - DICOM REG edges read from metadata (about line 263, through `frParseSpatialRegistration`) skip SOPs in
      `supersededSopUids(metadata)`.
    - An edge read from a REG whose marker `user` is the current user is marked `own: true`. Its HUD/menu show it as the
      saved REG, and "Save registration to study" is disabled while that edge is shown unchanged.
    - A later reader edit of that pair (Adjust + Enter, an accepted rigid result, Re-sync, Reset) forces its own edge as
      today and enables Save again.
    - The next Save writes a new REG whose marker supersedes the previous own REG of the pair
      (`latestOwn(metadata, user, "reg:<m>|<f>")`).
    - When REG edges are re-read after `dv:study-metadata-changed`, an own REG doesn't replace a newer in-session edit of
      the same pair. Another user's REG still ranks as `dicom-reg` (strongest).
- Modify `viewer/src/viewer/pane-link-controller.js`: nothing, unless the constructor needs the sink passed in. If so, pass
  `DcmnormViewer.sink()` at the `new PaneRegistration(this)` call (about line 62).
- Modify `viewer/src/viewer/study-save.js`: `storeRegistration(record, {fixedInstances, movingInstances}) ->
  Promise<boolean>`.
  - It builds the spec from the record: `fixed`/`moving` FoR, study and series, and instances; the matrix;
    `registrationType` `manual` for manual or captured, `auto` for rigid or auto.
  - It adds the study facts (`patient`, `study`).
  - It stores the object through `storeObjects`.
- The "Save registration to study" status copy says "saved to the study's folder" (`directory`) or "downloaded"
  (`download`) by sink kind.
- Test: `viewer/test/objects-reg.test.js`; additions to `registration-save.test.js`.

**Interfaces:**
- Consumes: wasm `writeSpatialRegistration` (Task 10), reached through `initDicom`'s module; `DVObjects.latestOwn`;
  `DVStudySave.storeObjects`.
- Produces: `buildRegistration({facts, metadata, record, fixedInstances, movingInstances, by, user, supersedes, now?}) ->
  {kind: "reg", dataset, sopInstanceUid, seriesInstanceUid}`.
  - It calls wasm with `sopInstanceUid` and `seriesInstanceUid` (`seriesUidFor(metadata, "reg") || randomUid()`),
    `seriesNumber` 9908 (required; the Rust default is 9902), `contentCreatorName`, and `manufacturer: "dcmnorm"`.
  - It then parses `dataset`, adds `privateMarker({set: "reg:<movingFor>|<fixedFor>", supersedes})`, and leaves
    re-encoding to `encodeObject`.
- Produces: `frCreateMemoryRegistrationStore({storeReg?})` and `PaneRegistration` edges with `own: true` for the user's
  REG.

- [ ] **Step 1: Failing tests** (first `bindings/wasm/build.sh && npm run sync-wasm`):
  - `objects-reg.test.js`:
    - a record with a translation matrix → encode → `readJson` has the REG SOP class, SeriesNumber 9908,
      ContentCreatorName `Ana`, PatientName from the facts, and a marker set `reg:<m>|<f>`;
    - a second save of the same pair lists the first in `supersedes`, and `supersededSopUids` hides it.
  - `registration-save.test.js`:
    - `the page store saves through a sink with reg`: with `DcmnormViewer.sink()` faked to capabilities
      `new Set(["reg"])`, the menu offers `save`, and `saveToStudy` → the fake `storeReg` receives the record looked up by
      id.
    - `no sink: not offered` (the existing behaviour is kept).
    - `a superseded REG is not an edge`.
    - `own REG then edit`:
      - after a stored own REG edge is shown, `save` is disabled;
      - after an Adjust + Enter on that pair, `save` is enabled;
      - saving passes `supersedes: [first REG]`;
      - a metadata re-read with the first REG doesn't replace the edited edge.
    - `status copy by sink kind`: `directory` → /saved to the study's folder/; `download` → /downloaded/.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): Save registration to study writes a DICOM REG through the sink`.

### Task 12: Report SR and the basic report tab

**Files:**
- Create: `viewer/src/core/objects/sr.js`. It is a trimmed port of `SBR:sr.js`: the TID 2000 document plus
  `buildMeasurementGroup` / `scoordOf` and its unit and concept tables. It has no versions, signing, addenda,
  canonical-text renderer or snapshots.
- Create: `viewer/src/viewer/report-tab.js`, global `DVReportTab`, a classic script (F2).
  - The name `report-panel.js` stays forbidden: it is on `closure.test.js`'s `DELETED` guard list for the removed server
    module.
- Modify `viewer/app/index.html`:
  - `<script src="../src/viewer/report-tab.js">` after `study-save.js` (F14b);
  - a third sidebar tab `#sidebar-tab-report` ("Report", `hidden` by default) and pane `#sidebar-pane-report`, with:
    - `#dv-report-findings` and `#dv-report-impression` (textareas);
    - `#dv-report-measurements` (checkbox list of the study's measurements, own ones checked);
    - `#dv-report-pdf` (checkbox "Also save a PDF", wired in Task 13);
    - `#dv-report-save` ("Save report");
    - `#dv-report-state` ("Saved 14:02 by Ana" / "Unsaved changes").
- Modify `viewer/src/viewer/findings-panel.js` (F12):
  - `TABS` is computed: `["series", "findings"]`, plus `"report"` only after `DVFindingsPanel.enableTab("report")` (called
    by `DVReportTab.init` when it shows the tab);
  - `normalizeTab` falls back to `"series"` for an unavailable tab, including a remembered `"report"`;
  - arrow-key navigation goes over the available tabs only.
- Modify `viewer/src/viewer/study-save.js`: the `report` part.
- Test: `viewer/test/objects-sr.test.js`; additions to the findings-panel node test; `write-path.spec.js`.

**Interfaces:**
- Consumes: Task 6a `register(part)`, `save({only})`; `DVObjects.latestOwn`.
- Produces: `buildReportSr({facts, metadata, report: {findings, impression}, measurements: RequestMeasurement[], by, user,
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
- Produces: `DVReportTab.init({studyUid, studyStore}) -> boolean`.
  - The tab is shown (and enabled in `TABS`) only when the sink has `"sr"` and the host gave no `reporting` plugin.
  - On init and on `dv:study-metadata-changed` it fills the fields from `latestOwn(metadata, user, "sr")[0].records` unless
    a draft has them.
  - Its save part's `dirty()` is `{savable: text or checked ids differ from the stored record}`.
  - "Save report" calls `DVStudySave.save({only: ["report"]})`, so measurements and key images aren't stored unasked.
- Produces: `DVFindingsPanel.enableTab(name)`.

- [ ] **Step 1: Failing tests:**
  - `objects-sr.test.js`:
    - findings "Two nodules.\n\nNo effusion.", impression "Stable.", one CT length → `readJson`: three TEXT items under the
      right containers, a measurement group with a SCOORD POLYLINE selected from the CT SOP and a NUM in mm;
    - the record round-trips through `privateText`;
    - a findings text of `Müller` survives.
    - A second SR with `predecessor` has a PredecessorDocumentsSequence, and the first is hidden by `supersededSopUids`.
  - findings-panel test: `normalizeTab("report")` is `"series"` before `enableTab("report")` and `"report"` after.
  - Spec `report saves as SR and re-opens in the tab`:
    - with a dirty length in the same session, type findings and Save report;
    - an SR series thumbnail appears, and no new GSPS file was written (only `report` was saved);
    - the SR renders in a pane (the viewer's SR display, no console error);
    - after reopen the tab holds the same text and the state reads "Saved … by Ana".
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `feat(viewer): basic report tab saved as Comprehensive SR`.

### Task 13: Encapsulated PDF of the report (own minimal PDF writer)

**Files:**
- Create: `viewer/src/core/objects/pdf-writer.js`.
  - PDF 1.4, base-14 Helvetica and Helvetica-Bold with WinAnsiEncoding, A4 or Letter, word wrap, page breaks, and a
    correct xref.
  - Uncompressed content streams; about 250 lines.
- Create: `viewer/src/core/objects/pdf.js`.
- Modify: `viewer/src/viewer/study-save.js`. The report part adds the PDF when `#dv-report-pdf` is checked; it goes in the
  same `save({only: ["report"]})` run.
- Test: `viewer/test/objects-pdf.test.js`; `write-path.spec.js`.

**Interfaces:**
- Produces: `writePdf({pages: "a4" | "letter", title, blocks: ({h: string} | {p: string} | {table: string[][]})[], header:
  string[], footer: (i, n) => string, creationDate: Date}) -> Uint8Array`.
  - It is deterministic for the same input. `/ID` is four 32-bit FNV-1a hashes of the content (different bases): a file
    identifier, not a 128-bit-strong hash.
  - Characters outside WinAnsi become `?`.
- Produces: `renderReportPdf({facts, report, measurements, by, savedAt, branding}) -> Uint8Array`.
  - The header is patient name, ID, DOB and sex, then accession, study date and description.
  - Then the FINDINGS and IMPRESSION sections, and a MEASUREMENTS table (label, value, series, image).
  - The footer is "`<branding.notice>` · `<branding.name>` · Page i of N".
- Produces: `buildEncapsulatedPdf({facts, metadata, pdf: Uint8Array, title, by, user, supersedes, now?}) -> {kind: "pdf",
  dataset, bulk: pdf, sopInstanceUid, seriesInstanceUid}`.
  - SOP class 104.1, Modality DOC, MIMETypeOfEncapsulatedDocument `application/pdf`, DocumentTitle,
    ConceptNameCodeSequence LN 18748-4, BurnedInAnnotation YES.
  - EncapsulatedDocumentLength is the true length; EncapsulatedDocument is VR `OB` bulk.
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
  - Replace "Current limits: View only" (about line 129) with a "Saving" section covering:
    - where files go;
    - DirectorySink vs DownloadSink;
    - drafts in localStorage (`dv-draft-v1:*`) and what they hold;
    - the identity name;
    - supersession (nothing deleted; an own REG re-saves as a new REG);
    - what can't be saved (MPR and colour measurements stay drafts);
    - the UID path rule exactly as the spec states it (F26).
  - Host API:
    - `sink` (`undefined` / `null` / own; a host `source` without a sink has none);
    - the `StudySink` contract with `capabilities` a `ReadonlySet`;
    - `identity`, `source.addObjects`, `DVHooks.add`.
  - The line 5 sentence "nothing about the study is stored" becomes accurate: drafts are the exception.
- Modify: `viewer/PORTED_FROM.md`.
  - Add rows for `SBR:{dicom-common,gsps,kos,sc,sr}.js` → `src/core/objects/*`, with the trimmed parts.
  - Note "pdfkit replaced by `pdf-writer.js`".
  - Note the spec §7.5 `writeSpatialRegistration` signature deviation, `(specJson, copyFrom?: Uint8Array)` returning
    `{dataset, sopInstanceUid, seriesInstanceUid}` (F19).
- Create: `docs/viewer-safebridge-handoff.md`. It is a note for the SafeBridge repo; nothing is changed there. It holds the
  exact patch to SafeBridge's reader at `b7e3ed3dd339`:
  - `js/viewer/measurement-save.js`: `CONTENT_LABEL` → accept `["SB_MEASURE", "DV_MEASURE"]`. `JSON_TAG` → find the block
    by creator `["SAFEBRIDGE", "DCMNORM VIEWER"]`; copy `private-tags.js`.
  - `js/viewer/study-store.js`: `WORKSPACE_MARKER_TAG` and the `"SB_MEASURE"` check do the same.
  - A test to port: `viewer/test/compat.test.js` in reverse.
  - Why it is small: DV writes its block at `(0099,0020)`, so the slots are SafeBridge's.
  - Then the StudySink a SafeBridge "server" sink implements (`store` bytes to a STOW-like route; `supersedes` passed
    through; `capabilities` a Set), the identity plugin mapping (user id → `id`), and `DVHooks.add` for its own
    listeners.
- Modify (the ledger's deferred phase-5 items):
  - remove the dead reading-bar CSS from `app/css/viewer.css` / `local.css`;
  - remove the `ToolbarMirror` reading-bar id in `src/viewer/toolbar-mirror.js`;
  - the `viewer-main.js` header: plugins are no longer nominal.
  - `test/ui/local-viewer.spec.js` still asserts that `#reading-bar` and `#report-panel` are absent (lines about 197 and
    346). Keep those assertions; the new ids are `#dv-report-*`.
- Test: additions to `branding.test.js` (no new SafeBridge string under `viewer/`; `docs/` is outside its walk) and
  `closure.test.js`.

- [ ] **Step 1: Regression test** (F25) in `closure.test.js`, `write path modules are in the page closure`. It guards the
  page's script list, so it may pass at once. The closure contains:
  - `src/core/objects/{index,common,encode,gsps,kos,sc,reg,sr,pdf,pdf-writer}.js`;
  - `src/core/sinks/{index,path,directory,download,zip-writer,drafts}.js`;
  - `src/viewer/{identity,study-save,report-tab}.js`.

  `report-panel.js` stays in `DELETED`.
- [ ] **Step 2:** Run it, and fix any module missing from the page.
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
   (spec §7.5). The wasm export's signature deviates from the spec sketch; it is recorded in Task 10 and Task 14.
2. **The writer's private block is `(0099,0020)`.** Records go to `(0099,2010)` and the marker to `(0099,2011)`. Readers
   still go by creator. The SafeBridge patch then only needs to accept the new label and creator.
3. **Every viewer-made object carries the supersede marker.** Its `set` names the kind: `gsps:<series>`, `kos`, `sr`,
   `pdf`, `sc`, `reg:<moving>|<fixed>`. One scanner in `objects/common.js` (`markerOf`, `latestOwn`, `seriesUidFor`)
   reads it, and "newest" is marker `savedAt`, then InstanceNumber. The sink's `supersedes` option is informational for
   DirectorySink and DownloadSink.
4. **Explicit Save button, with autosaved drafts.** SafeBridge autosaved to a server working set, but writing files on
   every edit would fill the folder with superseded objects. Drafts in localStorage cover reloads. Hooks become listener
   lists so the save controller and a host can both listen.
5. **Default identity.** It is a name asked for on the first save (modal), stored at `dv-identity-name`, and changeable from
   the Save menu. The "Settings" of spec §5.4 is that menu item. The user key is the lower-cased id or name.
6. **One series per object kind per study.** It is reused through the marker, with SafeBridge's series numbers
   (9902-9907, plus 9908 for REG) and plain descriptions without a product name.
7. **`source.addObjects` is an optional StudySource method** gated by `can("addObjects")`. A host source without it still
   saves. Its objects then appear on its own refresh. New items are re-keyed so their ids can't collide with the open
   index.
8. **Measurements that can't become a GSPS** (MPR, colour) stay draft-only, with a status line saying so. They count on
   the badge but never trigger a re-save. There is no other DICOM home for them in v1.
9. **Key images are on only when the sink can store a KOS.** They need the `study.key_images` permission, added in
   `startViewer`.
10. **The report is a third sidebar tab** (`report-tab.js`; Findings / Impression text, measurement checklist, optional
    PDF). It is hidden when a host gives `reporting`, and "Save report" saves only the report.
11. **The PDF writer is our own** (about 250 lines, base-14 fonts, Latin-1). It vendors nothing, so the licence and size
    stay small. Non-Latin-1 text prints as `?`, which is documented. Embedding a font and snapshots in the PDF are later
    work.
12. **SC and PDF bytes go through `writeJson`'s `bulkDataSource`** as VR `OB`, not base64 `InlineBinary`.
13. **Wasm UIDs.** The wasm REG export takes UIDs from the caller (`crypto.getRandomValues` in the page) instead of making
    `uuid`/`getrandom` work on `wasm32-unknown-unknown`. The time comes from `js_sys::Date`, because `SystemTime` panics
    there.
14. **Playwright drives DirectorySink with an OPFS directory handle** through the host `provider` API, since
    `showDirectoryPicker` can't be automated. Measurements are added through the measurement store, not by mouse drags. An
    OPFS handle without permission methods counts as granted.
15. **A saved own REG is shown as the pair's registration** (coordinator ruling). Editing it re-enables Save, and the new
    REG supersedes the old one.

## Interfaces other phases depend on

- `StudySink` (spec §5.3, `capabilities` a `ReadonlySet`) with `DirectorySink`, `DownloadSink`, `defaultSinkFor`,
  `localDrafts` (`globalThis.DVSinks`).
- `DcmnormViewer.sink()` / `identity()`; `start({sink: undefined | null | StudySink})`; `DVHooks.add/call`.
- `source.addObjects(objects)` plus `can("addObjects")`; `StudyStore.reloadStudyMetadata` and
  `dv:study-metadata-changed`. Phase 4's WSI measurements save as GSPS through `DVStudySave`'s `measurements` part.
- wasm `writeSpatialRegistration(specJson, copyFrom?) -> {dataset, sopInstanceUid, seriesInstanceUid}` and Rust
  `build_spatial_registration_in`.

## Open risks

- **Phase 3 overlap:**
  - `wasm-source.js` (Task 4: the hoisted `_readHeaders`, `addObjects`, `_mergeIndex`) and `bindings/wasm/src/lib.rs`
    (Task 10: `mod registration;`, the TS section) are shared with phase 3;
  - whichever phase lands second rebases those spots.
- **SR display:** the viewer's existing SR display may not render every TID 2000 construct written here. Task 12's spec
  test catches a crash, not fidelity.
