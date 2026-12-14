const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder, openFiles, repoFile, writeSlideFolder, openFindings } = require("./write-helpers");

// The whole slide viewport (src/viewer/slide-viewport.js) in the local viewer: synthetic slides (test/fixtures.mjs
// syntheticSlide, every tile one flat colour that names its level, column and row) and the repo's sparse_native.dcm.
// Debug hooks: viewportGrid.activeController.slideViewport, window.__dvSource.requestLog, window.__dvTest.

const TEST_DIR = path.resolve(__dirname, "..");
let tmp;
const folder = (name) => path.join(tmp, name);

test.beforeAll(async () => {
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-slide-viewer-"));
  await writeSlideFolder(wasm, tmp, "slide", { columns: 4096, rows: 3072, tile: 256, levels: [1, 4, 16], extras: ["LABEL", "OVERVIEW"], thumbnail: false, objectiveLensPower: 40 });
  // Monochrome: every tile is its own flat grey, so each tile's own default window differs from every other's.
  // One level of 32 x 24 tiles (768, over PLACEHOLDER_PRELOAD_MAX_TILES): only the tiles in view are ever requested.
  await writeSlideFolder(wasm, tmp, "one-level", { columns: 2048, rows: 1536, tile: 64, levels: [1] });
  await writeSlideFolder(wasm, tmp, "two-paths", { columns: 1024, rows: 768, tile: 256, levels: [1, 4], opticalPaths: 2 });
  // No PixelSpacing, no objective, no extras, one plane and one path; then (a second series of one study) the full kind.
  await writeSlideFolder(wasm, tmp, "no-spacing", { columns: 1024, rows: 768, tile: 256, levels: [1], pixelSpacingMm: null });
  await writeSlideFolder(wasm, tmp, "pair/a", { columns: 1024, rows: 768, tile: 256, levels: [1], pixelSpacingMm: null, series: 1 });
  await writeSlideFolder(wasm, tmp, "pair/b", { columns: 2048, rows: 1536, tile: 256, levels: [1, 4], extras: ["LABEL", "OVERVIEW"], objectiveLensPower: 40, opticalPaths: 2, focalPlanes: 2, series: 2 });
  // Non-square pixels: 0.5 um across (columns), 1 um down (rows).
  await writeSlideFolder(wasm, tmp, "aniso", { columns: 1024, rows: 768, tile: 256, levels: [1], pixelSpacingMm: [0.001, 0.0005] });
  await writeSlideFolder(wasm, tmp, "mono-slide", { columns: 2048, rows: 1536, tile: 256, levels: [1, 4], monochrome: true });
  // A series of only a LABEL and an OVERVIEW: no level to open. The slide's own files, its levels left out.
  const extrasOnly = F.syntheticSlide(wasm, { columns: 512, rows: 512, tile: 256, levels: [1], extras: ["LABEL", "OVERVIEW"] }).filter((f) => /LABEL|OVERVIEW/.test(f.name));
  // The same, plus a Raw Data instance (a metadata-only object) in that series.
  const el = (tag, vr, value) => ({ tag, vr, value });
  const raw = wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset: [
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.66"), el(0x00080018, "UI", `${F.SLIDE_STUDY}.1.99`), el(0x00080020, "DA", "20261201"),
    el(0x00080060, "CS", "SM"), el(0x00100010, "PN", "SYNTHETIC^SLIDE"), el(0x00100020, "LO", "SYN-SLIDE"), el(0x0020000d, "UI", F.SLIDE_STUDY),
    el(0x0020000e, "UI", `${F.SLIDE_STUDY}.1`), el(0x00200011, "IS", "1"), el(0x00200013, "IS", "99"),
  ] }, {});
  for (const [dir, files] of [["extras-only", extrasOnly], ["extras-and-raw", [...extrasOnly, { name: "SLIDE/RAW", bytes: raw }]]]) {
    for (const f of files) {
      const out = path.join(tmp, dir, f.name);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, f.bytes);
    }
  }
});

test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test.beforeEach(async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
});

const sv = (page) => page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; return { active: s.active, level: s.levelIndex, scale: s.camera.scale }; });
const fitLevel = (page) => page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; const r = s._canvasCssSizeForTest();
  return DVSlideModel.chooseLevel(s.slide, DVSlideModel.fitCamera(s.slide, r.width, r.height).scale, null); });
const slideActive = (page) => page.evaluate(() => { const c = typeof viewportGrid !== "undefined" && viewportGrid && viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.active); });

test("a slide opens fitted on the level its size calls for, requests the coarsest level first, then the base level after zooming in", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await expect(page.locator(".viewport-pane.active .hud-subtitle")).toHaveText("Slide · 3 levels");
  const expectedLevel = await fitLevel(page);
  expect(expectedLevel).toBeGreaterThan(0); // the default 1440x900 page fits 4096 px wide at < 1:1
  expect((await sv(page)).level).toBe(expectedLevel);
  const first = await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile")[0]);
  const coarsest = await page.evaluate(() => { const s = viewportGrid.activeController.slideViewport.slide; return s.levels[s.levels.length - 1].sop; });
  expect(first.sopInstanceUID).toBe(coarsest);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await sv(page)).level).toBe(0);
  // the pixel under the centre is the base tile's colour (no stale coarser level once loaded)
  const expected = await page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; const [x, y] = s.screenToBase(s._canvasCentreForTest());
    const l = s.slide.levels[0]; return window.__dvTest.slideTileColour(0, Math.floor(x / l.tileWidth), Math.floor(y / l.tileHeight)); });
  await expect.poll(() => page.evaluate(() => viewportGrid.activeController.slideViewport._readPixelForTest())).toEqual(expected);
});

test("tiles that leave the view are cancelled and every request is for a tile the slide has", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // Straight to base level in one corner, then at once to the opposite corner: the first corner's tiles are dropped.
  const out = await page.evaluate(async () => {
    const s = viewportGrid.activeController.slideViewport;
    s.applySlideView({ ...s.getSlideView(), centerX: 300, centerY: 300, scale: 2, level: "auto" });
    s.applySlideView({ ...s.getSlideView(), centerX: 3800, centerY: 2800, scale: 2, level: "auto" });
    await s._idleForTest();
    const base = s.slide.levels[0];
    const tiles = window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile");
    return { cancelled: s._cancelledForTest, levelSops: s.slide.levels.map((l) => l.sop), tiles, frames: s.slide.levels.map((l) => l.tiles.tilesAcross * l.tiles.tilesDown), baseSop: base.sop };
  });
  expect(out.cancelled).toBeGreaterThan(0);
  for (const t of out.tiles) {
    const level = out.levelSops.indexOf(t.sopInstanceUID);
    expect(level).toBeGreaterThanOrEqual(0);
    expect(t.frameIndex).toBeLessThan(out.frames[level]);
  }
  // Far fewer than the base level's 192 tiles: only what the views needed.
  expect(out.tiles.filter((t) => t.sopInstanceUID === out.baseSop).length).toBeLessThan(100);
  await expect.poll(() => page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; const [x, y] = s.screenToBase(s._canvasCentreForTest());
    return JSON.stringify(s._readPixelForTest()) === JSON.stringify(window.__dvTest.slideTileColour(0, Math.floor(x / 256), Math.floor(y / 256))); })).toBe(true);
});

test("dragging with the pan tool moves the slide with the pointer", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  expect(await page.evaluate(() => viewportGrid.activeController.viewerToolMode)).toBe("pan");
  const before = await page.evaluate(() => viewportGrid.activeController.slideViewport.camera);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2 + 50, { steps: 4 });
  await page.mouse.up();
  const after = await page.evaluate(() => viewportGrid.activeController.slideViewport.camera);
  expect(after.scale).toBe(before.scale);
  expect(after.centerX).toBeCloseTo(before.centerX - 100 / before.scale, 3);
  expect(after.centerY).toBeCloseTo(before.centerY - 50 / before.scale, 3);
});

test("the pixel inside a sparse hole is white", async ({ page }) => {
  await openFiles(page, [repoFile("wsi_synth/sparse_native.dcm")]);
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => viewportGrid.activeController.slideViewport.applySlideView({ centerX: 192, centerY: 192, scale: 4, level: 0, focalPlane: 0, opticalPath: 0, rotation: 0, flipH: false, flipV: false }));
  await expect.poll(() => page.evaluate(() => viewportGrid.activeController.slideViewport._readPixelForTest())).toEqual([255, 255, 255]);
  // and a present tile next to it is drawn (position-coded: R = x mod 256, G = y mod 256)
  await page.evaluate(() => viewportGrid.activeController.slideViewport.applySlideView({ centerX: 64.5, centerY: 192.5, scale: 4, level: 0, focalPlane: 0, opticalPath: 0, rotation: 0, flipH: false, flipV: false }));
  await expect.poll(() => page.evaluate(() => viewportGrid.activeController.slideViewport._readPixelForTest().slice(0, 2))).toEqual([64, 192]);
});

test("a monochrome slide keeps the first tile's window across levels", async ({ page }) => {
  await openFolder(page, folder("mono-slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const at = (level) => page.evaluate(async (lv) => { const s = viewportGrid.activeController.slideViewport;
    s.applySlideView({ ...s.getSlideView(), level: lv }); await s._idleForTest();
    return { drawn: s._lastDrawWindowForTest, first: s._firstTileWindowForTest, own: s._tileWindowForTest(lv) }; }, level);
  const coarse = await at(1);
  const base = await at(0);
  expect(coarse.first).toEqual({ center: expect.any(Number), width: expect.any(Number) });
  expect(coarse.drawn).toEqual(coarse.first);
  expect(base.drawn).toEqual(coarse.first); // unchanged at the other level
  expect(base.own).not.toEqual(coarse.first); // the fixture's levels differ, so this test can fail
});

test("a series of only a LABEL and an OVERVIEW says there is no slide image and never opens the viewport", async ({ page }) => {
  await openFolder(page, folder("extras-only"));
  await expect(page.locator(".viewport-pane.active .viewer-placeholder")).toHaveText("No slide image in this series", { timeout: 30000 });
  expect(await page.evaluate(() => { const c = viewportGrid.activeController; return !!(c.slideViewport && c.slideViewport.active); })).toBe(false);
  expect(await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile" || r.action === "studies.wsiLayout").length)).toBe(0);
});

test("a LABEL/OVERVIEW series that also holds a metadata-only instance shows the metadata-only message", async ({ page }) => {
  await openFolder(page, folder("extras-and-raw"));
  await expect(page.locator(".viewport-pane.active .viewer-placeholder")).toHaveText(/^Metadata-only DICOM instance selected/, { timeout: 30000 });
  expect(await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile" || r.action === "studies.wsiLayout").length)).toBe(0);
});

test("a tile that can't be uploaded shows the pane's error, not a blank tile", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => {
    const s = viewportGrid.activeController.slideViewport;
    const source = s.source;
    const wsRequest = source.wsRequest.bind(source);
    // Every tile from here on arrives with too few bytes for its texture: the upload refuses it.
    source.wsRequest = (action, payload) => {
      const p = wsRequest(action, payload);
      if (action !== "studies.wsiTile") return p;
      const broken = p.then((r) => ({ ...r, dataBytes: r.dataBytes.slice(0, 3) }));
      broken.requestId = p.requestId;
      return broken;
    };
    s.applySlideView({ ...s.getSlideView(), centerX: 2000, centerY: 1500, scale: 2, level: "auto" });
  });
  await expect(page.locator(".viewport-pane.active .viewer-placeholder")).toHaveText(/^This slide could not be shown: Tile texture byte count/);
  await expect(page.locator(".viewport-pane.active .viewer-tile-canvas")).toBeHidden();
  await expect(page.locator("#status-text")).toHaveText(/^This slide could not be shown: Tile texture byte count/);
});

test("closing a slide while tiles are in flight leaves no texture and no cache entry behind", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const held = await page.evaluate(async () => {
    const s = viewportGrid.activeController.slideViewport;
    await s._idleForTest();
    const before = s._layer._textures.size;
    s.applySlideView({ ...s.getSlideView(), centerX: 2000, centerY: 1500, scale: 2, level: "auto" });
    s.close();
    return { before, active: s.active };
  });
  expect(held.before).toBeGreaterThan(0);
  expect(held.active).toBe(false);
  // Until no tile request is pending at the source and no upload is under way (one finishing after the close releases
  // its own texture).
  await expect.poll(() => page.evaluate(() => { const s = viewportGrid.activeController.slideViewport;
    const pending = [...s.source._pending.values()].filter((e) => e.action === "studies.wsiTile").length;
    return pending + s._uploadsForTest; })).toBe(0);
  const after = await page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; return { textures: s._layer._textures.size, cached: s.cache.size, hidden: s.canvas.classList.contains("hidden") }; });
  expect(after).toEqual({ textures: 0, cached: 0, hidden: true });
});

test("a pane that grows requests and draws the area it now shows", async ({ page }) => {
  await openFolder(page, folder("one-level"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => viewportGrid.setLayout("2x2"));
  await page.evaluate(() => viewportGrid.setActiveIndex(0));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const small = await page.evaluate(async () => {
    const s = viewportGrid.activeController.slideViewport;
    s.applySlideView({ ...s.getSlideView(), centerX: 1024, centerY: 768, scale: 1, level: "auto" });
    await s._idleForTest();
    return s._canvasCssSizeForTest();
  });
  await page.evaluate(() => viewportGrid.toggleMaximize(viewportGrid.controllers[0]));
  await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].slideViewport._canvasCssSizeForTest().width)).toBeGreaterThan(small.width + 100);
  // A point near the bottom-right corner of the grown pane, outside what the small pane showed: its tile is drawn.
  const probe = () => page.evaluate(() => {
    const s = viewportGrid.controllers[0].slideViewport;
    const r = s._canvasCssSizeForTest();
    const point = [r.width - 10, r.height - 10];
    const [x, y] = s.screenToBase(point);
    const want = window.__dvTest.slideTileColour(0, Math.floor(x / 64), Math.floor(y / 64));
    return JSON.stringify(s._readPixelForTest(point)) === JSON.stringify(want);
  });
  await expect.poll(probe, { timeout: 15000 }).toBe(true);
});

test("a source without the wsi capability says it can't show whole slide images", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => {
    const c = viewportGrid.activeController;
    c.source.can = (capability) => capability !== "wsi";
    return c._selectSeriesIndex(c.seriesIndex);
  });
  await expect(page.locator(".viewport-pane.active .viewer-placeholder")).toHaveText("This source can't show whole slide images");
  expect(await slideActive(page)).toBe(false);
});

// ---- the slide overlay (src/viewer/slide-hud.js) ----

test("the overlay shows magnification, level, scale bar and inset; pinning a level holds it while zooming", async ({ page }) => {
  await openFolder(page, folder("slide")); // pixelSpacingMm 0.0005 (the default), objectiveLensPower 40
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const hud = page.locator(".viewport-pane.active .slide-hud");
  const L = await fitLevel(page); // the level chooseLevel gives at fit for this pane size
  expect(L).toBeLessThan(2); // so the coarsest level below is never the one in use before pinning
  await expect(hud.locator('[data-hud-menu="slideLevel"]')).toHaveText(`Level ${L + 1}/3 (1/${4 ** L}) · Auto`);
  await expect(hud.locator(".slide-mag")).toHaveText(/^≈ [\d.]+×$/);
  await expect(hud.locator(".slide-objective")).toHaveText("scanned 40×");
  await expect(page.locator(".viewport-pane.active .slide-scalebar")).toHaveText(/^\d+ (µm|mm)$/);
  await expect(page.locator(".viewport-pane.active .slide-inset")).toBeVisible();
  await hud.locator('[data-hud-menu="slideLevel"]').click();
  await page.getByRole("menuitemcheckbox", { name: "Level 3 (1/16)" }).click();
  await expect(hud.locator('[data-hud-menu="slideLevel"]')).toHaveText("Level 3/3 (1/16) · Pinned");
  expect(await page.evaluate(() => viewportGrid.activeController.slideViewport.pinnedLevel)).toBe(2);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 15; i++) await page.mouse.wheel(0, -300);
  await expect(hud.locator('[data-hud-menu="slideLevel"]')).toHaveText(/^Level 3\/3/);
  expect(await page.evaluate(() => viewportGrid.activeController.slideViewport.camera.scale)).toBeGreaterThan(1);
  // Auto returns to the automatic choice (at this zoom, the base level).
  await hud.locator('[data-hud-menu="slideLevel"]').click();
  await page.getByRole("menuitemcheckbox", { name: "Auto" }).click();
  await expect(hud.locator('[data-hud-menu="slideLevel"]')).toHaveText(/^Level 1\/3 \(1\/1\) · Auto$/);
});

test("zooming from fit to 1:1 passes through the levels with growing magnification", async ({ page }) => {
  await openFolder(page, folder("slide")); // 4096 x 3072, levels 1, 1/4, 1/16, 0.5 um
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const hud = page.locator(".viewport-pane.active .slide-hud");
  const fit = await page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; const r = s._canvasCssSizeForTest();
    return DVSlideModel.fitCamera(s.slide, r.width, r.height).scale; });
  const scales = [];
  for (let v = fit; v < 0.7; v *= 2) scales.push(v); // the last step to 1 is a clear step too
  scales.push(1);
  expect(scales.length).toBeGreaterThan(2);
  const levels = [];
  const mags = [];
  const bars = new Set();
  for (const scale of scales) {
    await page.evaluate((v) => viewportGrid.activeController.slideViewport.zoomTo(v), scale);
    // The level the model gives for the camera the viewport now has, computed in the page.
    const want = await page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; return DVSlideModel.chooseLevel(s.slide, s.camera.scale, null); });
    await expect.poll(() => page.evaluate(() => viewportGrid.activeController.slideViewport.levelIndex)).toBe(want);
    // The overlay redraws on the next frame: wait for the magnification to change from the last step's.
    if (mags.length) await expect(hud.locator(".slide-mag")).not.toHaveText(`≈ ${mags[mags.length - 1].text}`);
    const text = (await hud.locator(".slide-mag").innerText()).replace(/^≈\s*/, "");
    mags.push({ text, value: Number.parseFloat(text) });
    levels.push(want);
    bars.add(await page.locator(".viewport-pane.active .slide-scalebar").innerText());
  }
  for (let i = 1; i < levels.length; i += 1) expect(levels[i], `level at step ${i}: ${levels}`).toBeLessThanOrEqual(levels[i - 1]);
  expect(levels[levels.length - 1]).toBe(0);
  for (let i = 1; i < mags.length; i += 1) expect(mags[i].value, `magnification at step ${i}: ${mags.map((m) => m.text)}`).toBeGreaterThan(mags[i - 1].value);
  expect(bars.size, `scale bar labels: ${[...bars]}`).toBeGreaterThan(1);
});

test("the image line of a slide opens the level menu", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.locator(".viewport-pane.active .hud-subtitle").click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Level 3 (1/16)" })).toBeVisible();
  await expect(page.getByRole("menuitemcheckbox", { name: "Auto" })).toBeVisible();
});

test("the label is not requested until the LABEL button is pressed, and closing the pop-over drops the image", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const labelSop = await page.evaluate(() => viewportGrid.activeController.slideViewport.slide.extras.find((e) => e.kind === "LABEL").sopInstanceUid);
  await page.waitForTimeout(500);
  const touching = () => page.evaluate((sop) => window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length, labelSop);
  expect(await touching()).toBe(0);
  await expect(page.locator(".viewport-pane.active .slide-extra-pop")).toHaveCount(0);
  await expect(page.locator('.viewport-pane.active .slide-extra-btn[data-extra="LABEL"]')).toBeVisible();
  await expect(page.locator('.viewport-pane.active .slide-extra-btn[data-extra="OVERVIEW"]')).toBeVisible();
  await page.locator('.viewport-pane.active .slide-extra-btn[data-extra="LABEL"]').click();
  const image = page.locator(".viewport-pane.active .slide-extra-pop img");
  await expect(image).toBeVisible();
  expect(await touching()).toBeGreaterThan(0);
  await page.locator(".viewport-pane.active .slide-extra-close").click();
  await expect(page.locator(".viewport-pane.active .slide-extra-pop")).toHaveCount(0);
  expect(await page.locator(".viewport-pane.active .slide-extra-pop img").count()).toBe(0);
});

test("a slide without LABEL, OVERVIEW, objective, PixelSpacing, a second plane or path shows none of them", async ({ page }) => {
  await openFolder(page, folder("no-spacing"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const hud = page.locator(".viewport-pane.active .slide-hud");
  await expect(hud.locator('[data-hud-menu="slideLevel"]')).toBeVisible();
  await expect(hud.locator(".slide-mag")).toBeHidden();
  await expect(hud.locator(".slide-objective")).toBeHidden();
  await expect(hud.locator(".slide-scalebar")).toBeHidden();
  await expect(hud.locator(".slide-extra-btn")).toHaveCount(2);
  await expect(hud.locator(".slide-extra-btn").first()).toBeHidden();
  await expect(hud.locator(".slide-extra-btn").last()).toBeHidden();
  await expect(hud.locator('[data-hud-menu="slideFocal"]')).toBeHidden();
  await expect(hud.locator('[data-hud-menu="slidePath"]')).toBeHidden();
});

// The next slide in a pane finds the whole overlay: nothing a slide did not use was taken out of the pane.
const openSeries = async (page, n) => {
  await page.evaluate(async (suffix) => {
    const c = viewportGrid.activeController;
    await c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(suffix)));
  }, `.${n}`);
  await expect.poll(() => page.evaluate((suffix) => { const c = viewportGrid.activeController; return !!(c.slideViewport && c.slideViewport.active && c.slideViewport.slide.levels[0].sop.includes(`${suffix}.`)); }, `.${n}`), { timeout: 30000 }).toBe(true);
};

test("a second slide opened in the same pane has every part of the overlay its own slide needs", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const hud = page.locator(".viewport-pane.active .slide-hud");
  const level = hud.locator('[data-hud-menu="slideLevel"]');
  const full = async () => {
    await expect(level).toHaveText(/^Level \d\/2 \(1\/\d+\) · Auto$/);
    await expect(hud.locator(".slide-mag")).toHaveText(/^≈ [\d.]+×$/);
    await expect(hud.locator(".slide-objective")).toHaveText("scanned 40×");
    await expect(hud.locator('[data-hud-menu="slideFocal"]')).toHaveText(/^Focal plane 1\/2$/);
    await expect(hud.locator('[data-hud-menu="slidePath"]')).toHaveText("Optical path: 1");
    await expect(hud.locator('.slide-extra-btn[data-extra="LABEL"]')).toBeVisible();
    await expect(hud.locator('.slide-extra-btn[data-extra="OVERVIEW"]')).toBeVisible();
    await expect(hud.locator(".slide-scalebar")).toHaveText(/^\d+ (µm|mm)$/);
  };
  const bare = async () => {
    await expect(level).toHaveText(/^Level 1\/1 \(1\/1\) · Auto$/);
    for (const sel of [".slide-mag", ".slide-objective", '[data-hud-menu="slideFocal"]', '[data-hud-menu="slidePath"]', ".slide-extra-btn:visible"]) await expect(hud.locator(sel)).toHaveCount(sel.endsWith(":visible") ? 0 : 1);
    await expect(hud.locator(".slide-mag")).toBeHidden();
    await expect(hud.locator('[data-hud-menu="slideFocal"]')).toBeHidden();
  };
  // whichever of the two opened first, each is shown right after the other, and back
  const first = await page.evaluate(() => viewportGrid.activeController.slideViewport.slide.levels.length);
  await openSeries(page, first === 1 ? 2 : 1);
  await (first === 1 ? full : bare)();
  await openSeries(page, first === 1 ? 1 : 2);
  await (first === 1 ? bare : full)();
  await openSeries(page, first === 1 ? 2 : 1);
  await (first === 1 ? full : bare)();
  // and the pickers still work on the second opening
  if (first === 1) {
    await hud.locator('[data-hud-menu="slidePath"]').click();
    await page.getByRole("menuitemcheckbox", { name: /^Optical path 2/ }).click();
    await expect(hud.locator('[data-hud-menu="slidePath"]')).toHaveText(/^Optical path: Second path$/);
  }
});

test("changing the focal plane redraws from that plane's frames", async ({ page }) => {
  await openFiles(page, [repoFile("wsi_synth/full_mono_2planes.dcm")]);
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const hud = page.locator(".viewport-pane.active .slide-hud");
  await expect(hud.locator('[data-hud-menu="slideFocal"]')).toHaveText(/Focal plane 1\/2/);
  const planeOf = (frame) => page.evaluate((f) => { const l = viewportGrid.activeController.slideViewport.slide.levels[0]; return f >= (l.tiles.tilesAcross * l.tiles.tilesDown); }, frame);
  await hud.locator('[data-hud-menu="slideFocal"]').click();
  await page.getByRole("menuitemcheckbox", { name: /Focal plane 2/ }).click();
  await expect(hud.locator('[data-hud-menu="slideFocal"]')).toHaveText(/Focal plane 2\/2/);
  expect(await page.evaluate(() => viewportGrid.activeController.slideViewport.focalPlane)).toBe(1);
  // A frame of the second plane (past the first plane's tiles) is requested.
  await expect.poll(async () => {
    const frames = await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").map((r) => r.frameIndex));
    for (const f of frames) if (await planeOf(f)) return true;
    return false;
  }).toBe(true);
});

test("a click in the overview inset moves the view there", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => viewportGrid.activeController.slideViewport.zoomTo(1));
  const inset = await page.locator(".viewport-pane.active .slide-inset").boundingBox();
  await page.mouse.click(inset.x + inset.width * 0.9, inset.y + inset.height * 0.9);
  const c = await page.evaluate(() => viewportGrid.activeController.slideViewport.camera);
  expect(c.centerX).toBeGreaterThan(4096 * 0.8);
  expect(c.centerY).toBeGreaterThan(3072 * 0.8);
  expect(c.scale).toBe(1);
});

test("the overview inset draws the coarsest level's tiles and asks for nothing the viewport did not", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => viewportGrid.activeController.slideViewport._idleForTest());
  const before = await page.evaluate(() => window.__dvSource.requestLog.length);
  const out = await page.evaluate(() => {
    const s = viewportGrid.activeController.slideViewport;
    const canvas = document.querySelector(".viewport-pane.active .slide-inset-canvas");
    const tiles = s.drawOverview(canvas);
    const coarsest = s.slide.levels.length - 1;
    const l = s.slide.levels[coarsest];
    const ctx = canvas.getContext("2d");
    // a point inside the first coarsest tile: its flat colour names (level, column, row)
    const px = ctx.getImageData(Math.floor((canvas.width * (l.tileWidth / 2)) / l.columns), Math.floor((canvas.height * (l.tileHeight / 2)) / l.rows), 1, 1).data;
    return { tiles, colour: [px[0], px[1], px[2]], want: window.__dvTest.slideTileColour(coarsest, 0, 0) };
  });
  expect(out.tiles).toBeGreaterThan(0);
  expect(out.colour).toEqual(out.want);
  expect(await page.evaluate(() => window.__dvSource.requestLog.length)).toBe(before);
});

test("a slide overlay works in a pane on a secondary screen", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // The HUD finds its document and window from the pane, not from globals: built in a foreign document it still works.
  const text = await page.evaluate(async () => {
    const c = viewportGrid.activeController;
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const other = frame.contentDocument;
    const pane = other.importNode(c.$root[0], true);
    other.body.appendChild(pane);
    const hud = new DVSlideHud.SlideHud({ root: pane, slideViewport: c.slideViewport, source: c.source, studyUid: c.studyEntry.studyInstanceUID, seriesUid: c.selectedSeries.seriesInstanceUID });
    const line = pane.querySelector('.slide-hud [data-hud-menu="slideLevel"]').textContent;
    // the LABEL pop-over: its <img> is made in that document, with that window's object URL
    pane.querySelector('.slide-extra-btn[data-extra="LABEL"]').click();
    let img = null;
    for (let i = 0; i < 100 && !img; i++) {
      img = pane.querySelector(".slide-extra-pop img");
      if (!img) await new Promise((r) => setTimeout(r, 100));
    }
    const pop = { inForeignDoc: !!img && img.ownerDocument === other && img.ownerDocument !== document, src: img ? img.src.startsWith("blob:") : false };
    hud.destroy();
    const left = pane.querySelectorAll(".slide-extra-pop").length;
    frame.remove();
    return { line, pop, left };
  });
  expect(text.line).toMatch(/^Level \d\/3 \(1\/\d+\) · Auto$/);
  expect(text.pop).toEqual({ inForeignDoc: true, src: true });
  expect(text.left).toBe(0);
});

test("changing the optical path requests that path's frames and the line names the path", async ({ page }) => {
  await openFolder(page, folder("two-paths"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const hud = page.locator(".viewport-pane.active .slide-hud");
  await expect(hud.locator('[data-hud-menu="slidePath"]')).toHaveText("Optical path: 1");
  await expect(hud.locator('[data-hud-menu="slideFocal"]')).toBeHidden();
  const before = await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").length);
  await hud.locator('[data-hud-menu="slidePath"]').click();
  await page.getByRole("menuitemcheckbox", { name: /^Optical path 2/ }).click();
  await expect(hud.locator('[data-hud-menu="slidePath"]')).toHaveText(/^Optical path: .+/);
  await expect(hud.locator('[data-hud-menu="slidePath"]')).not.toHaveText("Optical path: 1");
  expect(await page.evaluate(() => viewportGrid.activeController.slideViewport.opticalPath)).toBe(1);
  await expect.poll(() => page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").length)).toBeGreaterThan(before);
  // The frames of path 2 sit past path 1's on a TILED_FULL level: one is requested.
  const second = await page.evaluate(() => { const levels = viewportGrid.activeController.slideViewport.slide.levels;
    return window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").some((r) => {
      const l = levels.find((x) => x.sop === r.sopInstanceUID);
      return l && r.frameIndex >= l.tiles.tilesAcross * l.tiles.tilesDown; }); });
  expect(second).toBe(true);
});

test("the inset redraws when the cache changes even if its size does not", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const colour = () => page.evaluate(async () => {
    const s = viewportGrid.activeController.slideViewport;
    await s._idleForTest();
    const canvas = document.querySelector(".viewport-pane.active .slide-inset-canvas");
    const d = canvas.getContext("2d").getImageData(Math.floor(canvas.width * 0.02), Math.floor(canvas.height * 0.02), 1, 1).data;
    return { px: [d[0], d[1], d[2]], want: window.__dvTest.slideTileColour(s.slide.levels.length - 1, 0, 0) };
  });
  const before = await colour();
  expect(before.px).toEqual(before.want);
  const after = await page.evaluate(() => {
    const s = viewportGrid.activeController.slideViewport;
    const canvas = document.querySelector(".viewport-pane.active .slide-inset-canvas");
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ff00ff";
    ctx.fillRect(0, 0, canvas.width, canvas.height); // what a stale inset would still show
    const size = s.cache.size;
    s.cache.set("test-extra", {}, 1); // the size ends the same, the cache is not
    s.cache.delete("test-extra");
    s.render();
    return size === s.cache.size;
  });
  expect(after).toBe(true);
  await expect.poll(async () => (await colour()).px).toEqual(before.want);
});

test("a slide opened while the cache is full and small still draws its inset", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await openSeries(page, 2);
  await page.evaluate(async () => { const s = viewportGrid.activeController.slideViewport; await s._idleForTest(); });
  // Room for 16 tiles of RGBA (series 1 has 12): the tiles of series 2 are evicted one by one as series 1's arrive.
  const full = await page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; s.cache.budgetBytes = 16 * 256 * 256 * 4; s.cache.set("test-fill", {}, 16 * 256 * 256 * 4); return s.cache.bytes >= s.cache.budgetBytes; });
  expect(full).toBe(true);
  await openSeries(page, 1);
  await expect.poll(() => page.evaluate(async () => {
    const s = viewportGrid.activeController.slideViewport;
    await s._idleForTest();
    const canvas = document.querySelector(".viewport-pane.active .slide-inset-canvas");
    const d = canvas.getContext("2d").getImageData(Math.floor(canvas.width * 0.02), Math.floor(canvas.height * 0.02), 1, 1).data;
    return JSON.stringify([d[0], d[1], d[2]]) === JSON.stringify(window.__dvTest.slideTileColour(s.slide.levels.length - 1, 0, 0));
  }), { timeout: 20000 }).toBe(true);
});

// ---- measurements (Task 13) ----

const PYRAMID = ["wsi_synth/pyramid_l0_jpeg.dcm", "wsi_synth/pyramid_l1_jpeg.dcm", "wsi_synth/pyramid_l2_native.dcm"];

// Review focus 5, through the viewport: the same screen clicks give the same base points and the same µm at level 2 (pinned,
// rows ratio 750/188 = 3.989, not 4) and at base. The length is vertical, so the per-axis rows scale is what is exercised.
const clickBase = async (page, points) => {
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  for (const p of points) {
    const s = await page.evaluate((q) => viewportGrid.activeController.slideViewport.baseToScreen(q), p);
    await page.mouse.click(box.x + s[0], box.y + s[1]);
  }
};
const lastMeasurement = (page) => page.evaluate(() => {
  const o = viewportGrid.activeController.measureOverlay;
  const r = o.store().list().filter((x) => x.space === "slide").at(-1);
  return r ? { points: r.points, space: r.space, text: DVMeasurements.describe(r).short, shown: [...o.svg.querySelectorAll("text")].map((t) => t.textContent) } : null;
});
const measureVertical = async (page, level) => {
  await page.evaluate((lv) => {
    const s = viewportGrid.activeController.slideViewport;
    s.setPinnedLevel(lv);
    s.applySlideView({ ...s.getSlideView(), centerX: 500, centerY: 375, scale: 0.5, level: lv });
  }, level);
  await clickBase(page, [[500, 100], [500, 500]]);
  return lastMeasurement(page);
};
const openPyramid = async (page) => {
  await openFiles(page, PYRAMID.map(repoFile));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.keyboard.press("m");
};

test("a length measured on a pinned coarser level equals the same length at base, in µm", async ({ page }) => {
  await openPyramid(page);
  const coarse = await measureVertical(page, 2);
  expect(coarse.space).toBe("slide");
  for (const [p, q] of [[coarse.points[0], [500, 100]], [coarse.points[1], [500, 500]]]) {
    // The browser rounds a click to a whole CSS pixel: half a pixel is one base pixel at scale 0.5.
    expect(Math.abs(p[0] - q[0])).toBeLessThanOrEqual(1.01);
    expect(Math.abs(p[1] - q[1])).toBeLessThanOrEqual(1.01);
  }
  expect(coarse.text).toBe("200 µm");
  const base = await measureVertical(page, 0);
  expect(base.text).toBe(coarse.text);
});

test("a slide measurement stays on its tissue after pan, zoom, rotate and flip", async ({ page }) => {
  await openPyramid(page);
  await measureVertical(page, 0);
  const shot = () => page.evaluate(() => {
    const o = viewportGrid.activeController.measureOverlay;
    const s = viewportGrid.activeController.slideViewport;
    const r = o.store().list().filter((x) => x.space === "slide").at(-1);
    return { points: r.points, screen: r.points.map((p) => s.baseToScreen(p)) };
  });
  const before = await shot();
  await page.evaluate(() => {
    const s = viewportGrid.activeController.slideViewport;
    s.centerOn(300, 300);
    s.rotate(90);
    s.flip("h");
    s.applySlideView({ ...s.getSlideView(), scale: s.camera.scale * 1.5 });
  });
  const after = await shot();
  expect(after.points).toEqual(before.points);
  expect(after.screen).not.toEqual(before.screen);
  // The drawn line ends where the base points now project. The camera redraws on one animation frame and the overlay on the
  // next, so poll until the line has followed.
  await expect.poll(async () => {
    const drawn = await page.evaluate(() => {
      const line = document.querySelector(".viewport-pane.active svg.viewer-measurements polyline.measure-line");
      return line ? line.getAttribute("points").trim().split(/\s+/).map((p) => p.split(",").map(Number)) : null;
    });
    if (!drawn || drawn.length < 2) return Infinity;
    return Math.max(...[0, 1].map((i) => Math.max(Math.abs(drawn[i][0] - after.screen[i][0]), Math.abs(drawn[i][1] - after.screen[i][1]))));
  }).toBeLessThan(1);
  expect((await lastMeasurement(page)).text).toBe("200 µm");
});

test("a slide without PixelSpacing measures in pixels, never in µm", async ({ page }) => {
  await openFolder(page, folder("no-spacing"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.keyboard.press("m");
  await clickBase(page, [[100, 100], [100, 300]]);
  const m = await lastMeasurement(page);
  expect(m.text).toMatch(/px/);
  expect(m.text).not.toMatch(/µm|mm/);
});

test("slide measurements are never saved, cleared when the slide closes, and not carried to the next slide", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await openSeries(page, 1);
  await page.keyboard.press("m");
  await clickBase(page, [[100, 100], [100, 300]]);
  const state = await page.evaluate(() => ({
    all: viewportGrid.activeController.measureOverlay.store().list().filter((r) => r.space === "slide").length,
    workspace: DVMeasurementSave.workspaceRecords().length,
    own: DVMeasurementSave.ownRecords().length,
  }));
  expect(state).toEqual({ all: 1, workspace: 0, own: 0 });
  await openSeries(page, 2);
  await page.evaluate(async () => { await viewportGrid.activeController.slideViewport._idleForTest(); });
  const after = await page.evaluate(() => ({
    all: viewportGrid.activeController.measureOverlay.store().list().filter((r) => r.space === "slide").length,
    drawn: viewportGrid.activeController.measureOverlay.svg.querySelectorAll("line, polyline, text").length,
  }));
  expect(after).toEqual({ all: 0, drawn: 0 });
});

test("a vertical and a horizontal length on a slide with non-square pixels each use their own spacing", async ({ page }) => {
  await openFolder(page, folder("aniso"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.keyboard.press("m");
  await clickBase(page, [[100, 100], [500, 100]]); // 400 columns x 0.5 um
  expect((await lastMeasurement(page)).text).toBe("200 µm");
  await clickBase(page, [[100, 200], [100, 600]]); // 400 rows x 1 um
  expect((await lastMeasurement(page)).text).toBe("400 µm");
});

test("two panes on one slide share its measurements until the last one leaves it", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await openSeries(page, 1);
  await page.evaluate(() => { viewportGrid.setLayout("1x2"); });
  await expect.poll(() => page.evaluate(() => viewportGrid.controllers.length)).toBe(2);
  // Pane B shows series 1 as well; pane A is the one that measures and then switches away (the pair's other slide).
  await page.evaluate(async () => {
    viewportGrid.setActiveIndex(1);
    const c = viewportGrid.controllers[1];
    await c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".1")));
    viewportGrid.setActiveIndex(0);
    const a = viewportGrid.controllers[0];
    await a._selectSeriesIndex(a.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".1")));
  });
  await expect.poll(() => page.evaluate(() => viewportGrid.controllers.every((c) => c.slideViewport && c.slideViewport.active))).toBe(true);
  await page.keyboard.press("m");
  await clickBase(page, [[100, 100], [100, 300]]);
  const counts = () => page.evaluate(() => viewportGrid.controllers.map((c) => ({
    store: c.measureOverlay.store().list().filter((r) => r.space === "slide").length,
    drawn: c.measureOverlay.svg.querySelectorAll(".measure-line").length > 0,
  })));
  await expect.poll(counts).toEqual([{ store: 1, drawn: true }, { store: 1, drawn: true }]);
  // Pane A leaves the slide: B still has it, in the store and on screen.
  await page.evaluate(async () => {
    const a = viewportGrid.controllers[0];
    await a._selectSeriesIndex(a.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".2")));
  });
  await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].slideViewport.slide.base.sop !== viewportGrid.controllers[1].slideViewport.slide.base.sop)).toBe(true);
  const b = await page.evaluate(() => ({ store: viewportGrid.controllers[1].measureOverlay.store().list().filter((r) => r.space === "slide").length, drawn: viewportGrid.controllers[1].measureOverlay.svg.querySelectorAll(".measure-line").length > 0 }));
  expect(b).toEqual({ store: 1, drawn: true });
  // B leaves too: gone.
  await page.evaluate(async () => {
    const c = viewportGrid.controllers[1];
    await c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".2")));
  });
  await expect.poll(() => page.evaluate(() => viewportGrid.controllers[0].measureOverlay.store().list().filter((r) => r.space === "slide").length)).toBe(0);
  expect(await page.evaluate(() => viewportGrid.controllers[1].measureOverlay.svg.querySelectorAll(".measure-line").length)).toBe(0);
});

test("K on a slide marks the base instance and reopening the key image restores the view", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; s.applySlideView({ ...s.getSlideView(), centerX: 3000, centerY: 2000, scale: 0.5 }); });
  await page.keyboard.press("k");
  await openFindings(page);
  await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
  const ref = await page.evaluate(() => KeyImages.items()[0]);
  const base = await page.evaluate(() => viewportGrid.activeController.slideViewport.slide.base.sop);
  expect(ref.sop).toBe(base);
  expect(ref.frame).toBeUndefined();
  expect(ref.view).toBeUndefined();
  expect(ref.slideView).toMatchObject({ centerX: 3000, centerY: 2000, scale: 0.5, level: "auto" });
  // The star shows it as marked, and K again unmarks it.
  await expect(page.locator(".hud-key.is-key")).toHaveCount(1);
  await page.evaluate(() => viewportGrid.activeController.slideViewport.resetView());
  await expect.poll(() => page.evaluate(() => Math.round(viewportGrid.activeController.slideViewport.camera.centerX))).not.toBe(3000);
  await page.locator("#key-images-strip .kis-tile").first().click();
  await expect.poll(() => page.evaluate(() => Math.round(viewportGrid.activeController.slideViewport.camera.centerX))).toBe(3000);
  expect(await page.evaluate(() => Math.round(viewportGrid.activeController.slideViewport.camera.centerY))).toBe(2000);
  await page.keyboard.press("k");
  await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(0);
});

test("a slide key image shows the slide's thumbnail, and never the label", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; return s.drawOverview(document.createElement("canvas")); })).toBeGreaterThan(0);
  const before = await page.evaluate(() => window.__dvSource.requestLog.length);
  const shot = await page.evaluate(async () => {
    const c = viewportGrid.activeController;
    const out = await c.captureSnapshot({ maxDim: 112 });
    if (!out) return null;
    const bmp = await createImageBitmap(out.blob);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width; canvas.height = bmp.height;
    const g = canvas.getContext("2d");
    g.drawImage(bmp, 0, 0);
    return { w: out.width, h: out.height, px: Array.from(g.getImageData(Math.floor(bmp.width / 2), Math.floor(bmp.height / 2), 1, 1).data) };
  });
  expect(shot).not.toBeNull();
  expect(Math.max(shot.w, shot.h)).toBeLessThanOrEqual(112);
  // The coarsest level's one tile (level 2, column 0, row 0), not the LABEL's flat colour, and no tile was requested for it.
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  expect(shot.px.slice(0, 3)).toEqual(F.slideTileColour(2, 0, 0));
  expect(await page.evaluate(() => window.__dvSource.requestLog.length)).toBe(before);
});

test("a saved slide view whose level, plane or path is not on this slide opens it auto, plane 0, path 0", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // Series 1 has one level, one plane, one path: a view from the richer slide of series 2 must not throw.
  await openSeries(page, 1);
  await expect.poll(() => slideActive(page)).toBe(true);
  const result = await page.evaluate(async () => {
    const c = viewportGrid.activeController;
    const seriesUid = c.selectedSeries.seriesInstanceUID;
    const ref = { id: "k", kind: "image", study: c.studyEntry.studyInstanceUID, series: seriesUid, sop: c.selectedSeries.instances.find((i) => i.kind === "image").sopInstanceUID,
      slideView: { centerX: 100, centerY: 100, scale: 1, level: 3, focalPlane: 1, opticalPath: 1, rotation: 0, flipH: false, flipV: false } };
    let threw = null;
    let shown = null;
    try { shown = await c.applyViewState(ref); } catch (e) { threw = String(e); }
    const v = c.slideViewport.getSlideView();
    return { threw, shown, level: v.level, focalPlane: v.focalPlane, opticalPath: v.opticalPath, centerX: Math.round(v.centerX) };
  });
  expect(result).toEqual({ threw: null, shown: true, level: "auto", focalPlane: 0, opticalPath: 0, centerX: 100 });
});

test("a snapshot of a slide whose coarsest level is not cached is the series thumbnail, with no tile requested", async ({ page }) => {
  await openFolder(page, folder("one-level")); // 768 tiles in its one level: nothing is preloaded for a snapshot
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => document.querySelector("#studies-accordion .series-thumb-media img") && document.querySelector("#studies-accordion .series-thumb-media img").complete)).toBe(true);
  // The viewport's own tile fetches settle first (none queued, in flight or pending at the source), so the count below
  // holds only what the snapshot asks for.
  await expect.poll(() => page.evaluate(() => { const s = viewportGrid.activeController.slideViewport;
    const pending = [...s.source._pending.values()].filter((e) => e.action === "studies.wsiTile").length;
    return pending + s._queue.length + s._inflight.size; }), { timeout: 30000 }).toBe(0);
  const shot = await page.evaluate(async () => {
    const c = viewportGrid.activeController;
    if (c.slideViewport.drawOverview(document.createElement("canvas"), { complete: true }) >= 0) return "composed";
    const before = window.__dvSource.requestLog.length;
    const out = await c.captureSnapshot({ maxDim: 112 });
    return out ? { w: out.width, h: out.height, type: out.blob.type, requested: window.__dvSource.requestLog.length - before } : null;
  });
  expect(shot).not.toBe("composed");
  expect(shot).not.toBeNull();
  expect(shot.type).toBe("image/png");
  expect(Math.max(shot.w, shot.h)).toBeLessThanOrEqual(112);
  expect(shot.requested).toBe(0);
});

// A KOS from elsewhere may reference any instance of the pyramid.
const nonBaseRef = (kind) => (page) => page.evaluate((which) => {
  const c = viewportGrid.activeController;
  const g = c.selectedSeries.slide;
  const inst = which === "label" ? g.label : which === "overview" ? g.overview : g.levels[1];
  return { id: "k", kind: "image", study: c.studyEntry.studyInstanceUID, series: c.selectedSeries.seriesInstanceUID, sop: inst.sopInstanceUID, sopClass: inst.sopClassUID };
}, kind);

for (const which of ["level", "label"]) {
  test(`a key image referencing a slide's ${which === "label" ? "LABEL" : "1/4 level"} opens the slide fitted, and the panel shows the slide's thumbnail`, async ({ page }) => {
    await openFolder(page, folder("slide"));
    await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
    const ref = await nonBaseRef(which)(page);
    const labelSop = await page.evaluate(() => viewportGrid.activeController.selectedSeries.slide.label.sopInstanceUID);
    // Move the view, then add the ref to the panel as a KOS from elsewhere would (no slideView) and open it.
    await page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; s.applySlideView({ ...s.getSlideView(), centerX: 3000, centerY: 2000, scale: 0.5 }); });
    await page.evaluate((r) => KeyImages.setItems([r]), ref);
    await openFindings(page);
    const tile = page.locator("#key-images-strip .kis-tile");
    await expect(tile).toHaveCount(1);
    await expect(tile.locator(".kis-pic")).toHaveAttribute("style", /background-image/); // the series thumbnail, not a placeholder
    await tile.first().click();
    await expect.poll(() => page.evaluate(() => { const s = viewportGrid.activeController.slideViewport; return Math.round(s.camera.centerX) === Math.round(s.slide.base.columns / 2) && s.active; })).toBe(true);
    expect(await page.evaluate(() => viewportGrid.activeController.slideViewport.slide.base.sop)).toBe(await page.evaluate(() => viewportGrid.activeController.selectedSeries.slide.levels[0].sopInstanceUID));
    // Nothing ever touched the LABEL (or the referenced instance, for a label ref).
    const touched = await page.evaluate((sop) => window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length, which === "label" ? labelSop : ref.sop);
    expect(which === "label" ? touched : 0).toBe(0);
    expect(await page.evaluate((sop) => window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length, labelSop)).toBe(0);
  });
}
