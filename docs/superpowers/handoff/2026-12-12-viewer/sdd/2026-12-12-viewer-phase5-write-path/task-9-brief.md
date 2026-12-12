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

