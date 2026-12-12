# Task 9 report: Save image as DICOM (Secondary Capture)

Status: DONE. Commit: feat(viewer): Save image as DICOM (Secondary Capture).

## What
- viewer/src/core/objects/sc.js: buildSecondaryCapture (SC Equipment WSD + device from EQUIPMENT_DEFAULT, PatientOrientation type 2 empty,
  RGB8 planar 0, BurnedInAnnotation YES, Lossy 00, DERIVED\SECONDARY, marker {set:"sc", supersedes:[]}, OB bulk PixelData). No
  PixelSpacing/calibration copied. SourceImageSequence resolved against the study (SOP class from the study; ReferencedFrameNumber only for a
  multi-frame image that has the frame, else whole image). Caption through st(). Throws for size 0 / >65535 / wrong byte count.
- Registered on DVObjects (index.js).
- viewport-controller.js: captureRgb() (alpha dropped; ref null for MPR/3D), _showSaveImageDicom() used beside every #btn-save-image show/hide
  (shown only when DVStudySave.can("sc")). Line ~2999 (PNG button's own disabled toggle) left as is.
- study-save.js: saveImage(controller) (guard: refused while saving/running or without "sc"; sets saving + notify; identity ensure/becomeUser;
  storeObjects; finishDraft so a download keeps the draft flag), can(cap); refresh() sets aria-disabled/.disabled on #btn-save-image-dicom.
- index.html button, viewport-grid click, toolbar-overflow entry, context menu "Save as DICOM", local-viewer.spec skip id, docs/viewer.md capability list.
- Carried items: zip names parsed via EOCD + central directory walk (2 names, anchored regex); #dv-save-note visible assertion on reopen-without-zip
  passed already (start() path notifies), so no start() change and no node test needed; both redundant page.reload() before openPicked dropped.

## Tests
- RED: objects-sc.test.js failed (module missing, then assertion fixes during writing); GREEN: 3 tests. study-save.test.js +2 (saveImage once-while-running,
  no-sc/null/invalid capture). fakeSink now has "sc".
- npm test 197/197 pass. test:ui 33/33 pass, both source tree and built site (dist/site).
- New specs: save-as-DICOM saves, thumbnail renders (img naturalWidth>0), viewer shows it, PNG button still downloads a .png, reopen keeps it,
  no PixelSpacing, SourceImageSequence present; double click while saving gives one file with aria-disabled true; sink without sc hides button.

## SafeBridge-applicable (reporting/render/sc.js on origin/main)
- sc.js:115-116: ReferencedFrameNumber is written from ref.frame whenever it is an integer, without checking the source is multi-frame. I did not
  verify the exact PS3.3 Table 10-3 wording to the standard of "must", so treat as candidate only: Referenced Frame Number is conditional (1C) on a
  multi-frame referenced image.
- sc.js:~121: ImageComments (LT) uses String(caption).slice(0, 10240) (UTF-16 units; can split a surrogate pair into an invalid UTF-8 value) and
  strips no control characters (PS3.5 6.1.2.3 / Table 6.2-1: text VRs allow only TAB LF FF CR among controls). Encoding-validity issue.
No other conformance defects found.

## Concerns
- Thumbnail/viewer rendering of the SC verified via spec; no visual pixel comparison of the saved image.

## Fix round 1
1. Context menu: "Save as DICOM" is now omitted unless readState().canSaveDicom (DVStudySave active and can("sc")). New test/save-dicom-menu.test.js:
   absent with no sink and with a gsps-only sink, present with sc; readState reads it from DVStudySave.
2. LossyImageCompression: "01" when the shown image's own value is "01" or its transfer syntax is lossy (JPEG baseline/extended, JPEG-LS near-lossless,
   lossy J2K/HTJ2K, video); ratio and method copied from the source when lossy; else "00" (also with no source image). Node test with lossy/lossless/
   marked sources and another image of the study.
3. captureRgb scales like captureSnapshot (DVViewState.snapshotScale with devicePixelRatio, maxDim 65535 = SC_MAX_SIDE). Node test of the cap.
4. objects-sc.test.js: removed the duplicate KOS build(), unused store() (now used by the round trip) and the vacuous multi assert.
5. sc.js header says LT (written with ST rules); BurnedInAnnotation comment reworded.
6. DownloadSink spec for Save as DICOM. Note: a DownloadSink with ONE object downloads a plain <sop>.dcm, not a zip (zip is for several), so the
   spec asserts a .dcm filename, "Downloaded 1 object", the downloaded note and the Saved Images thumbnail.
7. study-save refresh() now shows/hides #btn-save-image-dicom (needs can("sc") and the PNG button visible), so it follows a session that becomes active
   after the toolbar painted. Overflow: hidden button takes no slot (spec at 700px: no data-tb-over with a gsps-only sink; with sc it moves into More).
   No dedicated spec for "session activates after paint"; covered by the refresh logic only.
Tests: npm test 201/201; test:ui 35/35 (source and built site).

## Fix round 2
1. lossyOf splits backslash-joined strings (and accepts arrays) per value: DS ratios numeric and at most 16 characters, CS methods each through cs().
   Tests use the real string form (single and multi-valued) plus one array case.
2. sc.js uses LOSSY_TS, now exported from src/core/import/dicom.js; the duplicate list is gone.
3. SC_MAX_SIDE moved above the window-level comment block in viewport-controller.js.
Tests: npm test 201/201, test:ui 35/35.
