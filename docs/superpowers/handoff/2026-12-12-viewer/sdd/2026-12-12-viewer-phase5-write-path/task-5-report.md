# Task 5 report: measurement GSPS builder

Status: DONE_WITH_CONCERNS (minor). Commit `394d3a7` feat(viewer): measurement GSPS builder (DV_MEASURE, DCMNORM VIEWER records and marker).

## What was done
- `viewer/src/core/objects/gsps.js` (new): port of the measurement part of SafeBridge `reporting/render/gsps.js` (b7e3ed3dd339,
  lines ~300-584): `planMeasurementGsps`, `buildMeasurementGsps`, `measurementShapes`, `measurementGspsSkip`, `textBox`,
  `storedRecord`, helpers (`graphicObject`, `textObject`, `measurementText`, `rescaleKey`, a measurement-only `rescaleOf`).
  The snapshot GSPS is left out.
- `viewer/src/core/objects/index.js`: exports `planMeasurementGsps` and `measurementGspsSkip` (Task 6a's `planSeriesSave`
  needs the latter for `unsavable`) on `DVObjects` and as ES exports.
- `viewer/test/objects-gsps.test.js` (new, 6 tests).

The differences from SafeBridge are the ones the brief lists:
- `facts` in place of `study`;
- the marker is computed per plan entry as `{user, set: "gsps:<imageSeriesUid>", supersedes: supersedesSops, savedAt}`, with `empty: true` on a tombstone;
- instance numbers from `nextInstanceNumber`;
- the SOP UID is `randomUid()`;
- one series per save, `seriesUidFor(metadata, "measurements") || randomUid()`;
- the layer is `DV MEASUREMENTS` with description `Measurements`, and the ContentLabel is `DV_MEASURE`;
- records are written through `privateRecords`, marker through `privateMarker`;
- `pn(by)` goes in ContentCreatorName and OperatorsName (0008,1070);
- the skip reasons are kept.

The plan input is the SeriesPlan, and the tombstone path (SafeBridge's `workspace.js` branch) now lives inside `planMeasurementGsps`. Outputs are `{kind, dataset, sopInstanceUid, seriesInstanceUid, imageSeriesUid}`, with no `seriesUid` and no `id`/`bulk`.

## Tests (TDD)
- RED: `node --test test/objects-gsps.test.js` gave 5/5 failing with "Cannot find module .../gsps.js" before the implementation existed.
- GREEN: 6/6 pass. `npm test` passes 141/141. `npm run test:ui` passes 16/16 against src, and 16/16 against the built site (`build-site` then `DV_UITEST_SITE=dist/site`).
- What the tests cover:
  - **Round trip:** CT length, ellipse and text plus an MR angle on frame 2 make two objects. Both share one series and get InstanceNumbers 1 and 2. After `encodeObject` and `addObjects` on a WasmSource, `recordsFromMetadata` returns the 4 ids with the same points and frame, `owner` "ana" and `gsps` set to the new SOP.
  - **readJson of the round-trip objects:** it shows DV_MEASURE, the PR modality, the GSPS class, `DCMNORM VIEWER` at 00990020, and ContentCreatorName and OperatorsName "Ana". The layer and its description are right, and the sequence has POLYLINE, ELLIPSE and a text object. GraphicData equals the record points exactly, in PIXEL units. The displayed area is 1\1 to 32\32, RescaleType is HU, and the marker fields are right. The MR annotation references frame 2.
  - **Skips:** `colour_image`, `mpr`, `sop_class_unknown` and `image_size_unknown` produce no objects, and `not_drawable` covers empty text.
  - **Tombstone:** the marker has `empty: true` and supersedes the old object. There is no layer or annotation, the records are empty and the image is referenced. After the add, `supersededSopUids` hides both objects and the reader returns no records.
  - **Series reuse:** the second save reuses the series, with InstanceNumber 2.
  - **Output shape** and the `measurementShapes` geometry.

## Standard check (PS3.3 C.10.5 / C.10.4), with DCMTK `dcmpschk`
- **Viewer coordinates:** the 2D records already use the standard PIXEL convention: (0,0) is the top-left corner of the first pixel and a pixel's centre is at +0.5 (measurements.js header). The viewer's PR renderer also maps GraphicData directly onto viewBox `0 0 Columns Rows`. So writing the points unchanged is the standard form, and no shift is needed.
- **SafeBridge's output already follows the standard, so I did not change it:**
  - DisplayedArea TLHC 1\1 and BRHC Columns\Rows, which C.10.4 gives as 1-based pixel indices;
  - ELLIPSE lists the major axis end points first;
  - closed POLYLINEs repeat the first point, and GraphicFilled is set for closed shapes;
  - GraphicDimensions is 2;
  - BoundingBoxAnnotationUnits and the justification are present with the bounding box.
- **`dcmpschk` results on sample objects** (scratch files in $SCRATCH/gsps/):
  - The MR GSPS and a tombstone pass.
  - The CT GSPS passes every PS check. Its only errors are DCMTK's VR character check flagging UTF-8 text (`Ünïcode` and `²` in the private UT JSON) even though SpecificCharacterSet is ISO_IR 192. That is a limitation of DCMTK's checker, not a problem with the data.

## Decisions
1. **Record JSON `by` holds the user key (`user`), not the display name.** The reader takes `owner = lower(json.by)` and compares it with `me` (the identity key), and `supersededSopUids` matches owners the same way. Writing the display name would make a host identity's own records (for example `{name: "X", id: "U-1"}`) read-only. This matches plan line 299: "key ... the `by` / marker `user`". The display name `by` goes only to ContentCreatorName and OperatorsName.
2. **Modality for the RescaleType default (HU for CT):** taken from `facts.modality` or `facts.values["00080060"]` as the brief says. `studyFacts` currently carries neither, so it falls back to the measurement's own `modality`.
3. **Tombstone without a usable `emptyImages` entry** (needs a valid UID, SOP class, rows and columns): no object is built, and `skipped` gets `{id: <imageSeriesUid>, reason: "image_size_unknown"}`. SafeBridge would have written NaN into the displayed area. Note that this `id` is a series UID, not a measurement id.
4. **No tombstone when every measurement of a series is skipped**, as in SafeBridge. Task 6a keeps skipped ones out of the plan anyway.
5. **`measurementGspsSkip` also returns `not_drawable` for non-numeric points**, a small hardening over SafeBridge.

## Concerns
- PresentationPixelAspectRatio is always 1\1, as in SafeBridge. For images with non-square pixels the standard expects the image's actual aspect ratio, but the image facts don't carry PixelSpacing or PixelAspectRatio. This is a follow-up only if non-square modalities matter.
- `viewer/PORTED_FROM.md` was not updated for this port; neither was it for Task 1's `common.js`. A later task may want a "write path ports" section there.

## Fix round 1

Commit `793e97b`: fix(viewer): GSPS pixel aspect from the image, ST text sanitised, series_mismatch, per-measurement modality, one owner string.

1. **PresentationPixelAspectRatio.**
   - `measurement-save.js` `imageFacts` now adds `pixelAspect`: vertical\horizontal as reduced integers. It comes from the image's own attributes in this order:
     1. PixelSpacing;
     2. the functional groups' PixelMeasures (the record's frame, then shared);
     3. ImagerPixelSpacing;
     4. PixelAspectRatio.
   - It never comes from `record.cal`. The ratio is computed as `round(x*1000)`, divided by the gcd. It is left out when the pixels are square or the aspect is unknown.
   - In `gsps.js` the displayed-area key is size plus aspect, and `PresentationPixelAspectRatio` is the group's aspect (1\1 when absent).
   - ImagerPixelSpacing goes beyond the ruling's list. It is the image's own geometry (projection radiographs), not a calibration.
2. **ST text.** `common.js` `st()` drops C0 controls except TAB, LF, FF and CR, and also DEL, C1 and ESC (ISO_IR 192 has no code extensions). It clips to 1024 by code point. `textObject` uses `st()`.
3. **series_mismatch.** A measurement whose `series` differs from its plan key is skipped with reason `series_mismatch`.
4. **RescaleType default.** It now comes from the measurement's `modality`, then the facts' (`facts.modality` or `values["00080060"]`).
5. **One owner string.** `ownerOf(user, by) = String(user || by || "")` is used for both the marker `user` and the record `by`.
6. **Presentation groups.** Added a test where one series splits into two objects with the same set and saveId; the reader merges them back to both ids.

Tests:
- New tests 7-13 in `viewer/test/objects-gsps.test.js`.
- RED: the new tests run against the pre-fix src (`git stash push -- src`): 6 failed (7-12). Test 13 passed, because it covers behaviour that already existed.
- GREEN:
  - `node --test test/objects-gsps.test.js`: 13 pass, 0 fail.
  - `npm test`: 148 tests, 148 pass, 0 fail.
  - `npx playwright test`: 16 passed.
  - `node scripts/build-site.mjs --out dist/site && DV_UITEST_SITE=dist/site npx playwright test`: 16 passed.

dcmpschk on non-square samples (PixelSpacing 0.5\0.25 injected; script $SCRATCH/gsps/dump.test.js):
- ps0 (CT: length, ellipse, text "Note\u0001", arrow, freehand), ps1 (MR angle on frame 2) and ps2 (tombstone): all "W: Test passed."
- `dcmdump` shows `(0070,0102) IS [2\1]` in all three, and the text written as `[Note]`.

New concern for Task 6a: `common.js` `latestOwn` keeps only the newest object per marker set. When a series splits into presentation groups, a save writes two objects with the same `gsps:<series>` set. `latestOwn` then returns one of them, so `storedOwn` ids miss the other group's records. `planSeriesSave` would see a mismatch and save again on every run. The next save's `supersedes` would also list only one SOP, leaving the other visible. Either `latestOwn` should gather every object of the newest save (same marker savedAt or saveId) per set, or 6a should do so.
