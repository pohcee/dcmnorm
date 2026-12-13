# Ported from SafeBridge

Source: SafeBridge `src/web/sb-website` at commit `b7e3ed3dd339690db976deae8429aef946e9eadd` (2026-12-09).
Imported on 2026-12-12 (Task 2 of the viewer plan), with its tests.

## How it was imported

The file list is exactly what SafeBridge's `scripts/build-local-viewer.mjs` `collectAppFiles()` returns at that commit for
`local/index.html`, minus `js/vendor/dcmnorm-wasm-0.26.0/` (replaced by `app/vendor/dcmnorm-wasm/`, copied from
`bindings/wasm/pkg` by `npm run sync-wasm`), plus the page itself (`local/index.html`, `local/manifest.webmanifest`,
`local/sw.js`) and the two `package.json` files that mark `app/js/viewer/local/` and `app/portal/js/import/engine/` as ES
modules for Node. Files were taken from the commit (`git archive`), never from SafeBridge's working tree.
The only edits to imported files: `DCMNORM_WASM_MODULE` in `app/js/viewer/local/decode-worker.js` and the wasm import in
`app/portal/js/import/engine/dicom.js` now point at `app/vendor/dcmnorm-wasm/dcmnorm_wasm.js`.

`scripts/closure.mjs` is the port of `collectAppFiles` and its helpers (root and page are arguments).

## Tests ported

| Here | SafeBridge | Count at the base commit |
| --- | --- | --- |
| `test/local-file-index.test.js` | `test/local-file-index.test.js` | 6 |
| `test/local-wasm-source.test.js` | `test/local-wasm-source.test.js` | 20 |
| `test/local-texture-first.test.js` | `test/local-texture-first.test.js` | 7 |
| `test/ui/local-viewer.spec.js` (Playwright, Chromium) | `test/ui/tests/local-viewer.spec.js` | 5 |

The node counts were run in a `git archive` export of the base commit (33 passing). The Playwright count is the number of
`test(` cases in SafeBridge's spec (not run in its own harness, which needs the full SafeBridge stack); here all 5 pass.
Test edits: import paths (`../js/` to `../app/js/`), `test/fixtures.mjs` (from `test/local-fixtures.mjs`; the wasm directory
resolves from `DCMNORM_WASM_MODULE`), the vendored wasm's `VERSION` file name (SafeBridge's is `VERSION.md`), and the
module-path regex. `test/browser/import-engine-fixtures.mjs` is copied for the `.zip` test. Not ported: `local-mode.test.js`
(generated-page checks), `local-viewer-build`, `disc-*`, `local-viewer-pwa.spec.js`. `test/ui/server.js` and
`test/ui/fixtures.js` replace SafeBridge's harness (static server on a free port as `DV_UITEST_WEB`; a test fails on any
console error or any request outside that origin).

## Removed after import (Task 3)

SafeBridge's server-only modules were deleted: `js/viewer/` `render-socket.js`, `render-bulk-http.js`,
`study-workspace.js`, `study-notes.js`, `reading-bar.js`, `viewer-metrics.js`, `report-adapter.js`, `report-panel.js`,
`viewer-reporting.js`; `js/` `reading.js`, `reading-station.js`, `report-view.js`, `reporting/`, `study-warmer.js`,
`source-sync.js`, `dicomweb.js`, `asset-version.js`. `utils.js` keeps the viewer's helpers only, `cache-manager.js` its
memory backend only.

**Multi-window is deferred (Task 3 ruling).** Deleting `reading-station.js` removed the station object (`DVReadingStation`:
screens, window placement, opening and adopting surfaces) that `surface-manager.js` and `toolbar-mirror.js` need, so the
viewer has no multi-window reading. Nothing that worked before stopped working: in SafeBridge's local page multi-window was
already unreachable (no station setup page, no `viewer-surface.html`). `surface-manager.js` and `toolbar-mirror.js` are
kept unchanged and their wiring in `viewer-main.js` is gated on a host-provided `window.DVReadingStation`. Restoring a
generic station (ported back from `reading-station.js` or written anew) is for a later-phase plan.

The StudySource contract stays (`DVStudySource.register(kind, factory)` / `create(kind, opts)`), with
its capability-gated remote paths; `test/fake-remote-source.js` exercises them. When porting a SafeBridge change, skip
what lands in the deleted files.

## Keeping up with SafeBridge

SafeBridge's viewer keeps being developed. Changes made there before it switches over are ported across by hand: diff the
SafeBridge viewer paths from the recorded commit to its current head (`git diff b7e3ed3dd339..<head> -- src/web/sb-website/js
src/web/sb-website/local src/web/sb-website/portal`), apply what applies at the new path (the layout map below; SB to DV
renames happen freely here), run `npm test && npm run test:ui`, and move the commit recorded above forward each time.

## Layout map (Task 6)

The files were moved from SafeBridge's site layout to the spec's (section 5). SafeBridge path (under
`src/web/sb-website/`) to the path here (under `viewer/`); the first match wins:

| SafeBridge | Here |
| --- | --- |
| `local/index.html` | `app/index.html` (it loads `../src/...`; the served root is `viewer/`) |
| `local/manifest.webmanifest`, `local/sw.js`, `local/local-mode.js` | `app/` (same names) |
| `local/local.css`, `portal/portal.css`, `portal/viewer.css`, `css/*` | `app/css/` (`css/brand.css` became `app/css/dv-brand.css`) |
| `local/vendor/<pkg>/` (Bootstrap, Font Awesome, jQuery) | `app/vendor/<pkg>/` |
| `js/vendor/pdfjs-<ver>/` | `app/vendor/pdfjs-<ver>/` |
| `js/vendor/dcmnorm-wasm-<ver>/` | `app/vendor/dcmnorm-wasm/` (`npm run sync-wasm`) |
| `js/vendor/viewer-core/` | `src/core/viewer-core/` (now the source of truth; the generated-file headers are gone) |
| `js/vendor/storage-v2/` | gone: `cleanDicom` (from `header-format.js`) is `src/core/import/clean-dicom.js` |
| `portal/js/import/engine/` | `src/core/import/` |
| `js/viewer/local/local-shell.js` | `src/viewer/open-shell.js` |
| `js/viewer/local/file-index.js` | `src/core/index/file-index.js` |
| `js/viewer/local/{wasm-source,decode-pool,decode-worker,texture-lru}.js` | `src/core/decode/` |
| `js/viewer/*.js` | `src/viewer/*.js` |
| `js/{utils,html-escape,cache-manager}.js` | `src/viewer/lib/` |
| images (`favicon.svg`, `android-chrome-*.png`) | gone: replaced in Task 4 by `app/img/` (`dcmnorm-icon.png`, the project icon, and `icon-192.png`, `icon-512.png`) |

The ES-module marker `package.json` files are one, `src/core/package.json`. Code edits the moves forced (relative URLs
computed in code): `DCMNORM_WASM_MODULE` in `src/core/decode/decode-worker.js` and the wasm import in
`src/core/import/dicom.js` (`../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js`); pdf.js's base URL in
`src/viewer/pdf-document.js` (`../../app/vendor/pdfjs-<ver>/`, from the script's own URL); the default logo in
`src/viewer/branding.js` (now from the script's own URL, `../../app/img/dcmnorm-icon.png`).

Also in Task 6, outside the port proper: the index pass and the decode worker read through the read seam (spec section
5.1). A SafeBridge change to `file-index.js` or `decode-worker.js` that touches `blob` applies to `readable` (a
WorkerReadable, `src/core/providers/worker-readable.js`) here, and its import engine `collect` call now lives in
`src/core/providers/collected.js`. `local-shell.js`'s `start()` is `open()` here (`start` is kept), started by
`src/start.js` (`DcmnormViewer.start`) rather than by `viewer-main.js`.

**The decode path is no longer SafeBridge's (phase 3).** `src/core/decode/decode-worker.js` and
`src/core/decode/wasm-source.js` were rewritten around the wasm frame APIs: every file gets a frame index (`indexFrames`,
cached in IndexedDB by `src/core/index/frame-index-cache.js`), and the worker decodes one frame span per job (the browser's
`ImageDecoder` for 8-bit JPEG, `FrameDecoder` otherwise) instead of exporting textures from whole-file reads. A SafeBridge
change to either file can't be ported by diff any more; port its intent by hand.

## Write path objects (phase 5)

The object builders were ported from SafeBridge's server builders at the same commit, under
`src/api/sb-api/shared-server/reporting/render/` (not part of the site import above). They emit standard DICOM JSON, which
dcmnorm-wasm `writeJson` turns into Part 10 bytes in the browser. Everywhere: SB names became DV names (creator
`DCMNORM VIEWER`, ContentLabel `DV_MEASURE`, layer "DV MEASUREMENTS", private codes `99DV` / `DV-*`), the SHA-1-derived
UIDs (`derivedUid`, server idempotency) became random `2.25.` UIDs, and the server's `study` document became `facts` read
from the open study's metadata.

| SafeBridge (`reporting/render/`) | Here (`src/core/objects/`) | Trimmed |
| --- | --- | --- |
| `dicom-common.js` | `common.js` | `crypto` and `derivedUid`; `getOverrides` (study overrides live on the server); the report tags (`privateReportTags`, report id, version, hash). Added: the readers of the viewer's own objects, found through the creator (`markerOf`, `recordsOf`, `latestOwn`). |
| `gsps.js` (the measurement part, about lines 300-584) | `gsps.js` | The snapshot GSPS (`buildSnapshotGsps`, view matrices, `annotationsFrom`). PresentationPixelAspectRatio comes from the image (PixelSpacing, else PixelAspectRatio) instead of a fixed `1\1`. |
| `kos.js` | `kos.js` | The report, version and `derivedUid` paths; `referencedRequest(study, procedure)` keeps the accession number only. Added: `resolveKosReferences` against the study's metadata, the tombstone. |
| `sc.js` | `sc.js` | Report snapshots (`planSnapshots`, `snapshotRow`, `storeOf`, the PNG placeholders): the pixels are the rendered viewport (`captureRgb`). LossyImageCompression follows the shown image instead of a fixed `00`. |
| `sr.js` | `sr.js` | Versions, signing, addenda, the canonical-text renderer (`text.js`), rich-text sections, figures and snapshots, the NPI observer code: one unsigned TID 2000 document plus `buildMeasurementGroup` / `scoordOf` and their unit and concept tables. |
| `pdf.js` (render), `pdf-wrap.js` (Encapsulated PDF) | `pdf.js`, `pdf-writer.js` | **pdfkit replaced by `pdf-writer.js`**, the viewer's own minimal PDF 1.4 writer (base-14 Helvetica, WinAnsiEncoding; widths from Adobe's Core14 AFM files). The embedded Liberation fonts, figures, banners and signature lines are gone: findings, impression and a measurements table. The PDF bytes are the dataset's OB bulk value, not a placeholder an edge fills in. |
| (`viewer/registrations.js`) | `reg.js` | Not a port: the dataset is built in Rust (`build_spatial_registration_in`, `src/dicom_io/spatial_registration.rs`) through dcmnorm-wasm's `writeSpatialRegistration`. |

**`writeSpatialRegistration` signature (spec section 7.5).** The spec sketches `writeSpatialRegistration(spec, sourceJson)`.
The export is `writeSpatialRegistration(specJson: string, copyFrom?: Uint8Array)`: `copyFrom` is the DICOM bytes of one
instance of the fixed study (the Rust builder takes a DICOM object, not JSON), and it must have a StudyInstanceUID. It
returns `{dataset, sopInstanceUid, seriesInstanceUid}`, `dataset` being standard DICOM JSON for `writeJson`.

## Files imported (`viewer/app/`, SafeBridge paths; see the layout map for where each is now)

```
android-chrome-192x192.png
android-chrome-384x384.png
css/brand.css
favicon.svg
js/asset-version.js
js/cache-manager.js
js/dicomweb.js
js/html-escape.js
js/reading.js
js/reading-station.js
js/reporting/critical-ui.js
js/report-view.js
js/source-sync.js
js/study-warmer.js
js/utils.js
js/vendor/pdfjs-5.7.284/iccs/CGATS001Compat-v2-micro.icc
js/vendor/pdfjs-5.7.284/iccs/LICENSE
js/vendor/pdfjs-5.7.284/LICENSE
js/vendor/pdfjs-5.7.284/pdf.min.js
js/vendor/pdfjs-5.7.284/pdf.worker.min.js
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitDingbats.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitFixedBoldItalic.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitFixedBold.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitFixedItalic.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitFixed.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitSerifBoldItalic.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitSerifBold.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitSerifItalic.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitSerif.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/FoxitSymbol.pfb
js/vendor/pdfjs-5.7.284/standard_fonts/LiberationSans-BoldItalic.ttf
js/vendor/pdfjs-5.7.284/standard_fonts/LiberationSans-Bold.ttf
js/vendor/pdfjs-5.7.284/standard_fonts/LiberationSans-Italic.ttf
js/vendor/pdfjs-5.7.284/standard_fonts/LiberationSans-Regular.ttf
js/vendor/pdfjs-5.7.284/standard_fonts/LICENSE_FOXIT
js/vendor/pdfjs-5.7.284/standard_fonts/LICENSE_LIBERATION
js/vendor/pdfjs-5.7.284/wasm/jbig2_nowasm_fallback.js
js/vendor/pdfjs-5.7.284/wasm/jbig2.wasm
js/vendor/pdfjs-5.7.284/wasm/LICENSE_JBIG2
js/vendor/pdfjs-5.7.284/wasm/LICENSE_OPENJPEG
js/vendor/pdfjs-5.7.284/wasm/LICENSE_PDFJS_JBIG2
js/vendor/pdfjs-5.7.284/wasm/LICENSE_PDFJS_OPENJPEG
js/vendor/pdfjs-5.7.284/wasm/LICENSE_PDFJS_QCMS
js/vendor/pdfjs-5.7.284/wasm/LICENSE_QCMS
js/vendor/pdfjs-5.7.284/wasm/openjpeg_nowasm_fallback.js
js/vendor/pdfjs-5.7.284/wasm/openjpeg.wasm
js/vendor/pdfjs-5.7.284/wasm/qcms_bg.wasm
js/vendor/pdfjs-5.7.284/wasm/quickjs-eval.js
js/vendor/pdfjs-5.7.284/wasm/quickjs-eval.wasm
js/vendor/storage-v2/hashes.js
js/vendor/storage-v2/header-format.js
js/vendor/storage-v2/layout.js
js/vendor/storage-v2/manifest.js
js/vendor/storage-v2/package.json
js/vendor/storage-v2/zip-format.js
js/vendor/viewer-core/index.js
js/vendor/viewer-core/package.json
js/vendor/viewer-core/study-metadata.js
js/vendor/viewer-core/texture-rules.js
js/viewer/colormaps.js
js/viewer/display-geometry.js
js/viewer/findings-panel.js
js/viewer/frame-registry.js
js/viewer/fusion.js
js/viewer/gpu-fusion.js
js/viewer/gpu-volume-renderer.js
js/viewer/hanging-controller.js
js/viewer/hanging-dialogs.js
js/viewer/hanging-protocol-client.js
js/viewer/hanging-protocol.js
js/viewer/histogram-panel.js
js/viewer/key-images.js
js/viewer/local/decode-pool.js
js/viewer/local/decode-worker.js
js/viewer/local/file-index.js
js/viewer/local/local-shell.js
js/viewer/local/texture-lru.js
js/viewer/local/wasm-source.js
js/viewer/measurement-save.js
js/viewer/measurements.js
js/viewer/mpr-controller.js
js/viewer/orientation-cube.js
js/viewer/pane-link-controller.js
js/viewer/pane-link-geometry.js
js/viewer/pdf-document.js
js/viewer/pixel-probe.js
js/viewer/reading-bar.js
js/viewer/registration-controller.js
js/viewer/render-bulk-http.js
js/viewer/render-socket.js
js/viewer/report-adapter.js
js/viewer/report-panel.js
js/viewer/series-panel.js
js/viewer/study-notes.js
js/viewer/study-source.js
js/viewer/study-store.js
js/viewer/study-workspace.js
js/viewer/surface-manager.js
js/viewer/suv.js
js/viewer/toolbar-mirror.js
js/viewer/toolbar-overflow.js
js/viewer/transfer-functions.js
js/viewer/viewer-chrome.js
js/viewer/viewer-main.js
js/viewer/viewer-metrics.js
js/viewer/viewer-reporting.js
js/viewer/viewport-context-menu.js
js/viewer/viewport-controller.js
js/viewer/viewport-grid.js
js/viewer/view-state.js
js/viewer/volume-panel.js
js/viewer/volume-view.js
local/index.html
local/local.css
local/local-mode.js
local/manifest.webmanifest
local/sw.js
local/vendor/bootstrap-3.3.6/css/bootstrap.min.css
local/vendor/bootstrap-3.3.6/fonts/glyphicons-halflings-regular.eot
local/vendor/bootstrap-3.3.6/fonts/glyphicons-halflings-regular.svg
local/vendor/bootstrap-3.3.6/fonts/glyphicons-halflings-regular.ttf
local/vendor/bootstrap-3.3.6/fonts/glyphicons-halflings-regular.woff
local/vendor/bootstrap-3.3.6/fonts/glyphicons-halflings-regular.woff2
local/vendor/bootstrap-3.3.6/js/bootstrap.min.js
local/vendor/bootstrap-3.3.6/LICENSE
local/vendor/fontawesome-free-5.0.6/css/all.css
local/vendor/fontawesome-free-5.0.6/LICENSE.txt
local/vendor/fontawesome-free-5.0.6/webfonts/fa-brands-400.woff
local/vendor/fontawesome-free-5.0.6/webfonts/fa-brands-400.woff2
local/vendor/fontawesome-free-5.0.6/webfonts/fa-regular-400.woff
local/vendor/fontawesome-free-5.0.6/webfonts/fa-regular-400.woff2
local/vendor/fontawesome-free-5.0.6/webfonts/fa-solid-900.woff
local/vendor/fontawesome-free-5.0.6/webfonts/fa-solid-900.woff2
local/vendor/jquery-2.1.3/jquery.min.js
local/vendor/jquery-2.1.3/MIT-LICENSE.txt
portal/js/import/engine/dicom.js
portal/js/import/engine/scan.js
portal/js/import/engine/sources.js
portal/portal.css
portal/viewer.css
```
