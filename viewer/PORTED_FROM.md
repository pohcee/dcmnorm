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
memory backend only. The StudySource contract stays (`SBStudySource.register(kind, factory)` / `create(kind, opts)`), with
its capability-gated remote paths; `test/fake-remote-source.js` exercises them. When porting a SafeBridge change, skip
what lands in the deleted files.

## Keeping up with SafeBridge

SafeBridge's viewer keeps being developed. Changes made there before it switches over are ported across by hand: diff the
SafeBridge viewer paths from the recorded commit to its current head (`git diff b7e3ed3dd339..<head> -- src/web/sb-website/js
src/web/sb-website/local src/web/sb-website/portal`), apply what applies (SB to DV renames happen freely here), run
`npm test && npm run test:ui`, and move the commit recorded above forward each time.

## Files imported (`viewer/app/`)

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
