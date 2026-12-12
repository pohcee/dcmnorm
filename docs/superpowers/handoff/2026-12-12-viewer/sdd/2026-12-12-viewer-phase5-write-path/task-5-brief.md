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

