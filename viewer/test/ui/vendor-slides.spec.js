const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFolder, openFiles } = require("./write-helpers");

// Vendor whole slide files opened as they are in the local viewer (src/core/index/slide-file.js): a synthetic
// Aperio-style .svs of JPEG tiles (test/slide-tiff.mjs) opens in the slide pane (and an NDPI, whose levels are cut into tiles), its tiles are read from the file in the
// decode workers and drawn, and zooming in changes the level. A TIFF picture next to it is listed as not opened.
// Debug hooks: viewportGrid.activeController.slideViewport, window.__dvSource.

const TEST_DIR = path.resolve(__dirname, "..");
let tmp;
const folder = (name) => path.join(tmp, name);

test.beforeAll(async () => {
  const F = await import(path.join(TEST_DIR, "fixtures.mjs"));
  const T = await import(path.join(TEST_DIR, "slide-tiff.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-vendor-slides-"));
  const write = (rel, bytes) => {
    const out = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, bytes);
  };
  const svs = T.syntheticSvs({ width: 2048, height: 1536, tile: 256, jpeg: wasm });
  write("svs/CASE-1/slide.svs", svs);
  write("svs/CASE-1/photo.tif", T.plainTiff());
  // Two slides, one raw, and a DICOM slide of another patient.
  write("mixed/a.svs", svs);
  write("mixed/b.tiff", T.syntheticSvs({ width: 512, height: 384, tile: 128 }));
  for (const f of F.syntheticSlide(wasm, { columns: 512, rows: 256, tile: 256, levels: [1] })) write(path.join("mixed", f.name), f.bytes);
  // A Hamamatsu NDPI: each level one JPEG with restart markers, cut into tiles in the workers.
  write("ndpi/CASE-2/scan.ndpi", T.syntheticNdpi(wasm));
});

test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test.beforeEach(async ({ page }) => {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
});

const sv = (page) => page.evaluate(() => { const s = DV.viewportGrid.activeController.slideViewport; return { active: s.active, level: s.levelIndex, levels: s.slide ? s.slide.levels.length : 0 }; });
const slideActive = (page) => page.evaluate(() => { const c = typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.active); });
// The pixel under the canvas centre, and what the file holds there (svsPixel of the base level).
const centre = (page) => page.evaluate(() => {
  const s = DV.viewportGrid.activeController.slideViewport;
  const [x, y] = s.screenToBase(s._canvasCentreForTest());
  return { got: s._readPixelForTest(), x: Math.floor(x), y: Math.floor(y) };
});
const svsPixel = (x, y) => [(x * 255 / 1023) & 255, (y * 255 / 767) & 255, 128];
const near = (a, b, d = 8) => a.length >= 3 && [0, 1, 2].every((c) => Math.abs(a[c] - b[c]) <= d);

test("an .svs opens in the slide pane, draws its tiles from the file and changes level when zoomed in", async ({ page }) => {
  await openFolder(page, folder("svs"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  const opened = await sv(page);
  expect(opened.levels).toBe(3);
  expect(opened.level).toBeGreaterThan(0); // 2048 px across fits the page at less than 1:1
  // The tile under the centre is drawn with the file's own pixels.
  await expect.poll(async () => { const c = await centre(page); return near(c.got, svsPixel(c.x, c.y)); }, { timeout: 15000 }).toBe(true);
  const tiles = await page.evaluate(() => window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").length);
  expect(tiles).toBeLessThan(64); // only tiles in view: the base level alone has 48
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await sv(page)).level).toBe(0);
  await expect.poll(async () => { const c = await centre(page); return near(c.got, svsPixel(c.x, c.y)); }, { timeout: 15000 }).toBe(true);
  // The TIFF picture is not opened, with why; the label was never read.
  await expect(page.locator("#local-files-status")).toHaveText("1 file unreadable");
  await expect(page.locator("#local-files-status")).toHaveAttribute("title", /CASE-1\/photo\.tif: a TIFF picture, not a slide/);
  const asked = await page.evaluate(() => {
    const s = DV.viewportGrid.activeController.slideViewport.slide;
    const label = s.extras.find((e) => e.kind === "LABEL").sopInstanceUid;
    return { label, thumbnail: s.levels[s.levels.length - 1].sop, renders: window.__dvSource.requestLog.filter((x) => x.action !== "studies.wsiTile" && x.sopInstanceUID).map((x) => x.sopInstanceUID) };
  });
  expect(asked.renders).not.toContain(asked.label);
  expect(asked.renders).toContain(asked.thumbnail); // the series' thumbnail: the smallest level
  // Pressed, the LABEL button reads the label from the file and shows it.
  await page.locator('.viewport-pane.active .slide-extra-btn[data-extra="LABEL"]').click();
  await expect(page.locator(".viewport-pane.active .slide-extra-pop img")).toBeVisible();
  expect(await page.evaluate((sop) => window.__dvSource.requestLog.filter((r) => r.sopInstanceUID === sop).length, asked.label)).toBeGreaterThan(0);
});

test("several slide files are several series of one study; a DICOM slide beside them is its own patient's", async ({ page }) => {
  await openFiles(page, fs.readdirSync(folder("mixed"), { recursive: true }).map((f) => path.join(folder("mixed"), f)).filter((f) => fs.statSync(f).isFile()));
  const patients = page.locator("#local-patient-list .local-patient");
  await expect(patients).toHaveCount(2, { timeout: 30000 });
  const vendor = patients.filter({ hasText: "(no name)" });
  await expect(vendor).toContainText("SM");
  await vendor.click();
  await expect(page.locator("#local-start")).toBeHidden();
  // a.svs and b.tiff: one series each, their thumbnails drawn from the smallest level.
  for (const name of ["a.svs", "b.tiff"]) await expect(page.locator(".thumb-item .thumb-title", { hasText: name })).toBeVisible({ timeout: 30000 });
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
});

test("an .ndpi opens in the slide pane, its tiles cut from each level's JPEG and drawn with the file's pixels", async ({ page }) => {
  await openFolder(page, folder("ndpi"));
  await expect.poll(() => slideActive(page), { timeout: 30000 }).toBe(true);
  expect((await sv(page)).levels).toBe(2);
  await expect.poll(async () => { const c = await centre(page); return near(c.got, svsPixel(c.x, c.y)); }, { timeout: 15000 }).toBe(true);
  const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await sv(page)).level).toBe(0);
  await expect.poll(async () => { const c = await centre(page); return near(c.got, svsPixel(c.x, c.y)); }, { timeout: 15000 }).toBe(true);
  await expect(page.locator("#local-files-status")).not.toContainText("unreadable");
});
