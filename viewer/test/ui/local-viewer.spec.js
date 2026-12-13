const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");

// The local viewer (docs/viewer.md): app/index.html opens studies from files on
// this computer with dcmnorm-wasm (WasmSource), with no sign-in, no API, no render-server and no network. The page is
// served by the harness's static origin like every other page; the API and render-server of the run are never used.
// The files are synthetic (test/fixtures.mjs makeViewerFixtures): patient SYN-A (study A1: CTs, a
// multi-frame MR, an RGB US, an MPEG-2 video, a PDF and a 12-slice CT phantom; prior study A2) and patient SYN-B, a
// DICOMDIR listing only some files, viewer program files and a truncated file.
//
// The GPU tier (textures) and MPR come from the vendored dcmnorm-wasm's texture export (pohcee/dcmnorm#87, >= 0.25.0).
//
// No console errors allowed (fixtures.js), and no request may leave the static origin.

const TEST_DIR = path.resolve(__dirname, "..");
const WEB = () => process.env.DV_UITEST_WEB;
const STUDY_A1 = "1.2.826.0.1.3680043.10.1512.1";
const STUDY_A2 = "1.2.826.0.1.3680043.10.1512.2";

let tmp;
const folder = (name) => path.join(tmp, name);
// The repo's test files are handed to the page from their repo paths (setInputFiles), not served.
const repoFile = (name) => path.join(__dirname, "../../../test/files", name);
// The JPEG colour fixtures and the route each frame takes in Chromium (frame-route.js, browser-jpeg.js):
//   sc_jpeg_baseline  RGB without an Adobe transform-0 marker: the browser would read it as YCbCr -> wasm;
//   cr, s4            4:4:4 -> ImageDecoder;  n2, s2: 4:2:2 (h 2, v 1) -> ImageDecoder;
//   n1, np            4:2:0 (vertical subsampling) -> createImageBitmap ("bitmap").
const JPEG_COLOUR = [
  ["sc_jpeg_baseline.dcm", "wasm"],
  ["sc_jpeg_dcmtk_cr.dcm", "imagedecoder"],
  ["sc_jpeg_dcmtk_ybr_n1.dcm", "bitmap"],
  ["sc_jpeg_dcmtk_ybr_n2.dcm", "imagedecoder"],
  ["sc_jpeg_dcmtk_ybr_np.dcm", "bitmap"],
  ["sc_jpeg_dcmtk_ybr_s2.dcm", "imagedecoder"],
  ["sc_jpeg_dcmtk_ybr_s4.dcm", "imagedecoder"],
];
const jpegSops = {};
// Grey 8-bit JPEG baseline: sc.dcm (1024x1024 MONOCHROME2) transcoded to .50 in beforeAll (path, SOP).
const greyJpeg = {};

test.beforeAll(async () => {
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-local-viewer-"));
  const write = (name, files) => {
    for (const f of files) {
      const out = path.join(tmp, name, f.path);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, f.bytes);
    }
  };
  write("both", F.makeViewerFixtures(wasm));
  write("alpha", F.makeViewerFixtures(wasm, { patient: "A" }));
  write("nodicom", [{ path: "README.TXT", bytes: Buffer.from("not DICOM") }, { path: "notes/a.txt", bytes: Buffer.from("nor this") }]);
  // One Enhanced CT-like multi-frame, 64 frames of 128x128 in HTJ2K (~0.7 MB): over a 64 KiB whole-read ceiling.
  write("enhanced", [F.enhancedVolume(wasm, { frames: 64, rows: 128, cols: 128, ts: "1.2.840.10008.1.2.4.201" })]);
  // Volumes the plan resamples or refuses (Task 8): a 3 mm gap after frame 12 (irregular spacing: volumeFinish), slices
  // drifting 55 pixels within a 16-pixel plane (a 70 degree "tilt": the deshear is refused), and an RGB series with
  // volume geometry (colour: refused).
  write("irregular", [F.enhancedVolume(wasm, { frames: 24, rows: 32, cols: 32, ts: "1.2.840.10008.1.2.4.201", zs: Array.from({ length: 24 }, (_, k) => k + (k >= 12 ? 3 : 0)) })]);
  write("drift", [F.enhancedVolume(wasm, { frames: 48, rows: 16, cols: 16, tilt: 70 })]);
  write("colourvol", [F.enhancedVolume(wasm, { frames: 12, rows: 32, cols: 32, rgb: true })]);
  greyJpeg.path = path.join(tmp, "greyjpeg", "sc_jpeg_grey.dcm");
  fs.mkdirSync(path.dirname(greyJpeg.path), { recursive: true });
  fs.writeFileSync(greyJpeg.path, wasm.transcode(new Uint8Array(fs.readFileSync(repoFile("sc.dcm"))), "1.2.840.10008.1.2.4.50"));
  greyJpeg.sop = JSON.parse(wasm.readTags(new Uint8Array(fs.readFileSync(greyJpeg.path)), ["SOPInstanceUID"]))["00080018"];
  for (const name of JPEG_COLOUR.map(([n]) => n)) {
    const tags = JSON.parse(wasm.readTags(new Uint8Array(fs.readFileSync(repoFile(name))), ["SOPInstanceUID"]));
    jpegSops[name] = tags["00080018"];
  }
});

test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

// Every request of the context (pages and their workers).
async function openLocal(page, context) {
  const requests = [];
  context.on("request", (r) => requests.push(r.url()));
  page.on("request", (r) => requests.push(r.url()));
  page.on("worker", (w) => requests.push(w.url()));
  await page.goto(`${WEB()}/${process.env.DV_UITEST_PAGE}`);
  return requests;
}

// Every request the viewer makes of its WasmSource, logged as `window.__dvSourceRequests` ({action, priority}):
// the module registers globalThis.DVWasmStudySource once, and its class's wsRequest is wrapped as it does.
async function logSourceRequests(page) {
  await page.addInitScript(() => {
    window.__dvSourceRequests = [];
    let registered;
    Object.defineProperty(globalThis, "DVWasmStudySource", {
      configurable: true,
      get: () => registered,
      set: (value) => {
        registered = value;
        const proto = value && value.WasmStudySource && value.WasmStudySource.prototype;
        if (!proto || proto.__dvLogged) return;
        const wsRequest = proto.wsRequest;
        proto.wsRequest = function (action, payload, opts) {
          window.__dvSourceRequests.push({ action, priority: (payload && payload.priority) || null });
          return wsRequest.call(this, action, payload, opts);
        };
        proto.__dvLogged = true;
      },
    });
  });
}

// Nothing but the static origin (and the page's own blob:/data: URLs).
function expectOnlySelf(requests) {
  const origin = new URL(WEB()).origin;
  const outside = requests.filter((u) => !/^(blob|data):/.test(u) && new URL(u).origin !== origin);
  expect(outside, "requests that left the static origin").toEqual([]);
  expect(requests.filter((u) => /:8888\/|:8890\/|\/api\/v1\/|\/render\/v1\//.test(u)), "API / render-server requests").toEqual([]);
}

test.describe("local viewer", () => {
  test("start screen: the copy, the pickers and Not for diagnostic use; nothing loads from elsewhere", async ({ page, context }) => {
    const requests = await openLocal(page, context);
    await expect(page.locator("#local-start h1")).toHaveText("Open a study");
    await expect(page.locator("#local-start")).toContainText("DICOM files, folders and patient discs open right here in your browser.");
    await expect(page.locator("#local-btn-folder")).toHaveText(/Open folder or disc\.\.\./);
    await expect(page.locator("#local-btn-files")).toHaveText(/Open files\.\.\./);
    await expect(page.locator("#local-drop")).toHaveText("Or drop files here");
    await expect(page.locator("#local-topbar-notice")).toHaveText("Not for diagnostic use");
    await expect(page).toHaveTitle("dcmnorm Viewer");
    await expect(page.locator('[data-dv-brand="logo"]')).toBeVisible();
    expect(await page.locator('[data-dv-brand="logo"]').evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);
    await expect(page.locator("#local-topbar-notice")).toBeVisible();
    await expect(page.getByText("Not for diagnostic use")).toHaveCount(1); // the top bar's only
    await expect(page.locator("#local-input-files")).toHaveAttribute("accept", ".dcm,.zip,.tgz,.tar,.gz,application/dicom");
    // Help: the help site's page, in a new tab (never fetched by this page).
    await expect(page.locator("#local-help-link")).toBeVisible();
    await expect(page.locator("#local-help-link")).toHaveAttribute("href", "https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md");
    await expect(page.locator("#local-help-link")).toHaveAttribute("target", "_blank");
    // No portal navigation, no sign-in.
    await expect(page.locator("#nav-studies-link")).toHaveCount(0);
    await expect(page.locator("#perform-logout")).toHaveCount(0);
    expect(await page.evaluate(() => window.DV_MODE)).toBe("local");
    // No server code at all: no API or render-server host, no request helper, no render socket.
    expect(await page.evaluate(() => ["getApiHost", "getRenderWsHost", "request", "RenderSocket"].filter((name) => name in window))).toEqual([]);
    // Memory-only caches: no OPFS / IndexedDB pool.
    expect(await page.evaluate(() => [opfsCache, opfsVolumeCache, opfsThumbnailCache].every((c) => c.memoryOnly === true))).toBe(true);
    if (process.env.DV_UITEST_LOCAL_SHOTS) await page.screenshot({ path: path.join(process.env.DV_UITEST_LOCAL_SHOTS, "local-start.png") });
    expectOnlySelf(requests);
  });

  test("two patients bring up the chooser; the chosen one opens with its prior, the other patient never shows", async ({ page, context }) => {
    const requests = await openLocal(page, context);
    await page.locator("#local-input-folder").setInputFiles(folder("both"));
    const chooser = page.locator("#local-patient-chooser");
    await expect(chooser).toBeVisible({ timeout: 30000 });
    const patients = chooser.locator(".local-patient");
    await expect(patients).toHaveCount(2);
    await expect(patients.nth(0)).toContainText("SYNTHETIC, ALPHA");
    await expect(patients.nth(0)).toContainText("ID SYN-A");
    await expect(patients.nth(0)).toContainText("2 studies");
    await expect(patients.nth(1)).toContainText("SYNTHETIC, BRAVO");
    // What was not read is said on the chooser (the truncated file, the viewer program files).
    await expect(page.locator("#local-start-message")).toContainText("1 file could not be read (cut short)");
    await expect(page.locator("#local-start-message")).toContainText("viewer program files");
    if (process.env.DV_UITEST_LOCAL_SHOTS) await page.screenshot({ path: path.join(process.env.DV_UITEST_LOCAL_SHOTS, "local-patient-chooser.png") });

    await patients.nth(0).click();
    await expect(page.locator("#local-start")).toBeHidden();
    await expect(page.locator("#patient-info-meta")).toContainText("SYNTHETIC^ALPHA");
    // Both of the patient's studies in the accordion (current + prior), never the other patient's.
    await expect(page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`).first()).toBeVisible({ timeout: 30000 });
    await expect(page.locator("#studies-accordion")).toContainText(/2025/);
    await expect(page.locator("#studies-accordion")).not.toContainText("CT HEAD SYNTHETIC");
    await expect(page.locator("#local-files-status")).toHaveText("1 file unreadable");
    expectOnlySelf(requests);
  });

  test("a protocol an earlier build kept under the old localStorage prefix is listed in the protocol menu", async ({ page, context, consoleErrors }) => {
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    const protocol = { id: "p-old", name: "Carried over", scope: "personal", enabled: true, auto: false, match: {}, layout: "1x1", link: false, panes: [{}], version: 1, order: null };
    await page.addInitScript((text) => {
      if (!localStorage.getItem("dv-migrated-v1")) localStorage.setItem("sb-hanging-protocols:local", text); // compat: SafeBridge
    }, JSON.stringify([protocol]));
    await openLocal(page, context);
    await page.locator("#local-input-folder").setInputFiles(folder("alpha"));
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await page.locator("#btn-protocol-select .dropdown-toggle").click();
    await expect(page.locator("#protocol-select-menu")).toContainText("Carried over");
    expect(await page.evaluate(() => [localStorage.getItem("dv-migrated-v1"), JSON.parse(localStorage.getItem("dv-hanging-protocols:local")).map((p) => p.name)])).toEqual(["1", ["Carried over"]]);
  });

  test("one patient opens directly: thumbnails, the first series renders, the PDF shows, MPR on the CT; server features absent", async ({ page, context, consoleErrors }) => {
    // The MPEG-2 instance has no decoder in the browser: its thumbnail says so (LOCAL_UNSUPPORTED_VIDEO), the rest opens.
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    const requests = await openLocal(page, context);
    await page.locator("#local-input-folder").setInputFiles(folder("alpha"));
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await expect(page.locator("#local-btn-open")).toBeVisible();
    await expect(page.locator("#patient-info-meta")).toContainText("SYN-A");
    await expect(page.locator("#ws-status")).toHaveText("Local files");

    // Thumbnails: the current study's series, each a loaded image (the video and the PDF have their own).
    const phantomThumb = page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`, { has: page.locator(".thumb-title", { hasText: /^Series 6$/ }) });
    await expect(phantomThumb).toBeVisible({ timeout: 30000 });
    await expect.poll(() => phantomThumb.locator(".series-thumb-media img").evaluate((el) => el.complete && el.naturalWidth > 0), { timeout: 30000 }).toBe(true);

    // The first pane renders an image.
    await expect(page.locator(".hud-quality").first()).toHaveText(/lossless|lossy/i, { timeout: 30000 });

    // The CT phantom in pane 1: rendered on the GPU tier (dcmnorm-wasm's texture export).
    await phantomThumb.click();
    await expect(page.locator(".viewport-hud .hud-title").first()).toHaveText("Series 6");
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0]._currentDisplayMode), { timeout: 30000 }).toBe("client");
    if (process.env.DV_UITEST_LOCAL_SHOTS) await page.screenshot({ path: path.join(process.env.DV_UITEST_LOCAL_SHOTS, "local-ct.png") });
    // MPR on the CT: the volume is built from local files (studies.mprVolumeTexture in the WasmSource).
    await expect(page.locator("#btn-tool-mpr-toggle")).toBeVisible();
    await page.evaluate(() => viewportGrid.controllers[0].setMprView("coronal"));
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.active), { timeout: 30000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => !viewportGrid.controllers[0].mprController.buildingVolume), { timeout: 60000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.gpuMode), { timeout: 30000 }).toBeTruthy();
    if (process.env.DV_UITEST_LOCAL_SHOTS) await page.screenshot({ path: path.join(process.env.DV_UITEST_LOCAL_SHOTS, "local-ct-mpr.png") });
    await page.evaluate(() => viewportGrid.controllers[0].setMprView("stack"));

    // The PDF instance: drawn by pdf.js in the pane.
    const pdfThumb = page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`, { has: page.locator(".thumb-title", { hasText: /^Series 5$/ }) });
    await pdfThumb.click();
    await expect(page.locator(".viewer-pdf .viewer-pdf-page canvas").first()).toBeVisible({ timeout: 30000 });

    // Server-only features are absent: reading bar, notes, reporting, Save Movie, registration.
    await expect(page.locator("#reading-bar")).toHaveCount(0);
    await expect(page.locator("#study-notes")).toHaveCount(0);
    await expect(page.locator(".viewer-shell")).not.toHaveClass(/report-open|report-editor-on/);
    await expect(page.locator("#report-panel")).toHaveCount(0);
    expect(await page.evaluate(() => [studySource.kind, studySource.can("movie"), studySource.can("register"), studySource.can("server")])).toEqual(["wasm", false, false, false]);
    await expect(page.locator("#btn-save-movie")).toBeHidden();
    await expect(page.locator(".hud-registration:visible")).toHaveCount(0);
    expectOnlySelf(requests);
  });
  // the files are local, so the panes draw what is stored - each image from its texture (GPU tier) at once, never a
  // lossy studies.render first and no lossy prefetch; the HUD never says lossy for lossless data. Thumbnails stay small
  // renders (priority "thumbnail").
  test("the CT is drawn from what is stored: no lossy render or prefetch for the panes, the HUD lossless throughout", async ({ page, context, consoleErrors }) => {
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    await logSourceRequests(page);
    const requests = await openLocal(page, context);
    await page.locator("#local-input-folder").setInputFiles(folder("alpha"));
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    expect(await page.evaluate(() => studySource.can("textureFirst"))).toBe(true);
    const pane = page.locator("#viewport-grid .viewport-pane").first();
    const phantomThumb = page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`, { has: page.locator(".thumb-title", { hasText: /^Series 6$/ }) });
    await expect(phantomThumb).toBeVisible({ timeout: 30000 });
    // The first series (a CT) opened by itself: lossless from its first paint.
    await expect(pane.locator(".hud-quality")).toHaveText(/^LOSSLESS$/, { timeout: 30000 });

    // Every text the pane's quality badge shows from the phantom's click on.
    await page.evaluate(() => {
      const badge = document.querySelector("#viewport-grid .viewport-pane .hud-quality");
      window.__dvHudTexts = [];
      new MutationObserver(() => window.__dvHudTexts.push(badge.textContent)).observe(badge, { childList: true, characterData: true, subtree: true });
    });
    await phantomThumb.click();
    await expect(page.locator(".viewport-hud .hud-title").first()).toHaveText("Series 6");
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0]._currentDisplayMode), { timeout: 30000 }).toBe("client");
    const box = await pane.locator(".viewport-area").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let n = 0; n < 14; n++) await page.mouse.wheel(0, 120);
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].selectedSeriesImageIndex), { timeout: 30000 }).toBe(11);
    for (let n = 0; n < 6; n++) await page.mouse.wheel(0, -120);
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].selectedSeriesImageIndex), { timeout: 30000 }).toBe(5);
    await expect(pane.locator(".hud-quality")).toHaveText(/^LOSSLESS$/);
    await expect(pane.locator(".viewer-image")).toBeHidden();

    const hud = await page.evaluate(() => window.__dvHudTexts.filter(Boolean));
    expect(hud.length).toBeGreaterThan(0);
    expect(hud.filter((text) => /lossy/i.test(text)), "lossy HUD states").toEqual([]);
    const log = await page.evaluate(() => window.__dvSourceRequests);
    // The panes' textures came from the source (the request log works) ...
    expect(log.some((r) => r.action === "studies.imageTexture" || r.action === "studies.mprVolumeTexture")).toBe(true);
    // ... and not one lossy render: no pane render (interactive) and no lossy prefetch, over the open and the scrolling.
    const renders = log.filter((r) => r.action === "studies.render");
    expect(renders.filter((r) => r.priority !== "thumbnail"), "pane / prefetch renders").toEqual([]);
    expectOnlySelf(requests);
  });

  // Review Focus 1-4 (docs/superpowers/plans/2026-12-06-local-viewer-app.md) in one pass over the whole flow:
  // a disc whose DICOMDIR lists some files (and one that is gone) plus viewer program files, two patients, a video
  // series and a truncated file. Every DICOM file is still found, the video says so in plain words while the rest
  // opens, and from the first page load to the last 3D frame not one request leaves the static origin.
  test("full flow: chooser, every file found past the DICOMDIR, video in plain words, scroll, W/L, MPR, 3D, PDF; no request off the origin", async ({ page, context, consoleErrors }) => {
    test.setTimeout(180000);
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    const requests = await openLocal(page, context);
    await page.locator("#local-input-folder").setInputFiles(folder("both"));
    const patients = page.locator("#local-patient-chooser .local-patient");
    await expect(patients).toHaveCount(2, { timeout: 30000 });
    await patients.nth(0).click();
    await expect(page.locator("#local-start")).toBeHidden();

    // Focus 1: the DICOMDIR lists only series 1 and 2 of A1 (and a file that is not there); every other series, the
    // prior's included, is found by reading the headers. The viewer program files and README are skipped silently.
    const thumb = (n) => page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`, { has: page.locator(".thumb-title", { hasText: new RegExp(`^Series ${n}$`) }) });
    for (const n of [1, 2, 3, 4, 5, 6]) await expect(thumb(n), `series ${n}`).toBeVisible({ timeout: 30000 });
    await expect(thumb(1).locator(".thumb-instance-count")).toHaveText("3");
    await expect(thumb(6).locator(".thumb-instance-count")).toHaveText("12");
    await expect(page.locator("#studies-accordion")).toContainText("CT CHEST PRIOR SYNTHETIC");
    await expect(page.locator("#local-files-status")).toHaveText("1 file unreadable");
    await expect(page.locator("#local-files-status")).toHaveAttribute("title", /B1S1\/I3/);

    // Focus 3: the MPEG-2 series can't be decoded in the browser: a plain sentence in its pane and the status bar
    // (not the SOP UID and transfer syntax), and the next series opens as usual in the same pane.
    await thumb(4).click();
    const pane = page.locator("#viewport-grid .viewport-pane").first();
    await expect(pane.locator(".viewer-placeholder")).toHaveText("This series is a video, which the dcmnorm Viewer can't play. The rest of the study is shown.", { timeout: 30000 });
    await expect(pane.locator(".viewer-placeholder")).toBeVisible();
    await expect(page.locator("#status-text")).toHaveText(/^This series is a video/);

    // The CT phantom: on the GPU tier, then scrolled through the whole stack with the wheel.
    await thumb(6).click();
    await expect(pane.locator(".viewer-placeholder")).toBeHidden({ timeout: 30000 });
    await expect(page.locator(".viewport-hud .hud-title").first()).toHaveText("Series 6");
    await expect(page.locator("#status-text")).not.toHaveText(/This series is a video/);
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0]._currentDisplayMode), { timeout: 30000 }).toBe("client");
    const box = await pane.locator(".viewport-area").boundingBox();
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    for (let n = 0; n < 14; n++) await page.mouse.wheel(0, 120);
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].selectedSeriesImageIndex), { timeout: 30000 }).toBe(11);
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0]._currentDisplayMode), { timeout: 30000 }).toBe("client");

    // Window/level by dragging.
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].isWindowLevelToolAvailable())).toBe(true);
    await page.keyboard.press("w");
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].viewerToolMode)).toBe("window");
    const wlBefore = await page.evaluate(() => [viewportGrid.controllers[0].currentWindowCenter, viewportGrid.controllers[0].currentWindowWidth]);
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 120, cy - 60, { steps: 6 });
    await page.mouse.up();
    expect(await page.evaluate(() => [viewportGrid.controllers[0].currentWindowCenter, viewportGrid.controllers[0].currentWindowWidth])).not.toEqual(wlBefore);

    // MPR from the toolbar, then 3D (volume rendering) in the same pane.
    await page.locator("#btn-tool-mpr-toggle").click();
    await expect(page.locator("#mpr-tool-panel")).toBeVisible();
    await page.locator("#mpr-tool-panel button", { hasText: /^Coronal$/ }).click();
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.active), { timeout: 30000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => !viewportGrid.controllers[0].mprController.buildingVolume), { timeout: 60000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.gpuMode), { timeout: 30000 }).toBeTruthy();
    await page.locator("#btn-mpr-3d").click();
    await expect(pane.locator(".hud-subtitle")).toHaveText(/^3D · /, { timeout: 90000 });
    await expect(pane.locator(".viewer-mpr-building")).toBeHidden({ timeout: 90000 });
    await expect.poll(() => page.evaluate(() => {
      const r = viewportGrid.controllers[0].mprController.gpuRenderer;
      return r && r._lastDraw ? r._lastDraw.method : null;
    }), { timeout: 30000 }).toBe("drawVolume");
    if (process.env.DV_UITEST_LOCAL_SHOTS) await page.screenshot({ path: path.join(process.env.DV_UITEST_LOCAL_SHOTS, "local-ct-3d.png") });
    await page.evaluate(() => viewportGrid.controllers[0].setMprView("stack"));

    // The PDF.
    await thumb(5).click();
    await expect(page.locator(".viewer-pdf .viewer-pdf-page canvas").first()).toBeVisible({ timeout: 30000 });

    // Focus 2: only the chosen patient, ever.
    await expect(page.locator("#studies-accordion")).not.toContainText("CT HEAD SYNTHETIC");
    await expect(page.locator("#patient-info-meta")).toContainText("SYN-A");

    // Focus 4: every request of the whole flow, workers included, stayed on the static origin.
    expect(requests.length).toBeGreaterThan(0);
    expectOnlySelf(requests);
  });

  // Task 3 (the port's section 10): the host's server modules are gone, and so is their UI. The toolbar that is left
  // works: each of its visible, enabled buttons, clicked once with a study open, logs no console error (fixtures.js).
  test("no server-only UI", async ({ page, context, consoleErrors }) => {
    test.setTimeout(120000);
    // The fixture's MPEG-2 series has no decoder in the browser: a series step that lands on it reports that (as above).
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)|This series is a video, which/);
    const requests = await openLocal(page, context);
    for (const gone of ["#reading-bar", "#report-panel", "#rb-account", "#rb-account-logout", "#userProfileModal", "#btn-report-toggle", "#btn-save-study"]) {
      await expect(page.locator(gone), gone).toHaveCount(0);
    }
    expect(await page.evaluate(() => ["DVReading", "DVReadingStation", "ReadingBar", "ReportPanel", "ViewerReporting", "DVStudyNotes", "DVStudyWorkspace", "ViewerMetrics", "DVViewerWarm", "DVSourceSync", "DVAssetVersion"].filter((name) => name in window))).toEqual([]);

    await page.locator("#local-input-folder").setInputFiles(folder("alpha"));
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    const phantomThumb = page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`, { has: page.locator(".thumb-title", { hasText: /^Series 6$/ }) });
    await expect(phantomThumb).toBeVisible({ timeout: 30000 });
    await phantomThumb.click();
    await expect(page.locator(".viewport-hud .hud-title").first()).toHaveText("Series 6");
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0]._currentDisplayMode), { timeout: 30000 }).toBe("client");

    // Skipped: Save Image / Save Movie download a file.
    const skip = new Set(["btn-save-image", "btn-save-image-dicom", "btn-save-movie"]);
    const handles = await page.locator("#patient-info-bar .patient-info-toolbar button").elementHandles();
    expect(handles.length).toBeGreaterThan(10);
    // The series/instance/frame steps last: they move the pane off the CT (to the video, the PDF), where MPR and W/L hide.
    const withIds = await Promise.all(handles.map(async (handle) => ({ handle, id: await handle.getAttribute("id") })));
    const ordered = [...withIds.filter((b) => !/^btn-nav-/.test(b.id || "")), ...withIds.filter((b) => /^btn-nav-/.test(b.id || ""))];
    const clicked = [];
    for (const { handle: button, id } of ordered) {
      if (id && skip.has(id)) continue;
      if (!(await button.isVisible()) || !(await button.isEnabled())) continue;
      await button.click({ timeout: 5000 });
      clicked.push(id || (await button.getAttribute("title")) || "?");
      // Let the click's work run, then close any menu it opened.
      await page.waitForTimeout(150);
      await page.evaluate(() => document.querySelectorAll(".btn-group.open, .dropdown.open").forEach((el) => el.classList.remove("open")));
    }
    expect(clicked.length, `clicked: ${clicked.join(", ")}`).toBeGreaterThan(10);
    // MPR may still be building from its button: let it settle before the console is checked.
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers.every((c) => !c.mprController || !c.mprController.buildingVolume)), { timeout: 60000 }).toBe(true);
    expectOnlySelf(requests);
  });
  // The identity modal (src/viewer/identity.js): Esc is a cancel (the promise settles), a name + Enter resolves.
  test("identity modal: Esc cancels, a name and Enter resolves", async ({ page, context }) => {
    await openLocal(page, context);
    await page.evaluate(() => {
      localStorage.removeItem("dv-identity-name");
      window.__ask = () => {
        window.__outcome = "pending";
        DVIdentity.ensure(DVIdentity.local(localStorage)).then((who) => (window.__outcome = who), (e) => (window.__outcome = e.name));
      };
      window.__ask();
    });
    await expect(page.locator("#dv-identity-modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect.poll(() => page.evaluate(() => window.__outcome)).toBe("AbortError");
    await expect(page.locator("#dv-identity-modal")).toBeHidden();

    await page.evaluate(() => window.__ask());
    await expect(page.locator("#dv-identity-modal")).toBeVisible();
    await page.locator("#dv-identity-name").fill("  Ana ");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => window.__outcome)).toEqual({ name: "Ana", key: "ana" });
    await expect(page.locator("#dv-identity-modal")).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem("dv-identity-name"))).toBe("Ana");
  });

  // Feature detection, not a UA check: a browser without WebGL 2 is told so on the start screen, with no console error.
  test("unsupported browser", async ({ page, context }) => {
    await page.addInitScript(() => {
      delete window.WebGL2RenderingContext;
    });
    const requests = await openLocal(page, context);
    await expect(page.locator("#local-start-unsupported")).toBeVisible();
    await expect(page.locator("#local-start-unsupported")).toContainText("WebGL 2");
    await expect(page.locator("#local-start-choose")).toBeHidden();
    await expect(page.locator("#local-topbar-notice")).toHaveText("Not for diagnostic use");
    expect(await page.evaluate(() => window.DcmnormViewer.session && window.DcmnormViewer.session.supported)).toBe(false);
    expectOnlySelf(requests);
  });

  // A browser with Worker but without module workers (Firefox < 114, Safari < 15) reads no `type` from the options and
  // would start the decode workers as classic scripts that fail at their first import: it is told so up front instead.
  test("unsupported browser: no module workers", async ({ page, context }) => {
    await page.addInitScript(() => {
      const Native = window.Worker;
      // A classic-only Worker: the options' `type` is never read.
      window.Worker = function Worker(url) {
        return new Native(url);
      };
    });
    const requests = await openLocal(page, context);
    await expect(page.locator("#local-start-unsupported")).toBeVisible();
    await expect(page.locator("#local-start-unsupported")).toContainText("module workers");
    await expect(page.locator("#local-start-choose")).toBeHidden();
    expect(await page.evaluate(() => window.DcmnormViewer.session && window.DcmnormViewer.session.supported)).toBe(false);
    expectOnlySelf(requests);
  });

  // Open... after a study is open starts over: the session is closed first (its decode pool terminated), so the next
  // folder's study list is all there is and no worker of the first open is left (window.__dvDecodePool.liveWorkers).
  test("second open resets", async ({ page, context, consoleErrors }) => {
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    // What was still live when the first page went away (pagehide runs after Open...'s close).
    await page.addInitScript(() => {
      window.addEventListener("pagehide", () => {
        if (window.__dvDecodePool) sessionStorage.setItem("dv-test-live-at-unload", String(window.__dvDecodePool.liveWorkers));
      });
    });
    const requests = await openLocal(page, context);
    await page.locator("#local-input-folder").setInputFiles(folder("alpha"));
    await expect(page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`).first()).toBeVisible({ timeout: 30000 });
    const live = await page.evaluate(() => window.__dvDecodePool.liveWorkers);
    expect(live).toBeGreaterThan(0);

    await Promise.all([page.waitForEvent("load"), page.locator("#local-btn-open").click()]);
    expect(await page.evaluate(() => sessionStorage.getItem("dv-test-live-at-unload"))).toBe("0");
    await expect(page.locator("#local-start-choose")).toBeVisible();
    await page.locator("#local-input-folder").setInputFiles(folder("both"));
    const patients = page.locator("#local-patient-chooser .local-patient");
    await expect(patients).toHaveCount(2, { timeout: 30000 });
    await patients.nth(1).click();
    await expect(page.locator("#patient-info-meta")).toContainText("SYNTHETIC^BRAVO");
    await expect(page.locator("#studies-accordion")).toContainText("CT HEAD SYNTHETIC", { timeout: 30000 });
    await expect(page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`)).toHaveCount(0);
    expect(await page.evaluate(() => window.__dvDecodePool.liveWorkers)).toBe(live);
    expectOnlySelf(requests);
  });

  // A host: no autostart (window.DV_AUTOSTART = false, or data-dv-autostart="false" on <html> / <body>), then
  // DcmnormViewer.start({provider}) opens the provider without the pick screen, and close() tears it down.
  test("a host starts the viewer on its own provider and closes it", async ({ page, context, consoleErrors }) => {
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    await page.addInitScript(() => {
      window.DV_AUTOSTART = false;
    });
    const requests = await openLocal(page, context);
    expect(await page.evaluate(() => [window.DcmnormViewer.session, window.__dvDecodePool ? window.__dvDecodePool.liveWorkers : 0])).toEqual([null, 0]);
    await page.evaluate(() => {
      const input = document.createElement("input");
      input.type = "file";
      input.id = "host-input";
      input.multiple = true;
      input.webkitdirectory = true;
      input.hidden = true;
      document.body.appendChild(input);
    });
    await page.locator("#host-input").setInputFiles(folder("alpha"));
    await page.evaluate(async () => {
      const files = Array.from(document.getElementById("host-input").files);
      window.__hostSession = await window.DcmnormViewer.start({ provider: new window.DVProviders.FileListProvider(files), branding: { name: "Host View" } });
    });
    await expect(page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`).first()).toBeVisible({ timeout: 30000 });
    await expect(page).toHaveTitle("Host View");
    await expect(page.locator("#local-start")).toBeHidden();
    expect(await page.evaluate(() => window.__dvDecodePool.liveWorkers)).toBeGreaterThan(0);
    // A second start while one runs is refused.
    expect(await page.evaluate(() => window.DcmnormViewer.start().then(() => "started", (e) => e.message))).toMatch(/already started/);
    expect(await page.evaluate(async () => {
      await window.__hostSession.close();
      return [window.__dvDecodePool.liveWorkers, window.DcmnormViewer.session];
    })).toEqual([0, null]);
    expectOnlySelf(requests);
  });
  // The volume is built frame by frame (volumePlan from the header, one frame job per slice): no file is read whole, so
  // a file over the host's whole-read ceiling still opens in MPR.
  test("a multi-frame volume larger than the whole-read ceiling opens in MPR", async ({ page, context }) => {
    await page.addInitScript(() => {
      window.DV_AUTOSTART = false;
    });
    const requests = await openLocal(page, context);
    await page.evaluate(() => {
      const input = document.createElement("input");
      input.type = "file";
      input.id = "host-input";
      input.multiple = true;
      input.webkitdirectory = true;
      input.hidden = true;
      document.body.appendChild(input);
    });
    await page.locator("#host-input").setInputFiles(folder("enhanced"));
    expect(fs.statSync(path.join(folder("enhanced"), "ENHANCED/I1")).size).toBeGreaterThan(65536);
    await page.evaluate(async () => {
      const files = Array.from(document.getElementById("host-input").files);
      window.__hostSession = await window.DcmnormViewer.start({ provider: new window.DVProviders.FileListProvider(files), wholeReadMaxBytes: 65536 });
      await window.__hostSession.opened;
    });
    await expect(page.locator(".viewport-hud .hud-title").first()).toBeVisible({ timeout: 30000 });
    for (const view of ["axial", "coronal", "sagittal"]) {
      await page.evaluate((v) => viewportGrid.controllers[0].setMprView(v), view);
      await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.active), { timeout: 30000 }).toBe(true);
      await expect.poll(() => page.evaluate(() => !viewportGrid.controllers[0].mprController.buildingVolume), { timeout: 60000 }).toBe(true);
      await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.gpuMode), { timeout: 30000 }).toBeTruthy();
      // This view's plane is the one drawn, from the 64-slice volume texture.
      await expect.poll(() => page.evaluate(() => {
        const mpr = viewportGrid.controllers[0].mprController;
        const r = mpr.gpuRenderer;
        const last = r && r._lastDraw;
        return last && last.method === "drawPlane" && mpr.currentView === mpr.baseView ? [mpr.currentView, JSON.stringify(last.params.rowDir) === JSON.stringify(mpr.rowDir), r.volumeMeta.depth] : null;
      }), { timeout: 30000 }).toEqual([view, true, 64]);
    }
    expect(await page.evaluate(() => window.__dvSource.stats.wholeReads)).toBe(0);
    expect(await page.evaluate(() => window.__dvSource.stats.routes.wasm)).toBeGreaterThanOrEqual(64);
    await page.evaluate(() => window.__hostSession.close());
    expectOnlySelf(requests);
  });

  // A host's provider that can't be opened: `opened` rejects with a coded error, the page says why, no pickers.
  async function hostStart(page, context, folderName) {
    await page.addInitScript(() => {
      window.DV_AUTOSTART = false;
    });
    const requests = await openLocal(page, context);
    if (folderName) {
      await page.evaluate(() => {
        const input = document.createElement("input");
        input.type = "file";
        input.id = "host-input";
        input.multiple = true;
        input.webkitdirectory = true;
        input.hidden = true;
        document.body.appendChild(input);
      });
      await page.locator("#host-input").setInputFiles(folder(folderName));
    }
    return requests;
  }

  test("a host's provider with no DICOM: opened rejects with DV_NO_STUDIES", async ({ page, context }) => {
    const requests = await hostStart(page, context, "nodicom");
    const got = await page.evaluate(async () => {
      const files = Array.from(document.getElementById("host-input").files);
      const session = await window.DcmnormViewer.start({ provider: new window.DVProviders.FileListProvider(files) });
      const outcome = await session.opened.then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code, message: e.message }));
      return { outcome, current: window.DcmnormViewer.session === session };
    });
    expect(got.outcome).toEqual({ ok: false, code: "DV_NO_STUDIES", message: expect.stringContaining("No DICOM studies were found there") });
    expect(got.current, "the session stays current until close()").toBe(true);
    await expect(page.locator("#local-start-message")).toContainText("No DICOM studies were found there");
    await expect(page.locator("#local-start-choose")).toBeHidden();
    expect(await page.evaluate(async () => {
      await window.DcmnormViewer.session.close();
      return [window.DcmnormViewer.session, window.__dvDecodePool.liveWorkers];
    })).toEqual([null, 0]);
    expectOnlySelf(requests);
  });

  test("a host's provider whose list() throws: opened rejects with DV_PROVIDER_FAILED and the cause", async ({ page, context }) => {
    const requests = await hostStart(page, context, null);
    const outcome = await page.evaluate(async () => {
      const broken = {
        kind: "host",
        // eslint-disable-next-line require-yield
        async *list() {
          throw new Error("the host's listing broke");
        },
        readable() {
          throw new Error("never called");
        },
      };
      const session = await window.DcmnormViewer.start({ provider: broken });
      return session.opened.then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code, cause: e.cause && e.cause.message }));
    });
    expect(outcome).toEqual({ ok: false, code: "DV_PROVIDER_FAILED", cause: "the host's listing broke" });
    await expect(page.locator("#local-start-message")).toContainText("the host's listing broke");
    await expect(page.locator("#local-start-choose")).toBeHidden();
    await page.evaluate(() => window.DcmnormViewer.session.close());
    expectOnlySelf(requests);
  });

  // A host's own StudySource (spec section 13: a host plugs its own remote source back in): registered as a kind
  // and started with start({ source: { kind, options }, studyUid }). test/fake-remote-source.js stands in for it (over a
  // WasmSource of the host's files). It goes through the same session: the host's protocolStore plugin is the one the
  // viewer uses, branding applies, close() tears it down.
  async function loadFakeRemote(page) {
    const code = fs.readFileSync(path.join(TEST_DIR, "fake-remote-source.js"), "utf8");
    // An init script (not a page <script>): the page's CSP allows no inline script, and this is the test's, not the page's.
    await page.addInitScript({
      content: `(function () { const module = { exports: {} }; ${code}\n;window.__FakeRemote = module.exports; })();`,
    });
    await page.addInitScript(() => {
      window.__registerFakeRemote = (readyOutcome) => {
        window.DVStudySource.register("remote", (opts) => {
          const inner = window.DVStudySource.wasm({ provider: opts.provider });
          const source = new window.__FakeRemote.FakeRemoteSource(inner, {});
          source.ready = readyOutcome === "reject" ? Promise.reject(new Error("the remote study is gone")) : inner.ready.then(() => undefined);
          source.close = () => inner.close();
          window.__remoteSource = source;
          return source;
        });
      };
    });
  }

  test("a host starts the viewer on its own StudySource kind, with its protocolStore, and closes it", async ({ page, context, consoleErrors }) => {
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    await loadFakeRemote(page);
    const requests = await hostStart(page, context, "alpha");
    await page.evaluate(async (studyUid) => {
      window.__registerFakeRemote("resolve");
      const files = Array.from(document.getElementById("host-input").files);
      const local = window.DVHangingProtocols.createStore({ storage: null });
      window.__protocolLoads = 0;
      const protocolStore = Object.assign({}, local, { load: (...a) => { window.__protocolLoads++; return local.load(...a); } });
      window.__hostSession = await window.DcmnormViewer.start({
        source: { kind: "remote", options: { provider: new window.DVProviders.FileListProvider(files) } },
        studyUid,
        plugins: { protocolStore },
        branding: { name: "Remote Host" },
      });
    }, STUDY_A1);
    expect(await page.evaluate(() => window.__hostSession.opened)).toEqual({ studyUid: STUDY_A1 });
    await expect(page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`).first()).toBeVisible({ timeout: 30000 });
    await expect(page).toHaveTitle("Remote Host");
    await expect(page.locator("#local-start")).toBeHidden();
    expect(await page.evaluate(() => window.DcmnormViewer.can("protocolStore"))).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__protocolLoads)).toBeGreaterThan(0);
    // The viewer reads through the host's source: a remote one has no textureFirst, so a pane asks a render first.
    await expect.poll(() => page.evaluate(() => window.__remoteSource.actions().includes("studies.render"))).toBe(true);
    expect(await page.evaluate(async () => {
      await window.__hostSession.close();
      return [window.__dvDecodePool.liveWorkers, window.DcmnormViewer.session];
    })).toEqual([0, null]);
    expectOnlySelf(requests);
  });

  test("a host's StudySource whose ready rejects: opened rejects with DV_PROVIDER_FAILED; provider with source is a TypeError", async ({ page, context }) => {
    await loadFakeRemote(page);
    const requests = await hostStart(page, context, "alpha");
    const got = await page.evaluate(async (studyUid) => {
      window.__registerFakeRemote("reject");
      const files = Array.from(document.getElementById("host-input").files);
      const provider = new window.DVProviders.FileListProvider(files);
      const both = await window.DcmnormViewer.start({ provider, source: { kind: "remote", options: { provider } } }).then(
        () => "started",
        (e) => e.name,
      );
      const unknown = await window.DcmnormViewer.start({ source: { kind: "nobody" } }).then(() => "started", (e) => e.name);
      const session = await window.DcmnormViewer.start({ source: { kind: "remote", options: { provider } }, studyUid });
      const outcome = await session.opened.then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code, cause: e.cause && e.cause.message }));
      return { both, unknown, outcome };
    }, STUDY_A1);
    expect(got).toEqual({ both: "TypeError", unknown: "TypeError", outcome: { ok: false, code: "DV_PROVIDER_FAILED", cause: "the remote study is gone" } });
    await expect(page.locator("#local-start-message")).toContainText("the remote study is gone");
    await expect(page.locator("#local-start-choose")).toBeHidden();
    expect(await page.evaluate(async () => {
      await window.DcmnormViewer.session.close();
      return [window.DcmnormViewer.session, window.__dvDecodePool ? window.__dvDecodePool.liveWorkers : 0];
    })).toEqual([null, 0]);
    expectOnlySelf(requests);
  });
});

// Phase 3 (wasm frame APIs) in Chromium: the browser's own JPEG decoders against dcmnorm-wasm, the IndexedDB frame-index
// cache, OPFS readables, and the volume paths that are resampled or refused at plan time.
test.describe("frame APIs in Chromium", () => {
  // The renderer draw the first pane shows now ("drawFrame", "drawStackFrame", "drawPlane", ...), or null.
  const lastDraw = (page) =>
    page.evaluate(() => {
      const mpr = viewportGrid.controllers[0].mprController;
      const r = mpr && mpr.gpuRenderer;
      return r && r._lastDraw ? r._lastDraw.method : null;
    });
  const firstPaneArea = (page) => page.locator("#viewport-grid .viewport-pane .viewport-area").first();

  // A screenshot of `locator` (what is on screen, whatever the tier: a WebGL canvas's buffer is gone after compositing),
  // read back in the page over its middle half (clear of the HUD's corners and edge labels): {drawn: pixels unlike the
  // pane's background (its top-left pixel), coloured: pixels whose channels are more than 24 apart}.
  async function shotColours(page, locator) {
    const png = (await locator.screenshot()).toString("base64");
    return page.evaluate(async (b64) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))], { type: "image/png" }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const bg = ctx.getImageData(0, 0, 1, 1).data;
      const [x0, y0, w, h] = [Math.floor(bitmap.width / 4), Math.floor(bitmap.height / 4), Math.ceil(bitmap.width / 2), Math.ceil(bitmap.height / 2)];
      const px = ctx.getImageData(x0, y0, w, h).data;
      let drawn = 0;
      let coloured = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (Math.abs(px[i] - bg[0]) + Math.abs(px[i + 1] - bg[1]) + Math.abs(px[i + 2] - bg[2]) > 24) drawn += 1;
        if (Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) > 24) coloured += 1;
      }
      return { drawn, coloured };
    }, png);
  }

  // DcmnormViewer.start on the files of `folderName` (a FileListProvider; the page's pickers are not used).
  async function startOn(page, folderName, opts = {}) {
    await page.evaluate(() => {
      document.getElementById("host-input")?.remove();
      const input = document.createElement("input");
      input.type = "file";
      input.id = "host-input";
      input.multiple = true;
      input.webkitdirectory = true;
      input.hidden = true;
      document.body.appendChild(input);
    });
    await page.locator("#host-input").setInputFiles(folder(folderName));
    await page.evaluate(async (o) => {
      const files = Array.from(document.getElementById("host-input").files);
      window.__hostSession = await window.DcmnormViewer.start({ provider: new window.DVProviders.FileListProvider(files), ...o });
      await window.__hostSession.opened;
    }, opts);
  }

  // Every record of dcmnorm-viewer/frame-index, as JSON (typed arrays as arrays).
  const frameIndexRecords = (page) =>
    page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open("dcmnorm-viewer");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains("frame-index")) {
              db.close();
              resolve([]);
              return;
            }
            const all = db.transaction("frame-index", "readonly").objectStore("frame-index").getAll();
            all.onerror = () => reject(all.error);
            all.onsuccess = () => {
              db.close();
              resolve(all.result.map((record) => JSON.stringify(record, (key, value) => (ArrayBuffer.isView(value) ? Array.from(value) : value))));
            };
          };
        })
    );

  test("JPEG baseline decodes in the browser with the right colours", async ({ page, context }) => {
    test.setTimeout(90000);
    const requests = await openLocal(page, context);
    await page.locator("#local-input-files").setInputFiles(JPEG_COLOUR.map(([name]) => repoFile(name)));
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await expect(page.locator(".hud-quality").first()).toHaveText(/lossless|lossy/i, { timeout: 30000 });

    // Each frame through the decode worker's frame op (the viewer's own path: worker scope), against the texture export
    // over the same file's bytes, run here with the vendored dcmnorm-wasm.
    const items = JPEG_COLOUR.map(([name]) => ({ name, sop: jpegSops[name], b64: fs.readFileSync(repoFile(name)).toString("base64") }));
    const compared = await page.evaluate(async (list) => {
      const jquery = document.querySelector('script[src*="vendor/jquery"]').src;
      const wasm = await import(jquery.replace(/jquery-[^/]+\/jquery\.min\.js.*$/, "dcmnorm-wasm/dcmnorm_wasm.js"));
      await wasm.default();
      const out = [];
      for (const { name, sop, b64 } of list) {
        const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
        const want = wasm.exportFrameTextureRgb(bytes, { frameIndex: 0, compression: "none" }).payload;
        const got = await window.__dvSource.decodeForTest(sop, 0);
        const a = got.dataBytes;
        const n = got.width * got.height;
        const row = { name, route: got.route, sampleFormat: got.sampleFormat, width: got.width, height: got.height, maxDiff: null, overOne: 0, overTwo: 0, alpha255: true };
        if (got.sampleFormat === "rgba8" && a.length === 4 * n && want.length === 3 * n) {
          row.maxDiff = 0;
          for (let p = 0; p < n; p += 1) {
            for (let c = 0; c < 3; c += 1) {
              const d = Math.abs(a[4 * p + c] - want[3 * p + c]);
              if (d > row.maxDiff) row.maxDiff = d;
              if (d > 1) row.overOne += 1;
              if (d > 2) row.overTwo += 1;
            }
            if (a[4 * p + 3] !== 255) row.alpha255 = false;
          }
        }
        out.push(row);
      }
      return out;
    }, items);
    test.info().annotations.push({ type: "jpeg colour", description: JSON.stringify(compared.map(({ name, route, maxDiff, overOne }) => ({ name, route, maxDiff, overOne }))) });
    for (const [name, route] of JPEG_COLOUR) {
      const row = compared.find((r) => r.name === name);
      expect(row, name).toMatchObject({ route, sampleFormat: "rgba8", width: 100, height: 100, alpha255: true, overTwo: 0 });
      expect(row.maxDiff, `${name}: max channel difference`).toBeLessThanOrEqual(2);
      // 4:2:2 stays on ImageDecoder only while it is within 1 of dcmnorm (the I420 safety net doesn't cover I422).
      if (/_(n2|s2)\.dcm$/.test(name)) expect(row.maxDiff, `${name}: 4:2:2 on ImageDecoder`).toBeLessThanOrEqual(1);
    }
    // Every route the frames took is counted.
    const routes = await page.evaluate(() => window.__dvSource.stats.routes);
    for (const route of new Set(JPEG_COLOUR.map(([, r]) => r))) {
      expect(routes[route], `stats.routes.${route}`).toBeGreaterThanOrEqual(JPEG_COLOUR.filter(([, r]) => r === route).length);
    }

    // One check per image of what the pane shows (not a blank viewport). A colour JPEG baseline frame is shown as the
    // browser draws its JPEG (the passthrough tier, "LOSSY (SRC)"), not from a GPU texture, so the pane is read from a
    // screenshot: the colour bars of the fixture are there (pixels whose channels are more than 24 apart).
    const pane = page.locator("#viewport-grid .viewport-pane").first();
    const seen = new Set();
    await page.evaluate(() => viewportGrid.controllers[0].goToImageEdge("first"));
    for (let i = 0; i < JPEG_COLOUR.length; i += 1) {
      if (i > 0) expect(await page.evaluate(() => viewportGrid.controllers[0].navigateSeriesImages(1))).toBe(true);
      const sop = await page.evaluate(() => viewportGrid.controllers[0].getSelectedImageInstance().sopInstanceUID);
      await expect(pane.locator(".hud-subtitle")).toContainText(`Image ${i + 1}/${JPEG_COLOUR.length}`, { timeout: 30000 });
      await expect.poll(async () => (await shotColours(page, firstPaneArea(page))).coloured, { timeout: 30000, message: `image ${sop} drawn` }).toBeGreaterThan(1000);
      seen.add(sop);
    }
    expect([...seen].sort()).toEqual(Object.values(jpegSops).sort());
    expectOnlySelf(requests);

    // Grey 8-bit: the browser's decode (its R channel as stored u16) within 1 of the texture export's stored values.
    const greyRequests = await openLocal(page, context);
    await page.locator("#local-input-files").setInputFiles([greyJpeg.path]);
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    await expect(page.locator(".hud-quality").first()).toHaveText(/lossless|lossy/i, { timeout: 30000 });
    const grey = await page.evaluate(async ({ sop, b64 }) => {
      const jquery = document.querySelector('script[src*="vendor/jquery"]').src;
      const wasm = await import(jquery.replace(/jquery-[^/]+\/jquery\.min\.js.*$/, "dcmnorm-wasm/dcmnorm_wasm.js"));
      await wasm.default();
      const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const exported = wasm.exportFrameTexture(bytes, { frameIndex: 0, compression: "none" });
      const got = await window.__dvSource.decodeForTest(sop, 0);
      const ours = new DataView(got.dataBytes.buffer, got.dataBytes.byteOffset, got.dataBytes.byteLength);
      const theirs = new DataView(exported.payload.buffer, exported.payload.byteOffset, exported.payload.byteLength);
      const theirSigned = exported.sampleFormat === "int16";
      const n = got.width * got.height;
      const row = { route: got.route, sampleFormat: got.sampleFormat, width: got.width, height: got.height, exportFormat: exported.sampleFormat, exportBytes: exported.payload.byteLength, maxDiff: 0, overOne: 0 };
      for (let p = 0; p < n; p += 1) {
        const want = (theirSigned ? theirs.getInt16(2 * p, true) : theirs.getUint16(2 * p, true)) * exported.rescaleSlope + exported.rescaleIntercept;
        const d = Math.abs(ours.getUint16(2 * p, true) - want);
        if (d > row.maxDiff) row.maxDiff = d;
        if (d > 1) row.overOne += 1;
      }
      return row;
    }, { sop: greyJpeg.sop, b64: fs.readFileSync(greyJpeg.path).toString("base64") });
    test.info().annotations.push({ type: "jpeg grey", description: JSON.stringify(grey) });
    expect(grey).toMatchObject({ sampleFormat: "uint16", width: 1024, height: 1024, exportBytes: 1024 * 1024 * 2 });
    expect(["imagedecoder", "bitmap"], "a browser route").toContain(grey.route);
    expect(grey.maxDiff, "grey 8-bit: max difference").toBeLessThanOrEqual(1);
    expectOnlySelf(greyRequests);
  });

  test("a reopen uses the frame index cache", async ({ page, context }) => {
    test.setTimeout(90000);
    await page.addInitScript(() => {
      window.DV_AUTOSTART = false;
    });
    const requests = await openLocal(page, context);
    await startOn(page, "enhanced");
    expect((await page.evaluate(() => window.__dvSource.stats.frameIndex)).scanned).toBeGreaterThanOrEqual(1);
    // The scanned index is written in the background (the open does not wait for it).
    await expect.poll(() => frameIndexRecords(page).then((r) => r.length), { timeout: 15000 }).toBeGreaterThan(0);

    await page.reload();
    await startOn(page, "enhanced");
    const reopened = await page.evaluate(() => window.__dvSource.stats.frameIndex);
    expect(reopened.cached).toBeGreaterThanOrEqual(1);
    expect(reopened.scanned).toBe(0);
    await expect(page.locator(".viewport-hud .hud-title").first()).toBeVisible({ timeout: 30000 });

    await page.evaluate(() => window.DcmnormViewer.clearFrameIndexCache());
    expect(await frameIndexRecords(page)).toEqual([]);
    await page.reload();
    await startOn(page, "enhanced");
    expect((await page.evaluate(() => window.__dvSource.stats.frameIndex)).scanned).toBeGreaterThanOrEqual(1);
    expectOnlySelf(requests);
  });

  test("IndexedDB holds no patient data", async ({ page, context, consoleErrors }) => {
    consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
    await page.addInitScript(() => {
      window.DV_AUTOSTART = false;
    });
    const requests = await openLocal(page, context);
    await startOn(page, "alpha");
    await expect(page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`).first()).toBeVisible({ timeout: 30000 });
    await expect.poll(() => frameIndexRecords(page).then((r) => r.length), { timeout: 15000 }).toBeGreaterThan(5);
    const records = await frameIndexRecords(page);
    const text = records.join("\n");
    // The files' own paths, relative (as the provider lists them) and absolute.
    const paths = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else paths.push(full, path.relative(folder("alpha"), full), path.join("alpha", path.relative(folder("alpha"), full)));
      }
    };
    walk(folder("alpha"));
    const forbidden = ["SYNTHETIC^ALPHA", "SYNTHETIC", "ALPHA", "SYN-A", STUDY_A1, STUDY_A2, tmp, ...paths];
    expect(forbidden.filter((needle) => text.includes(needle)), "patient data in the frame-index store").toEqual([]);
    // What a record does hold: offsets and pixel layout. Never the compact header (the source's bytes before Pixel Data).
    expect(JSON.parse(records[0]).value).toHaveProperty("spans");
    expect(records.map((r) => JSON.parse(r)).filter((r) => "header" in r || (r.value && "header" in r.value)), "a record with a header key").toEqual([]);
    expectOnlySelf(requests);
  });

  test("an OPFS readable opens", async ({ page, context }) => {
    const ct = fs.readFileSync(repoFile("ct.dcm")).toString("base64");
    await page.addInitScript((b64) => {
      window.DV_AUTOSTART = false;
      // The CT fixture, written into this origin's private file system before the page runs.
      window.__opfsCt = (async () => {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle("ct.dcm", { create: true });
        const writable = await handle.createWritable();
        await writable.write(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)));
        await writable.close();
        return handle;
      })();
    }, ct);
    const requests = await openLocal(page, context);
    await page.evaluate(async () => {
      const handle = await window.__opfsCt;
      const file = await handle.getFile();
      const provider = {
        kind: "opfs",
        async *list() {
          yield { id: "ct", path: "ct.dcm", size: file.size, lastModified: file.lastModified };
        },
        readable() {
          return { kind: "opfs", handle };
        },
      };
      window.__hostSession = await window.DcmnormViewer.start({ provider });
      await window.__hostSession.opened;
    });
    await expect(page.locator("#local-start")).toBeHidden();
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0]._currentDisplayMode), { timeout: 30000 }).toBe("client");
    expect(await lastDraw(page)).toMatch(/^draw(Stack)?Frame$/);
    await expect.poll(async () => (await shotColours(page, firstPaneArea(page))).drawn, { timeout: 30000 }).toBeGreaterThan(1000);
    const stats = await page.evaluate(() => window.__dvSource.stats);
    expect(stats.frameIndex.scanned).toBe(1);
    expect(Object.values(stats.routes).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect(stats.wholeReads).toBe(0);
    await page.evaluate(() => window.__hostSession.close());
    expectOnlySelf(requests);
  });

  // Logs the decode pool's ops (studySource._pool.run), as window.__dvOps.
  const logOps = (page) =>
    page.evaluate(() => {
      window.__dvOps = [];
      const pool = studySource._pool;
      const run = pool.run.bind(pool);
      pool.run = (op, msg, opts) => {
        window.__dvOps.push(op);
        return run(op, msg, opts);
      };
    });

  // The instance record of the opened enhanced file, for a volumePlan job of the test's own.
  const planOf = (page) =>
    page.evaluate(async () => {
      const record = [...studySource._index.studies.values()].flatMap((s) => s.instances)[0];
      const files = [{ id: record.id, readable: record.readable, pixelDataOffset: record.frameIndex ? record.frameIndex.pixelDataOffset : null }];
      return studySource._pool.run("volumePlan", { files }, { priority: "interactive" }).then(
        (plan) => ({ ok: true, irregularSpacing: plan.irregularSpacing, needsDeshear: plan.needsDeshear, depth: plan.depth }),
        (e) => ({ ok: false, code: e.code, message: e.message })
      );
    });

  test("an irregularly spaced volume is resampled (volumeFinish) and opens in MPR", async ({ page, context }) => {
    test.setTimeout(90000);
    await page.addInitScript(() => {
      window.DV_AUTOSTART = false;
    });
    const requests = await openLocal(page, context);
    await startOn(page, "irregular");
    await expect(page.locator(".viewport-hud .hud-title").first()).toBeVisible({ timeout: 30000 });
    expect(await planOf(page)).toEqual({ ok: true, irregularSpacing: true, needsDeshear: false, depth: 24 });
    await logOps(page);
    await page.evaluate(() => viewportGrid.controllers[0].setMprView("coronal"));
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.active), { timeout: 30000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => !viewportGrid.controllers[0].mprController.buildingVolume), { timeout: 60000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].mprController.gpuMode), { timeout: 30000 }).toBeTruthy();
    await expect.poll(() => lastDraw(page), { timeout: 30000 }).toBe("drawPlane");
    // The plane drew: the stack frame hidden while it was built is gone, the plane and its labels show.
    expect(await page.evaluate(() => viewportGrid.controllers[0].$root.hasClass("mpr-awaiting-plane"))).toBe(false);
    await expect.poll(async () => (await shotColours(page, firstPaneArea(page))).drawn, { timeout: 30000 }).toBeGreaterThan(1000);
    const ops = await page.evaluate(() => window.__dvOps);
    expect(ops).toContain("volumePlan");
    expect(ops).toContain("volumeFinish");
    expect(await page.evaluate(() => window.__dvSource.stats.wholeReads)).toBe(0);
    await page.evaluate(() => window.__hostSession.close());
    expectOnlySelf(requests);
  });

  // A plan-time refusal (VOLUME_UNSUPPORTED): the decode worker's plan and the source's volume request both refuse with
  // the code, and the viewer stays on the series' frames.
  for (const [folderName, message] of [
    ["drift", /^inconsistent slice geometry: slice positions drift \d+ pixels within the slice plane/],
    ["colourvol", /^unsupported PhotometricInterpretation for volume building/],
  ]) {
    test(`a volume refused at plan time (${folderName}): VOLUME_UNSUPPORTED, no console error, the frames still draw`, async ({ page, context, consoleErrors }) => {
      test.setTimeout(90000);
      await page.addInitScript(() => {
        window.DV_AUTOSTART = false;
      });
      const requests = await openLocal(page, context);
      await startOn(page, folderName);
      await expect(page.locator(".viewport-hud .hud-title").first()).toBeVisible({ timeout: 30000 });
      // The plan itself, from the file's compact header in the decode worker.
      const plan = await planOf(page);
      expect(plan).toMatchObject({ ok: false, code: "VOLUME_UNSUPPORTED" });
      expect(plan.message).toMatch(message);
      // What the viewer asks for: refused with the same code.
      const asked = await page.evaluate(async () => {
        const c = viewportGrid.controllers[0];
        const inst = c.getSelectedImageInstance();
        return studySource
          .wsRequest("studies.mprVolumeTexture", { studyInstanceUID: c.selectedSeries.studyInstanceUID || inst.studyInstanceUID, seriesInstanceUID: inst.seriesInstanceUID })
          .then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code, message: e.message }));
      });
      expect(asked).toMatchObject({ ok: false, code: "VOLUME_UNSUPPORTED" });
      // What the user sees on asking for MPR: the volume build is refused (the GPU tier stays off, nothing keeps
      // "building"), and the local source has no server reformat to fall back to. The pane goes back to the series'
      // stack with the stack's own labels (never "Coronal" over an axial frame), the series is marked volume-unsupported
      // (MPR no longer offered for it), and the status line says why. The refusal is a console warning, never an error.
      const hud = () => page.evaluate(() => {
        const $r = viewportGrid.controllers[0].$root;
        const t = (sel) => $r.find(sel).first().text();
        return {
          subtitle: t(".hud-subtitle"),
          orientation: [t(".hud-orientation-top"), t(".hud-orientation-right"), t(".hud-orientation-bottom"), t(".hud-orientation-left")],
        };
      });
      const before = await hud();
      expect(before.subtitle).not.toMatch(/Axial|Coronal|Sagittal/);
      await page.evaluate(() => viewportGrid.controllers[0].setMprView("coronal"));
      await expect.poll(() => page.evaluate(() => $("#status-text").text()), { timeout: 30000 }).toMatch(/^MPR is not available for this series: /);
      expect(await page.evaluate(() => $("#status-text").text())).toMatch(new RegExp(message.source.replace(/^\^/, "")));
      expect(await page.evaluate(() => {
        const c = viewportGrid.controllers[0];
        const mpr = c.mprController;
        return { active: mpr.active, building: mpr.buildingVolume, gpuMode: !!mpr.gpuMode, mprReformat: studySource.can("mprReformat"), offered: c.isMprAvailable(), cube: !!(c.orientationCube && c.orientationCube.canvas.style.display === "block") };
      })).toEqual({ active: false, building: false, gpuMode: false, mprReformat: false, offered: false, cube: false });
      await expect.poll(hud, { timeout: 30000 }).toEqual(before);
      expect(await page.evaluate(() => viewportGrid.controllers[0].$root.hasClass("mpr-awaiting-plane"))).toBe(false);
      // Asked again (pane menu, toolbar, keyboard): not offered, nothing changes.
      await page.evaluate(() => viewportGrid.controllers[0].setMprView("sagittal"));
      expect(await page.evaluate(() => viewportGrid.controllers[0].mprController.active)).toBe(false);
      expect(await hud()).toEqual(before);
      expect(await lastDraw(page)).toMatch(/^draw(Stack)?Frame$/);
      await expect.poll(async () => (await shotColours(page, firstPaneArea(page))).drawn, { timeout: 30000 }).toBeGreaterThan(1000);
      expect(consoleErrors.all, "console errors").toEqual([]);
      expect(await page.evaluate(() => window.__dvSource.stats.wholeReads)).toBe(0);
      await page.evaluate(() => window.__hostSession.close());
      expectOnlySelf(requests);
    });
  }

  // 3D on a refused volume: no 3D labels over the stack frame while it builds; refused, the pane is the stack again.
  test("3D on a volume refused at plan time: hidden while it builds, then back to the stack with its own labels", async ({ page, context, consoleErrors }) => {
    test.setTimeout(90000);
    await page.addInitScript(() => {
      window.DV_AUTOSTART = false;
    });
    const requests = await openLocal(page, context);
    await startOn(page, "drift");
    await expect(page.locator(".viewport-hud .hud-title").first()).toBeVisible({ timeout: 30000 });
    const hud = () => page.evaluate(() => {
      const $r = viewportGrid.controllers[0].$root;
      const t = (sel) => $r.find(sel).first().text();
      return [t(".hud-subtitle"), t(".hud-orientation-top"), t(".hud-orientation-right"), t(".hud-orientation-bottom"), t(".hud-orientation-left")];
    });
    const before = await hud();
    // Watch the pane while the volume loads.
    await page.evaluate(() => {
      const c = viewportGrid.controllers[0];
      const mpr = c.mprController;
      const load = mpr._loadGpuVolume.bind(mpr);
      window.__hiddenWhileLoading = null;
      mpr._loadGpuVolume = (...args) => {
        if (window.__hiddenWhileLoading === null) window.__hiddenWhileLoading = c.$root.hasClass("mpr-awaiting-plane");
        return load(...args);
      };
    });
    await page.evaluate(() => viewportGrid.controllers[0].setMprView("3d"));
    await expect.poll(() => page.evaluate(() => $("#status-text").text()), { timeout: 30000 }).toMatch(/^3D is not available for this series: inconsistent slice geometry/);
    expect(await page.evaluate(() => window.__hiddenWhileLoading)).toBe(true);
    expect(await page.evaluate(() => {
      const c = viewportGrid.controllers[0];
      return { active: c.mprController.active, awaiting: c.$root.hasClass("mpr-awaiting-plane") };
    })).toEqual({ active: false, awaiting: false });
    await expect.poll(hud, { timeout: 30000 }).toEqual(before);
    expect(consoleErrors.all, "console errors").toEqual([]);
    await page.evaluate(() => window.__hostSession.close());
    expectOnlySelf(requests);
  });

  // The series is chosen again while its MPR volume builds: the pane is not left hidden, and the old build's failure is
  // not put on the status line.
  test("a series switch while MPR builds: the pane is not left hidden and the old build reports nothing", async ({ page, context, consoleErrors }) => {
    test.setTimeout(90000);
    await page.addInitScript(() => {
      window.DV_AUTOSTART = false;
    });
    const requests = await openLocal(page, context);
    await startOn(page, "drift");
    await expect(page.locator(".viewport-hud .hud-title").first()).toBeVisible({ timeout: 30000 });
    await page.evaluate(() => {
      const mpr = viewportGrid.controllers[0].mprController;
      const load = mpr._loadGpuVolume.bind(mpr);
      // The real build (not the cache look-up before it) is in flight until the test refuses it: the same pending load
      // rejects with VOLUME_UNSUPPORTED after the switch, so the stale activation's refusal path runs.
      mpr._loadGpuVolume = (...args) => (args[1] && args[1].cacheOnly ? load(...args) : new Promise((resolve, reject) => {
        window.__releaseVolume = () => {
          const error = new Error("the volume cannot be built");
          error.code = "VOLUME_UNSUPPORTED";
          reject(error);
        };
      }));
      $("#status-text").text("");
    });
    await page.evaluate(() => { viewportGrid.controllers[0].setMprView("coronal"); });
    await expect.poll(() => page.evaluate(() => typeof window.__releaseVolume), { timeout: 30000 }).toBe("function");
    expect(await page.evaluate(() => viewportGrid.controllers[0].$root.hasClass("mpr-awaiting-plane"))).toBe(true);
    await page.evaluate(() => {
      const c = viewportGrid.controllers[0];
      return c._selectSeriesIndex(c.seriesIndex);
    });
    expect(await page.evaluate(() => {
      const c = viewportGrid.controllers[0];
      return { active: c.mprController.active, building: c.mprController.buildingVolume, awaiting: c.$root.hasClass("mpr-awaiting-plane") };
    })).toEqual({ active: false, building: false, awaiting: false });
    // The old build now fails (the volume is refused): nothing about it on the status line.
    await page.evaluate(() => window.__releaseVolume());
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => $("#status-text").text())).not.toMatch(/MPR/);
    await expect.poll(async () => (await shotColours(page, firstPaneArea(page))).drawn, { timeout: 30000 }).toBeGreaterThan(1000);
    expect(consoleErrors.all, "console errors").toEqual([]);
    await page.evaluate(() => window.__hostSession.close());
    expectOnlySelf(requests);
  });
});
