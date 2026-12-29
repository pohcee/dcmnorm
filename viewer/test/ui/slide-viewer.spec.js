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
  await writeSlideFolder(wasm, tmp, "path-files", { columns: 1024, rows: 768, tile: 256, levels: [1, 4], opticalPaths: 2, pathFiles: true, monochrome: true });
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

const sv = (page) => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; return { active: s.active, level: s.levelIndex, scale: s.camera.scale }; });
const fitLevel = (page) => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; const r = s._canvasCssSizeForTest();
  return DVSlideModel.chooseLevel(s.slide, DVSlideModel.fitCamera(s.slide, r.width, r.height).scale, null); });
const slideActive = (page) => page.evaluate(() => { const c = typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.active); });

test("a slide opens fitted on the level its size calls for, requests the coarsest level first, then the base level after zooming in", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const expectedLevel = await fitLevel(page);
  expect(expectedLevel).toBeGreaterThan(0); // the default 1440x900 page fits 4096 px wide at < 1:1
  expect((await sv(page)).level).toBe(expectedLevel);
  const first = await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile")[0]);
  const coarsest = await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport.slide; return s.levels[s.levels.length - 1].sop; });
  expect(first.sopInstanceUID).toBe(coarsest);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await sv(page)).level).toBe(0);
  // the pixel under the centre is the base tile's colour (no stale coarser level once loaded)
  const expected = await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; const [x, y] = s.screenToBase(s._canvasCentreForTest());
    const l = s.slide.levels[0]; return window.__dvTest.slideTileColour(0, Math.floor(x / l.tileWidth), Math.floor(y / l.tileHeight)); });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport._readPixelForTest())).toEqual(expected);
});

test("tiles that leave the view are cancelled and every request is for a tile the slide has", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // Straight to base level in one corner, then at once to the opposite corner: the first corner's tiles are dropped.
  const out = await page.evaluate(async () => {
    const s = DV.viewportGrid.activeController.slideViewport;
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
  await expect.poll(() => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; const [x, y] = s.screenToBase(s._canvasCentreForTest());
    return JSON.stringify(s._readPixelForTest()) === JSON.stringify(window.__dvTest.slideTileColour(0, Math.floor(x / 256), Math.floor(y / 256))); })).toBe(true);
});

test("dragging with the pan tool moves the slide with the pointer", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.viewerToolMode)).toBe("pan");
  const before = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.camera);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2 + 50, { steps: 4 });
  await page.mouse.up();
  const after = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.camera);
  expect(after.scale).toBe(before.scale);
  expect(after.centerX).toBeCloseTo(before.centerX - 100 / before.scale, 3);
  expect(after.centerY).toBeCloseTo(before.centerY - 50 / before.scale, 3);
});

test("the pixel inside a sparse hole is white", async ({ page }) => {
  await openFiles(page, [repoFile("wsi_synth/sparse_native.dcm")]);
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.applySlideView({ centerX: 192, centerY: 192, scale: 4, level: 0, focalPlane: 0, opticalPath: 0, rotation: 0, flipH: false, flipV: false }));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport._readPixelForTest())).toEqual([255, 255, 255]);
  // and a present tile next to it is drawn (position-coded: R = x mod 256, G = y mod 256)
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.applySlideView({ centerX: 64.5, centerY: 192.5, scale: 4, level: 0, focalPlane: 0, opticalPath: 0, rotation: 0, flipH: false, flipV: false }));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport._readPixelForTest().slice(0, 2))).toEqual([64, 192]);
});

test("a monochrome slide keeps the first tile's window across levels", async ({ page }) => {
  await openFolder(page, folder("mono-slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const at = (level) => page.evaluate(async (lv) => { const s = DV.viewportGrid.activeController.slideViewport;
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
  expect(await page.evaluate(() => { const c = DV.viewportGrid.activeController; return !!(c.slideViewport && c.slideViewport.active); })).toBe(false);
  expect(await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile" || r.action === "studies.wsiLayout").length)).toBe(0);
});

test("a LABEL/OVERVIEW series that also holds a metadata-only instance shows the metadata-only message", async ({ page }) => {
  await openFolder(page, folder("extras-and-raw"));
  await expect(page.locator(".viewport-pane.active .viewer-placeholder")).toHaveText(/^Metadata-only DICOM instance selected/, { timeout: 30000 });
  expect(await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile" || r.action === "studies.wsiLayout").length)).toBe(0);
});

test("a tile that can't be uploaded is outlined in its own area and tried again when the view changes; the slide stays", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest()); // the coarsest level is cached
  await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
    const source = s.source;
    const wsRequest = source.wsRequest.bind(source);
    window.__restoreTiles = () => { source.wsRequest = wsRequest; };
    // Every tile from here on arrives with too few bytes for its texture: the upload refuses it.
    source.wsRequest = (action, payload) => {
      const p = wsRequest(action, payload);
      if (action !== "studies.wsiTile") return p;
      const broken = p.then((r) => ({ ...r, dataBytes: r.dataBytes.slice(0, 3) }));
      broken.requestId = p.requestId;
      return broken;
    };
    // Only the coarsest level stays cached: the base level's tiles in the new view are all requested (and fail).
    const coarsest = s.slide.levels.length - 1;
    for (const key of [...s._ownKeys]) if (s.cache.get(key).level !== coarsest) s.cache.delete(key);
    s.applySlideView({ ...s.getSlideView(), centerX: 2000, centerY: 1500, scale: 2, level: "auto" });
  });
  await expect(page.locator("#status-text")).toHaveText(/^A slide tile could not be shown .*Tile texture byte count/);
  // The slide is still shown: no pane error, the canvas visible, the failed tiles outlined over the coarser level.
  await expect(page.locator(".viewport-pane.active .viewer-tile-canvas")).toBeVisible();
  await expect(page.locator(".viewport-pane.active .viewer-placeholder")).toBeHidden();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport._failedRectsForTest.length)).toBeGreaterThan(0);
  // A point just inside the left edge of a failed tile is the outline's colour; its centre is the coarser level's tile.
  const probe = () => page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
    const r = s._failedRectsForTest.find((rect) => { const [x, y] = s.baseToScreen([rect.x, rect.y]); return x > 5 && y > 5; }) || s._failedRectsForTest[0];
    if (!r) return null;
    const [left, middle] = s.baseToScreen([r.x, r.y + r.h / 2]);
    const centre = s.baseToScreen([r.x + r.w / 2, r.y + r.h / 2]);
    const level = s.slide.levels.length - 1;
    const [bx, by] = s.screenToBase(centre);
    const coarse = s.slide.levels[level];
    return { edge: s._readPixelForTest([left + 1.5, middle]), centre: s._readPixelForTest(centre), coarse: window.__dvTest.slideTileColour(level, Math.floor(bx / coarse.scaleX / coarse.tileWidth), Math.floor(by / coarse.scaleY / coarse.tileHeight)) };
  });
  const marked = await probe();
  expect(marked.edge).toEqual(await page.evaluate(() => DVSlideViewport.ERROR_COLOUR.slice()));
  expect(marked.centre).toEqual(marked.coarse);
  // The tiles load again: the next view change requests them, the outline goes, and the base level shows.
  await page.evaluate(() => { window.__restoreTiles(); const s = DV.viewportGrid.activeController.slideViewport; s.applySlideView({ ...s.getSlideView(), centerX: 2001 }); });
  await expect.poll(() => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; s._draw(); return s._failedRectsForTest.length; }), { timeout: 15000 }).toBe(0);
  const healed = await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
    const point = s._canvasCentreForTest();
    const [x, y] = s.screenToBase(point);
    const level = s.levelIndex;
    const l = s.slide.levels[level];
    return { got: s._readPixelForTest(point), want: window.__dvTest.slideTileColour(level, Math.floor(x / l.scaleX / l.tileWidth), Math.floor(y / l.scaleY / l.tileHeight)), level };
  });
  expect(healed.got).toEqual(healed.want);
  // Every failed tile recovered: the status no longer says one could not be shown, and a later failure can say so again.
  await expect(page.locator("#status-text")).not.toHaveText(/A slide tile could not be shown/);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._errorReported)).toBe(false);
});

test("closing a slide while tiles are in flight leaves no texture and no cache entry behind", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const held = await page.evaluate(async () => {
    const s = DV.viewportGrid.activeController.slideViewport;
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
  await expect.poll(() => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport;
    const pending = [...s.source._pending.values()].filter((e) => e.action === "studies.wsiTile").length;
    return pending + s._uploadsForTest; })).toBe(0);
  const after = await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; return { textures: s._layer._textures.size, cached: s.cache.size, hidden: s.canvas.classList.contains("hidden") }; });
  expect(after).toEqual({ textures: 0, cached: 0, hidden: true });
});

test("a pane that grows requests and draws the area it now shows", async ({ page }) => {
  await openFolder(page, folder("one-level"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.setLayout("2x2"));
  await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const small = await page.evaluate(async () => {
    const s = DV.viewportGrid.activeController.slideViewport;
    s.applySlideView({ ...s.getSlideView(), centerX: 1024, centerY: 768, scale: 1, level: "auto" });
    await s._idleForTest();
    return s._canvasCssSizeForTest();
  });
  await page.evaluate(() => DV.viewportGrid.toggleMaximize(DV.viewportGrid.controllers[0]));
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0].slideViewport._canvasCssSizeForTest().width)).toBeGreaterThan(small.width + 100);
  // A point near the bottom-right corner of the grown pane, outside what the small pane showed: its tile is drawn.
  const probe = () => page.evaluate(() => {
    const s = DV.viewportGrid.controllers[0].slideViewport;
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
    const c = DV.viewportGrid.activeController;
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
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.pinnedLevel)).toBe(2);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 15; i++) await page.mouse.wheel(0, -300);
  await expect(hud.locator('[data-hud-menu="slideLevel"]')).toHaveText(/^Level 3\/3/);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.camera.scale)).toBeGreaterThan(1);
  // Auto returns to the automatic choice (at this zoom, the base level).
  await hud.locator('[data-hud-menu="slideLevel"]').click();
  await page.getByRole("menuitemcheckbox", { name: "Auto" }).click();
  await expect(hud.locator('[data-hud-menu="slideLevel"]')).toHaveText(/^Level 1\/3 \(1\/1\) · Auto$/);
});

test("zooming from fit to 1:1 passes through the levels with growing magnification", async ({ page }) => {
  await openFolder(page, folder("slide")); // 4096 x 3072, levels 1, 1/4, 1/16, 0.5 um
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const hud = page.locator(".viewport-pane.active .slide-hud");
  const fit = await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; const r = s._canvasCssSizeForTest();
    return DVSlideModel.fitCamera(s.slide, r.width, r.height).scale; });
  const scales = [];
  for (let v = fit; v < 0.7; v *= 2) scales.push(v); // the last step to 1 is a clear step too
  scales.push(1);
  expect(scales.length).toBeGreaterThan(2);
  const levels = [];
  const mags = [];
  const bars = new Set();
  for (const scale of scales) {
    await page.evaluate((v) => DV.viewportGrid.activeController.slideViewport.zoomTo(v), scale);
    // The level the model gives for the camera the viewport now has, computed in the page.
    const want = await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; return DVSlideModel.chooseLevel(s.slide, s.camera.scale, null); });
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.levelIndex)).toBe(want);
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

test("the pane shows the level once: the overlay's level line, which opens the level menu", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const pane = page.locator(".viewport-pane.active");
  await expect(pane.locator(".slide-hud [data-hud-menu='slideLevel']")).toBeVisible();
  await expect(pane.locator(".hud-title")).not.toBeEmpty();
  await expect(pane.locator(".hud-subtitle")).toBeHidden();
  await expect(pane.locator("[data-hud-menu='slideLevel']")).toHaveCount(1);
  await pane.locator("[data-hud-menu='slideLevel']").click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Level 3 (1/16)" })).toBeVisible();
  await expect(page.getByRole("menuitemcheckbox", { name: "Auto" })).toBeVisible();
});

for (const deviceScaleFactor of [1, 2]) {
  test.describe(`device pixel ratio ${deviceScaleFactor}`, () => {
    test.use({ deviceScaleFactor });

    test("a slide has no percentage readout, and the zoom choices' marks follow its camera", async ({ page }) => {
      await openFolder(page, folder("slide"));
      await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
      const pane = page.locator(".viewport-pane.active");
      const oneToOne = page.locator("#btn-zoom-native-100");
      const ticks = () => page.evaluate(() => { const { fit, nativeMultiple, native } = DV.ViewportContextMenu.readState({ grid: DV.viewportGrid, controller: DV.viewportGrid.activeController, ownerDoc: document }).zoom; return { fit, nativeMultiple, native }; });
      await expect(pane.locator(".slide-scalebar")).toBeVisible();
      await expect(pane.locator(".hud-zoom")).toBeHidden();
      expect(await ticks()).toEqual({ fit: true, nativeMultiple: null, native: true });
      await page.evaluate(() => DV.viewportGrid.activeController.setZoomToNativeMultiple(1));
      await expect(oneToOne).toHaveClass(/active/);
      expect(await ticks()).toEqual({ fit: false, nativeMultiple: 1, native: true });
      const box = await pane.locator(".viewport-area").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -300);
      await expect(oneToOne).not.toHaveClass(/active/);
      await expect(pane.locator(".hud-zoom")).toBeHidden();
    });

    test("choosing a level shows the slide at that level's own resolution, about the same centre", async ({ page }) => {
      await openFolder(page, folder("slide"));
      await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
      const line = page.locator(".viewport-pane.active .slide-hud [data-hud-menu='slideLevel']");
      const pick = async (name) => { await line.click(); await page.getByRole("menuitemcheckbox", { name }).click(); };
      const camera = () => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.camera);
      const fit = (await camera()).scale;
      await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.centerOn(1500, 1000));
      await pick("Level 1 (1/1)");
      await expect(line).toHaveText("Level 1/3 (1/1) · Pinned");
      expect(await camera()).toMatchObject({ centerX: 1500, centerY: 1000, scale: 1 / deviceScaleFactor });
      // Coarser than the fitted view needs: the whole slide, never a smaller one than fitted.
      await pick("Level 3 (1/16)");
      await expect(line).toHaveText("Level 3/3 (1/16) · Pinned");
      expect(await camera()).toMatchObject({ centerX: 2048, centerY: 1536, scale: fit });
      // Auto gives the choice of level back and leaves the view where it is.
      await pick("Auto");
      await expect(line).toHaveText(/ · Auto$/);
      expect((await camera()).scale).toBe(fit);
    });
  });
}

test("the overlay's lines are clear of the pane's key image and reset buttons", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.zoomTo(1)); // Reset shows on a changed view
  const pane = page.locator(".viewport-pane.active");
  await expect(pane.locator(".btn-reset-view")).toBeVisible();
  await expect(pane.locator(".hud-key")).toBeVisible();
  const lines = await pane.locator(".slide-hud-lines").boundingBox();
  for (const sel of [".hud-key", ".btn-reset-view"]) {
    const b = await pane.locator(sel).boundingBox();
    const apart = b.x >= lines.x + lines.width || lines.x >= b.x + b.width || b.y >= lines.y + lines.height || lines.y >= b.y + b.height;
    expect(apart, `${sel} ${JSON.stringify(b)} and the lines ${JSON.stringify(lines)}`).toBe(true);
    await pane.locator(sel).click({ trial: true });
  }
});

for (const width of [160, 240, 320]) {
  test(`in a ${width} px wide pane the overlay's lines are whole and clear of the title and the buttons`, async ({ page }) => {
    await openFolder(page, folder("slide"));
    await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
    await page.locator(".viewport-pane.active .viewport-area").evaluate((el, w) => { el.style.width = `${w}px`; }, width);
    await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; s.setPinnedLevel(2); s.zoomTo(1); });
    const pane = page.locator(".viewport-pane.active");
    const level = pane.locator(".slide-hud [data-hud-menu='slideLevel']");
    await expect(level).toHaveText("Level 3/3 (1/16) · Pinned");
    await expect(pane.locator(".btn-reset-view")).toBeVisible();
    expect(await level.evaluate((el) => el.scrollWidth <= el.clientWidth), "the level line is not cut short").toBe(true);
    for (const line of [".slide-mag", ".slide-objective", ".slide-hud-value[data-hud-menu='slideLevel']", ".slide-extras"]) {
      const a = await pane.locator(line).boundingBox();
      for (const sel of [".hud-title", ".hud-key", ".btn-reset-view"]) {
        const b = await pane.locator(sel).boundingBox();
        const apart = b.x >= a.x + a.width || a.x >= b.x + b.width || b.y >= a.y + a.height || a.y >= b.y + b.height;
        expect(apart, `${line} ${JSON.stringify(a)} and ${sel} ${JSON.stringify(b)}`).toBe(true);
      }
    }
  });
}

test("Fit and a coarse level show the whole of a slide turned on its side", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const out = await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
    const { width, height } = s._canvasCssSizeForTest();
    const inside = () => [[0, 0], [4096, 0], [0, 3072], [4096, 3072]].every((p) => { const [x, y] = s.baseToScreen(p); return x >= -0.5 && y >= -0.5 && x <= width + 0.5 && y <= height + 0.5; });
    s.rotate(90);
    const turned = { fitted: s.isFitted, inside: inside() };
    s.zoomTo("fit");
    const fit = { fitted: s.isFitted, inside: inside() };
    s.zoomTo(1);
    s.showLevel(2);
    return { turned, fit, level: { fitted: s.isFitted, inside: inside() } };
  });
  expect(out).toEqual({ turned: { fitted: false, inside: false }, fit: { fitted: true, inside: true }, level: { fitted: true, inside: true } });
});

test("the label is not requested until the LABEL button is pressed, and closing the pop-over drops the image", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const labelSop = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.slide.extras.find((e) => e.kind === "LABEL").sopInstanceUid);
  // Opened and settled (every tile it wanted has arrived), and the count read when the button is pressed, before its handler.
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
  await page.evaluate((sop) => {
    const button = document.querySelector('.viewport-pane.active .slide-extra-btn[data-extra="LABEL"]');
    button.addEventListener("click", () => { window.__labelAtPress = window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length; }, { capture: true, once: true });
  }, labelSop);
  const touching = () => page.evaluate((sop) => window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length, labelSop);
  expect(await touching()).toBe(0);
  await expect(page.locator(".viewport-pane.active .slide-extra-pop")).toHaveCount(0);
  await expect(page.locator('.viewport-pane.active .slide-extra-btn[data-extra="LABEL"]')).toBeVisible();
  await expect(page.locator('.viewport-pane.active .slide-extra-btn[data-extra="OVERVIEW"]')).toBeVisible();
  await page.locator('.viewport-pane.active .slide-extra-btn[data-extra="LABEL"]').click();
  const image = page.locator(".viewport-pane.active .slide-extra-pop img");
  await expect(image).toBeVisible();
  expect(await page.evaluate(() => window.__labelAtPress)).toBe(0);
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
// Whether the active pane shows series `n`'s slide: its exact base SOP (every SOP of the pair shares the study's prefix).
const showsSeries = (page, n) => page.evaluate((suffix) => {
  const c = DV.viewportGrid.activeController;
  const series = c.studyEntry.seriesList.find((x) => x.seriesInstanceUID.endsWith(suffix));
  return !!(series && c.slideViewport && c.slideViewport.active && c.slideViewport.slide.base.sop === series.slide.levels[0].sopInstanceUID);
}, `.${n}`);
const openSeries = async (page, n) => {
  await page.evaluate(async (suffix) => {
    const c = DV.viewportGrid.activeController;
    await c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(suffix)));
  }, `.${n}`);
  await expect.poll(() => showsSeries(page, n), { timeout: 30000 }).toBe(true);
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
  const first = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.slide.levels.length);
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
  const planeOf = (frame) => page.evaluate((f) => { const l = DV.viewportGrid.activeController.slideViewport.slide.levels[0]; return f >= (l.tiles.tilesAcross * l.tiles.tilesDown); }, frame);
  await hud.locator('[data-hud-menu="slideFocal"]').click();
  await page.getByRole("menuitemcheckbox", { name: /Focal plane 2/ }).click();
  await expect(hud.locator('[data-hud-menu="slideFocal"]')).toHaveText(/Focal plane 2\/2/);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.focalPlane)).toBe(1);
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
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.zoomTo(1));
  const inset = await page.locator(".viewport-pane.active .slide-inset").boundingBox();
  await page.mouse.click(inset.x + inset.width * 0.9, inset.y + inset.height * 0.9);
  const c = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.camera);
  expect(c.centerX).toBeGreaterThan(4096 * 0.8);
  expect(c.centerY).toBeGreaterThan(3072 * 0.8);
  expect(c.scale).toBe(1);
});

test("the overview inset draws the coarsest level's tiles and asks for nothing the viewport did not", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
  const before = await page.evaluate(() => window.__dvSource.requestLog.length);
  const out = await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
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
    const c = DV.viewportGrid.activeController;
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
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.opticalPath)).toBe(1);
  await expect.poll(() => page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").length)).toBeGreaterThan(before);
  // The frames of path 2 sit past path 1's on a TILED_FULL level: one is requested.
  const second = await page.evaluate(() => { const levels = DV.viewportGrid.activeController.slideViewport.slide.levels;
    return window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").some((r) => {
      const l = levels.find((x) => x.sop === r.sopInstanceUID);
      return l && r.frameIndex >= l.tiles.tilesAcross * l.tiles.tilesDown; }); });
  expect(second).toBe(true);
});

test("optical paths in files of their own are one slide: the picker shows each with its own tiles and its own window", async ({ page }) => {
  await openFolder(page, folder("path-files"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const hud = page.locator(".viewport-pane.active .slide-hud");
  const pick = hud.locator('[data-hud-menu="slidePath"]');
  await expect(pick).toHaveText("Optical path: 1");
  const choose = async (name) => {
    await pick.click();
    await page.getByRole("menuitemcheckbox", { name }).click();
  };
  const asked = () => page.evaluate(() => [...new Set(window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").map((r) => r.sopInstanceUID))]);
  // The files of each path: of the levels, and of what the levels hold for the second one.
  const files = await page.evaluate(() => {
    const { levels, pathCount } = DV.viewportGrid.activeController.slideViewport.slide;
    return { pathCount, first: levels.map((l) => l.sop), second: levels.map((l) => l.channels[0].level.sop) };
  });
  expect(files.pathCount).toBe(2);
  expect(files.first).toHaveLength(2);
  await expect.poll(async () => (await asked()).length).toBeGreaterThan(0);
  expect((await asked()).filter((sop) => files.second.includes(sop))).toEqual([]);
  const window = () => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; return s._window; });
  const centre = () => page.evaluate(() => DV.viewportGrid.activeController.slideViewport._readPixelForTest());
  await page.evaluate(() => DV.viewportGrid.activeController.updateWindowLevel(100, 40));
  const one = await window();
  expect(one).toMatchObject({ center: 100, width: 40 });
  await choose(/^Optical path 2/);
  await expect(pick).toHaveText(/Second path/);
  await expect.poll(async () => (await asked()).some((sop) => files.second.includes(sop))).toBe(true);
  expect(await window()).toBe(null);
  // The pixels are the second file's: 3 grey levels from the first one's, here with 10 of 255 for each.
  const grey = (path) => page.evaluate(({ path }) => {
    const v = DV.viewportGrid.activeController.slideViewport;
    const l = v.slide.levels[v.levelIndex];
    const [x, y] = v.screenToBase(v._canvasCentreForTest());
    const [c, r] = [Math.floor(x / l.scaleX / l.tileWidth), Math.floor(y / l.scaleY / l.tileHeight)];
    return (40 + v.levelIndex * 53 + c * 29 + r * 47 + path * 3) % 256;
  }, { path });
  const value = await grey(1);
  await page.evaluate((v) => DV.viewportGrid.activeController.updateWindowLevel(v, 26), value);
  await expect.poll(async () => Math.abs((await centre())[0] - 133)).toBeLessThan(8); // the first one's is 30 darker
  await page.evaluate(() => DV.viewportGrid.activeController.updateWindowLevel(30, 10));
  await choose(/^Optical path 1/);
  expect(await window()).toEqual(one);
});

test("the inset redraws when the cache changes even if its size does not", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const colour = () => page.evaluate(async () => {
    const s = DV.viewportGrid.activeController.slideViewport;
    await s._idleForTest();
    const canvas = document.querySelector(".viewport-pane.active .slide-inset-canvas");
    const d = canvas.getContext("2d").getImageData(Math.floor(canvas.width * 0.02), Math.floor(canvas.height * 0.02), 1, 1).data;
    return { px: [d[0], d[1], d[2]], want: window.__dvTest.slideTileColour(s.slide.levels.length - 1, 0, 0) };
  });
  const before = await colour();
  expect(before.px).toEqual(before.want);
  const after = await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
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
  await page.evaluate(async () => { const s = DV.viewportGrid.activeController.slideViewport; await s._idleForTest(); });
  // Room for 16 tiles of RGBA (series 1 has 12): the tiles of series 2 are evicted one by one as series 1's arrive.
  const full = await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; s.cache.budgetBytes = 16 * 256 * 256 * 4; s.cache.set("test-fill", {}, 16 * 256 * 256 * 4); return s.cache.bytes >= s.cache.budgetBytes; });
  expect(full).toBe(true);
  await openSeries(page, 1);
  await expect.poll(() => page.evaluate(async () => {
    const s = DV.viewportGrid.activeController.slideViewport;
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
    const s = await page.evaluate((q) => DV.viewportGrid.activeController.slideViewport.baseToScreen(q), p);
    await page.mouse.click(box.x + s[0], box.y + s[1]);
  }
};
const lastMeasurement = (page) => page.evaluate(() => {
  const o = DV.viewportGrid.activeController.measureOverlay;
  const r = o.store().list().filter((x) => x.space === "slide").at(-1);
  return r ? { id: r.id, points: r.points, space: r.space, text: DVMeasurements.describe(r).short, shown: [...o.svg.querySelectorAll("text")].map((t) => t.textContent) } : null;
});
// x: where across (a second length at the same x would start on the first one's handle and only select it).
const measureVertical = async (page, level, x = 500) => {
  await page.evaluate((lv) => {
    const s = DV.viewportGrid.activeController.slideViewport;
    s.setPinnedLevel(lv);
    s.applySlideView({ ...s.getSlideView(), centerX: 500, centerY: 375, scale: 0.5, level: lv });
  }, level);
  await clickBase(page, [[x, 100], [x, 500]]);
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
  const base = await measureVertical(page, 0, 600);
  expect(base.id).toBeTruthy();
  expect(base.id).not.toBe(coarse.id); // a second measurement, made at base
  expect(base.text).toBe(coarse.text);
});

test("a slide measurement stays on its tissue after pan, zoom, rotate and flip", async ({ page }) => {
  await openPyramid(page);
  await measureVertical(page, 0);
  const shot = () => page.evaluate(() => {
    const o = DV.viewportGrid.activeController.measureOverlay;
    const s = DV.viewportGrid.activeController.slideViewport;
    const r = o.store().list().filter((x) => x.space === "slide").at(-1);
    return { points: r.points, screen: r.points.map((p) => s.baseToScreen(p)) };
  });
  const before = await shot();
  await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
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

test("slide measurements are the reader's work: in the working set, kept when the slide closes, drawn only on their slide", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await openSeries(page, 1);
  await page.keyboard.press("m");
  await clickBase(page, [[100, 100], [100, 300]]);
  const state = await page.evaluate(() => ({
    all: DV.viewportGrid.activeController.measureOverlay.store().list().filter((r) => r.space === "slide").length,
    own: DVMeasurementSave.ownRecords().length,
  }));
  expect(state).toEqual({ all: 1, own: 1 });
  await openSeries(page, 2);
  await page.evaluate(async () => { await DV.viewportGrid.activeController.slideViewport._idleForTest(); });
  const after = await page.evaluate(() => ({
    all: DV.viewportGrid.activeController.measureOverlay.store().list().filter((r) => r.space === "slide").length,
    drawn: DV.viewportGrid.activeController.measureOverlay.svg.querySelectorAll("line, polyline, text").length,
  }));
  expect(after).toEqual({ all: 1, drawn: 0 });
  // Back on the first slide: drawn again.
  await openSeries(page, 1);
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.svg.querySelectorAll(".measure-line").length)).toBeGreaterThan(0);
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

test("two panes on one slide share its measurements; they stay in the store when both leave it", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await openSeries(page, 1);
  await page.evaluate(() => { DV.viewportGrid.setLayout("1x2"); });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers.length)).toBe(2);
  // Pane B shows series 1 as well; pane A is the one that measures and then switches away (the pair's other slide).
  await page.evaluate(async () => {
    DV.viewportGrid.setActiveIndex(1);
    const c = DV.viewportGrid.controllers[1];
    await c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".1")));
    DV.viewportGrid.setActiveIndex(0);
    const a = DV.viewportGrid.controllers[0];
    await a._selectSeriesIndex(a.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".1")));
  });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers.every((c) => c.slideViewport && c.slideViewport.active))).toBe(true);
  await page.keyboard.press("m");
  await clickBase(page, [[100, 100], [100, 300]]);
  const counts = () => page.evaluate(() => DV.viewportGrid.controllers.map((c) => ({
    store: c.measureOverlay.store().list().filter((r) => r.space === "slide").length,
    drawn: c.measureOverlay.svg.querySelectorAll(".measure-line").length > 0,
  })));
  await expect.poll(counts).toEqual([{ store: 1, drawn: true }, { store: 1, drawn: true }]);
  // Pane A leaves the slide: B still has it, in the store and on screen.
  await page.evaluate(async () => {
    const a = DV.viewportGrid.controllers[0];
    await a._selectSeriesIndex(a.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".2")));
  });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0].slideViewport.slide.base.sop !== DV.viewportGrid.controllers[1].slideViewport.slide.base.sop)).toBe(true);
  const b = await page.evaluate(() => ({ store: DV.viewportGrid.controllers[1].measureOverlay.store().list().filter((r) => r.space === "slide").length, drawn: DV.viewportGrid.controllers[1].measureOverlay.svg.querySelectorAll(".measure-line").length > 0 }));
  expect(b).toEqual({ store: 1, drawn: true });
  // B leaves too: nothing drawn, the measurement kept.
  await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[1];
    await c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".2")));
  });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[1].measureOverlay.svg.querySelectorAll(".measure-line").length)).toBe(0);
  expect(await page.evaluate(() => DV.viewportGrid.controllers[0].measureOverlay.store().list().filter((r) => r.space === "slide").length)).toBe(1);
});

test("K on a slide marks the base instance and reopening the key image restores the view", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; s.applySlideView({ ...s.getSlideView(), centerX: 3000, centerY: 2000, scale: 0.5 }); });
  await page.keyboard.press("k");
  await openFindings(page);
  await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
  const ref = await page.evaluate(() => DV.KeyImages.items()[0]);
  const base = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.slide.base.sop);
  expect(ref.sop).toBe(base);
  expect(ref.frame).toBeUndefined();
  expect(ref.view).toBeUndefined();
  expect(ref.slideView).toMatchObject({ centerX: 3000, centerY: 2000, scale: 0.5, level: "auto" });
  // The star shows it as marked, and K again unmarks it.
  await expect(page.locator(".hud-key.is-key")).toHaveCount(1);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.resetView());
  await expect.poll(() => page.evaluate(() => Math.round(DV.viewportGrid.activeController.slideViewport.camera.centerX))).not.toBe(3000);
  await page.locator("#key-images-strip .kis-tile").first().click();
  await expect.poll(() => page.evaluate(() => Math.round(DV.viewportGrid.activeController.slideViewport.camera.centerX))).toBe(3000);
  expect(await page.evaluate(() => Math.round(DV.viewportGrid.activeController.slideViewport.camera.centerY))).toBe(2000);
  await page.keyboard.press("k");
  await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(0);
});

test("a slide key image shows the slide's thumbnail, and never the label", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; return s.drawOverview(document.createElement("canvas")); })).toBeGreaterThan(0);
  const before = await page.evaluate(() => window.__dvSource.requestLog.length);
  const shot = await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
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
    const c = DV.viewportGrid.activeController;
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
  await expect.poll(() => page.evaluate(() => { const img = document.querySelector("#studies-accordion .series-thumb-media img"); return !!(img && img.complete && img.naturalWidth > 0); })).toBe(true);
  // The viewport's own tile fetches settle first (none queued, in flight or pending at the source, on two reads a frame
  // apart: a tile settling can queue the next one only on the next frame), so the count below holds only what the
  // snapshot asks for.
  await expect.poll(() => page.evaluate(async () => { const s = DV.viewportGrid.activeController.slideViewport;
    const busy = () => [...s.source._pending.values()].filter((e) => e.action === "studies.wsiTile").length + s._queue.length + s._inflight.size;
    const now = busy();
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    return now + busy(); }), { timeout: 30000 }).toBe(0);
  const shot = await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    if (c.slideViewport.drawOverview(document.createElement("canvas"), { complete: true }) >= 0) return "composed";
    const before = window.__dvSource.requestLog.length;
    const out = await c.captureSnapshot({ maxDim: 112 });
    if (!out) return null;
    const requested = window.__dvSource.requestLog.length - before;
    // Its pixels are the series thumbnail's, drawn at the same size (not a blank canvas of the right size).
    const centre = (draw) => {
      const canvas = document.createElement("canvas");
      canvas.width = out.width; canvas.height = out.height;
      const g = canvas.getContext("2d");
      draw(g);
      return Array.from(g.getImageData(Math.floor(out.width / 2), Math.floor(out.height / 2), 1, 1).data);
    };
    const bitmap = await createImageBitmap(out.blob);
    const got = centre((g) => g.drawImage(bitmap, 0, 0));
    const img = document.querySelector("#studies-accordion .series-thumb-media img");
    const want = centre((g) => g.drawImage(img, 0, 0, out.width, out.height));
    return { w: out.width, h: out.height, type: out.blob.type, requested, got, want };
  });
  expect(shot).not.toBe("composed");
  expect(shot).not.toBeNull();
  expect(shot.type).toBe("image/png");
  expect(Math.max(shot.w, shot.h)).toBeLessThanOrEqual(112);
  expect(shot.requested).toBe(0);
  expect(shot.got[3]).toBe(255);
  expect(shot.got.every((v, i) => Math.abs(v - shot.want[i]) <= 2), `${shot.got} vs ${shot.want}`).toBe(true);
  // Opened from a KOS the pane's series is a copy of the slide's entry (not in the series list): the owning slide's
  // thumbnail is still found, by the base SOP.
  const viaKos = await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    const real = c.selectedSeries;
    c.selectedSeries = { ...real };
    try {
      const out = await c.captureSnapshot({ maxDim: 112 });
      return out ? { w: out.width, h: out.height } : null;
    } finally {
      c.selectedSeries = real;
    }
  });
  expect(viaKos).toEqual({ w: shot.w, h: shot.h });
});

// A KOS from elsewhere may reference any instance of the pyramid.
const nonBaseRef = (kind) => (page) => page.evaluate((which) => {
  const c = DV.viewportGrid.activeController;
  const g = c.selectedSeries.slide;
  const inst = which === "label" ? g.label : which === "overview" ? g.overview : g.levels[1];
  return { id: "k", kind: "image", study: c.studyEntry.studyInstanceUID, series: c.selectedSeries.seriesInstanceUID, sop: inst.sopInstanceUID, sopClass: inst.sopClassUID };
}, kind);

for (const which of ["level", "label"]) {
  test(`a key image referencing a slide's ${which === "label" ? "LABEL" : "1/4 level"} opens the slide fitted, and the panel shows the slide's thumbnail`, async ({ page }) => {
    await openFolder(page, folder("slide"));
    await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
    const ref = await nonBaseRef(which)(page);
    const labelSop = await page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.slide.label.sopInstanceUID);
    // Move the view, then add the ref to the panel as a KOS from elsewhere would (no slideView) and open it.
    await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; s.applySlideView({ ...s.getSlideView(), centerX: 3000, centerY: 2000, scale: 0.5 }); });
    await page.evaluate((r) => DV.KeyImages.setItems([r]), ref);
    await openFindings(page);
    const tile = page.locator("#key-images-strip .kis-tile");
    await expect(tile).toHaveCount(1);
    await expect(tile.locator(".kis-pic")).toHaveAttribute("style", /background-image/); // the series thumbnail, not a placeholder
    await tile.first().click();
    await expect.poll(() => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; return Math.round(s.camera.centerX) === Math.round(s.slide.base.columns / 2) && s.active; })).toBe(true);
    expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.slide.base.sop)).toBe(await page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.slide.levels[0].sopInstanceUID));
    // Nothing ever touched the LABEL (or the referenced instance, for a label ref).
    const touched = await page.evaluate((sop) => window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length, which === "label" ? labelSop : ref.sop);
    expect(which === "label" ? touched : 0).toBe(0);
    expect(await page.evaluate((sop) => window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length, labelSop)).toBe(0);
  });
}

// ---- every control the slide kind shows acts on the slide ----

const slideView = (page) => page.evaluate(() => { const v = DV.viewportGrid.activeController.slideViewport.getSlideView(); return { rotation: Math.round(v.rotation), flipH: v.flipH, flipV: v.flipV, scale: v.scale }; });
const fitScale = (page) => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; const r = s._canvasCssSizeForTest(); return DVSlideModel.fitCamera(s.slide, r.width, r.height).scale; });
const transform = async (page, id) => {
  await page.locator("#btn-transform-select > .dropdown-toggle").click();
  await page.locator(`#${id}`).click();
};

test("the Transform menu rotates and flips a slide, and Reset Transform and Reset view undo it", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await transform(page, "btn-transform-rotate-cw");
  await expect.poll(() => slideView(page)).toMatchObject({ rotation: 90, flipH: false, flipV: false });
  await transform(page, "btn-transform-flip-h");
  await transform(page, "btn-transform-flip-v");
  await expect.poll(() => slideView(page)).toMatchObject({ rotation: 90, flipH: true, flipV: true });
  // The 1x1 view's state is untouched: nothing of the slide's view would follow the pane to its next series.
  expect(await page.evaluate(() => { const v = DV.viewportGrid.activeController.viewerImageState; return [v.rotation, v.flipH, v.flipV]; })).toEqual([0, false, false]);
  // What is drawn follows: the pixel at a screen point is the tile under it through the rotated, flipped camera.
  const drawn = await page.evaluate(async () => {
    const s = DV.viewportGrid.activeController.slideViewport;
    await s._idleForTest();
    const [cx, cy] = s._canvasCentreForTest();
    const point = [cx + 60, cy + 40]; // on the slide, off its centre (so the rotation and flips matter)
    const [x, y] = s.screenToBase(point);
    const level = s.levelIndex;
    const l = s.slide.levels[level];
    return { got: s._readPixelForTest(point), want: window.__dvTest.slideTileColour(level, Math.floor(x / l.scaleX / l.tileWidth), Math.floor(y / l.scaleY / l.tileHeight)) };
  });
  expect(drawn.got).toEqual(drawn.want);
  await transform(page, "btn-transform-reset");
  await expect.poll(() => slideView(page)).toMatchObject({ rotation: 0, flipH: false, flipV: false });
  // Reset view (the zoom panel's): fitted, unrotated.
  await transform(page, "btn-transform-rotate-180");
  await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; s.applySlideView({ ...s.getSlideView(), scale: 1, centerX: 500 }); });
  await expect.poll(() => slideView(page)).toMatchObject({ rotation: 180, scale: 1 });
  await page.locator("#btn-tool-zoom-toggle").click();
  await page.locator("#btn-zoom-reset").click();
  const fit = await fitScale(page);
  await expect.poll(() => slideView(page)).toEqual({ rotation: 0, flipH: false, flipV: false, scale: fit });
});

test.describe("on a screen with devicePixelRatio 2", () => {
  test.use({ deviceScaleFactor: 2 });

  test("the level is chosen by device pixels, and the magnification stays per CSS pixel", async ({ page }) => {
    await openFolder(page, folder("slide")); // levels 1, 1/4, 1/16
    await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
    expect(await page.evaluate(() => window.devicePixelRatio)).toBe(2);
    // 0.5x of native: 0.25 CSS px (0.5 device px) per base pixel. The 1/4 level's pixels would be 2 device pixels: too
    // coarse for this screen, so the base level is drawn.
    await page.locator("#btn-tool-zoom-toggle").click();
    await page.locator("#btn-zoom-native-050").click();
    await expect.poll(() => sv(page)).toEqual({ active: true, level: 0, scale: 0.25 });
    const shown = await page.evaluate(async () => {
      const s = DV.viewportGrid.activeController.slideViewport;
      await s._idleForTest();
      const point = s._canvasCentreForTest();
      const [x, y] = s.screenToBase(point);
      const mag = document.querySelector(".viewport-pane.active .slide-mag").textContent;
      return { got: s._readPixelForTest(point), want: window.__dvTest.slideTileColour(0, Math.floor(x / 256), Math.floor(y / 256)), mag, cssMag: DVSlideModel.formatMagnification(DVSlideModel.magnification(s.slide, s.camera)) };
    });
    expect(shown.got).toEqual(shown.want);
    // 0.5 um per base px at 0.25 CSS px per base px: 2 um per CSS px, so 5x (per CSS px, whatever the screen's DPR).
    expect(shown.mag).toBe(shown.cssMag);
    expect(shown.mag).toMatch(/≈ 5(\.0)?×/);
  });
});

test("a slide whose layout is still loading is never drawn as a 1x1 image, whatever repaints the pane", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // The next slide's layout never arrives.
  await page.evaluate(() => {
    const source = DV.viewportGrid.activeController.source;
    const wsRequest = source.wsRequest.bind(source);
    source.wsRequest = (action, payload) => (action === "studies.wsiLayout" ? new Promise(() => {}) : wsRequest(action, payload));
  });
  await page.evaluate(async () => { const c = DV.viewportGrid.activeController; c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".2"))); });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.seriesInstanceUID.endsWith(".2"))).toBe(true);
  const base = await page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.instances.find((i) => i.kind === "image").sopInstanceUID);
  const before = await page.evaluate(() => window.__dvSource.requestLog.length);
  // A repaint (resize), a W/L preset, Default and a window: none of them reaches the 1x1 path.
  await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    await c.renderCurrentSeriesImage();
    c.selectWindowLevelPreset(-1);
    await c.updateWindowLevel(100, 50);
    DV.viewportGrid.setLayout("1x2");
  });
  await page.waitForTimeout(500);
  const asked = await page.evaluate(({ from, sop }) => window.__dvSource.requestLog.slice(from).filter((r) => r.sopInstanceUID === sop && r.action !== "studies.wsiTile").map((r) => r.action), { from: before, sop: base });
  expect(asked).toEqual([]);
  await expect(page.locator(".viewport-pane").first().locator(".viewer-image")).toBeHidden();
});

test("a slide on a source without the wsi capability keeps its message: a repaint never draws a base tile", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    c.source.can = (capability) => capability !== "wsi";
    return c._selectSeriesIndex(c.seriesIndex);
  });
  const placeholder = page.locator(".viewport-pane.active .viewer-placeholder");
  await expect(placeholder).toHaveText("This source can't show whole slide images");
  const base = await page.evaluate(() => DV.viewportGrid.activeController.selectedSeries.instances.find((i) => i.kind === "image").sopInstanceUID);
  const before = await page.evaluate(() => window.__dvSource.requestLog.length);
  await page.evaluate(async () => { const c = DV.viewportGrid.activeController; await c.renderCurrentSeriesImage(); await c.updateWindowLevel(100, 50); });
  await page.locator(".viewport-pane.active .viewport-area").click();
  await page.keyboard.press("0");
  await page.waitForTimeout(500);
  expect(await page.evaluate(({ from, sop }) => window.__dvSource.requestLog.slice(from).filter((r) => r.sopInstanceUID === sop).length, { from: before, sop: base })).toBe(0);
  await expect(placeholder).toHaveText("This source can't show whole slide images");
  await expect(page.locator(".viewport-pane.active .viewer-image")).toBeHidden();
});

test("on a monochrome slide the presets, their keys, Default, updateWindowLevel and Invert act on the slide", async ({ page }) => {
  await openFolder(page, folder("mono-slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
  // The presets are the slide's (its base level's), and the readout is its window.
  const presets = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const base = c.selectedSeries.instances.find((i) => i.kind === "image");
    return { sop: c.windowLevelPresetSopInstanceUID, base: base.sopInstanceUID, menu: [...document.querySelectorAll("#windowlevel-preset-menu li")].map((li) => li.textContent.trim()) };
  });
  expect(presets.sop).toBe(presets.base);
  expect(presets.menu.slice(0, 2)).toEqual(["Default (0)", "Auto (A)"]);
  const first = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._firstTileWindowForTest);
  await expect(page.locator(".viewport-pane.active .hud-windowlevel")).toHaveText(`WL ${Math.round(first.center)} / WW ${Math.round(first.width)}`);
  const win = () => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.window);
  // A window from outside the slide (a linked pane, a preset) through updateWindowLevel.
  await page.evaluate(() => DV.viewportGrid.activeController.updateWindowLevel(80, 40));
  await expect.poll(win).toEqual({ center: 80, width: 40 });
  await expect(page.locator(".viewport-pane.active .hud-windowlevel")).toHaveText("WL 80 / WW 40");
  // A preset's number key.
  await page.evaluate(() => { const c = DV.viewportGrid.activeController; c.windowLevelPresets = [{ label: "Narrow", center: 120, width: 30 }]; c.updateWindowLevelPresetToolbar(); });
  await page.locator(".viewport-pane.active .viewport-area").click();
  await page.keyboard.press("1");
  await expect.poll(win).toEqual({ center: 120, width: 30 });
  // 0: Default, the first tile's window again.
  await page.keyboard.press("0");
  await expect.poll(win).toEqual(first);
  // Invert, through the W/L panel's checkbox: the slide's pixels invert.
  const centre = () => page.evaluate(() => DV.viewportGrid.activeController.slideViewport._readPixelForTest());
  const plain = await centre();
  await page.locator("#btn-tool-window-toggle").click();
  await page.locator("#viewer-invert-toggle").check();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.invert)).toBe(true);
  const inverted = await centre();
  for (let i = 0; i < 3; i++) expect(Math.abs(inverted[i] - (255 - plain[i]))).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.viewerImageState.invert)).toBe(false);
  // Reset view: no invert.
  await page.evaluate(() => DV.viewportGrid.activeController.resetView());
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.invert)).toBe(false);
  await expect(page.locator("#viewer-invert-toggle")).not.toBeChecked();
});

test("frame and instance navigation do nothing on a slide and their steppers are hidden; series navigation works", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await openSeries(page, 2); // levels of 8 x 6 tiles: many base frames to step through
  for (const id of ["btn-nav-instance-prev", "btn-nav-frame-prev", "btn-nav-frame-next", "btn-nav-instance-next"]) await expect(page.locator(`#${id}`)).toBeHidden();
  for (const id of ["btn-nav-series-prev", "btn-nav-series-next"]) await expect(page.locator(`#${id}`)).toBeVisible();
  await page.locator(".viewport-pane.active .viewport-area").click();
  for (const key of ["ArrowDown", "ArrowRight", "PageDown", "End"]) await page.keyboard.press(key);
  expect(await page.evaluate(() => { const c = DV.viewportGrid.activeController; return [c.selectedSeriesImageIndex, c.selectedFrameIndex, c.stepImageSelection(1), c.navigateSelectedImageFrames(1)]; })).toEqual([0, 0, false, false]);
  expect(await showsSeries(page, 1)).toBe(false);
  await page.keyboard.press("Shift+ArrowUp");
  await expect.poll(() => showsSeries(page, 1)).toBe(true);
});

test("a key object selection that references a slide opens the slide in the KOS series, and its thumbnail is the slide's", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const sops = await page.evaluate(() => { const g = DV.viewportGrid.activeController.selectedSeries.slide; return { base: g.levels[0].sopInstanceUID, label: g.label.sopInstanceUID, thumb: g.thumbnail.sopInstanceUID }; });
  expect(sops.thumb).not.toBe(sops.base);
  // A KOS stored into the open study (as a save does), referencing the slide's base level.
  await page.evaluate(async (base) => {
    const c = DV.viewportGrid.activeController;
    const studyUid = c.studyEntry.studyInstanceUID;
    await DVObjects.initObjects();
    const md = (await c.source.wsRequest("studies.metadata", { studyInstanceUID: studyUid })).metadata;
    const rec = md.series.flatMap((s) => s.instances).find((i) => i.SOPInstanceUID === base);
    const kos = DVObjects.buildKos({ facts: DVObjects.studyFacts(rec), metadata: md, title: { value: "113000", scheme: "DCM", meaning: "Of Interest" }, references: [{ sop: base }], by: "Test", user: "test", supersedes: [] });
    const out = await c.source.addObjects([DVObjects.encodeObject(kos)]);
    if (out.added.length !== 1) throw new Error(JSON.stringify(out));
    await c.studyStore.reloadStudyMetadata(studyUid);
  }, sops.base);
  const before = await page.evaluate(() => window.__dvSource.requestLog.length);
  await page.evaluate(() => { const c = DV.viewportGrid.activeController; return c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((s) => s.representative && s.representative.kind === "kos")); });
  await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid.activeController; return !!(c.slideViewport.active && c.studyEntry.seriesList[c.seriesIndex].representative.kind === "kos"); }), { timeout: 30000 }).toBe(true);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.slide.base.sop)).toBe(sops.base);
  await expect(page.locator(".viewport-pane.active .viewer-image")).toBeHidden();
  // The KOS series' thumbnail is the slide's own (its thumbnail level), never one base tile or the label.
  // (Every tile of the synthetic slide is one flat colour naming its level: the thumbnail's centre says which it is.)
  const thumbCentre = () => page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    const index = c.studyEntry.seriesList.findIndex((s) => s.representative && s.representative.kind === "kos");
    const img = document.querySelector(`#studies-accordion .thumb-item[data-index="${index}"] .series-thumb-media img`);
    if (!img || !img.getAttribute("src") || !img.complete || !img.naturalWidth) return null;
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const g = canvas.getContext("2d");
    g.drawImage(img, 0, 0);
    return Array.from(g.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data).slice(0, 3);
  });
  await expect.poll(thumbCentre, { timeout: 15000 }).not.toBeNull();
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 6);
  const got = await thumbCentre();
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  expect(near(got, F.slideTileColour(2, 0, 0)), `${got} is the smallest level's tile`).toBe(true);
  const touched = await page.evaluate(({ from, base, label }) => window.__dvSource.requestLog.slice(from).filter((r) => (r.sopInstanceUID === base && r.action !== "studies.wsiTile") || r.sopInstanceUID === label).map((r) => r.action), { from: before, ...sops });
  expect(touched).toEqual([]);
});

test("reopening a key image of the slide the pane already shows keeps its measurements", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; s.applySlideView({ ...s.getSlideView(), centerX: 3000, centerY: 2000, scale: 0.5 }); });
  await page.keyboard.press("k");
  await page.keyboard.press("m");
  await clickBase(page, [[2900, 1900], [2900, 2100]]);
  const count = () => page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.store().list().filter((r) => r.space === "slide").length);
  expect(await count()).toBe(1);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.resetView());
  await openFindings(page);
  await page.locator("#key-images-strip .kis-tile").first().click();
  await expect.poll(() => page.evaluate(() => Math.round(DV.viewportGrid.activeController.slideViewport.camera.centerX))).toBe(3000);
  expect(await count()).toBe(1);
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.measureOverlay.svg.querySelectorAll(".measure-line").length)).toBeGreaterThan(0);
});

test("a key image whose slide is still opening leaves the series selected meanwhile alone and reports false", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await openSeries(page, 2);
  const before = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.getSlideView());
  const result = await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    const source = c.source;
    const wsRequest = source.wsRequest.bind(source);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let first = true;
    source.wsRequest = (action, payload) => {
      if (action === "studies.wsiLayout" && first) { first = false; const answer = wsRequest(action, payload); return held.then(() => answer); }
      return wsRequest(action, payload);
    };
    const list = c.studyEntry.seriesList;
    const a = list.find((x) => x.seriesInstanceUID.endsWith(".1"));
    const restoring = c.applyViewState({ study: c.studyEntry.studyInstanceUID, sop: a.slide.levels[0].sopInstanceUID,
      slideView: { centerX: 10, centerY: 10, scale: 1, level: "auto", focalPlane: 0, opticalPath: 0, rotation: 90, flipH: true, flipV: false } });
    await c._selectSeriesIndex(list.findIndex((x) => x.seriesInstanceUID.endsWith(".2")));
    release();
    const ok = await restoring;
    return { ok, series: c.selectedSeries.seriesInstanceUID, view: c.slideViewport.getSlideView() };
  });
  expect(result.ok).toBe(false);
  expect(result.series.endsWith(".2")).toBe(true);
  expect(result.view).toEqual(before);
});

test("the overview inset takes keyboard focus and its arrow keys move the view, not the pane's navigation", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.zoomTo(1));
  const inset = page.locator(".viewport-pane.active .slide-inset");
  await expect(inset).toHaveAttribute("tabindex", "0");
  await expect(inset).toHaveAccessibleName(/arrow keys/);
  const centre = () => page.evaluate(() => { const c = DV.viewportGrid.activeController.slideViewport.camera; return [Math.round(c.centerX), Math.round(c.centerY)]; });
  const [x0, y0] = await centre();
  await inset.focus();
  await page.keyboard.press("ArrowRight");
  expect(await centre()).toEqual([Math.round(x0 + 409.6), y0]);
  await page.keyboard.press("Shift+ArrowDown");
  expect(await centre()).toEqual([Math.round(x0 + 409.6), Math.min(3072, y0 + 1536)]);
  expect(await inset.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
});

test("the overview inset redraws inverted when Invert changes and the view does not", async ({ page }) => {
  await openFolder(page, folder("mono-slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // A row of points across the inset (each tile is its own grey).
  const pixels = () => page.evaluate(async () => {
    await DV.viewportGrid.activeController.slideViewport._idleForTest();
    const canvas = document.querySelector(".viewport-pane.active .slide-inset-canvas");
    const ctx = canvas.getContext("2d");
    return [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => ctx.getImageData(Math.floor(canvas.width * f), Math.floor(canvas.height / 2), 1, 1).data[0]);
  });
  // Each tile's own default window is a flat grey's (width 1): a wide window shows the greys between black and white.
  await page.evaluate(() => DV.viewportGrid.activeController.updateWindowLevel(128, 256));
  await expect.poll(async () => (await pixels()).some((v) => v > 0 && v < 255), { timeout: 20000 }).toBe(true);
  const before = await pixels();
  await page.evaluate(() => DV.viewportGrid.activeController.toggleViewerImageInvert());
  await expect.poll(pixels).toEqual(before.map((v) => 255 - v));
});

test("a long optical path description is cut short inside the overlay and is the button's full name", async ({ page }) => {
  await openFolder(page, folder("two-paths"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const long = "Fluorescence channel with a very long description that no pane is wide enough to show on one line at all";
  // A 160 px wide pane, as a four-column grid on a 640 px wide area gives.
  await page.evaluate(() => { const hud = document.querySelector(".viewport-pane.active .slide-hud"); hud.style.right = "auto"; hud.style.width = "160px"; });
  await page.evaluate((d) => { const s = DV.viewportGrid.activeController.slideViewport; s.slide.opticalPaths[1].description = d; s.setOpticalPath(1); }, long);
  const button = page.locator('.viewport-pane.active .slide-hud [data-hud-menu="slidePath"]');
  await expect(button).toHaveAccessibleName(new RegExp(long));
  const boxes = await page.evaluate(() => {
    const pane = document.querySelector(".viewport-pane.active .slide-hud").getBoundingClientRect();
    const b = document.querySelector('.viewport-pane.active .slide-hud [data-hud-menu="slidePath"]').getBoundingClientRect();
    return { pane: [pane.left, pane.right], button: [b.left, b.right] };
  });
  expect(boxes.button[0]).toBeGreaterThanOrEqual(boxes.pane[0]);
  expect(boxes.button[1]).toBeLessThanOrEqual(boxes.pane[1]);
});

test("the Overview pop-over stays inside a narrow pane, and shows keyboard focus", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // A 160 px wide pane, as a four-column grid on a 640 px wide area gives.
  await page.evaluate(() => { const hud = document.querySelector(".viewport-pane.active .slide-hud"); hud.style.right = "auto"; hud.style.width = "160px"; });
  const button = page.locator('.viewport-pane.active .slide-extra-btn[data-extra="OVERVIEW"]');
  await button.focus();
  await page.keyboard.press("Enter");
  const pop = page.locator(".viewport-pane.active .slide-extra-pop");
  await expect(pop).toBeVisible();
  const boxes = await page.evaluate(() => {
    const hud = document.querySelector(".viewport-pane.active .slide-hud").getBoundingClientRect();
    const p = document.querySelector(".viewport-pane.active .slide-extra-pop").getBoundingClientRect();
    return { hud: [hud.left, hud.right], pop: [p.left, p.right] };
  });
  expect(boxes.pop[0]).toBeGreaterThanOrEqual(boxes.hud[0] - 0.5);
  expect(boxes.pop[1]).toBeLessThanOrEqual(boxes.hud[1] + 0.5);
  expect(await pop.evaluate((el) => el === document.activeElement && getComputedStyle(el).outlineStyle)).toBe("solid");
});

test("K and the star on a slide use the level the slide opened as its base, when the layout left out the largest", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // As if the layout had skipped the largest instance: the slide's base is the next level.
  const base = await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
    s._slide.base = s._slide.levels[1];
    return s._slide.base.sop;
  });
  expect(base).not.toBe(await page.evaluate(() => DV.viewportGrid.activeController.getSelectedImageInstance().sopInstanceUID));
  await page.keyboard.press("k");
  await openFindings(page);
  await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(1);
  expect(await page.evaluate(() => DV.KeyImages.items()[0].sop)).toBe(base);
  await expect(page.locator(".hud-key.is-key")).toHaveCount(1);
  await page.keyboard.press("k");
  await expect(page.locator("#key-images-strip .kis-tile")).toHaveCount(0);
});

test("the Zoom panel on a slide has Fit and 1x but no slider or 2D size readout", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const openZoomPanel = () => page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    c.setViewerToolMode("zoom");
    c.zoomPanelOpen = true;
    c.updateToolSettingsVisibility();
    c.updateViewerToolControls();
  });
  await openZoomPanel();
  await expect(page.locator("#btn-zoom-fit")).toBeVisible();
  await expect(page.locator("#btn-zoom-native-100")).toBeVisible();
  await expect(page.locator("#viewer-zoom-range")).toBeHidden();
  await expect(page.locator("#viewer-zoom-displayed-size")).toBeHidden();
  // An input on the (hidden) slider leaves the slide camera and the 2D zoom alone.
  const before = await page.evaluate(() => { const c = DV.viewportGrid.activeController; return [c.slideViewport.camera.scale, c.viewerImageState.zoom]; });
  await page.evaluate(() => { const r = document.getElementById("viewer-zoom-range"); r.value = r.max; r.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(await page.evaluate(() => { const c = DV.viewportGrid.activeController; return [c.slideViewport.camera.scale, c.viewerImageState.zoom]; })).toEqual(before);
});

test("Auto on a loaded monochrome slide does not say it waits for a full-quality image", async ({ page }) => {
  await openFolder(page, folder("mono-slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
  await page.evaluate(() => { DV.setStatusText("before"); DV.viewportGrid.activeController.selectWindowLevelPreset(-3); });
  await expect(page.locator("#status-text")).not.toHaveText(/full-quality/);
  expect(await page.evaluate(() => DV.viewportGrid.activeController.windowLevelPresetActiveIndex)).toBe(-3);
});

test("a slide that could not open leaves no error in the status bar once the next series opens", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const indexes = await page.evaluate(() => DV.viewportGrid.activeController.studyEntry.seriesList.map((s, i) => (s.slide ? i : -1)).filter((i) => i >= 0));
  expect(indexes.length).toBe(2);
  // The second slide's layout fails (and is not the one loaded ahead, which would open it without asking).
  await page.evaluate(async (i) => {
    const c = DV.viewportGrid.activeController;
    c.slideViewport.setAhead([]);
    const src = c.source;
    const orig = src.wsRequest.bind(src);
    src.wsRequest = (action, params) => (action === "studies.wsiLayout" ? Promise.reject(new Error("layout broke")) : orig(action, params));
    try { await c.loadStudySeries(c.studyEntry, i); } finally { src.wsRequest = orig; }
  }, indexes[1]);
  await expect(page.locator("#status-text")).toHaveText(/layout broke/);
  await page.evaluate((i) => { const c = DV.viewportGrid.activeController; return c.loadStudySeries(c.studyEntry, i); }, indexes[0]);
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await expect(page.locator("#status-text")).not.toHaveText(/layout broke/);
});

test("the HUD Reset View button shows once the slide's camera leaves its fitted view, and resets it", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const reset = page.locator(".viewport-pane.active .btn-reset-view");
  await expect(reset).toBeHidden();
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.rotate(90));
  await expect(reset).toBeVisible();
  await reset.click();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.camera.rotation)).toBe(0);
  await expect(reset).toBeHidden();
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.zoomTo("1:1"));
  await expect(reset).toBeVisible();
});

test("a coarser tile that fails while the finer one over it is still loading is outlined", async ({ page }) => {
  await openFolder(page, folder("slide")); // 4096 x 3072: its 1/16 level is one tile over the whole slide
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
  await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
    const source = s.source;
    const wsRequest = source.wsRequest.bind(source);
    const coarsest = s.slide.levels[s.slide.levels.length - 1].sop;
    // The coarsest level's tile fails; every other tile stays in flight.
    source.wsRequest = (action, payload) => {
      if (action !== "studies.wsiTile") return wsRequest(action, payload);
      return payload.sopInstanceUID === coarsest ? Promise.reject(new Error("coarse tile broke")) : new Promise(() => {});
    };
    for (const key of [...s._ownKeys]) s.cache.delete(key);
    s.applySlideView({ ...s.getSlideView(), centerX: 300, centerY: 1500, scale: 1, level: "auto" });
  });
  await expect(page.locator("#status-text")).toHaveText(/coarse tile broke/);
  const out = await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport;
    s._draw();
    const [x, y] = s.baseToScreen([0, 1500]);
    return { rects: s._failedRectsForTest.length, edge: s._readPixelForTest([x + 1.5, y]), colour: DVSlideViewport.ERROR_COLOUR.slice(), chosen: s.levelIndex };
  });
  expect(out.chosen).toBe(0);
  expect(out.rects).toBeGreaterThan(0);
  expect(out.edge).toEqual(out.colour);
});

for (const [times, what] of [[1, "is asked for again"], [Infinity, "says that it isn't shown"]]) {
  test(`a slide tile in view whose request somebody else cancelled ${what}`, async ({ page }) => {
    await openFolder(page, folder("slide"));
    await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
    // The pane's own resize render (scheduleViewportRender, 150 ms after its last resize while it opened) is a view change,
    // which asks for a failed tile again: it is over before the count starts.
    await page.waitForFunction(() => !DV.viewportGrid.activeController._resizeTimer);
    await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
    const out = await page.evaluate(async (n) => {
      const s = DV.viewportGrid.activeController.slideViewport;
      const { source } = s;
      const wsRequest = source.wsRequest.bind(source);
      const coarsest = s.slide.levels.at(-1).sop; // one tile over the whole slide
      let asked = 0;
      source.wsRequest = (action, payload) => {
        if (action !== "studies.wsiTile" || payload.sopInstanceUID !== coarsest || asked++ >= n) return wsRequest(action, payload);
        return Object.assign(Promise.reject(Object.assign(new Error("Request cancelled"), { code: "CANCELLED" })), { requestId: `held-${asked}` });
      };
      for (const key of [...s._ownKeys]) s.cache.delete(key);
      s.relayout();
      await s._idleForTest();
      return { asked, errors: s._errors.size, isHeld: s.cache.has(s._cacheKey(s._tileKey(coarsest, 0))) };
    }, times);
    expect(out).toEqual({ asked: 2, errors: times === 1 ? 0 : 1, isHeld: times === 1 });
  });
}

test("a registration being adjusted gets its arrow keys while a slide pane is active", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  // A stand-in for an adjustment in progress in another pane (registration-controller handleKey acts on its own pane).
  await page.evaluate(() => {
    const link = DV.viewportGrid.paneLink;
    window.__realRegistration = link.registration;
    window.__regKeys = [];
    link.registration = { handleKey: (event) => { window.__regKeys.push(event.key); return true; } };
  });
  await page.locator(".viewport-pane.active .viewport-area").click();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  const keys = await page.evaluate(() => { DV.viewportGrid.paneLink.registration = window.__realRegistration; return window.__regKeys; });
  expect(keys).toEqual(["ArrowLeft", "ArrowRight"]);
});

test("one slide pane's tile recovery leaves another pane's same tile error in the status bar", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => { DV.viewportGrid.setLayout("1x2"); });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers.length)).toBe(2);
  await page.evaluate(async () => {
    for (const i of [1, 0]) {
      DV.viewportGrid.setActiveIndex(i);
      const c = DV.viewportGrid.controllers[i];
      await c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".1")));
    }
  });
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers.every((c) => c.slideViewport && c.slideViewport.active)), { timeout: 30000 }).toBe(true);
  const out = await page.evaluate(() => {
    const [a, b] = DV.viewportGrid.controllers.map((c) => c.slideViewport);
    const error = new Error("the same tile error");
    a._tileFailed({ key: "x:1" }, error);
    b._tileFailed({ key: "x:1" }, error);
    const shown = document.getElementById("status-text").textContent;
    a._tileRecovered("x:1"); // A recovers: B's report (the same words) is B's, and stays
    return { shown, after: document.getElementById("status-text").textContent, b: b._errorReported };
  });
  expect(out.shown).toMatch(/the same tile error/);
  expect(out.after).toBe(out.shown);
  expect(out.b).toBe(true);
  // B recovers: its status goes.
  await page.evaluate(() => DV.viewportGrid.controllers[1].slideViewport._tileRecovered("x:1"));
  await expect(page.locator("#status-text")).toHaveText("");
});

test("a slide that could not open leaves no error in the status bar once Shift+ArrowUp opens another series", async ({ page }) => {
  await openFolder(page, folder("pair"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await openSeries(page, 1);
  // Series 2's layout fails (and is not the one loaded ahead, which would open it without asking).
  await page.evaluate(async () => {
    const c = DV.viewportGrid.activeController;
    c.slideViewport.setAhead([]);
    const src = c.source;
    const orig = src.wsRequest.bind(src);
    src.wsRequest = (action, params) => (action === "studies.wsiLayout" ? Promise.reject(new Error("layout broke")) : orig(action, params));
    try { await c._selectSeriesIndex(c.studyEntry.seriesList.findIndex((x) => x.seriesInstanceUID.endsWith(".2"))); } finally { src.wsRequest = orig; }
  });
  await expect(page.locator("#status-text")).toHaveText(/layout broke/);
  await page.locator(".viewport-pane.active .viewport-area").click();
  await page.keyboard.press("Shift+ArrowUp");
  await expect.poll(() => showsSeries(page, 1), { timeout: 30000 }).toBe(true);
  await expect(page.locator("#status-text")).not.toHaveText(/layout broke/);
});

test("reopening a view-less key image of the open monochrome slide resets its preset with its window", async ({ page }) => {
  await openFolder(page, folder("mono-slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
  const first = await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.window);
  await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    c.windowLevelPresets = [{ label: "Narrow", center: 120, width: 30 }];
    c.updateWindowLevelPresetToolbar();
    c.selectWindowLevelPreset(0);
  });
  const preset = await page.evaluate(() => { const c = DV.viewportGrid.activeController; return { index: c.windowLevelPresetActiveIndex, window: c.slideViewport.window }; });
  expect(preset.index).toBe(0);
  expect(preset.window).not.toEqual(first);
  // A key image made from the thumbnail: the base level, no view.
  const ref = await page.evaluate(() => {
    const c = DV.viewportGrid.activeController;
    const base = c.selectedSeries.slide.levels[0];
    return { id: "k", kind: "image", study: c.studyEntry.studyInstanceUID, series: c.selectedSeries.seriesInstanceUID, sop: base.sopInstanceUID, sopClass: base.sopClassUID };
  });
  await page.evaluate((r) => DV.KeyImages.setItems([r]), ref);
  await openFindings(page);
  await page.locator("#key-images-strip .kis-tile").first().click();
  await expect.poll(() => page.evaluate(() => DV.viewportGrid.activeController.slideViewport.window)).toEqual(first);
  const after = await page.evaluate(() => { const c = DV.viewportGrid.activeController; return { index: c.windowLevelPresetActiveIndex, override: c.seriesWindowLevelOverride }; });
  expect(after.index).not.toBe(0);
  expect(after.override).toBe(null);
});

// The metadata dialog, as the Metadata button opens it: its header.
async function shownHeader(page) {
  await page.evaluate(() => DV.viewportGrid.activeController.showSelectedInstanceMetadata());
  return page.evaluate(() => JSON.parse(DV.$("#instance-metadata-json").text()));
}

test("the metadata is the header of the level that is drawn, and view.state() names it", async ({ page }) => {
  await openFolder(page, folder("slide"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  for (const index of [0, 2, 1]) {
    const level = await page.evaluate((i) => {
      const s = DV.viewportGrid.activeController.slideViewport;
      s.showLevel(i);
      const { sop, columns, rows } = s.slide.levels[i];
      return { sop, columns, rows };
    }, index);
    const header = await shownHeader(page);
    expect([header.SOPInstanceUID, Number(header.TotalPixelMatrixColumns)]).toEqual([level.sop, level.columns]);
    const state = await page.evaluate(() => DcmnormViewer.session.view.state());
    expect(state.level).toEqual({ ...level, index, count: 3 });
    // Places and measurements are of the largest level all the same.
    expect(state.sop).toBe(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.slide.base.sop));
  }
  // By the zoom alone.
  await page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; s.showLevel(null); s.zoomTo("1:1"); });
  expect((await shownHeader(page)).SOPInstanceUID).toBe(await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.slide.levels[0].sop));
});

test("of a channel in files of its own the metadata is that file's", async ({ page }) => {
  await openFolder(page, folder("path-files"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const identifiers = [];
  for (const path of [0, 1]) {
    await page.evaluate((p) => DV.viewportGrid.activeController.slideViewport.setOpticalPath(p), path);
    const header = await shownHeader(page);
    identifiers.push(header.OpticalPathSequence[0].OpticalPathIdentifier);
    expect((await page.evaluate(() => DcmnormViewer.session.view.state())).level.sop).toBe(header.SOPInstanceUID);
  }
  expect(identifiers).toEqual(["1", "2"]);
});

test("in the series list a slide has the mark of a pyramid, in colours with several channels, and not a clip's film", async ({ page }, testInfo) => {
  for (const [name, title, coloured] of [["slide", "Whole slide image · levels: 3", 0], ["path-files", "Whole slide image · levels: 2 · channels: 2", 1], ["two-paths", "Whole slide image · levels: 2 · channels: 2", 1]]) {
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await openFolder(page, folder(name));
    const badge = page.locator(".thumb-item .thumb-slide-icon");
    await expect(badge).toHaveAttribute("title", title, { timeout: 30000 });
    await expect(badge.locator("svg")).toBeVisible();
    await expect(page.locator(".thumb-item .thumb-slide-icon[data-channels]")).toHaveCount(coloured);
    await expect(page.locator(".thumb-item .thumb-multiframe-icon")).toHaveCount(0);
    await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
    await page.locator(".thumb-item").first().screenshot({ path: testInfo.outputPath(`${name}.png`) });
  }
});
