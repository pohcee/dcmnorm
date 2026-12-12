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
  - `safeUidSegment(uid: string): string | null`. It returns null unless the UID matches `^[0-9.]{1,64}$` and isn't `.` or
    `..`.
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

