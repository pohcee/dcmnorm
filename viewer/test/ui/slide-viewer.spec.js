const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder, openFiles, repoFile, writeSlideFolder } = require("./write-helpers");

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
